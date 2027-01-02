/**
 * Disk-backed session audit log.
 * Entries are written as human-readable Markdown sections to
 * `{projectRoot}/logs/{companyOrConnectionLabel}.audit.md`.
 */

import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { createHash } from "node:crypto";
import { join } from "path";
import { z } from "zod";
import { LOGS_DIR } from "./audit-log-directory.js";
import {
  normalizeAuditLabel,
  sanitizeAuditLogName,
} from "./audit-log-labels.js";
import { withOwnedFileLockSync, type LockOptions } from "./file-lock.js";
import { writePrivateFile } from "./config.js";
import { asUpkeep } from "./invocation-stop.js";
import { isStrictDate } from "./strict-date.js";

// ---------------------------------------------------------------------------
// Shared audit filter vocabularies (single source of truth)
//
// These are the canonical entity-type and action values the audit writer
// (`logAudit`) emits for the core CRUD/mutation surface, and the only values
// the get_session_log filters accept. The document-attachment
// tools derive their 4-value entity enum from `AuditEntityType` so the two
// stay in lockstep. Keep these in sync with ACTION_LABELS / ENTITY_LABELS below.
// ---------------------------------------------------------------------------

export const AUDIT_ENTITY_TYPES = [
  // Core CRUD entities
  "client",
  "product",
  "journal",
  "transaction",
  "sale_invoice",
  "purchase_invoice",
  // Reference-data entities
  "invoice_series",
  "bank_account",
  "invoice_info",
  // Meta (connection-switch-interrupted in-flight tool)
  "tool_execution",
  "company_data",
  // Workflow state outside the RIK records
  "camt_journal_review",
  "company_vat_status",
] as const;

export const AUDIT_ACTIONS = [
  "CREATED",
  "UPDATED",
  "DELETED",
  "DOCUMENT_DELETED",
  // Soft (reversible) activation changes on clients/products — distinct from DELETED
  "DEACTIVATED",
  "REACTIVATED",
  "CONFIRMED",
  "INVALIDATED",
  "UPLOADED",
  "IMPORTED",
  "EXPORTED",
  "RECOVERY_ADOPTED",
  "RECOVERY_RELEASED",
  "SENT",
  "DELETE_FAILED",
  // Bank reconciliation steps that did not complete or did not verify
  "PREPARE_FAILED",
  "CONFIRM_FAILED",
  "LEDGER_CHECK_FAILED",
  // Owner decisions: a held verified reading released, a CAMT review accepted
  "RELEASED",
  "ACKNOWLEDGED",
  "CONNECTION_SWITCH_INTERRUPTED",
  // A cancelled call, or one cut short by the server closing, that had written something
  "STOPPED",
  "MUTATION_INDETERMINATE",
  // Tombstone written by clear_session_log
  "LOG_CLEARED",
] as const;

export const AuditEntityType = z.enum(AUDIT_ENTITY_TYPES);
export const AuditAction = z.enum(AUDIT_ACTIONS);
export type AuditEntityType = z.infer<typeof AuditEntityType>;
export type AuditAction = z.infer<typeof AuditAction>;

export interface AuditEntry {
  timestamp: string;
  tool: string;
  action: AuditAction;
  entity_type: AuditEntityType;
  entity_id?: number;
  summary: string;
  details: Record<string, unknown>;
}

export interface AuditLogLabelAssignment {
  connectionName: string;
  label: string;
}

const LABELS_FILE = join(LOGS_DIR, ".audit-labels.json");
// NUL cannot occur in an actual filename or environment variable.
const RETIRED_ALIAS_PREFIX = "\0audit:";
const AUDIT_LOG_LOCK = join(LOGS_DIR, ".audit-log.lock");
const ENTRY_SEPARATOR = "\n---\n\n";

// Serialize every audit-file mutation (append AND relabel/merge) on one
// cross-process lock so a merge's read-modify-write can never lose an append
// that races it. Synchronous by contract — logAudit and the label API are sync.
//
// The lock options default to withOwnedFileLockSync's own defaults (30s / 25ms).
// A test seam can shorten the wait so a contention test does not stall; it never
// changes production behavior unless explicitly set.
let auditLogLockOptions: LockOptions = {};
export function setAuditLogLockOptionsForTesting(options?: LockOptions): void {
  auditLogLockOptions = options ?? {};
}
function withAuditLogLock<T>(fn: () => T, timeoutMs?: number): T {
  return withOwnedFileLockSync(AUDIT_LOG_LOCK, fn, timeoutMs === undefined ? auditLogLockOptions : { ...auditLogLockOptions, timeoutMs });
}

// Test seam: lets a test model an append landing on the source file while a
// relabel merge is in progress, so the lock/reread behavior is deterministically
// verifiable. Never set in production.
let auditMergeTestHook: ((sourcePath: string, targetPath: string) => void) | undefined;
export function setAuditMergeTestHookForTesting(
  hook?: (sourcePath: string, targetPath: string) => void,
): void {
  auditMergeTestHook = hook;
}
const META_RE = /^<!-- audit:(\{.*\}) -->$/m;
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const AUDIT_TS_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;
// A rendered entry always begins with this heading (see renderEntry). Used to
// re-group separator fragments back into logical entries when reading.
const ENTRY_HEADING_START = /^### \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} /;
const ISO_TS_NO_TZ_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/;
const PRIVATE_FILE_MODE = 0o600;

let activeConnectionNameGetter: () => string = () => "default";
const auditLabelByConnection = new Map<string, string>();
const auditFingerprintByConnection = new Map<string, string>();

interface PersistedAuditLabel {
  label: string;
  fingerprint?: string;
}

function ensureLogsDir(): void {
  if (!existsSync(LOGS_DIR)) {
    mkdirSync(LOGS_DIR, { recursive: true, mode: 0o700 });
  }
}

function enforcePrivateFileMode(filePath: string): void {
  try {
    chmodSync(filePath, PRIVATE_FILE_MODE);
  } catch {
    // best-effort
  }
}

function writePrivateTextFile(filePath: string, content: string): void {
  writeFileSync(filePath, content, {
    encoding: "utf-8",
    mode: PRIVATE_FILE_MODE,
  });
  enforcePrivateFileMode(filePath);
}

function appendPrivateTextFile(filePath: string, content: string): void {
  appendFileSync(filePath, content, {
    encoding: "utf-8",
    mode: PRIVATE_FILE_MODE,
  });
  enforcePrivateFileMode(filePath);
}

function readPersistedAuditLabels(): Record<string, unknown> {
  try {
    const labels: unknown = JSON.parse(readFileSync(LABELS_FILE, "utf-8"));
    if (!labels || typeof labels !== "object" || Array.isArray(labels)) throw new AuditLogReadError();
    return labels as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new AuditLogReadError();
  }
}

function parsePersistedAuditLabel(value: unknown): PersistedAuditLabel | null {
  if (typeof value === "string") {
    return { label: value };
  }

  if (typeof value !== "object" || value === null) {
    return null;
  }

  const label = (value as { label?: unknown }).label;
  const fingerprint = (value as { fingerprint?: unknown }).fingerprint;
  if (typeof label !== "string") return null;
  if (fingerprint !== undefined && typeof fingerprint !== "string") return null;

  return { label, fingerprint };
}

function loadAuditLabelMap(): void {
  const persistedLabels = readPersistedAuditLabels();
  auditLabelByConnection.clear();
  const labelsByFingerprint = new Map<string, Set<string>>();
  for (const [connectionName, persistedValue] of Object.entries(persistedLabels)) {
    const persisted = parsePersistedAuditLabel(persistedValue);
    if (!persisted) continue;
    const label = normalizeAuditLabel(persisted.label);
    if (persisted.fingerprint) {
      const labels = labelsByFingerprint.get(persisted.fingerprint) ?? new Set<string>();
      labels.add(label);
      labelsByFingerprint.set(persisted.fingerprint, labels);
    }

    if (connectionName.startsWith(RETIRED_ALIAS_PREFIX)) continue;
    const expectedFingerprint = auditFingerprintByConnection.get(connectionName);
    if (expectedFingerprint && persisted.fingerprint !== expectedFingerprint) continue;
    auditLabelByConnection.set(connectionName, label);
  }
  // The same credentials can arrive as env, env-file or env-local. Reuse
  // their binding only if there is exactly one label across those aliases.
  for (const [name, fingerprint] of auditFingerprintByConnection) {
    if (auditLabelByConnection.has(name)) continue;
    const labels = labelsByFingerprint.get(fingerprint);
    if (labels?.size === 1) auditLabelByConnection.set(name, [...labels][0]!);
  }
}

function persistAuditLabelMap(changes: AuditLogLabelAssignment[], previous: Map<string, string>): void {
  ensureLogsDir();
  // Keep bindings of other processes, including fingerprints filtered out
  // from this process's view. The caller holds the shared audit lock.
  const persisted = new Map(Object.entries(readPersistedAuditLabels()));
  for (const { connectionName, label } of changes) {
    const fingerprint = auditFingerprintByConnection.get(connectionName);
    // Reusing "env" for B must not lose A's only binding. Keep a private
    // lookup key in the same JSON transaction for when A is selected again.
    const displaced = parsePersistedAuditLabel(persisted.get(connectionName));
    if (displaced?.fingerprint && displaced.fingerprint !== fingerprint) {
      const key = createHash("sha256").update(JSON.stringify(displaced)).digest("hex");
      persisted.set(RETIRED_ALIAS_PREFIX + key, displaced);
    }
    if (fingerprint) {
      for (const [alias, value] of persisted) {
        const binding = parsePersistedAuditLabel(value);
        if (binding?.fingerprint === fingerprint && normalizeAuditLabel(binding.label) === previous.get(connectionName)) {
          persisted.set(alias, { label, fingerprint });
        }
      }
    }
    persisted.set(connectionName, { label, fingerprint });
  }
  // Readers do not hold the writer lock. Publish the entire map at once.
  asUpkeep(() => writePrivateFile(LABELS_FILE, `${JSON.stringify(Object.fromEntries(persisted), null, 2)}\n`));
}

/** Initialize the audit log with a function that returns the current connection name. */
export function initAuditLog(
  getConnectionName: () => string,
  connectionFingerprints?: Record<string, string>,
): void {
  activeConnectionNameGetter = getConnectionName;
  auditFingerprintByConnection.clear();
  if (connectionFingerprints) {
    for (const [connectionName, fingerprint] of Object.entries(connectionFingerprints)) {
      if (typeof fingerprint !== "string" || !fingerprint) continue;
      auditFingerprintByConnection.set(connectionName, fingerprint);
    }
  }
  ensureLogsDir();
  auditLabelByConnection.clear();
  try {
    loadAuditLabelMap();
  } catch (error) {
    if (!(error instanceof AuditLogReadError)) throw error;
    process.stderr.write("[audit] Cannot read label bindings. Check .audit-labels.json before using audit history.\n");
  }
}

function getAuditLabel(connectionName: string): string {
  const mapped = auditLabelByConnection.get(connectionName);
  if (mapped) return mapped;
  const fingerprint = auditFingerprintByConnection.get(connectionName);
  if (!fingerprint) return connectionName;
  return pendingAuditLabel(fingerprint);
}

function pendingAuditLabel(fingerprint: string): string {
  // A raw alias such as "env" may have belonged to any company. Keep
  // unresolved writes stable across restarts without publishing key metadata.
  const token = createHash("sha256").update("audit:").update(fingerprint).digest("hex");
  return `pending-${token.slice(0, 24)}`;
}

/** False while the connection's entries go to its `pending-…` file because its company is not known. */
export function hasAuditLogLabel(connectionName: string): boolean {
  return auditLabelByConnection.has(connectionName);
}

export function getCurrentAuditLogLabel(connectionName: string): string {
  return getAuditLabel(connectionName);
}

function getLogFilePathForLabel(label: string): string {
  return join(LOGS_DIR, `${sanitizeAuditLogName(label)}.audit.md`);
}

function getLogFilePathForConnection(connectionName: string): string {
  return getLogFilePathForLabel(getAuditLabel(connectionName));
}

function getLogFilePath(): string {
  return getLogFilePathForConnection(activeConnectionNameGetter());
}

// A fragment begins a genuine entry only if it carries BOTH structural markers
// renderEntry always emits: the timestamped heading at the start AND the
// machine-generated audit-metadata comment (valid JSON with the t/a/e keys).
// Requiring both — not just a timestamp-shaped heading — means a HISTORICAL
// field value (attacker-influenced, written before field newlines were
// normalized) that merely embeds "\n---\n\n### <ts> — forged" cannot forge an
// entry boundary: it lacks the metadata comment, so it is treated as a
// continuation of the preceding entry.
function startsNewAuditEntry(fragment: string): boolean {
  if (!ENTRY_HEADING_START.test(fragment)) return false;
  const meta = fragment.match(META_RE);
  if (!meta) return false;
  try {
    const parsed = JSON.parse(meta[1]!) as Record<string, unknown>;
    return typeof parsed === "object" && parsed !== null
      && "t" in parsed && "a" in parsed && "e" in parsed;
  } catch {
    return false;
  }
}

function splitAuditSections(content: string): string[] {
  const fragments = content.split(ENTRY_SEPARATOR).filter(Boolean);
  // An entry body can itself contain the separator — notably in HISTORICAL logs
  // written before the renderer normalized newlines in every field (a supplier
  // name or warning could carry a literal "\n---\n\n"). A naive split would
  // shatter one logical entry into several fragments, inflating counts and
  // letting a newest-N cap hide earlier records. Re-group: a fragment that does
  // not begin a genuine entry (heading + metadata) is a continuation of the
  // previous logical entry, split off by an embedded separator — re-attach it
  // with the exact separator it was split on, so counting/limiting operates on
  // logical entries.
  const sections: string[] = [];
  for (const fragment of fragments) {
    if (sections.length > 0 && !startsNewAuditEntry(fragment)) {
      sections[sections.length - 1] += ENTRY_SEPARATOR + fragment;
    } else {
      sections.push(fragment);
    }
  }
  return sections;
}

function getSectionTimestampMs(section: string): number | undefined {
  const match = section.match(/^### (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/);
  if (!match) return undefined;
  return parseAuditTimestamp(match[1]!);
}

function renderMergedSections(sections: string[]): string {
  return sections.join(ENTRY_SEPARATOR) + (sections.length > 0 ? ENTRY_SEPARATOR : "");
}

// Precondition: the caller (setAuditLogLabels) holds the audit lock for the
// whole relabel. This REREADS both files (so an append captured before the
// relabel's lock is preserved) and replaces the target atomically via
// temp-file + rename.
function mergeAuditLogFiles(sourcePath: string, targetPath: string): void {
  // Test seam: model a concurrent append arriving on the source mid-merge.
  auditMergeTestHook?.(sourcePath, targetPath);

  const sourceContent = existsSync(sourcePath) ? readFileSync(sourcePath, "utf-8") : "";
  if (!sourceContent.trim()) {
    if (existsSync(sourcePath)) unlinkSync(sourcePath);
    return;
  }

  const targetContent = existsSync(targetPath) ? readFileSync(targetPath, "utf-8") : "";
  const mergedSections = [...splitAuditSections(targetContent), ...splitAuditSections(sourceContent)]
    .map((section, index) => ({
      section,
      index,
      timestampMs: getSectionTimestampMs(section),
    }))
    .sort((left, right) => {
      if (left.timestampMs === undefined && right.timestampMs === undefined) {
        return left.index - right.index;
      }
      if (left.timestampMs === undefined) return 1;
      if (right.timestampMs === undefined) return -1;
      if (left.timestampMs !== right.timestampMs) {
        return left.timestampMs - right.timestampMs;
      }
      return left.index - right.index;
    })
    .map((entry) => entry.section);

  // Atomically replace the target through an unpredictable O_EXCL temp file,
  // so a reader never sees a half-written merge.
  writePrivateFile(targetPath, renderMergedSections(mergedSections));
  enforcePrivateFileMode(targetPath);
  unlinkSync(sourcePath);
}

function migrateAuditLogFile(previousLabel: string, nextLabel: string): void {
  const previousPath = getLogFilePathForLabel(previousLabel);
  const nextPath = getLogFilePathForLabel(nextLabel);
  if (previousPath === nextPath || !existsSync(previousPath)) return;

  if (!existsSync(nextPath)) {
    renameSync(previousPath, nextPath);
    enforcePrivateFileMode(nextPath);
    return;
  }

  mergeAuditLogFiles(previousPath, nextPath);
}

function setAuditLogLabelInternal(connectionName: string, label: string): void {
  const normalizedLabel = normalizeAuditLabel(label);
  const previousLabel = getAuditLabel(connectionName);
  if (previousLabel === normalizedLabel) return;

  migrateAuditLogFile(previousLabel, normalizedLabel);
  auditLabelByConnection.set(connectionName, normalizedLabel);
}

export function setAuditLogLabel(connectionName: string, label: string): void {
  setAuditLogLabels([{ connectionName, label }]);
}

export function setAuditLogLabels(assignments: AuditLogLabelAssignment[]): void {
  withAuditLogLock(() => {
    loadAuditLabelMap();
    relabelUnderLock(assignments);
  });
}

function relabelUnderLock(assignments: AuditLogLabelAssignment[]): void {
  const reserved = new Set(Object.values(readPersistedAuditLabels()).flatMap(value => {
    const binding = parsePersistedAuditLabel(value);
    return binding ? [sanitizeAuditLogName(binding.label).toLowerCase()] : [];
  }));
  const changedAssignments = assignments
    .map((assignment) => ({
      connectionName: assignment.connectionName,
      label: normalizeAuditLabel(assignment.label),
    }))
    .filter((assignment) => getAuditLabel(assignment.connectionName) !== assignment.label)
    // A company name alone cannot establish ownership of an existing
    // destination. Keep the current binding until that history is reviewed.
    .filter(({ connectionName, label }) => !auditFingerprintByConnection.has(connectionName)
      || (!reserved.has(sanitizeAuditLogName(label).toLowerCase()) && !existsSync(getLogFilePathForLabel(label))));

  if (changedAssignments.length === 0) return;

  const originalLabels = new Map(auditLabelByConnection);
  const tempPrefix = `__audit_tmp__${Date.now().toString(36)}`;
  const tempAssignments = changedAssignments.map((assignment, index) => ({
    ...assignment,
    tempLabel: `${tempPrefix}_${index}`,
  }));
  // The label map is replaced atomically as the final step. If that fails
  // the old map is still intact and only migrated files need rollback.
  const touchedPaths = new Set<string>();

  for (const assignment of tempAssignments) {
    touchedPaths.add(getLogFilePathForLabel(getAuditLabel(assignment.connectionName)));
    touchedPaths.add(getLogFilePathForLabel(assignment.tempLabel));
    touchedPaths.add(getLogFilePathForLabel(assignment.label));
  }

  // Perform the ENTIRE relabel — snapshot, both migration phases, and the label
  // persist — under one audit lock. logAudit's append takes the same lock and
  // re-reads the persisted labels inside it, so a concurrent append can never
  // land on (or recreate) a file mid-migration: it is either fully applied
  // before the relabel or serialized after it, resolving to the final label.
  const originalFiles = new Map<string, string | null>();
  for (const path of touchedPaths) {
    originalFiles.set(path, existsSync(path) ? readFileSync(path, "utf-8") : null);
  }

  try {
    for (const assignment of tempAssignments) {
      setAuditLogLabelInternal(assignment.connectionName, assignment.tempLabel);
    }

    for (const assignment of tempAssignments) {
      setAuditLogLabelInternal(assignment.connectionName, assignment.label);
    }

    persistAuditLabelMap(changedAssignments, originalLabels);
  } catch (error) {
    auditLabelByConnection.clear();
    for (const [connectionName, label] of originalLabels.entries()) {
      auditLabelByConnection.set(connectionName, label);
    }

    for (const [path, content] of originalFiles.entries()) {
      try {
        if (content === null) {
          if (existsSync(path)) unlinkSync(path);
        } else {
          writePrivateTextFile(path, content);
        }
      } catch {
        // best-effort rollback
      }
    }

    throw error;
  }
}

// ---------------------------------------------------------------------------
// Bilingual labels (Estonian / English)
// ---------------------------------------------------------------------------

type Lang = "et" | "en";

function getLang(): Lang {
  const v = process.env.EARVELDAJA_AUDIT_LANG?.toLowerCase();
  return v === "en" ? "en" : "et";
}

const ACTION_LABELS: Record<Lang, Record<AuditAction, string>> = {
  et: { EXPORTED: "Eksporditud", RECOVERY_ADOPTED: "Taastamisel seostatud", RECOVERY_RELEASED: "Taastamise ootel olek lõpetatud", CREATED: "Loodud", UPDATED: "Muudetud", DELETED: "Kustutatud", DOCUMENT_DELETED: "Alusdokument kustutatud", DEACTIVATED: "Deaktiveeritud", REACTIVATED: "Taasaktiveeritud", CONFIRMED: "Kinnitatud", INVALIDATED: "Tühistatud", UPLOADED: "Üles laetud", IMPORTED: "Imporditud", SENT: "Saadetud", DELETE_FAILED: "Kustutamine ebaõnnestus", PREPARE_FAILED: "Ettevalmistamine ebaõnnestus", CONFIRM_FAILED: "Kinnitamine ebaõnnestus", LEDGER_CHECK_FAILED: "Kande kontroll ebaõnnestus", RELEASED: "Vabastatud", ACKNOWLEDGED: "Heaks kiidetud", CONNECTION_SWITCH_INTERRUPTED: "Ühenduse vahetus katkestatud", STOPPED: "Katkestatud", MUTATION_INDETERMINATE: "Mutatsiooni tulemus määramatu", LOG_CLEARED: "Logi tühjendatud" },
  en: { EXPORTED: "Exported", RECOVERY_ADOPTED: "Recovery adopted", RECOVERY_RELEASED: "Recovery released", CREATED: "Created", UPDATED: "Updated", DELETED: "Deleted", DOCUMENT_DELETED: "Source document deleted", DEACTIVATED: "Deactivated", REACTIVATED: "Reactivated", CONFIRMED: "Confirmed", INVALIDATED: "Invalidated", UPLOADED: "Uploaded", IMPORTED: "Imported", SENT: "Sent", DELETE_FAILED: "Delete failed", PREPARE_FAILED: "Preparation failed", CONFIRM_FAILED: "Confirmation failed", LEDGER_CHECK_FAILED: "Ledger check failed", RELEASED: "Released", ACKNOWLEDGED: "Acknowledged", CONNECTION_SWITCH_INTERRUPTED: "Connection switch interrupted", STOPPED: "Stopped", MUTATION_INDETERMINATE: "Mutation outcome indeterminate", LOG_CLEARED: "Log cleared" },
};

const ENTITY_LABELS: Record<Lang, Record<AuditEntityType, string>> = {
  et: { company_data: "Ettevõtte andmed", client: "Klient", product: "Toode", journal: "Kanne", transaction: "Pangatehing", sale_invoice: "Müügiarve", purchase_invoice: "Ostuarve", invoice_series: "Arvete seeria", bank_account: "Pangakonto", invoice_info: "Arve seadistus", tool_execution: "Tööriista käivitus", camt_journal_review: "CAMT kande ülevaatus", company_vat_status: "Ettevõtte käibemaksustaatus" },
  en: { company_data: "Company data", client: "Client", product: "Product", journal: "Journal", transaction: "Transaction", sale_invoice: "Sale invoice", purchase_invoice: "Purchase invoice", invoice_series: "Invoice series", bank_account: "Bank account", invoice_info: "Invoice settings", tool_execution: "Tool execution", camt_journal_review: "CAMT journal review", company_vat_status: "Company VAT status" },
};

const FIELD_LABELS: Record<Lang, Record<string, string>> = {
  et: {
    field: "Väli", value: "Väärtus", summary: "Kokkuvõte",
    tool: "Tööriist", supplier: "Hankija", client: "Klient", name: "Nimi",
    invoice_no: "Arve nr", date: "Kuupäev", due_date: "Tähtaeg", amount: "Summa",
    total: "Kokku", net: "neto", vat: "KM", gross: "bruto",
    postings: "Kanded", account: "Konto", direction: "Suund", description: "Kirjeldus",
    items: "Read", distribution: "Jaotus", count: "Arv", fields_changed: "Muudetud väljad",
    file: "Fail", warnings: "Hoiatused", reason: "Põhjus", title: "Pealkiri",
    document_number: "Dokumendi nr", code: "Kood", type: "Tüüp", currency: "Valuuta",
    counterparty: "Vastaspool", bank_reference: "Panga viide", invoice_id: "Arve ID",
    transaction_id: "Pangatehingu ID", source_id: "Allika ID", source_number: "Allika nr",
    wise_id: "Wise ID", currency_rate: "Valuutakurss", old_gross: "Vana bruto",
    new_gross: "Uus bruto", base_gross_price: "Alusbruto", target_dimension_id: "Sihtdimensioon",
    accounts_dimensions_id: "Kontodimensioon", related_sub_id: "Alamdimensioon",
  },
  en: {
    field: "Field", value: "Value", summary: "Summary",
    tool: "Tool", supplier: "Supplier", client: "Client", name: "Name",
    invoice_no: "Invoice no", date: "Date", due_date: "Due date", amount: "Amount",
    total: "Total", net: "net", vat: "VAT", gross: "gross",
    postings: "Postings", account: "Account", direction: "Type", description: "Description",
    items: "Lines", distribution: "Distribution", count: "Count", fields_changed: "Fields changed",
    file: "File", warnings: "Warnings", reason: "Reason", title: "Title",
    document_number: "Document no", code: "Code", type: "Type", currency: "Currency",
    counterparty: "Counterparty", bank_reference: "Bank reference", invoice_id: "Invoice ID",
    transaction_id: "Transaction ID", source_id: "Source ID", source_number: "Source no",
    wise_id: "Wise ID", currency_rate: "Currency rate", old_gross: "Old gross",
    new_gross: "New gross", base_gross_price: "Base gross", target_dimension_id: "Target dimension",
    accounts_dimensions_id: "Account dimension", related_sub_id: "Sub-dimension",
  },
};

function l(key: string): string {
  return FIELD_LABELS[getLang()][key] ?? humanizeFieldKey(key);
}

function actionLabel(action: AuditAction): string {
  return ACTION_LABELS[getLang()][action];
}

function entityLabel(entityType: AuditEntityType): string {
  return ENTITY_LABELS[getLang()][entityType];
}

function formatTimestamp(iso: string): string {
  // "2026-03-24T10:15:32.123Z" → "2026-03-24 10:15:32"
  return iso.replace("T", " ").replace(/\.\d+Z$|Z$/, "");
}

// ---------------------------------------------------------------------------
// Markdown rendering
// ---------------------------------------------------------------------------

function escapeMarkdown(s: string): string {
  // Collapse every line break (CRLF, lone CR, lone LF) to a space BEFORE
  // escaping. Rendered field values live in single-line Markdown table cells,
  // so a stray newline would break the table — and, critically, an
  // (OCR/import-derived) value such as a supplier name or warning could emit
  // the `\n---\n\n` entry separator, forging a section boundary. The read path
  // splits on that separator and caps to the newest N entries, so a forged
  // boundary would inflate the fragment count and could hide earlier audit
  // records. Normalizing here (the single choke point for every escaped field)
  // guarantees `\n---\n\n` can never appear inside a rendered entry body.
  return s.replace(/\r\n?|\n/g, " ").replace(/[|*_`[\]\\]/g, "\\$&");
}

function humanizeFieldKey(key: string): string {
  return key
    .replace(/_/g, " ")
    .replace(/\b\w/g, c => c.toUpperCase())
    .replace(/\bId\b/g, "ID")
    .replace(/\bVat\b/g, "VAT")
    .replace(/\bEur\b/g, "EUR");
}

function sentenceCaseLabel(label: string): string {
  return label.charAt(0).toLocaleLowerCase(getLang() === "et" ? "et-EE" : "en-US") + label.slice(1);
}

function renderActionSentence(entry: AuditEntry): string {
  const idSuffix = entry.entity_id ? ` #${entry.entity_id}` : "";
  return `${entityLabel(entry.entity_type)}${idSuffix} ${sentenceCaseLabel(actionLabel(entry.action))}.`;
}

function isMoneyLikeField(key: string): boolean {
  return /(^amount$|amount|price|gross|net|vat|diff|paid|booked|fee|tax|dividend)/i.test(key);
}

function formatDetailValue(key: string, value: unknown, opts?: { code?: boolean }): string {
  if (opts?.code) {
    // Normalize line breaks here too: the code path skips escapeMarkdown, and a
    // newline in a backtick span would still break the single-line table cell.
    return `\`${String(value).replace(/\r\n?|\n/g, " ").replace(/`/g, "\\`")}\``;
  }
  if (typeof value === "number") {
    return isMoneyLikeField(key) ? value.toFixed(2) : String(value);
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  // Normalize every line break — CRLF, a lone CR, and a lone LF — to a space.
  // A bare `\r` is still a Markdown line break, so missing it would let an
  // (OCR-derived / attacker-influenced) value break the table or inject a
  // forged heading/row after the value is escaped.
  return escapeMarkdown(String(value).replace(/\r\n?|\n/g, " "));
}

function renderFieldTable(rows: Array<{ label: string; value: string }>): string {
  if (rows.length === 0) return "";
  return `| ${l("field")} | ${l("value")} |\n|------|---------|\n` +
    rows.map(row => `| ${row.label} | ${row.value} |`).join("\n");
}

function renderPostingsTable(postings: unknown): string {
  if (!Array.isArray(postings) || postings.length === 0) return "";
  const hasDimension = postings.some((p: Record<string, unknown>) => p.accounts_dimensions_id !== undefined);
  const hasBaseAmount = postings.some((p: Record<string, unknown>) => p.base_amount !== undefined);
  const headers = [l("account"), l("direction"), l("amount")];
  if (hasDimension) headers.push(l("accounts_dimensions_id"));
  if (hasBaseAmount) headers.push("Base");

  const rows = postings.map((p: Record<string, unknown>) => {
    const account = String(p.account_name ?? p.accounts_id ?? "");
    const type = p.type === "D" ? "D" : p.type === "C" ? "K" : escapeMarkdown(String(p.type));
    const amount = typeof p.amount === "number" ? p.amount.toFixed(2) : escapeMarkdown(String(p.amount ?? ""));
    const cells = [escapeMarkdown(account), type, amount];
    if (hasDimension) cells.push(p.accounts_dimensions_id === undefined ? "" : escapeMarkdown(String(p.accounts_dimensions_id)));
    if (hasBaseAmount) cells.push(typeof p.base_amount === "number" ? p.base_amount.toFixed(2) : escapeMarkdown(String(p.base_amount ?? "")));
    return `| ${cells.join(" | ")} |`;
  });
  return `**${l("postings")}**\n\n| ${headers.join(" | ")} |\n|${headers.map(() => "-------").join("|")}|\n` + rows.join("\n");
}

function renderDetails(entry: Omit<AuditEntry, "timestamp"> & { timestamp: string }): string {
  const d = entry.details;
  const sections: string[] = [renderActionSentence(entry)];
  const rows: Array<{ label: string; value: string }> = [];
  const rendered = new Set<string>();

  const addRow = (key: string, value: unknown, opts?: { labelKey?: string; code?: boolean; renderedKeys?: string[] }) => {
    if (value === undefined || value === null) return;
    rows.push({
      label: l(opts?.labelKey ?? key),
      value: formatDetailValue(key, value, opts),
    });
    rendered.add(key);
    for (const renderedKey of opts?.renderedKeys ?? []) {
      rendered.add(renderedKey);
    }
  };

  addRow("tool", entry.tool, { code: true });

  // Only render known transaction fields, never arbitrary nested metadata.
  // Put the accounting keys before long free text in size-limited entries.
  if (entry.entity_type === "transaction" && (entry.action === "DELETED" || entry.action === "MUTATION_INDETERMINATE") &&
      d.snapshot && typeof d.snapshot === "object") {
    const snapshot = d.snapshot as Record<string, unknown>;
    for (const key of ["date", "status", "accounts_id", "accounts_dimensions_id", "type", "amount", "cl_currencies_id",
      "base_amount", "currency_rate", "clients_id", "bank_accounts_id", "bank_ref_number", "ref_number",
      "bank_account_no", "bank_account_name", "description"]) {
      const value = snapshot[key];
      if (typeof value === "number" || typeof value === "string") addRow(key, value);
    }
    rendered.add("snapshot");
  }

  // entry.summary is a top-level AuditEntry field (not part of entry.details),
  // so nothing else in renderDetails emits it — render it exactly once here.
  // Skip empty/whitespace summaries to avoid a blank row. formatDetailValue
  // escapes markdown and normalizes newlines, and addRow marks "summary"
  // rendered so a stray details.summary can never double-render it below.
  if (typeof entry.summary === "string" && entry.summary.trim().length > 0) {
    addRow("summary", entry.summary);
  }

  // Supplier / client info
  if (d.client_name || d.supplier_name) {
    const name = escapeMarkdown(String(d.client_name ?? d.supplier_name ?? ""));
    const reg = d.reg_code ? ` (reg: ${escapeMarkdown(String(d.reg_code))})` : "";
    rows.push({
      label: entry.entity_type === "purchase_invoice" ? l("supplier") : l("client"),
      value: `${name}${reg}`,
    });
    rendered.add("client_name");
    rendered.add("supplier_name");
    rendered.add("reg_code");
  }
  if (d.name && (entry.entity_type === "client" || entry.entity_type === "product")) {
    addRow("name", d.name);
  }

  // Invoice number
  if (d.invoice_number) {
    addRow("invoice_number", d.invoice_number, { labelKey: "invoice_no" });
  }

  // Dates
  if (d.date || d.effective_date || d.invoice_date) {
    addRow("date", d.date ?? d.effective_date ?? d.invoice_date, {
      renderedKeys: ["effective_date", "invoice_date"],
    });
  }
  if (d.due_date) {
    addRow("due_date", d.due_date);
  }

  // Amounts
  if (d.amount !== undefined) {
    addRow("amount", d.amount);
  }

  // Totals line
  const totalParts: string[] = [];
  if (d.total_net !== undefined) totalParts.push(`${l("net")} ${(d.total_net as number).toFixed(2)}`);
  if (d.total_vat !== undefined) totalParts.push(`${l("vat")} ${(d.total_vat as number).toFixed(2)}`);
  if (d.total_gross !== undefined) totalParts.push(`${l("gross")} ${(d.total_gross as number).toFixed(2)}`);
  if (totalParts.length > 0) {
    rows.push({ label: l("total"), value: totalParts.map(escapeMarkdown).join(" \\| ") });
    rendered.add("total_net");
    rendered.add("total_vat");
    rendered.add("total_gross");
  }

  // Description
  if (d.description && !d.client_name && !d.supplier_name) {
    addRow("description", d.description);
  }

  // Items
  if (Array.isArray(d.items) && d.items.length > 0) {
    addRow("items", d.items.length);
  }

  // Distribution
  if (Array.isArray(d.distributions) && d.distributions.length > 0) {
    const distParts = (d.distributions as Array<Record<string, unknown>>).map(
      dist => `${dist.related_table}/${dist.related_id}` +
        `${dist.related_sub_id ? `/${dist.related_sub_id}` : ""}: ${dist.amount}`,
    );
    rows.push({ label: l("distribution"), value: escapeMarkdown(distParts.join(", ")) });
    rendered.add("distributions");
  }

  // Count (for batch operations)
  if (d.count !== undefined) {
    addRow("count", d.count);
  }

  // Fields changed (for updates)
  if (Array.isArray(d.fields_changed) && d.fields_changed.length > 0) {
    rows.push({
      label: l("fields_changed"),
      value: (d.fields_changed as unknown[]).map(field => escapeMarkdown(l(String(field)))).join(", "),
    });
    rendered.add("fields_changed");
  }

  // File
  if (d.file_name) {
    addRow("file_name", d.file_name, { labelKey: "file" });
  }

  // Warnings
  if (Array.isArray(d.warnings) && d.warnings.length > 0) {
    rows.push({
      label: l("warnings"),
      value: (d.warnings as string[]).map(warning => escapeMarkdown(warning)).join("; "),
    });
    rendered.add("warnings");
  }

  // Extra key-value pairs not already covered
  if (d.postings) {
    rendered.add("postings");
  }
  for (const [key, value] of Object.entries(d)) {
    if (rendered.has(key)) continue;
    if (value === undefined || value === null) continue;
    // A non-empty list of plain values (field names, ids) is one comma-joined cell.
    if (Array.isArray(value) && value.length > 0 && value.every((entry) => ["string", "number", "boolean"].includes(typeof entry))) {
      addRow(key, value.join(", "));
      continue;
    }
    if (typeof value === "object") continue; // skip complex nested objects
    addRow(key, value);
  }

  const table = renderFieldTable(rows);
  if (table) sections.push(table);

  if (d.postings) {
    const postingsTable = renderPostingsTable(d.postings as unknown);
    if (postingsTable) sections.push(postingsTable);
  }

  return sections.join("\n\n");
}

function renderEntry(entry: AuditEntry): string {
  const ts = formatTimestamp(entry.timestamp);
  const label = `${entityLabel(entry.entity_type)} ${actionLabel(entry.action).toLowerCase()}`;
  const idSuffix = entry.entity_id ? ` #${entry.entity_id}` : "";
  const heading = `### ${ts} — ${label}${idSuffix}`;

  // Machine-parseable metadata as HTML comment
  const meta = `<!-- audit:${JSON.stringify({
    t: entry.tool, a: entry.action, e: entry.entity_type, id: entry.entity_id,
  })} -->`;

  const body = renderDetails(entry);

  return `${heading}\n\n${meta}\n${body}`;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Append a single audit entry to a connection's Markdown log file.
 *
 * Default target is the currently-active connection. Pass `connectionName`
 * to direct the entry to a specific connection's log — needed when a tool
 * fails mid-switch and the audit record belongs on the ORIGINAL (interrupted)
 * connection, not the new active one.
 *
 * Concurrency guarantees:
 * - Within a single Node process: writes are serialized by the event loop
 *   (handlers can't interleave across `appendFileSync` calls).
 * - Across processes on Linux/macOS: `O_APPEND` guarantees atomicity only
 *   up to `PIPE_BUF` bytes (4096 on Linux). Entries larger than that may
 *   interleave if two MCP server processes write to the same connection
 *   log file simultaneously. We warn when an entry exceeds this bound so
 *   operators can spot corrupted records.
 */
const LINUX_PIPE_BUF_BYTES = 4096;

/** Longest prefix of `s` whose UTF-8 encoding fits in `maxBytes`, cut on a char boundary. */
function truncateToBytes(s: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(s, "utf-8") <= maxBytes) return s;
  let lo = 0;
  let hi = s.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(s.slice(0, mid), "utf-8") <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return s.slice(0, lo);
}

export function logAudit(
  entry: Omit<AuditEntry, "timestamp">,
  opts?: { connectionName?: string; lockTimeoutMs?: number },
): boolean {
  const full: AuditEntry = { ...entry, timestamp: new Date().toISOString() };
  try {
    if (!existsSync(LOGS_DIR)) {
      mkdirSync(LOGS_DIR, { recursive: true, mode: 0o700 });
    }
    let md = renderEntry(full) + ENTRY_SEPARATOR;
    if (Buffer.byteLength(md, "utf-8") > LINUX_PIPE_BUF_BYTES) {
      // Truncate so the append stays a single atomic O_APPEND write (<= PIPE_BUF)
      // and cannot interleave with a concurrent cross-process writer, which would
      // corrupt BOTH records. Data is trimmed but the entry stays intact and
      // parseable — better than a warned-but-unbounded write that can shred the log.
      const notice = "\n_[audit entry truncated to preserve cross-process write atomicity]_";
      const budget = LINUX_PIPE_BUF_BYTES - Buffer.byteLength(notice + ENTRY_SEPARATOR, "utf-8");
      md = truncateToBytes(renderEntry(full), budget) + notice + ENTRY_SEPARATOR;
      process.stderr.write(
        `[audit] entry exceeded PIPE_BUF (${LINUX_PIPE_BUF_BYTES}B) and was truncated to stay atomic ` +
        `for tool="${entry.tool}" action="${entry.action}"\n`,
      );
    }
    // Resolve the destination AND append under the shared audit lock, re-reading
    // the persisted labels inside it. This serializes the append against a
    // relabel (which holds the same lock for its whole transaction) and makes the
    // append target the CURRENT label — so it can never land on, or recreate, a
    // file the relabel just migrated away.
    const lockStartedAt = Date.now();
    withAuditLogLock(() => {
      const waitedMs = Date.now() - lockStartedAt;
      if (waitedMs >= AUDIT_LOCK_SLOW_WAIT_MS) {
        process.stderr.write(
          `[audit] waited ${waitedMs}ms for the audit-log lock ${describeAuditEntry(entry)}\n`,
        );
      }
      try {
        loadAuditLabelMap();
      } catch (error) {
        if (!(error instanceof AuditLogReadError)) throw error;
        // Only appends may fall back. Keep the last known binding, or a
        // fingerprint-specific pending file if startup could not load it.
        process.stderr.write("[audit] Label bindings unreadable. Appending with the last known or pending label.\n");
      }
      const filePath = opts?.connectionName
        ? getLogFilePathForConnection(opts.connectionName)
        : getLogFilePath();
      appendPrivateTextFile(filePath, md);
    }, opts?.lockTimeoutMs);
    return true;
  } catch (error) {
    // Audit logging must not crash the server, but a lost audit record must
    // never be silent: report it on stderr (captured by the stderr tee / MCP
    // host log) with the operation's identity, and return false so a caller
    // can surface it. A lock timeout (default 30s) lands here too.
    process.stderr.write(
      `[audit] FAILED to write audit entry ${describeAuditEntry(entry)}: ` +
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    return false;
  }
}

/** Waits at/above this are reported on stderr even when the append succeeds. */
const AUDIT_LOCK_SLOW_WAIT_MS = 5_000;

function describeAuditEntry(entry: Omit<AuditEntry, "timestamp">): string {
  const id = entry.entity_id !== undefined ? ` id=${entry.entity_id}` : "";
  return `tool="${entry.tool}" action="${entry.action}" entity="${entry.entity_type}"${id}`;
}

/** Preserve historical metadata and callers of the string-based log reader.
 * The MCP schema and new audit entries only use the canonical names. */
const LEGACY_ACTIONS = new Map<string, AuditAction>([
  ["CONFIRM", "CONFIRMED"], ["INVALIDATE", "INVALIDATED"], ["DELETE", "DELETED"],
]);
function comparableAction(action: string | undefined) {
  return action && (LEGACY_ACTIONS.get(action) ?? action);
}

export interface AuditLogFilter {
  entity_type?: string;
  action?: string;
  date_from?: string;
  date_to?: string;
  limit?: number;
}

function parseAuditTimestamp(value: string): number | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;

  if (AUDIT_TS_RE.test(trimmed)) {
    const parsed = Date.parse(trimmed.replace(" ", "T") + "Z");
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  if (ISO_TS_NO_TZ_RE.test(trimmed)) {
    const parsed = Date.parse(trimmed + "Z");
    return Number.isFinite(parsed) ? parsed : undefined;
  }

  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseFilterBoundary(value: string, kind: "from" | "to"): number {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`Invalid ${kind === "from" ? "date_from" : "date_to"} filter: empty value`);
  }

  if (DATE_ONLY_RE.test(trimmed)) {
    if (!isStrictDate(trimmed)) {
      throw new Error(
        `Invalid ${kind === "from" ? "date_from" : "date_to"} filter: "${value}". ` +
        "Expected YYYY-MM-DD or ISO 8601."
      );
    }
    const suffix = kind === "from" ? "T00:00:00.000Z" : "T23:59:59.999Z";
    const parsed = Date.parse(trimmed + suffix);
    if (Number.isFinite(parsed)) return parsed;
  }

  const parsed = parseAuditTimestamp(trimmed);
  if (parsed !== undefined) return parsed;

  throw new Error(
    `Invalid ${kind === "from" ? "date_from" : "date_to"} filter: "${value}". ` +
    "Expected YYYY-MM-DD or ISO 8601."
  );
}

function parseLimitFilter(value: number | undefined): number {
  if (value === undefined) return 100;
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid limit filter: "${value}". Expected a positive integer.`);
  }
  return value;
}

export class AuditLogReadError extends Error {
  constructor() {
    super("Could not read the audit log. Check file access before relying on the history.");
  }
}

interface AuditLogPage { content: string; matched: number; pendingLabel?: string }

function getAuditLogFromFile(filePath: string, filter?: AuditLogFilter): AuditLogPage {
  const dateFromMs = filter?.date_from ? parseFilterBoundary(filter.date_from, "from") : undefined;
  const dateToMs = filter?.date_to ? parseFilterBoundary(filter.date_to, "to") : undefined;
  const limit = parseLimitFilter(filter?.limit);

  let content: string;
  try {
    content = readFileSync(filePath, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { content: "", matched: 0 };
    throw new AuditLogReadError();
  }

  // No raw-content fast path: an unfiltered read must still honour the default
  // limit (parseLimitFilter(undefined) === 100), so every read splits, filters,
  // and caps to the newest `limit` entries — otherwise an unbounded log floods
  // the caller. splitAuditSections re-groups separator fragments into logical
  // entries, so the cap can't be defeated by an embedded separator (incl. in
  // pre-existing logs written before field newlines were normalized).
  const sections = splitAuditSections(content);
  let filtered = sections;

  if (filter?.date_from || filter?.date_to) {
    filtered = filtered.filter(section => {
      const match = section.match(/^### (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/);
      if (!match) return true;
      const tsMs = parseAuditTimestamp(match[1]!);
      if (tsMs === undefined) return true;
      if (dateFromMs !== undefined && tsMs < dateFromMs) return false;
      if (dateToMs !== undefined && tsMs > dateToMs) return false;
      return true;
    });
  }

  if (filter?.entity_type || filter?.action) {
    filtered = filtered.filter(section => {
      const metaMatch = section.match(META_RE);
      if (!metaMatch) return true;
      try {
        const meta = JSON.parse(metaMatch[1]!) as { a?: string; e?: string };
        if (filter.entity_type && meta.e !== filter.entity_type) return false;
        if (filter.action && comparableAction(meta.a) !== comparableAction(filter.action)) return false;
        return true;
      } catch {
        return true;
      }
    });
  }

  const matched = filtered.length;
  if (matched > limit) {
    filtered = filtered.slice(-limit);
  }

  return { content: renderMergedSections(filtered), matched };
}

/**
 * The newest whole entries of a rendered log (oldest first, as in the file)
 * that fit in `maxChars`. The newest entry is always returned, even when it is
 * longer than that on its own: the caller caps it.
 */
export function newestAuditEntries(content: string, maxChars: number): { text: string; shown: number; omitted: number } {
  const sections = splitAuditSections(content);
  let first = Math.max(0, sections.length - 1);
  let length = (sections[first]?.length ?? 0) + ENTRY_SEPARATOR.length;
  while (first > 0) {
    length += sections[first - 1]!.length + ENTRY_SEPARATOR.length;
    if (length > maxChars) break;
    first -= 1;
  }
  return { text: renderMergedSections(sections.slice(first)), shown: sections.length - first, omitted: first };
}

/** Read the current connection's audit log. Returns raw Markdown content. */
export function getAuditLog(filter?: AuditLogFilter): string {
  return getSessionAuditPage(undefined, filter).content;
}

/**
 * Clear the current connection's audit log file, leaving a TOMBSTONE entry
 * (when, which connection/process, how many entries were removed) instead of an
 * empty file — so a cleared log is never indistinguishable from "nothing ever
 * happened". The read-count-replace runs under the shared audit lock so a
 * concurrent append cannot be lost between the count and the rewrite.
 */
export function clearAuditLog(): { cleared: boolean; entries_removed: number } {
  try {
    ensureLogsDir();
    return withAuditLogLock(() => {
      loadAuditLabelMap();
      const filePath = getLogFilePath();
      const previous = existsSync(filePath) ? readFileSync(filePath, "utf-8") : "";
      const entriesRemoved = splitAuditSections(previous).length;
      const tombstone: AuditEntry = {
        timestamp: new Date().toISOString(),
        tool: "clear_session_log",
        action: "LOG_CLEARED",
        entity_type: "tool_execution",
        summary: `Audit log cleared: ${entriesRemoved} entr${entriesRemoved === 1 ? "y" : "ies"} removed`,
        details: {
          entries_removed: entriesRemoved,
          connection: activeConnectionNameGetter(),
          process_id: process.pid,
        },
      };
      // Write the tombstone to a private O_EXCL temp file and rename it over the
      // log: a failed write leaves the original log intact instead of a
      // truncated one while reporting `cleared: false`.
      writePrivateFile(filePath, renderEntry(tombstone) + ENTRY_SEPARATOR);
      return { cleared: true, entries_removed: entriesRemoved };
    });
  } catch (error) {
    process.stderr.write(
      `[audit] FAILED to clear the audit log: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return { cleared: false, entries_removed: 0 };
  }
}

/** List available audit log files with metadata. */
export function listAuditLogs(): Array<{ connection: string; file: string; entries: number; last_entry?: string }> {
  try {
    const files = readdirSync(LOGS_DIR).filter(f => f.endsWith(".audit.md")).sort();
    return files.map(file => {
      const filePath = join(LOGS_DIR, file);
      const connection = file.replace(/\.audit\.md$/, "");
      let entries = 0;
      let last_entry: string | undefined;
      try {
        const content = readFileSync(filePath, "utf-8");
        const sections = splitAuditSections(content);
        entries = sections.length;
        if (sections.length > 0) {
          const match = sections[sections.length - 1]!.match(/^### (\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2})/);
          if (match) last_entry = match[1];
        }
      } catch { throw new AuditLogReadError(); }
      return { connection, file, entries, last_entry };
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new AuditLogReadError();
  }
}

/** Read a specific connection's audit log (not just the active one). */
export function getAuditLogByConnection(connectionName: string, filter?: AuditLogFilter): string {
  return getConnectionAuditPage(connectionName, filter).content;
}

function getConnectionAuditPage(connectionName: string, filter?: AuditLogFilter): AuditLogPage {
  loadAuditLabelMap();
  const mappedPath = getLogFilePathForConnection(connectionName);
  if (auditFingerprintByConnection.has(connectionName) || existsSync(mappedPath)) {
    return withPendingNotice(getAuditLogFromFile(mappedPath, filter), connectionName);
  }

  return getAuditLogFromFile(getLogFilePathForLabel(normalizeAuditLabel(connectionName)), filter);
}

// A restart with unreadable bindings can leave a separate file even when
// the original binding is restored. Never merge or count it on a read.
function withPendingNotice(page: AuditLogPage, connectionName: string): AuditLogPage {
  const fingerprint = auditFingerprintByConnection.get(connectionName);
  if (!fingerprint || !auditLabelByConnection.has(connectionName)) return page;
  const pendingLabel = pendingAuditLabel(fingerprint);
  const pendingPath = getLogFilePathForLabel(pendingLabel);
  if (pendingPath !== getLogFilePathForConnection(connectionName) && existsSync(pendingPath)) page.pendingLabel = pendingLabel;
  return page;
}

/** Read an audit log by its human-readable label / file stem. */
export function getAuditLogByLabel(label: string, filter?: AuditLogFilter): string {
  return getAuditLogFromFile(getLogFilePathForLabel(label), filter).content;
}

/** Preserve label-first selection, but count matching entries before applying either cap. */
export function getSessionAuditPage(selector?: string, filter?: AuditLogFilter): AuditLogPage {
  if (!selector) {
    loadAuditLabelMap();
    const name = activeConnectionNameGetter();
    return withPendingNotice(getAuditLogFromFile(getLogFilePathForConnection(name), filter), name);
  }
  if (selector.startsWith("connection:")) return getConnectionAuditPage(selector.slice("connection:".length), filter);
  const labelPath = getLogFilePathForLabel(selector);
  const labelled = getAuditLogFromFile(labelPath, filter);
  // An existing log that the filter leaves empty stays selected: the connection of that name can be another company's now.
  if (!labelled.content && !existsSync(labelPath)) return getConnectionAuditPage(selector, filter);
  // Direct file reads remain available even with broken bindings. Offer
  // the extra file only for a unique, verified connection identity.
  try {
    loadAuditLabelMap();
  } catch (error) {
    if (error instanceof AuditLogReadError) return labelled;
    throw error;
  }
  const bindings = new Map<string, string>();
  for (const [name, fingerprint] of auditFingerprintByConnection) {
    if (auditLabelByConnection.get(name) === selector) bindings.set(fingerprint, name);
  }
  return bindings.size === 1 ? withPendingNotice(labelled, [...bindings.values()][0]!) : labelled;
}
