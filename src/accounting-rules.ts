import { assertLocalChangeAllowed, asUpkeep, noteLocalChange } from "./invocation-stop.js";
import { closeSync, constants as fsConstants, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync as writeFileSyncRaw, writeSync } from "fs";
import { createHash, randomUUID } from "crypto";
import { dirname, isAbsolute, join, relative, resolve } from "path";
import { z } from "zod";
import { getProjectRoot } from "./paths.js";
import { LockBusyError } from "./file-lock.js";
import { getGlobalConfigDir, writePrivateFile } from "./config.js";
import { normalizeCompanyName } from "./company-name.js";
import { canonicalBusinessText } from "./mcp-json.js";
import { MAX_JSON_INPUT_SIZE, safeJsonParse } from "./tools/crud/shared.js";

/** A call stopped before its first change leaves the files as they are. */
const writeFileSync: typeof writeFileSyncRaw = (...args) => {
  assertLocalChangeAllowed();
  writeFileSyncRaw(...args);
  noteLocalChange();
};

const liabilityClassificationSchema = z.enum(["current", "non_current"]);
const cashFlowCategorySchema = z.enum(["operating", "investing", "financing"]);
const vatDeductionModeSchema = z.enum(["none", "full", "partial"]);
const vatDeductionRatioSchema = z.number().min(0).max(1);
const transactionCategorySchema = z.enum([
  "saas_subscriptions",
  "bank_fees",
  "tax_payments",
  "salary_payroll",
  "owner_transfers",
  "card_purchases",
  "revenue_without_invoice",
  "unknown",
]);

const autoBookingRuleSchemaBase = z.object({
  match: z.string().min(1),
  category: transactionCategorySchema.optional(),
  purchase_article_id: z.number().int().optional(),
  purchase_account_id: z.number().int().optional(),
  purchase_account_dimensions_id: z.number().int().optional(),
  liability_account_id: z.number().int().optional(),
  vat_rate_dropdown: z.string().optional(),
  reversed_vat_id: z.number().int().optional(),
  reason: z.string().optional(),
});

const autoBookingRuleSchema = autoBookingRuleSchemaBase.superRefine((value, ctx) => {
  if (!hasAnyAutoBookingRuleActionField(value)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "auto-booking rules require at least one concrete booking field besides match/category/reason",
      path: ["match"],
    });
  }
});

const ownerExpenseVatRuleSchema = z.object({
  mode: vatDeductionModeSchema,
  ratio: vatDeductionRatioSchema.optional(),
}).superRefine((value, ctx) => {
  if (value.mode === "partial" && value.ratio === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "partial VAT deduction rules require a ratio between 0 and 1",
      path: ["ratio"],
    });
  }
});

const accountingRulesSchema = z.object({
  auto_booking: z.object({
    counterparties: z.array(autoBookingRuleSchema).optional(),
  }).optional(),
  owner_expense_reimbursement: z.object({
    default_vat_deduction_mode: vatDeductionModeSchema.optional(),
    default_vat_deduction_ratio: vatDeductionRatioSchema.optional(),
    account_overrides: z.record(z.string(), ownerExpenseVatRuleSchema).optional(),
  }).optional(),
  annual_report: z.object({
    current_year_profit_account: z.number().int().optional(),
    liability_classification: z.record(z.string(), liabilityClassificationSchema).optional(),
    cash_flow_category: z.record(z.string(), cashFlowCategorySchema).optional(),
  }).optional(),
}).strict();

export type LiabilityClassificationRule = z.infer<typeof liabilityClassificationSchema>;
export type CashFlowCategoryRule = z.infer<typeof cashFlowCategorySchema>;
export type OwnerExpenseVatDeductionModeRule = z.infer<typeof vatDeductionModeSchema>;
export type AccountingAutoBookingRule = z.infer<typeof autoBookingRuleSchema>;

type AccountingRules = z.infer<typeof accountingRulesSchema>;

export interface SaveAutoBookingRuleInput {
  match: string;
  category?: z.infer<typeof transactionCategorySchema>;
  purchase_article_id?: number;
  purchase_account_id?: number;
  purchase_account_dimensions_id?: number;
  liability_account_id?: number;
  vat_rate_dropdown?: string;
  reversed_vat_id?: number;
  reason?: string;
}

let cachedRules: LoadedAccountingRules | undefined;
let cachedRulesKey: string | undefined;
/**
 * The company a connection resolved to from a public register (registry
 * code): `key` = sha256(server + registry code); `fingerprints` = every
 * connection fingerprint the mapping file ties to that company (key rotation).
 */
export interface AccountingRulesCompany {
  key: string;
  fingerprints: readonly string[];
}
interface AccountingRulesConnection {
  name: string;
  stableIdentity: string;
  /** How many connections this server has configured (legacy-record gating). */
  connectionCount?: number;
  /** Present when the connection's company is resolved; absent = today's fingerprint scope. */
  company?: AccountingRulesCompany;
}
let accountingRulesConnectionGetter = (): AccountingRulesConnection => ({ name: "default", stableIdentity: "default" });

const AUTO_BOOKING_RULE_ACTION_FIELDS = [
  "purchase_article_id",
  "purchase_account_id",
  "purchase_account_dimensions_id",
  "liability_account_id",
  "vat_rate_dropdown",
  "reversed_vat_id",
] as const;

const BUNDLE_DIR_NAME = "accounting-rules";
// Company booking knowledge is private like the audit log: files are created
// 0600 and directories 0700 (default umask would give 0664/0775). Modes only
// apply on creation; existing files keep their permissions.
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_OPTIONS = { encoding: "utf8", mode: 0o600 } as const;
const LEGACY_FILE_NAME = "accounting-rules.md";
const OKF_VERSION = "0.1";

/**
 * Where company-specific accounting rules live.
 *
 * - `file` mode: the legacy single markdown file (`EARVELDAJA_RULES_FILE`).
 *   Behaviour is byte-for-byte what it always was.
 * - `bundle` mode (default): an Open Knowledge Format (OKF) v0.1 directory of
 *   concept files. `legacyFile` is the sibling single file that is read as a
 *   fallback and migrated into the bundle on first write.
 */
type RulesStorage =
  | { mode: "file"; file: string }
  | { mode: "bundle"; dir: string; legacyFile: string };

function resolveAbsolute(value: string): string {
  return isAbsolute(value) ? value : resolve(process.cwd(), value);
}

function resolveStorage(mode: "normal" | "readOnly" = "normal"): RulesStorage {
  const configuredFile = process.env.EARVELDAJA_RULES_FILE?.trim();
  if (configuredFile) {
    return { mode: "file", file: resolveAbsolute(configuredFile) };
  }
  const configuredDir = process.env.EARVELDAJA_RULES_DIR?.trim();
  if (configuredDir) {
    const dir = resolveAbsolute(configuredDir);
    return { mode: "bundle", dir, legacyFile: resolve(dirname(dir), LEGACY_FILE_NAME) };
  }
  let connection: AccountingRulesConnection;
  try {
    connection = accountingRulesConnectionGetter();
  } catch (error) {
    throw new Error("Accounting rules connection identity is unavailable.", { cause: error });
  }
  const globalConfigDir = getGlobalConfigDir();
  const company = connection.company && !failedCompanyMigrations.has(companyMigrationKey(globalConfigDir, connection.company.key))
    ? connection.company
    : undefined;
  const storage = chooseDefaultBundleStorage(getProjectRoot(), globalConfigDir, connection.name, connection.stableIdentity, company);
  if (company && storage.dir === companyBundleDir(globalConfigDir, company.key)) {
    if (mode === "readOnly") {
      // Mirror the migration's source selection without a lock, copy or rename.
      if (!existsSync(storage.dir)) {
        const source = connectionStoreCandidates(globalConfigDir, company)[0];
        if (source) return { mode: "bundle", dir: source.dir, legacyFile: source.legacyFile };
      } else if (existsSync(resolve(storage.dir, STAGED_LEGACY_FILE))) {
        throw new Error("Company rules migration is incomplete.");
      }
      return storage;
    }
    if (!ensureCompanyBundleMigrated(globalConfigDir, company)) {
      return chooseDefaultBundleStorage(getProjectRoot(), globalConfigDir, connection.name, connection.stableIdentity);
    }
  }
  return storage;
}

export function initAccountingRulesConnection(
  getter: () => AccountingRulesConnection,
): void {
  accountingRulesConnectionGetter = getter;
  resetAccountingRulesCache();
}

/**
 * The active connection's stable identity (the same connection fingerprint the
 * plan store scopes by) plus the configured connection count. Company-specific
 * data files stored in the bundle (statement-balances.json) stamp this identity,
 * because a bundle is NOT always
 * per-connection: `EARVELDAJA_RULES_DIR` and the kept-in-place project/global
 * bundle are shared by every connection of the server.
 */
export function getBundleRecordIdentity(): { stableIdentity: string; connectionCount: number; acceptedIdentities: readonly string[] } {
  const connection = accountingRulesConnectionGetter();
  const connectionCount = connection.connectionCount ?? 1;
  if (!connection.company) {
    return { stableIdentity: connection.stableIdentity, connectionCount, acceptedIdentities: [connection.stableIdentity] };
  }
  // Records follow the company: new writes carry the company stamp; records a
  // connection of the same company wrote (also before an API key rotation)
  // are this company's too.
  const stamp = companyRecordStamp(connection.company.key);
  return {
    stableIdentity: stamp,
    connectionCount,
    acceptedIdentities: [stamp, connection.stableIdentity, ...connection.company.fingerprints],
  };
}

/**
 * Cache key for records read under the active identity: the stamp new records
 * get plus every stamp accepted on read (a newly mapped key of the company
 * changes what is visible).
 */
export function bundleRecordIdentityCacheKey(): string {
  const identity = getBundleRecordIdentity();
  return `${identity.stableIdentity}\n${[...new Set(identity.acceptedIdentities)].sort().join(",")}`;
}

/** The record stamp of a resolved company. */
export function companyRecordStamp(companyKey: string): string {
  return `company:${companyKey}`;
}

export type BundleRecordIdentityVerdict =
  | { accept: true; warning?: undefined }
  | { accept: false; warning: string };

/**
 * True when the active bundle is the default per-connection hashed dir
 * (`<globalConfigDir>/accounting-rules/<sha256(stableIdentity)>/`), which only
 * this connection ever resolves to. `EARVELDAJA_RULES_DIR` and a kept-in-place
 * project/global root bundle are shared by every connection, so they are not.
 */
function isPerConnectionBundleStorage(mode: "normal" | "readOnly" = "normal"): boolean {
  if (process.env.EARVELDAJA_RULES_FILE?.trim() || process.env.EARVELDAJA_RULES_DIR?.trim()) return false;
  const storage = resolveStorage(mode);
  if (storage.mode !== "bundle") return false;
  const connection = accountingRulesConnectionGetter();
  if (connection.company && storage.dir === companyBundleDir(getGlobalConfigDir(), connection.company.key)) return true;
  const scope = buildAccountingRulesConnectionScope(connection.name, connection.stableIdentity);
  return storage.dir === resolve(getGlobalConfigDir(), BUNDLE_DIR_NAME, scope);
}

export interface AccountingRuleScope {
  rule_scope: "this_company" | "shared";
  rule_scope_warning?: string;
  /** Set when other per-key stores of this company exist that were not merged into its store. */
  storage_notice?: string;
}

/**
 * Where a saved company rule applies: `this_company` for the default
 * per-connection bundle, `shared` otherwise (EARVELDAJA_RULES_DIR /
 * EARVELDAJA_RULES_FILE / a kept-in-place root bundle). A shared store on a
 * server with several connections gets a plain-language warning; the save is
 * never refused.
 */
export function describeAccountingRuleScope(): AccountingRuleScope {
  if (isPerConnectionBundleStorage()) {
    const notice = getCompanyStorageNotice();
    return { rule_scope: "this_company", ...(notice ? { storage_notice: notice } : {}) };
  }
  if (getBundleRecordIdentity().connectionCount <= 1) return { rule_scope: "shared" };
  return {
    rule_scope: "shared",
    rule_scope_warning: "This rule now applies to every company this server uses, because they share one rules store. " +
      "To keep companies separate, give each company its own EARVELDAJA_RULES_DIR (or unset EARVELDAJA_RULES_DIR / EARVELDAJA_RULES_FILE to use the per-company default).",
  };
}

/**
 * Decide whether a bundle record stamped with `recordIdentity` belongs to the
 * active connection. A record from another connection is refused. A legacy
 * record without identity (written before identity stamping) is accepted when
 * the server has exactly one connection, or when the bundle is the default
 * per-connection hashed dir (private to this connection by construction). In a
 * shared bundle with several connections it cannot be attributed, so it is
 * refused with a warning (re-import it on the right connection to stamp it).
 */
export function checkBundleRecordIdentity(recordIdentity: unknown, label: string,
  mode: "normal" | "readOnly" = "normal"): BundleRecordIdentityVerdict {
  const current = getBundleRecordIdentity();
  if (typeof recordIdentity === "string" && recordIdentity !== "") {
    if (current.acceptedIdentities.includes(recordIdentity)) return { accept: true };
    return {
      accept: false,
      warning: `Stored ${label} belong to a different connection (company) than the active one and were ignored. ` +
        "Re-import them on this connection if they should apply here (also needed after an API key rotation, " +
        "which changes the connection identity).",
    };
  }
  if (current.connectionCount <= 1 || isPerConnectionBundleStorage(mode)) return { accept: true };
  return {
    accept: false,
    warning: `Stored ${label} predate per-connection identity and this server has ${current.connectionCount} connections, ` +
      "so they cannot be attributed to a company and were ignored. Re-import them on the correct connection.",
  };
}

const WINDOWS_RESERVED_COMPONENT = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_CONNECTION_NAME_COMPONENT_LENGTH = 54;

export function sanitizeAccountingRulesConnectionName(name: string): string {
  let component = name
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "default";
  if (WINDOWS_RESERVED_COMPONENT.test(component)) {
    component = `connection-${component}`;
  }
  return component.slice(0, MAX_CONNECTION_NAME_COMPONENT_LENGTH).replace(/-+$/g, "") || "default";
}

export function buildAccountingRulesConnectionScope(_name: string, stableIdentity: string): string {
  if (!stableIdentity.trim()) {
    throw new Error("Accounting rules stable identity must not be blank.");
  }
  return createHash("sha256").update(stableIdentity).digest("hex");
}

/**
 * Default bundle location when neither `EARVELDAJA_RULES_FILE` nor
 * `EARVELDAJA_RULES_DIR` is set.
 *
 * Historically the bundle defaulted to `<project root>/accounting-rules`, which
 * for packaged installs resolves *inside the install directory* — ephemeral
 * across reinstalls and impossible to share between MCP clients. To fix that
 * without stranding anyone's existing rules:
 *   1. If rules already live next to the project (an initialized bundle dir or a
 *      legacy `accounting-rules.md`), keep using that location in place.
 *   2. Otherwise default to the per-user global config dir — the same
 *      convention credentials already use (`~/.config/e-arveldaja-mcp` or the
 *      platform equivalent) — so a fresh install gets a host-stable home that
 *      survives reinstalls and is shared across clients.
 *
 * Pure with respect to its inputs (only existence checks on derived paths), so
 * the decision can be unit-tested without touching the real home directory.
 */
export function chooseDefaultBundleStorage(
  projectRoot: string,
  globalConfigDir: string,
  connectionName = "default",
  stableIdentity = connectionName,
  company?: AccountingRulesCompany,
): { mode: "bundle"; dir: string; legacyFile: string } {
  const scope = buildAccountingRulesConnectionScope(connectionName, stableIdentity);
  const projectDir = resolve(projectRoot, BUNDLE_DIR_NAME);
  const projectLegacy = resolve(projectRoot, LEGACY_FILE_NAME);
  if (isRootInitializedBundle(projectDir) || existingLegacyContainsUserData(projectLegacy)) {
    return { mode: "bundle", dir: projectDir, legacyFile: projectLegacy };
  }
  const globalDir = resolve(globalConfigDir, BUNDLE_DIR_NAME);
  const globalLegacy = resolve(globalConfigDir, LEGACY_FILE_NAME);
  if (isRootInitializedBundle(globalDir) || existingLegacyContainsUserData(globalLegacy)) {
    return { mode: "bundle", dir: globalDir, legacyFile: globalLegacy };
  }
  if (company) {
    return {
      mode: "bundle",
      dir: companyBundleDir(globalConfigDir, company.key),
      legacyFile: resolve(globalConfigDir, companyScopeName(company.key), LEGACY_FILE_NAME),
    };
  }
  return {
    mode: "bundle",
    dir: resolve(globalDir, scope),
    legacyFile: resolve(globalConfigDir, scope, LEGACY_FILE_NAME),
  };
}

// ---- Company-scoped default store ------------------------------------------
//
// A connection whose company is resolved (registry code from a public
// register) uses `accounting-rules/<company key>/`, where the company key is
// sha256("company\0" + server + "\n" + registry code) — plain 64-hex like a
// per-key dir, so released versions (≤ 0.41.x), which treat any other child of
// `accounting-rules/` as a sign of a shared root bundle, still see per-key
// scopes only. `migration.json` inside it marks it as a company store.
// The first time it is used, the per-key store of a connection mapped to the
// same company is COPIED into it (never moved or deleted; the per-key store
// stays as a backup). With several per-key stores (API key rotation) the most
// recently modified one is copied and the others are reported in a notice,
// never merged. When the company store already exists, another per-key store
// of the company that was not its migration source, or a source changed after
// the copy, is likewise only reported.

const COMPANY_MIGRATION_MARKER = "migration.json";
/** A per-key legacy `accounting-rules.md`, staged inside the copy and moved out last. */
const STAGED_LEGACY_FILE = "legacy-accounting-rules.pending";
const completedCompanyMigrations = new Set<string>();
const failedCompanyMigrations = new Set<string>();
const companyStorageNotices = new Map<string, string>();

function companyScopeName(companyKey: string): string {
  if (!/^[0-9a-f]{64}$/.test(companyKey)) throw new Error("Company key must be a sha256 hex digest.");
  return companyKey;
}

export function companyBundleDir(globalConfigDir: string, companyKey: string): string {
  return resolve(globalConfigDir, BUNDLE_DIR_NAME, companyScopeName(companyKey));
}

function companyMigrationKey(globalConfigDir: string, companyKey: string): string {
  return `${globalConfigDir}\0${companyKey}`;
}

/** Test seam: forget which company stores were checked in this process. */
export function resetCompanyBundleMigrationState(): void {
  completedCompanyMigrations.clear();
  failedCompanyMigrations.clear();
  companyStorageNotices.clear();
}

/** The active company's notice about per-key stores that were not merged, if any. */
export function getCompanyStorageNotice(): string | undefined {
  let connection: AccountingRulesConnection;
  try {
    connection = accountingRulesConnectionGetter();
  } catch {
    return undefined;
  }
  if (!connection.company) return undefined;
  return companyStorageNotices.get(companyMigrationKey(getGlobalConfigDir(), connection.company.key));
}

function newestMtime(path: string): number {
  let newest = 0;
  const visit = (current: string): void => {
    const info = lstatSync(current);
    newest = Math.max(newest, info.mtimeMs);
    if (info.isDirectory()) for (const entry of readdirSync(current)) visit(resolve(current, entry));
  };
  if (existsSync(path)) visit(path);
  return newest;
}

interface ConnectionStoreCandidate {
  scope: string;
  dir: string;
  legacyFile: string;
  mtime: number;
}

function connectionStoreCandidates(globalConfigDir: string, company: AccountingRulesCompany): ConnectionStoreCandidate[] {
  const candidates: ConnectionStoreCandidate[] = [];
  for (const fingerprint of new Set(company.fingerprints)) {
    const scope = buildAccountingRulesConnectionScope("", fingerprint);
    const dir = resolve(globalConfigDir, BUNDLE_DIR_NAME, scope);
    const legacyFile = resolve(globalConfigDir, scope, LEGACY_FILE_NAME);
    const hasDir = existsSync(dir) && lstatSync(dir).isDirectory();
    const hasLegacy = existsSync(legacyFile) && lstatSync(legacyFile).isFile();
    if (!hasDir && !hasLegacy) continue;
    candidates.push({ scope, dir, legacyFile, mtime: Math.max(hasDir ? newestMtime(dir) : 0, hasLegacy ? lstatSync(legacyFile).mtimeMs : 0) });
  }
  // Most recently modified first; ties broken by scope for a stable choice.
  return candidates.sort((a, b) => b.mtime - a.mtime || compareCodePoints(a.scope, b.scope));
}

function readMigrationMarker(companyDir: string): { source_scope?: string; migrated_at?: string } {
  try {
    const parsed = JSON.parse(readFileSync(resolve(companyDir, COMPANY_MIGRATION_MARKER), "utf8")) as { source_scope?: unknown; migrated_at?: unknown };
    return {
      ...(typeof parsed.source_scope === "string" ? { source_scope: parsed.source_scope } : {}),
      ...(typeof parsed.migrated_at === "string" ? { migrated_at: parsed.migrated_at } : {}),
    };
  } catch {
    return {};
  }
}

function unmergedNotice(scopes: string[], globalConfigDir: string): string {
  return `This company also has older rule stores from other API keys that were not merged: ${scopes.map(scope => resolve(globalConfigDir, BUNDLE_DIR_NAME, scope)).join(", ")}. ` +
    "They are kept unchanged. Copy any rule you still need from them by hand, or export from that key and import here.";
}

function sourceChangedNotice(source: ConnectionStoreCandidate): string {
  return `The rule store ${source.dir} was changed after it was copied into this company's store; those later changes were not copied. ` +
    "Copy any rule you still need from it by hand, or export from that key and import here.";
}

/** Move a staged per-key legacy file out of the company store (the last migration step; also finishes an interrupted one). */
function finishStagedLegacyFile(companyDir: string, companyLegacy: string): void {
  const staged = resolve(companyDir, STAGED_LEGACY_FILE);
  if (!existsSync(staged)) return;
  if (existsSync(companyLegacy)) return; // never overwrite; the staged copy stays as a backup
  mkdirSync(dirname(companyLegacy), { recursive: true, mode: PRIVATE_DIR_MODE });
  renameSync(staged, companyLegacy);
}

/**
 * Make sure the company store exists or is ready to be created, copying the
 * newest per-key store of the company into it the first time. Returns false
 * when the copy failed (the caller then keeps the per-key store for this
 * process: never a half-empty company store).
 *
 * The copy is built in `<company dir>.migrating` (under the source store's own
 * lock, so no write of the old key lands half-way) with the legacy file staged
 * inside it, then renamed into place in one step; the legacy file is moved out
 * last. A crash leaves either no company store (the copy is redone) or a
 * complete one whose staged legacy file is moved out on the next use.
 */
function ensureCompanyBundleMigrated(globalConfigDir: string, company: AccountingRulesCompany): boolean {
  const key = companyMigrationKey(globalConfigDir, company.key);
  if (completedCompanyMigrations.has(key)) return true;
  if (failedCompanyMigrations.has(key)) return false;
  const companyDir = companyBundleDir(globalConfigDir, company.key);
  const companyLegacy = resolve(globalConfigDir, companyScopeName(company.key), LEGACY_FILE_NAME);
  try {
    asUpkeep(() => withBundleLock(companyDir, () => {
      const candidates = connectionStoreCandidates(globalConfigDir, company);
      if (existsSync(companyDir)) {
        finishStagedLegacyFile(companyDir, companyLegacy);
        const marker = readMigrationMarker(companyDir);
        const notices: string[] = [];
        const others = candidates.map(c => c.scope).filter(scope => scope !== marker.source_scope);
        if (others.length > 0) notices.push(unmergedNotice(others, globalConfigDir));
        const source = candidates.find(c => c.scope === marker.source_scope);
        const migratedAt = marker.migrated_at ? Date.parse(marker.migrated_at) : Number.NaN;
        if (source && Number.isFinite(migratedAt) && source.mtime > migratedAt) notices.push(sourceChangedNotice(source));
        if (notices.length > 0) companyStorageNotices.set(key, notices.join(" "));
        return;
      }
      const chosen = candidates.at(0);
      if (!chosen) return;
      const staging = `${companyDir}.migrating`;
      rmSync(staging, { recursive: true, force: true });
      withBundleLock(chosen.dir, () => {
        if (existsSync(chosen.dir)) {
          // Symlinks are not followed or copied: the company store holds only real files.
          cpSync(chosen.dir, staging, {
            recursive: true,
            errorOnExist: true,
            force: false,
            preserveTimestamps: true,
            filter: source => !lstatSync(source).isSymbolicLink(),
          });
        } else {
          mkdirSync(staging, { recursive: true, mode: PRIVATE_DIR_MODE });
        }
        if (existsSync(chosen.legacyFile)) {
          copyFileSync(chosen.legacyFile, resolve(staging, STAGED_LEGACY_FILE), fsConstants.COPYFILE_EXCL);
        }
      });
      writeFileSync(resolve(staging, COMPANY_MIGRATION_MARKER), `${JSON.stringify({
        kind: "company",
        company_key: company.key,
        source_scope: chosen.scope,
        migrated_at: isoNow(),
        not_merged: candidates.slice(1).map(c => c.scope),
      }, null, 2)}\n`, PRIVATE_FILE_OPTIONS);
      renameSync(staging, companyDir);
      finishStagedLegacyFile(companyDir, companyLegacy);
      if (candidates.length > 1) companyStorageNotices.set(key, unmergedNotice(candidates.slice(1).map(c => c.scope), globalConfigDir));
    }));
  } catch (error) {
    failedCompanyMigrations.add(key);
    process.stderr.write(`[accounting-rules] Could not prepare the company rules store ${companyDir} (${(error as Error).message}); this process keeps the per-key store.\n`);
    return false;
  }
  completedCompanyMigrations.add(key);
  return true;
}

// ---- Cross-process write lock --------------------------------------------
//
// A single rule write is three file operations (the concept file, a `log.md`
// append, and a regenerated `index.md`). When several MCP clients share one
// `EARVELDAJA_RULES_DIR` — now an explicitly documented setup — two server
// processes writing at once could interleave and leave `index.md` out of sync
// with the concept files. We serialize the mutating cycle with an `O_EXCL` lock
// file at `<dir>.lock`.
//
// The lock file is a *sibling* of the bundle dir, never a child: the atomic
// migration renames a staging dir onto `dir` and relies on `dir` being absent,
// so a child lock file would break it. It is re-entrant within a single process
// (the JS event loop already serializes in-process writers), which lets the
// public save path and the exported migration helper nest without deadlocking.
//
// Mutual exclusion is guaranteed solely by `openSync(lockPath, "wx")` (O_EXCL):
// only one process can ever create the lock. The extra machinery only governs
// *reclaiming* a lock left behind by a crashed holder, and is built so it can
// never produce two live holders:
//  - The lock records its owner's `pid` (+ a random token). A contended lock is
//    reclaimed only when that pid is provably dead (`process.kill(pid, 0)` →
//    ESRCH) — never from a slow-but-alive holder, regardless of how long it
//    holds. (Reclaim assumes a same-host setup, which is what "shared by several
//    MCP clients" means; for an exotic network-shared dir across hosts a stuck
//    lock is surfaced via the timeout error instead.)
//  - Reclaim is serialized by a short-lived guard file and *removes* (never
//    moves) the dead lock, and only after re-reading `lockPath` and confirming it
//    STILL carries the exact dead token. A dead process cannot have re-released
//    it, and while that dead token occupies `lockPath` no successor can be created
//    (their `openSync(wx)` fails) and no other reclaimer holds the guard — so the
//    removal can never strand a live holder that acquired in between, and removal
//    + the next `openSync(wx)` still yields a single winner.
//  - Release deletes the lock only if it still carries our token, so a holder can
//    never delete someone else's lock.
//  - A failed/short token write is treated as a failed acquisition (the
//    just-created lock is removed and the error rethrown), never leaked tokenless.

const BUNDLE_LOCK_POLL_MS = 25;
const BUNDLE_LOCK_MAX_WAIT_MS = 10_000;
const heldBundleLocks = new Set<string>();

function sleepSync(ms: number): void {
  // Block the current tick without busy-spinning. Only reached under
  // cross-process lock contention, which is rare and short at human write pace.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** Whether the process that owns a lock token (`"<pid>:<uuid>"`) is still alive. */
export function lockHolderAlive(token: string): boolean {
  // Parse strictly: only a leading "<digits>:" with a real-pid-sized number is a
  // pid. Anything else (no colon, garbage, out-of-range) is treated as alive so
  // we never reclaim a lock we can't identify.
  const match = /^(\d{1,10}):/.exec(token);
  if (!match) return true;
  const pid = Number(match[1]);
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0); // signal 0 only probes; it does not terminate
    return true;
  } catch (error) {
    // Only an explicit "no such process" proves the holder is gone. Treat every
    // other probe failure (EPERM = exists but not ours; range/arg errors = can't
    // tell) as alive, so we never reclaim on uncertainty.
    return errno(error) !== "ESRCH";
  }
}

/**
 * Reclaim a contended lock whose holder is dead. Returns true if the caller
 * should retry acquiring (the lock was cleared or already gone), false if it
 * should keep waiting (a live holder, or another process is reclaiming).
 *
 * Serialized by a guard file so exactly one process decides-and-removes at a
 * time. A crashed reclaimer that leaks the guard merely disables auto-reclaim
 * (the acquire deadline still bounds the wait); it can never cause a double hold.
 */
function reclaimDeadLock(lockPath: string): boolean {
  const guardPath = `${lockPath}.reclaim`;
  let guardFd = -1;
  try {
    guardFd = openSync(guardPath, "wx", 0o600);
  } catch {
    return false; // another reclaimer active (or a leaked guard) → wait
  }
  try {
    let token: string;
    try {
      token = readFileSync(lockPath, "utf8");
    } catch (error) {
      return errno(error) === "ENOENT"; // already released → retry acquire
    }
    if (lockHolderAlive(token)) return false; // live holder → keep waiting
    // The holder of `token` is dead — but it may have cleanly released and a live
    // successor may have acquired the lock between our read and now. Re-read and
    // remove ONLY if the lock still carries that exact dead token: a dead process
    // cannot have re-released it, and (while we hold the reclaim guard) no
    // successor can occupy `lockPath` while that dead token sits there, so this
    // can never delete a live successor's lock.
    let current: string;
    try {
      current = readFileSync(lockPath, "utf8");
    } catch (error) {
      return errno(error) === "ENOENT"; // released in between → retry acquire
    }
    if (current !== token) return false; // a (live) successor holds it → keep waiting
    try {
      rmSync(lockPath, { force: true }); // force ignores ENOENT (already gone)
      return true; // dead lock removed → retry acquire
    } catch {
      // Couldn't remove it (perms, file-in-use, …). Don't claim success — let the
      // caller fall through to the deadline + sleep instead of spinning.
      return false;
    }
  } finally {
    try { closeSync(guardFd); } catch { /* already closed */ }
    try { rmSync(guardPath, { force: true }); } catch { /* already gone */ }
  }
}

export function withBundleLock<T>(dir: string, fn: () => T): T {
  const lockPath = `${dir}.lock`;
  if (heldBundleLocks.has(lockPath)) {
    return fn();
  }
  mkdirSync(dirname(dir), { recursive: true, mode: PRIVATE_DIR_MODE });
  const token = `${process.pid}:${randomUUID()}\n`;
  const deadline = Date.now() + BUNDLE_LOCK_MAX_WAIT_MS;
  let fd = -1;
  acquire: for (;;) {
    try {
      fd = openSync(lockPath, "wx", 0o600);
    } catch (error) {
      if (errno(error) !== "EEXIST") throw error;
      // Held by another process (we'd have short-circuited if it were ours).
      if (reclaimDeadLock(lockPath)) continue acquire;
      if (Date.now() >= deadline) {
        throw new LockBusyError(lockPath, BUNDLE_LOCK_MAX_WAIT_MS);
      }
      sleepSync(BUNDLE_LOCK_POLL_MS);
      continue acquire;
    }
    // Acquired exclusively. Stamp our ownership token; if we can't write it whole
    // (exception or short write), abandon the acquisition rather than leaving a
    // lock that release won't recognize and reclaim might misjudge.
    try {
      const written = writeSync(fd, token);
      if (written !== Buffer.byteLength(token)) {
        throw new Error(`short write stamping lock token (${written}/${Buffer.byteLength(token)} bytes)`);
      }
    } catch (error) {
      try { closeSync(fd); } catch { /* fd already closed */ }
      fd = -1;
      try { rmSync(lockPath, { force: true }); } catch { /* already gone */ }
      throw error;
    }
    break;
  }
  heldBundleLocks.add(lockPath);
  try {
    return fn();
  } finally {
    heldBundleLocks.delete(lockPath);
    if (fd >= 0) {
      try { closeSync(fd); } catch { /* fd already closed */ }
    }
    // Only remove the lock if it is still ours — never delete a successor's lock.
    try {
      if (readFileSync(lockPath, "utf8") === token) {
        rmSync(lockPath, { force: true });
      }
    } catch {
      // Already gone or unreadable — nothing for us to release.
    }
  }
}

/**
 * A directory counts as a bundle once it contains at least one markdown file
 * (a concept, or the reserved `index.md`/`log.md`). An empty or absent
 * directory (e.g. a manually created folder, or a dir left over from an
 * interrupted setup) is NOT treated as a bundle, so the legacy file is still
 * read/migrated instead of being silently shadowed. `index.md` is intentionally
 * not required — OKF consumers must tolerate bundles without it.
 */
function isInitializedBundle(dir: string): boolean {
  if (!existsSync(dir)) return false;
  try {
    return listBundleMarkdownFiles(dir).length > 0;
  } catch {
    return false;
  }
}

const SCOPED_RULES_DIRECTORY_NAME = /^[0-9a-f]{64}$/;
const SCOPED_RULES_LOCK_FILE_NAME = /^[0-9a-f]{64}\.lock(?:\.reclaim)?$/;
const SCOPED_RULES_STAGING_DIRECTORY_NAME = /^[0-9a-f]{64}\.(?:migrating|replacing)$/;

function isRootInitializedBundle(dir: string): boolean {
  try {
    if (!statSync(dir).isDirectory()) return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    return true;
  }
  try {
    const knownSubdirs = new Set(["auto-booking", "owner-expense", "annual-report", "lightyear"]);
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name === "index.md" || entry.name === "log.md") {
        return true;
      }
      if (SCOPED_RULES_DIRECTORY_NAME.test(entry.name)) {
        if (!entry.isDirectory()) return true;
        continue;
      }
      if (SCOPED_RULES_LOCK_FILE_NAME.test(entry.name)) {
        if (!entry.isFile()) return true;
        continue;
      }
      if (SCOPED_RULES_STAGING_DIRECTORY_NAME.test(entry.name)) {
        if (!entry.isDirectory()) return true;
        continue;
      }
      if (!knownSubdirs.has(entry.name)) {
        return true;
      }
      if (!entry.isDirectory()) {
        return true;
      }
      if (listBundleMarkdownFiles(resolve(dir, entry.name)).length > 0) {
        return true;
      }
    }
    return false;
  } catch {
    return true;
  }
}

/**
 * Whether a bundle holds at least one real concept file (not just the reserved
 * `index.md`/`log.md`). This — not mere existence of markdown — is what makes a
 * bundle the AUTHORITATIVE rule source: a bundle that contains only reserved
 * files (e.g. a bare scaffold or an interrupted in-place migration) must not
 * shadow a legacy `accounting-rules.md` that still has rules.
 */
function bundleHasConcepts(dir: string): boolean {
  if (!existsSync(dir)) return false;
  try {
    return listBundleMarkdownFiles(dir).some((rel) => {
      const name = rel.replace(/\\/g, "/");
      return name !== "index.md" && name !== "log.md";
    });
  } catch {
    return false;
  }
}

const DEFAULT_RULES_TEMPLATE = `# Accounting Rules

Use this file for company-specific accounting choices that the ledger cannot prove by itself.
Keep free-form notes here if useful; only the markdown tables below are machine-read.

## Auto Booking

Add counterparty-specific defaults here when supplier history is not enough.

Columns:
- \`match\`
- \`category\`
- \`purchase_article_id\`
- \`purchase_account_id\`
- \`purchase_account_dimensions_id\`
- \`liability_account_id\`
- \`vat_rate_dropdown\`
- \`reversed_vat_id\`
- \`reason\`

## Owner Expense Reimbursement

Set a default only if your policy is stable.

If you want a global default, add a plain text line here using:
- \`Default VAT deduction mode: full\`
- \`Default VAT deduction mode: none\`
- \`Default VAT deduction mode: partial ratio 0.5\`

Optional account overrides table:
- \`expense_account\`
- \`vat_deduction_mode\`
- \`vat_deduction_ratio\`

## Annual Report

If your chart of accounts uses a custom current-year profit/loss account, add a plain text line under Annual Report:
- \`Current year profit account: 2970\`

## Liability Classification

Add account-level overrides only when maturity is known outside the ledger.

Columns:
- \`account_id\`
- \`classification\`

## Cash Flow Category

Add account-level overrides when the standard chart-of-accounts heuristic is not enough.

Columns:
- \`account_id\`
- \`category\`
`;

export function isDefaultAccountingRulesTemplate(markdown: string): boolean {
  const withoutOptionalFinalNewline = (value: string): string =>
    value.endsWith("\n") ? value.slice(0, -1) : value;
  return withoutOptionalFinalNewline(markdown) === withoutOptionalFinalNewline(DEFAULT_RULES_TEMPLATE);
}

function existingLegacyContainsUserData(file: string): boolean {
  try {
    return !isDefaultAccountingRulesTemplate(readFileSync(file, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    return true;
  }
}

function normalizeHeader(header: string): string {
  return header.trim().toLowerCase().replace(/\s+/g, "_");
}

export function normalizeAutoBookingRuleMatch(match: string): string {
  return normalizeCompanyName(match, { stripNonAlphanumeric: true }) || match.trim().toLowerCase();
}

export function hasAnyAutoBookingRuleActionField(
  value: Partial<Pick<
    AccountingAutoBookingRule,
    typeof AUTO_BOOKING_RULE_ACTION_FIELDS[number]
  >>,
): boolean {
  return AUTO_BOOKING_RULE_ACTION_FIELDS.some((field) => value[field] !== undefined);
}

export function hasConcreteAutoBookingRuleBookingTarget(
  value: Partial<Pick<AccountingAutoBookingRule, "purchase_article_id" | "purchase_account_id">>,
): boolean {
  return value.purchase_article_id !== undefined || value.purchase_account_id !== undefined;
}

function getRulesSignature(filePath: string): string {
  if (!existsSync(filePath)) {
    return `${filePath}:missing`;
  }
  const info = statSync(filePath);
  return `${filePath}:${info.mtimeMs}:${info.size}`;
}

function splitMarkdownSections(markdown: string): Map<string, string[]> {
  const sections = new Map<string, string[]>();
  let currentSection = "";
  sections.set(currentSection, []);

  for (const line of markdown.split(/\r?\n/)) {
    const match = /^(#{2,3})\s+(.+?)\s*$/.exec(line);
    if (match) {
      currentSection = normalizeHeader(match[2]!);
      sections.set(currentSection, []);
      continue;
    }
    sections.get(currentSection)!.push(line);
  }

  return sections;
}

function parseMarkdownTable(sectionLines: string[]): Array<Record<string, string>> {
  const tableLines = sectionLines
    .map(line => line.trim())
    .filter(line => line.startsWith("|"));

  if (tableLines.length < 2) {
    return [];
  }

  const headers = tableLines[0]!
    .split("|")
    .map(cell => normalizeHeader(cell))
    .filter(Boolean);

  return tableLines.slice(2).map((line) => {
    const cells = line
      .split("|")
      .map(cell => cell.trim())
      .filter((_, index, all) => index > 0 && index < all.length - 1);
    const row: Record<string, string> = {};
    headers.forEach((header, index) => {
      const value = cells[index];
      if (value) {
        row[header] = value;
      }
    });
    return row;
  });
}

function parseOptionalInt(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) ? parsed : undefined;
}

function parseOptionalRatio(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 1 ? parsed : undefined;
}

function parseOwnerExpenseDefaults(sectionLines: string[]): AccountingRules["owner_expense_reimbursement"] {
  const rules: NonNullable<AccountingRules["owner_expense_reimbursement"]> = {};
  const defaultLine = sectionLines
    .map(line => line.trim())
    .find(line => /^default vat deduction mode:/i.test(line));
  const match = defaultLine?.match(/^default vat deduction mode:\s*(none|full|partial)(?:\s+ratio\s+([0-9]*\.?[0-9]+))?$/i);
  if (match) {
    const parsed = ownerExpenseVatRuleSchema.safeParse({
      mode: match[1]!.toLowerCase(),
      ratio: parseOptionalRatio(match[2]),
    });
    if (parsed.success) {
      rules.default_vat_deduction_mode = parsed.data.mode;
      if (parsed.data.ratio !== undefined) {
        rules.default_vat_deduction_ratio = parsed.data.ratio;
      }
    }
  }

  const rows = parseMarkdownTable(sectionLines);
  if (rows.length > 0) {
    const overrides: NonNullable<AccountingRules["owner_expense_reimbursement"]>["account_overrides"] = {};
    for (const row of rows) {
      const accountId = row.expense_account;
      const parsed = ownerExpenseVatRuleSchema.safeParse({
        mode: row.vat_deduction_mode?.toLowerCase(),
        ratio: parseOptionalRatio(row.vat_deduction_ratio),
      });
      if (!accountId || !parsed.success) continue;
      overrides[accountId] = parsed.data;
    }
    if (Object.keys(overrides).length > 0) {
      rules.account_overrides = overrides;
    }
  }

  return Object.keys(rules).length > 0 ? rules : undefined;
}

function parseAutoBookingRules(sectionLines: string[]): AccountingRules["auto_booking"] {
  const rows = parseMarkdownTable(sectionLines);
  const counterparties: AccountingAutoBookingRule[] = [];
  for (const row of rows) {
    const parsed = autoBookingRuleSchema.safeParse({
      match: row.match,
      category: row.category?.toLowerCase(),
      purchase_article_id: parseOptionalInt(row.purchase_article_id),
      purchase_account_id: parseOptionalInt(row.purchase_account_id),
      purchase_account_dimensions_id: parseOptionalInt(row.purchase_account_dimensions_id),
      liability_account_id: parseOptionalInt(row.liability_account_id),
      vat_rate_dropdown: row.vat_rate_dropdown,
      reversed_vat_id: parseOptionalInt(row.reversed_vat_id),
      reason: row.reason,
    });
    if (parsed.success) {
      counterparties.push(parsed.data);
    }
  }

  return counterparties.length > 0 ? { counterparties } : undefined;
}

function parseAnnualReportRules(sectionMap: Map<string, string[]>): AccountingRules["annual_report"] {
  const annualReportLines = sectionMap.get("annual_report") ?? [];
  const liabilityRows = parseMarkdownTable(sectionMap.get("liability_classification") ?? []);
  const cashFlowRows = parseMarkdownTable(sectionMap.get("cash_flow_category") ?? []);
  const currentYearProfitAccountLine = annualReportLines
    .map(line => line.trim())
    .find(line => /^current year profit account:/i.test(line));
  const currentYearProfitAccount = parseOptionalInt(
    currentYearProfitAccountLine?.match(/^current year profit account:\s*(\d+)$/i)?.[1],
  );

  const liabilityClassification: Record<string, LiabilityClassificationRule> = {};
  for (const row of liabilityRows) {
    const accountId = row.account_id;
    const classification = row.classification?.toLowerCase();
    if (!accountId || (classification !== "current" && classification !== "non_current")) continue;
    liabilityClassification[accountId] = classification;
  }

  const cashFlowCategory: Record<string, CashFlowCategoryRule> = {};
  for (const row of cashFlowRows) {
    const accountId = row.account_id;
    const category = row.category?.toLowerCase();
    if (!accountId || (category !== "operating" && category !== "investing" && category !== "financing")) continue;
    cashFlowCategory[accountId] = category;
  }

  if (
    currentYearProfitAccount === undefined &&
    Object.keys(liabilityClassification).length === 0 &&
    Object.keys(cashFlowCategory).length === 0
  ) {
    return undefined;
  }

  return {
    ...(currentYearProfitAccount !== undefined ? { current_year_profit_account: currentYearProfitAccount } : {}),
    ...(Object.keys(liabilityClassification).length > 0 ? { liability_classification: liabilityClassification } : {}),
    ...(Object.keys(cashFlowCategory).length > 0 ? { cash_flow_category: cashFlowCategory } : {}),
  };
}

function parseMarkdownRules(markdown: string): AccountingRules {
  const sectionMap = splitMarkdownSections(markdown);
  return accountingRulesSchema.parse({
    auto_booking: parseAutoBookingRules(sectionMap.get("auto_booking") ?? []),
    owner_expense_reimbursement: parseOwnerExpenseDefaults(sectionMap.get("owner_expense_reimbursement") ?? []),
    annual_report: parseAnnualReportRules(sectionMap),
  });
}

/** A rule file that could not be read as a rule; `match` when the file names one unambiguously. */
export interface InvalidRuleFile {
  file: string;
  problem: string;
  match?: string;
}

interface LoadedAccountingRules {
  rules: AccountingRules;
  /** Unreadable rule files: distinct from absence, so a lookup they could affect fails instead of falling back. */
  invalid: readonly InvalidRuleFile[];
}

/**
 * The saved booking rules cannot be trusted for this lookup: a rule file that
 * could apply is malformed. Thrown instead of "no rule", so a broken specific
 * rule never lets a generic rule or supplier history take its place.
 */
export class AccountingRulesInvalidError extends Error {
  readonly code = "accounting_rules_invalid";
  constructor(readonly files: readonly InvalidRuleFile[]) {
    super(
      `Saved booking rules are unreadable, so no rule can be chosen safely: ${files.map(entry => `${entry.file} (${entry.problem})`).join(", ")}. ` +
      (files.some(entry => entry.match === undefined)
        ? "The counterparty a file applies to could not be read either, so it holds every counterparty, not only its own. "
        : "") +
      "Fix or delete the file (or, when the owner approves losing what it holds, save the rule again with save_auto_booking_rule and replace_existing: true), then retry.",
    );
    this.name = "AccountingRulesInvalidError";
  }
}

function safeParseLegacyFile(file: string): LoadedAccountingRules {
  try {
    return { rules: parseMarkdownRules(readFileSync(file, "utf-8")), invalid: [] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`WARNING: Could not load accounting rules from ${file}: ${message}\n`);
    return { rules: {}, invalid: [{ file, problem: message }] };
  }
}

function safeLoadBundle(dir: string): LoadedAccountingRules {
  try {
    const loaded = loadBundleRules(dir);
    if (loaded.invalid.length > 0) {
      process.stderr.write(`WARNING: Unreadable accounting rule files in ${dir}: ${loaded.invalid.map(entry => entry.file).join(", ")}\n`);
    }
    return loaded;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`WARNING: Could not load accounting rules bundle from ${dir}: ${message}\n`);
    return { rules: {}, invalid: [{ file: dir, problem: message }] };
  }
}

function loadAccountingRules(): AccountingRules {
  return loadAccountingRulesState().rules;
}

function loadAccountingRulesState(): LoadedAccountingRules {
  const storage = resolveStorage();
  let key: string;
  let produce: () => LoadedAccountingRules;
  if (storage.mode === "file") {
    key = `file:${getRulesSignature(storage.file)}`;
    produce = () => (existsSync(storage.file) ? safeParseLegacyFile(storage.file) : { rules: {}, invalid: [] });
  } else if (bundleHasConcepts(storage.dir)) {
    key = `bundle:${getBundleSignature(storage.dir)}`;
    produce = () => safeLoadBundle(storage.dir);
  } else if (existsSync(storage.legacyFile)) {
    // Bundle not created yet — read the legacy file in place so existing rules
    // keep working until the first write migrates them.
    key = `legacy-fallback:${getRulesSignature(storage.legacyFile)}`;
    produce = () => safeParseLegacyFile(storage.legacyFile);
  } else {
    key = `empty:${storage.dir}`;
    produce = () => ({ rules: {}, invalid: [] });
  }

  if (cachedRules && cachedRulesKey === key) {
    return cachedRules;
  }
  cachedRules = produce();
  cachedRulesKey = key;
  return cachedRules;
}

export function resetAccountingRulesCache(): void {
  cachedRules = undefined;
  cachedRulesKey = undefined;
}

export function getAccountingRulesPath(): string {
  const storage = resolveStorage();
  if (storage.mode === "file") return storage.file;
  if (bundleHasConcepts(storage.dir)) return storage.dir;
  if (existsSync(storage.legacyFile)) return storage.legacyFile;
  return storage.dir;
}

/**
 * Size-capped JSON read for bundle data files: refuse (before reading) a file
 * above MAX_JSON_INPUT_SIZE so a runaway or planted file cannot exhaust memory.
 */
export function readBoundedBundleJson(path: string, label: string): unknown {
  const size = statSync(path).size;
  if (size > MAX_JSON_INPUT_SIZE) {
    throw new Error(`${label} exceeds the maximum size of ${MAX_JSON_INPUT_SIZE} bytes (${size} bytes).`);
  }
  return safeJsonParse(readFileSync(path, "utf8"), label);
}

/**
 * Path of a JSON store file in the bundle dir. In single-file legacy mode there is no bundle dir: null, or with
 * `besideRulesFile` the folder `<rules file>.data`. Every record carries its connection, so companies may share it.
 */
export function resolveBundleStorePath(fileName: string, mode: "normal" | "readOnly" = "normal", besideRulesFile = false): string | null {
  const storage = resolveStorage(mode);
  if (storage.mode === "file") return besideRulesFile ? resolve(`${storage.file}.data`, fileName) : null;
  return resolve(storage.dir, fileName);
}

export function resolveStatementBalanceStorePath(mode: "normal" | "readOnly" = "normal"): string | null {
  return resolveBundleStorePath("statement-balances.json", mode);
}

function sanitizeMarkdownCell(value: string | number | undefined): string {
  if (value === undefined) return "";
  return String(value).replace(/[|\r\n]+/g, " ").trim();
}

function buildAutoBookingRuleRow(input: SaveAutoBookingRuleInput): string {
  return [
    sanitizeMarkdownCell(input.match),
    sanitizeMarkdownCell(input.category),
    sanitizeMarkdownCell(input.purchase_article_id),
    sanitizeMarkdownCell(input.purchase_account_id),
    sanitizeMarkdownCell(input.purchase_account_dimensions_id),
    sanitizeMarkdownCell(input.liability_account_id),
    sanitizeMarkdownCell(input.vat_rate_dropdown),
    sanitizeMarkdownCell(input.reversed_vat_id),
    sanitizeMarkdownCell(input.reason),
  ].join(" | ");
}

function ensureAutoBookingTable(lines: string[], sectionStart: number, sectionEnd: number): { headerIndex: number; insertIndex: number; updatedLines: string[] } {
  const mutableLines = [...lines];
  let headerIndex = -1;
  for (let index = sectionStart + 1; index < sectionEnd; index++) {
    if (mutableLines[index]?.trim().startsWith("| match |")) {
      headerIndex = index;
      break;
    }
  }

  if (headerIndex !== -1) {
    let insertIndex = headerIndex + 2;
    while (insertIndex < mutableLines.length && mutableLines[insertIndex]?.trim().startsWith("|")) {
      insertIndex += 1;
    }
    return { headerIndex, insertIndex, updatedLines: mutableLines };
  }

  const insertionPoint = sectionStart + 1;
  const tableLines = [
    "",
    "| match | category | purchase_article_id | purchase_account_id | purchase_account_dimensions_id | liability_account_id | vat_rate_dropdown | reversed_vat_id | reason |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  mutableLines.splice(insertionPoint, 0, ...tableLines);
  return {
    headerIndex: insertionPoint + 1,
    insertIndex: insertionPoint + 3,
    updatedLines: mutableLines,
  };
}

export function saveAutoBookingRule(rawInput: SaveAutoBookingRuleInput): {
  path: string;
  action: "inserted" | "updated";
  match: string;
  category?: string;
} {
  // Canonicalize the free-text fields at the authoritative persist boundary: a
  // sandbox-wrapped value can round-trip from a wrapped read (e.g. a classify
  // response's display_counterparty) into the rule KEY (match) or reason. Doing
  // it here covers EVERY caller — the public save_auto_booking_rule tool and any
  // internal prepare/save path — so no `<<UNTRUSTED_OCR_*>>` marker can ever land
  // in the persisted rule store or a match key. Idempotent on already-clean text.
  // A marker-/whitespace-only vat_rate_dropdown canonicalizes to "" — map that to
  // undefined so it is not counted as a concrete action field. Otherwise a direct
  // saveAutoBookingRule({ match, vat_rate_dropdown: wrapped-blank }) call would
  // bypass the callers' guards and persist a rule with no effective booking action.
  const cleanVatRateDropdown = rawInput.vat_rate_dropdown !== undefined
    ? (canonicalBusinessText(rawInput.vat_rate_dropdown) || undefined)
    : undefined;
  const input: SaveAutoBookingRuleInput = {
    ...rawInput,
    match: canonicalBusinessText(rawInput.match),
    ...(rawInput.reason !== undefined ? { reason: canonicalBusinessText(rawInput.reason) } : {}),
    vat_rate_dropdown: cleanVatRateDropdown,
  };
  const storage = resolveStorage();
  if (storage.mode === "file") {
    return legacySaveAutoBookingRule(input, storage.file);
  }
  const parsed = autoBookingRuleSchema.safeParse(input);
  if (!parsed.success) {
    throw new Error(parsed.error.issues.map(issue => issue.message).join("; "));
  }
  return withBundleLock(storage.dir, () => {
    ensureBundle(storage.dir, storage.legacyFile);
    return saveAutoBookingRuleToBundle(parsed.data, storage.dir);
  });
}

function legacySaveAutoBookingRule(input: SaveAutoBookingRuleInput, path: string): {
  path: string;
  action: "inserted" | "updated";
  match: string;
  category?: string;
} {
  const parsed = autoBookingRuleSchema.safeParse(input);
  if (!parsed.success) {
    throw new Error(parsed.error.issues.map(issue => issue.message).join("; "));
  }

  const validatedInput = parsed.data;
  if (!existsSync(path)) {
    writeFileSync(path, DEFAULT_RULES_TEMPLATE, PRIVATE_FILE_OPTIONS);
  }

  const original = readFileSync(path, "utf8");
  const lines = original.split(/\r?\n/);
  let sectionStart = lines.findIndex(line => line.trim() === "## Auto Booking");
  if (sectionStart === -1) {
    const suffix = original.endsWith("\n") ? "" : "\n";
    writeFileSync(path, `${original}${suffix}\n## Auto Booking\n`, PRIVATE_FILE_OPTIONS);
    return legacySaveAutoBookingRule(input, path);
  }
  let sectionEnd = lines.findIndex((line, index) => index > sectionStart && /^##\s+/.test(line.trim()));
  if (sectionEnd === -1) sectionEnd = lines.length;

  const table = ensureAutoBookingTable(lines, sectionStart, sectionEnd);
  const mutableLines = table.updatedLines;
  sectionStart = mutableLines.findIndex(line => line.trim() === "## Auto Booking");
  sectionEnd = mutableLines.findIndex((line, index) => index > sectionStart && /^##\s+/.test(line.trim()));
  if (sectionEnd === -1) sectionEnd = mutableLines.length;

  const matchKey = normalizeAutoBookingRuleMatch(validatedInput.match);
  const categoryKey = (validatedInput.category ?? "").trim().toLowerCase();
  let action: "inserted" | "updated" = "inserted";
  const rowText = `| ${buildAutoBookingRuleRow(validatedInput)} |`;

  for (let index = table.headerIndex + 2; index < sectionEnd; index++) {
    const line = mutableLines[index]?.trim();
    if (!line?.startsWith("|")) break;
    const cells = line
      .split("|")
      .map(cell => cell.trim())
      .filter((_, cellIndex, all) => cellIndex > 0 && cellIndex < all.length - 1);
    const existingMatch = normalizeAutoBookingRuleMatch(cells[0] ?? "");
    const existingCategory = (cells[1] ?? "").toLowerCase();
    if (existingMatch === matchKey && existingCategory === categoryKey) {
      mutableLines[index] = rowText;
      action = "updated";
      writeFileSync(path, `${mutableLines.join("\n")}\n`, PRIVATE_FILE_OPTIONS);
      resetAccountingRulesCache();
      return {
        path,
        action,
        match: validatedInput.match,
        category: validatedInput.category,
      };
    }
  }

  mutableLines.splice(table.insertIndex, 0, rowText);
  writeFileSync(path, `${mutableLines.join("\n")}\n`, PRIVATE_FILE_OPTIONS);
  resetAccountingRulesCache();
  return {
    path,
    action,
    match: validatedInput.match,
    category: validatedInput.category,
  };
}

/**
 * Every saved rule whose match is part of the counterparty's name. Throws
 * AccountingRulesInvalidError when a malformed rule file could apply (its match
 * is in the counterparty, or it names no readable match).
 */
export function matchingAutoBookingRules(normalizedCounterparty: string): AccountingAutoBookingRule[] {
  const { rules, invalid } = loadAccountingRulesState();
  const blocking = invalid.filter(entry =>
    entry.match === undefined || normalizedCounterparty.includes(normalizeAutoBookingRuleMatch(entry.match)));
  if (blocking.length > 0) throw new AccountingRulesInvalidError(blocking);
  return rules.auto_booking?.counterparties?.filter((rule) =>
    normalizedCounterparty.includes(
      normalizeAutoBookingRuleMatch(rule.match)
    )
  ) ?? [];
}

/**
 * The saved rule for a counterparty: the most specific match, preferring the
 * category's rule. Throws AccountingRulesInvalidError as matchingAutoBookingRules
 * does, instead of returning a less specific rule or none.
 */
export function findAutoBookingRule(
  normalizedCounterparty: string,
  category?: z.infer<typeof transactionCategorySchema>,
): AccountingAutoBookingRule | undefined {
  return pickAutoBookingRule(matchingAutoBookingRules(normalizedCounterparty), category);
}

/** The most specific of `matches`, preferring the category's rule over an uncategorised one. */
export function pickAutoBookingRule(
  matches: readonly AccountingAutoBookingRule[],
  category?: z.infer<typeof transactionCategorySchema>,
): AccountingAutoBookingRule | undefined {
  // Most specific (longest normalized match) wins, deterministically, so the
  // result never depends on counterparty file/row ordering (legacy markdown row
  // order vs bundle filename order).
  const bySpecificity = (a: AccountingAutoBookingRule, b: AccountingAutoBookingRule): number =>
    normalizeAutoBookingRuleMatch(b.match).length - normalizeAutoBookingRuleMatch(a.match).length;
  const pick = (
    predicate: (rule: AccountingAutoBookingRule) => boolean,
  ): AccountingAutoBookingRule | undefined => matches.filter(predicate).sort(bySpecificity)[0];
  if (category !== undefined) {
    return pick(rule => rule.category === category) ?? pick(rule => rule.category === undefined);
  }
  return pick(rule => rule.category === undefined);
}

/** One rule per supplier match and category, whatever its file is called. */
export const savedRuleKey = (rule: { match: string; category?: string }) =>
  `${normalizeAutoBookingRuleMatch(rule.match)}\n${(rule.category ?? "").trim().toLowerCase()}`;

/** The files that hold the rule of `input`, when there are several: a save cannot know which one the owner means. */
export function duplicateRuleFiles(input: SaveAutoBookingRuleInput): string[] | undefined {
  const storage = resolveStorage();
  if (storage.mode === "file") return undefined;
  const targets = autoBookingRuleTargets(storage.dir, input);
  return targets.length > 1 ? targets.map(file => resolve(storage.dir, file)) : undefined;
}

/**
 * The file a save of `input` would write over although it holds something else: a rule for another match or
 * category, or a text that is not a rule. An unreadable rule for this match is unreadableSavedRule's case.
 */
export function ruleFileInTheWay(input: SaveAutoBookingRuleInput): { path: string; holds: "another_rule" | "not_a_rule" } | undefined {
  const storage = resolveStorage();
  if (storage.mode === "file") return undefined;
  const target = autoBookingRuleTargets(storage.dir, input)[0]!;
  const path = resolve(storage.dir, target);
  if (!existsSync(path)) return undefined;
  const inspected = inspectAutoBookingConcept(target, readFileSync(path, "utf8"));
  if (inspected.kind === "ignored") return { path, holds: "not_a_rule" };
  const same = inspected.kind === "rule"
    ? savedRuleKey(inspected.rule) === savedRuleKey(input)
    : inspected.entry.match === undefined || normalizeAutoBookingRuleMatch(inspected.entry.match) === normalizeAutoBookingRuleMatch(input.match);
  return same ? undefined : { path, holds: "another_rule" };
}

/**
 * The saved rule of `input` that cannot be read, so a save would lose or shadow fields nobody can name.
 * `replaceable`: the save writes over exactly that rule. False when the unreadable file is another one.
 */
export function unreadableSavedRule(input: SaveAutoBookingRuleInput): (InvalidRuleFile & { replaceable: boolean }) | undefined {
  const storage = resolveStorage();
  const target = storage.mode === "file" ? undefined : autoBookingRuleTargets(storage.dir, input)[0];
  const match = normalizeAutoBookingRuleMatch(input.match);
  const entry = loadAccountingRulesState().invalid.find(({ file, match: named }) =>
    file === target || !file.startsWith(`${AUTO_BOOKING_SUBDIR}/`) || (named !== undefined && normalizeAutoBookingRuleMatch(named) === match));
  if (entry) return { ...entry, replaceable: entry.file === target };
  // The legacy table's reader skips a row, or a cell, that it cannot read.
  const legacyFile = storage.mode === "file" ? storage.file : bundleHasConcepts(storage.dir) ? undefined : storage.legacyFile;
  if (legacyFile === undefined || !existsSync(legacyFile)) return undefined;
  const section = splitMarkdownSections(readFileSync(legacyFile, "utf8")).get("auto_booking") ?? [];
  const row = parseMarkdownTable(section).find(cells => cells.match !== undefined && savedRuleKey({ match: cells.match, category: cells.category }) === savedRuleKey(input));
  if (!row) return undefined;
  const cells = AUTO_BOOKING_INT_FIELDS.filter(field => row[field] !== undefined && parseOptionalInt(row[field]) === undefined);
  const problem = cells.length > 0 ? `${cells.join(", ")} is not a whole number`
    : parseAutoBookingRules(section)?.counterparties?.some(rule => savedRuleKey(rule) === savedRuleKey(input)) ? undefined : "its row is not a valid rule";
  return problem === undefined ? undefined : { file: legacyFile, problem, replaceable: true };
}

/**
 * The saved rule that a save of `input` would replace, when it holds fields that `input` leaves out: a save
 * writes the whole rule, so those fields would be lost. See unreadableSavedRule for a rule that cannot be read.
 */
export function savedRuleLosingFields(input: SaveAutoBookingRuleInput): { rule: AccountingAutoBookingRule; dropped: string[] } | undefined {
  const rule = loadAccountingRules().auto_booking?.counterparties?.find(saved => savedRuleKey(saved) === savedRuleKey(input));
  const dropped = rule ? [...AUTO_BOOKING_RULE_ACTION_FIELDS, "reason" as const].filter(field => rule[field] !== undefined && input[field] === undefined) : [];
  return rule && dropped.length > 0 ? { rule, dropped } : undefined;
}

export function getLiabilityClassificationRule(accountId: number): LiabilityClassificationRule | undefined {
  return loadAccountingRules().annual_report?.liability_classification?.[String(accountId)];
}

export function getCashFlowCategoryRule(accountId: number): CashFlowCategoryRule | undefined {
  return loadAccountingRules().annual_report?.cash_flow_category?.[String(accountId)];
}

export type AnnualReportAccountRuleType = "cash_flow_category" | "liability_classification";

export const ANNUAL_REPORT_ACCOUNT_RULE_VALUES: Readonly<Record<AnnualReportAccountRuleType, readonly string[]>> = Object.freeze({
  cash_flow_category: cashFlowCategorySchema.options,
  liability_classification: liabilityClassificationSchema.options,
});

export interface SaveAnnualReportAccountRuleInput {
  rule_type: AnnualReportAccountRuleType;
  account_id: number;
  /** Required unless `remove` is true. */
  value?: string;
  remove?: boolean;
}

export interface SaveAnnualReportAccountRuleResult {
  path: string;
  action: "inserted" | "updated" | "unchanged" | "removed" | "not_found";
  previous_value?: string;
  value?: string;
}

const ANNUAL_REPORT_ACCOUNT_RULE_TABLES: Readonly<Record<AnnualReportAccountRuleType, {
  section: string; heading: string; column: string; type: string; title: string;
}>> = {
  cash_flow_category: {
    section: "cash_flow_category", heading: "## Cash Flow Category", column: "category",
    type: "CashFlowCategory", title: "Cash flow statement category overrides",
  },
  liability_classification: {
    section: "liability_classification", heading: "## Liability Classification", column: "classification",
    type: "LiabilityClassification", title: "Liability maturity classification overrides",
  },
};

const MARKDOWN_SECTION_HEADING = /^(#{2,3})\s+(.+?)\s*$/;

function markdownTableCells(line: string): string[] {
  return line.trim().split("|").map(cell => cell.trim()).filter((_, index, all) => index > 0 && index < all.length - 1);
}

/**
 * Edit one account row of the `account_id | <column>` table held in
 * `lines[start, end)`, reading it exactly as parseMarkdownTable does (every
 * `|` line in the range; first = header, second = separator). Returns the
 * value the reader currently resolves (last valid row wins) and the edited
 * lines, or `changed: false` when nothing needs writing.
 */
function editAccountRuleTable(
  lines: string[], start: number, end: number, column: string, allowed: readonly string[],
  accountId: string, value: string | undefined,
): { lines: string[]; previous: string | undefined; hadRow: boolean; changed: boolean } {
  const pipeIndexes: number[] = [];
  for (let index = start; index < end; index++) {
    if (lines[index]!.trim().startsWith("|")) pipeIndexes.push(index);
  }
  if (pipeIndexes.length === 1) {
    throw new Error(`The rules table "account_id | ${column}" is malformed (a header without a separator line); fix it by hand first.`);
  }
  if (pipeIndexes.length === 0) {
    if (value === undefined) return { lines, previous: undefined, hadRow: false, changed: false };
    let insertAt = end;
    while (insertAt > start && lines[insertAt - 1]!.trim() === "") insertAt -= 1;
    const table = ["", `| account_id | ${column} |`, "| --- | --- |", `| ${accountId} | ${value} |`];
    const out = [...lines.slice(0, insertAt), ...table, ...lines.slice(insertAt)];
    return { lines: out, previous: undefined, hadRow: false, changed: true };
  }
  const headers = markdownTableCells(lines[pipeIndexes[0]!]!).map(normalizeHeader).filter(Boolean);
  const accountIndex = headers.indexOf("account_id");
  const valueIndex = headers.indexOf(column);
  if (accountIndex === -1 || valueIndex === -1) {
    throw new Error(`The rules table must have "account_id" and "${column}" columns; fix it by hand first.`);
  }
  const rowIndexes = pipeIndexes.slice(2);
  const matching = rowIndexes.filter(index => markdownTableCells(lines[index]!)[accountIndex] === accountId);
  // `previous` mirrors the reader (last valid row wins); without a valid row it
  // is the last matching row's raw cell, so replacing a broken row reports it.
  let previous: string | undefined;
  let baseCells: string[] | undefined;
  for (const index of matching) {
    const rowCells = markdownTableCells(lines[index]!);
    const cell = rowCells[valueIndex]?.toLowerCase();
    if (cell && allowed.includes(cell)) {
      previous = cell;
      baseCells = rowCells;
    }
  }
  if (matching.length > 0 && previous === undefined) {
    baseCells = markdownTableCells(lines[matching[matching.length - 1]!]!);
    previous = baseCells[valueIndex] ?? "";
  }
  const hadRow = matching.length > 0;
  if (value === undefined) {
    if (!hadRow) return { lines, previous, hadRow, changed: false };
    const drop = new Set(matching);
    return { lines: lines.filter((_, index) => !drop.has(index)), previous, hadRow, changed: true };
  }
  // The reader lowercases the value, so a case-only difference is already this rule.
  if (matching.length === 1 && previous === value) return { lines, previous, hadRow, changed: false };
  // Keep the row's other columns (e.g. a hand-written note); replace only the value cell.
  const cells = headers.map((_, index) =>
    index === accountIndex ? accountId : index === valueIndex ? value : (baseCells?.[index] ?? ""));
  const row = `| ${cells.join(" | ")} |`;
  const insertAt = matching[0] ?? pipeIndexes[pipeIndexes.length - 1]! + 1;
  const drop = new Set(matching);
  const out: string[] = [];
  for (let index = 0; index <= lines.length; index++) {
    if (index === insertAt) out.push(row);
    if (index < lines.length && !drop.has(index)) out.push(lines[index]!);
  }
  return { lines: out, previous, hadRow, changed: true };
}

/** `[start, end)` body range of the LAST `## <section>` (the one the reader keeps), or undefined. */
function singleFileSectionRange(lines: string[], section: string): { start: number; end: number } | undefined {
  let heading = -1;
  lines.forEach((line, index) => {
    const match = MARKDOWN_SECTION_HEADING.exec(line);
    if (match && normalizeHeader(match[2]!) === section) heading = index;
  });
  if (heading === -1) return undefined;
  const next = lines.findIndex((line, index) => index > heading && MARKDOWN_SECTION_HEADING.test(line));
  return { start: heading + 1, end: next === -1 ? lines.length : next };
}

function writeRuleLines(path: string, lines: string[], eol: string): void {
  writeFileSync(path, `${lines.join(eol).replace(/(?:\r?\n)+$/, "")}${eol}`, PRIVATE_FILE_OPTIONS);
}

/**
 * Save, update or remove one account-level annual-report rule
 * (`cash_flow_category` / `liability_classification`) in the same table the
 * readers parse: the bundle concept file `annual-report/<…>.md`, or the
 * `## Cash Flow Category` / `## Liability Classification` section of the
 * single-file rules. Prose and the edited row's other columns are preserved;
 * a removal that finds no rule writes nothing (no migration, no scaffold).
 */
export function saveAnnualReportAccountRule(input: SaveAnnualReportAccountRuleInput): SaveAnnualReportAccountRuleResult {
  const spec = ANNUAL_REPORT_ACCOUNT_RULE_TABLES[input.rule_type];
  const allowed = ANNUAL_REPORT_ACCOUNT_RULE_VALUES[input.rule_type];
  if (!Number.isInteger(input.account_id) || input.account_id <= 0) {
    throw new Error(`account_id must be a positive integer account number (got ${input.account_id}).`);
  }
  const value = input.remove === true ? undefined : input.value;
  if (input.remove !== true && (value === undefined || !allowed.includes(value))) {
    throw new Error(`${input.rule_type} value must be one of ${allowed.join(", ")}.`);
  }
  const accountId = String(input.account_id);
  type Edit = { previous: string | undefined; hadRow: boolean; changed: boolean };
  const outcome = (path: string, edit: Edit): SaveAnnualReportAccountRuleResult => {
    const action: SaveAnnualReportAccountRuleResult["action"] = value === undefined
      ? (edit.changed ? "removed" : "not_found")
      : (!edit.changed ? "unchanged" : edit.hadRow ? "updated" : "inserted");
    return {
      path, action,
      ...(edit.previous !== undefined ? { previous_value: edit.previous } : {}),
      ...(value !== undefined ? { value } : {}),
    };
  };
  const nothing: Edit = { previous: undefined, hadRow: false, changed: false };
  const readLines = (path: string): { lines: string[]; eol: string } => {
    const text = readFileSync(path, "utf8");
    return { lines: text.replace(/^﻿/, "").split(/\r?\n/), eol: text.includes("\r\n") ? "\r\n" : "\n" };
  };

  const storage = resolveStorage();
  if (storage.mode === "file") {
    const path = storage.file;
    if (!existsSync(path)) {
      if (value === undefined) return outcome(path, nothing);
      writeFileSync(path, DEFAULT_RULES_TEMPLATE, PRIVATE_FILE_OPTIONS);
    }
    const { lines: original, eol } = readLines(path);
    let lines = original;
    let range = singleFileSectionRange(lines, spec.section);
    if (!range) {
      if (value === undefined) return outcome(path, nothing);
      while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines = lines.slice(0, -1);
      lines = [...lines, "", spec.heading];
      range = { start: lines.length, end: lines.length };
    }
    const edit = editAccountRuleTable(lines, range.start, range.end, spec.column, allowed, accountId, value);
    if (edit.changed) {
      writeRuleLines(path, edit.lines, eol);
      resetAccountingRulesCache();
    }
    return outcome(path, edit);
  }

  const rel = join(...(input.rule_type === "cash_flow_category" ? ANNUAL_REPORT_CASHFLOW_FILE : ANNUAL_REPORT_LIABILITY_FILE));
  const file = resolve(storage.dir, rel);
  if (value === undefined && !existsSync(file)) {
    // Nothing to remove unless a not-yet-migrated legacy file still holds the
    // row: return before ensureBundle so no migration or scaffold happens.
    let legacyHasRow = false;
    if (!bundleHasConcepts(storage.dir) && existsSync(storage.legacyFile)) {
      const { lines } = readLines(storage.legacyFile);
      const range = singleFileSectionRange(lines, spec.section);
      legacyHasRow = range !== undefined &&
        editAccountRuleTable(lines, range.start, range.end, spec.column, allowed, accountId, undefined).hadRow;
    }
    if (!legacyHasRow) return outcome(file, nothing);
  }

  return withBundleLock(storage.dir, () => {
    ensureBundle(storage.dir, storage.legacyFile);
    let edit = nothing;
    if (existsSync(file)) {
      const { lines, eol } = readLines(file);
      let bodyStart = 0;
      if (lines[0]?.trim() === "---") {
        const close = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
        bodyStart = close === -1 ? lines.length : close + 1;
      }
      const table = editAccountRuleTable(lines, bodyStart, lines.length, spec.column, allowed, accountId, value);
      edit = table;
      if (table.changed) {
        writeRuleLines(file, table.lines.map((line, index) =>
          index < bodyStart && /^timestamp\s*:/i.test(line) ? `timestamp: ${serializeFrontmatterValue(isoNow())}` : line), eol);
      }
    } else if (value !== undefined) {
      mkdirSync(dirname(file), { recursive: true, mode: PRIVATE_DIR_MODE });
      writeFileSync(file, buildConcept(
        [["type", spec.type], ["title", spec.title], ["timestamp", isoNow()]],
        `# Schema\n\n${buildMarkdownTable(["account_id", spec.column], [[accountId, value]])}`,
      ), PRIVATE_FILE_OPTIONS);
      edit = { previous: undefined, hadRow: false, changed: true };
    }
    if (edit.changed) {
      appendBundleLog(storage.dir, [value === undefined
        ? `removed ${input.rule_type} rule for account ${accountId} from ${rel}`
        : `${edit.hadRow ? `changed ${edit.previous || "(empty)"} →` : "set"} ${input.rule_type} ${value} for account ${accountId} in ${rel}`]);
      regenerateBundleIndex(storage.dir);
      resetAccountingRulesCache();
    }
    return outcome(file, edit);
  });
}

// ---- Lightyear booking frequency ------------------------------------------

/** How Lightyear trades of one account are journalled from a month on. */
export type LightyearBookingFrequency = "per_trade" | "monthly";
export const LIGHTYEAR_BOOKING_FREQUENCIES: readonly LightyearBookingFrequency[] = ["per_trade", "monthly"];
export interface LightyearBookingFrequencyEntry {
  lightyear_account: string;
  frequency: LightyearBookingFrequency;
  /** First day of a calendar month (YYYY-MM-01). */
  effective_from: string;
}
const LIGHTYEAR_FREQUENCY_FILE = ["lightyear", "booking-frequency.md"];
const LIGHTYEAR_ACCOUNT_CODE = /^[A-Z0-9]{3,32}$/;
const MONTH_START = /^\d{4}-(?:0[1-9]|1[0-2])-01$/;

function readLightyearFrequencyRows(file: string): LightyearBookingFrequencyEntry[] {
  if (!existsSync(file)) return [];
  return parseLightyearFrequencyRows(readFileSync(file, "utf8"), file);
}

function parseLightyearFrequencyRows(content: string, file: string): LightyearBookingFrequencyEntry[] {
  const { body } = parseFrontmatter(content);
  const rows: LightyearBookingFrequencyEntry[] = [];
  for (const row of parseMarkdownTable(body.split(/\r?\n/))) {
    const account = row.lightyear_account?.trim().toUpperCase() ?? "";
    const frequency = row.frequency?.trim().toLowerCase() ?? "";
    const from = row.effective_from?.trim() ?? "";
    if (!LIGHTYEAR_ACCOUNT_CODE.test(account) || !MONTH_START.test(from) ||
        !(LIGHTYEAR_BOOKING_FREQUENCIES as readonly string[]).includes(frequency)) {
      throw new Error(`The Lightyear booking-frequency rules file ${file} has an invalid row. Fix it by hand or restore it from an export before booking Lightyear.`);
    }
    rows.push({ lightyear_account: account, frequency: frequency as LightyearBookingFrequency, effective_from: from });
  }
  return rows;
}

/** Why the booking-frequency reader would reject `content` (an imported `lightyear/booking-frequency.md`), else undefined. */
export function lightyearFrequencyFileProblem(content: string): string | undefined {
  try {
    parseLightyearFrequencyRows(content, "lightyear/booking-frequency.md");
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function sortFrequencyRows(rows: LightyearBookingFrequencyEntry[]): LightyearBookingFrequencyEntry[] {
  return [...rows].sort((a, b) => a.lightyear_account.localeCompare(b.lightyear_account) || a.effective_from.localeCompare(b.effective_from));
}

/**
 * The recorded booking-frequency history, oldest first, for one Lightyear
 * account or all accounts. `[]` = no decision recorded (and in single-file
 * rules mode, which cannot book Lightyear). An invalid row throws: a damaged
 * setting is never read as "no decision".
 */
export function getLightyearBookingFrequencyHistory(lightyearAccount?: string): LightyearBookingFrequencyEntry[] {
  const storage = resolveStorage();
  if (storage.mode !== "bundle") return [];
  const rows = sortFrequencyRows(readLightyearFrequencyRows(resolve(storage.dir, ...LIGHTYEAR_FREQUENCY_FILE)));
  const account = lightyearAccount?.toUpperCase();
  return account === undefined ? rows : rows.filter(row => row.lightyear_account === account);
}

/** The frequency in force for `month` (YYYY-MM): the newest entry starting on or before it, else undefined. */
export function effectiveLightyearBookingFrequency(
  history: readonly LightyearBookingFrequencyEntry[], month: string,
): LightyearBookingFrequencyEntry | undefined {
  let found: LightyearBookingFrequencyEntry | undefined;
  for (const entry of history) if (entry.effective_from <= month + "-01" && (!found || entry.effective_from >= found.effective_from)) found = entry;
  return found;
}

export interface SaveLightyearBookingFrequencyResult {
  path: string;
  action: "inserted" | "updated" | "unchanged";
  previous?: LightyearBookingFrequencyEntry;
  history: LightyearBookingFrequencyEntry[];
}

/**
 * Append one `{frequency, effective_from}` entry to a Lightyear account's
 * history in the rules bundle (`lightyear/booking-frequency.md`). Earlier
 * entries are kept. Only the newest entry may be corrected (same
 * effective_from); an entry before the newest one is refused. The caller
 * checks the ledger (no journals of the other frequency from effective_from).
 */
export function saveLightyearBookingFrequency(input: LightyearBookingFrequencyEntry): SaveLightyearBookingFrequencyResult {
  const account = input.lightyear_account.trim().toUpperCase();
  if (!LIGHTYEAR_ACCOUNT_CODE.test(account)) throw new Error("lightyear_account must be the short Lightyear account code (e.g. EXAMPLE).");
  if (!MONTH_START.test(input.effective_from)) throw new Error("effective_from must be the first day of a month (YYYY-MM-01).");
  if (!LIGHTYEAR_BOOKING_FREQUENCIES.includes(input.frequency)) throw new Error("frequency must be per_trade or monthly.");
  const storage = resolveStorage();
  if (storage.mode !== "bundle") {
    throw new Error("Single-file rules mode (EARVELDAJA_RULES_FILE) cannot store Lightyear settings. Use the company's rules bundle.");
  }
  const rel = join(...LIGHTYEAR_FREQUENCY_FILE);
  const file = resolve(storage.dir, rel);
  return withBundleLock(storage.dir, () => {
    ensureBundle(storage.dir, storage.legacyFile);
    const all = readLightyearFrequencyRows(file);
    const own = sortFrequencyRows(all.filter(row => row.lightyear_account === account));
    const newest = own[own.length - 1];
    const entry: LightyearBookingFrequencyEntry = { lightyear_account: account, frequency: input.frequency, effective_from: input.effective_from };
    if (newest && entry.effective_from < newest.effective_from) {
      throw new Error(`Lightyear account ${account} already has a setting from ${newest.effective_from}. A new frequency can only start on or after that date; earlier entries stay as recorded.`);
    }
    if (newest && newest.effective_from === entry.effective_from && newest.frequency === entry.frequency) {
      return { path: file, action: "unchanged" as const, history: own };
    }
    const replacing = newest !== undefined && newest.effective_from === entry.effective_from;
    const kept = all.filter(row => !(replacing && row.lightyear_account === account && row.effective_from === entry.effective_from));
    const rows = sortFrequencyRows([...kept, entry]);
    mkdirSync(dirname(file), { recursive: true, mode: PRIVATE_DIR_MODE });
    writePrivateFile(file, buildConcept(
      [["type", "LightyearBookingFrequency"], ["title", "Lightyear booking frequency"],
        ["description", "How Lightyear trades are journalled per account: per_trade or monthly, from the first day of a month."], ["timestamp", isoNow()]],
      `# Schema\n\nEach row starts a frequency on the first day of a full month. Earlier rows are history and stay.\n\n${buildMarkdownTable(
        ["lightyear_account", "frequency", "effective_from"], rows.map(row => [row.lightyear_account, row.frequency, row.effective_from]))}`,
    ));
    appendBundleLog(storage.dir, [`${replacing ? `changed ${newest!.frequency} →` : "set"} Lightyear ${account} booking frequency ${entry.frequency} from ${entry.effective_from} in ${rel}`]);
    regenerateBundleIndex(storage.dir);
    resetAccountingRulesCache();
    return {
      path: file, action: replacing ? "updated" as const : "inserted" as const,
      ...(replacing ? { previous: newest } : {}),
      history: rows.filter(row => row.lightyear_account === account),
    };
  });
}

export function getCurrentYearProfitAccountRule(): number | undefined {
  return loadAccountingRules().annual_report?.current_year_profit_account;
}

/** Report reads must not initialise company storage or silently ignore a broken override. */
export function readCurrentYearProfitAccountRule(): number | undefined {
  const storage = resolveStorage("readOnly");
  if (storage.mode === "bundle" && bundleHasConcepts(storage.dir)) {
    const file = resolve(storage.dir, ...ANNUAL_REPORT_SETTINGS_FILE);
    if (!existsSync(file)) return;
    const text = readFileSync(file, "utf8");
    const { frontmatter, closed, problems } = parseFrontmatter(text);
    const value = frontmatter.current_year_profit_account;
    const account = parseOptionalInt(value);
    if (text.split("\n", 1)[0]?.trim() !== "---" || !closed || problems.length || (value !== undefined && account === undefined)) {
      throw new Error("Invalid annual report settings.");
    }
    return account;
  }
  const file = storage.mode === "file" ? storage.file : storage.legacyFile;
  if (!existsSync(file)) return;
  const sections = splitMarkdownSections(readFileSync(file, "utf8"));
  const lines = sections.get("annual_report")?.filter(line => /^current year profit account:/i.test(line.trim()));
  const account = parseAnnualReportRules(sections)?.current_year_profit_account;
  if (lines?.length && (lines.length > 1 || account === undefined)) throw new Error("Invalid profit account rule.");
  return account;
}

export function getDefaultOwnerExpenseVatDeductionMode(): OwnerExpenseVatDeductionModeRule | undefined {
  return loadAccountingRules().owner_expense_reimbursement?.default_vat_deduction_mode;
}

export function getDefaultOwnerExpenseVatDeductionRatio(): number | undefined {
  return loadAccountingRules().owner_expense_reimbursement?.default_vat_deduction_ratio;
}

export function getOwnerExpenseVatDeductionModeForAccount(
  expenseAccount: number,
): OwnerExpenseVatDeductionModeRule | undefined {
  return loadAccountingRules().owner_expense_reimbursement?.account_overrides?.[String(expenseAccount)]?.mode;
}

export function getOwnerExpenseVatDeductionRatioForAccount(
  expenseAccount: number,
): number | undefined {
  return loadAccountingRules().owner_expense_reimbursement?.account_overrides?.[String(expenseAccount)]?.ratio;
}

// ---------------------------------------------------------------------------
// OKF (Open Knowledge Format) bundle storage
//
// A bundle is a directory of markdown concept files with YAML frontmatter,
// following Open Knowledge Format v0.1 conventions (reserved `index.md` and
// `log.md`, one concept per file, `/`-rooted cross links). The public read API
// above is unchanged; only the on-disk representation differs from the legacy
// single-file `accounting-rules.md`, which stays supported for back-compat and
// is migrated into a bundle on first write.
// ---------------------------------------------------------------------------

const AUTO_BOOKING_SUBDIR = "auto-booking";
const OWNER_EXPENSE_FILE = ["owner-expense", "policy.md"];
const ANNUAL_REPORT_SETTINGS_FILE = ["annual-report", "settings.md"];
const ANNUAL_REPORT_LIABILITY_FILE = ["annual-report", "liability-classification.md"];
const ANNUAL_REPORT_CASHFLOW_FILE = ["annual-report", "cash-flow-category.md"];

interface ParsedConcept {
  /** Top-level scalar entries (null prototype: a key never reaches Object.prototype). */
  frontmatter: Record<string, string>;
  body: string;
  /** Keys whose value is a nested block or list, not a scalar. */
  structuralKeys: ReadonlySet<string>;
  /** Why the frontmatter is malformed (empty when it is well formed). */
  problems: readonly string[];
  /** Keys whose value cannot be trusted: duplicated, or a malformed quoted scalar. */
  unreliableKeys: ReadonlySet<string>;
  /** The closing fence was found. */
  closed: boolean;
}

/**
 * The legacy scalar decoder, kept exactly so every file written before reads
 * back the same; `undefined` when a quoted scalar is malformed.
 */
function stripFrontmatterQuotes(value: string): string | undefined {
  const first = value[0];
  if (first !== '"' && first !== "'") return value;
  if (value.length < 2 || value[value.length - 1] !== first) return undefined;
  const inner = value.slice(1, -1);
  if (first === '"') {
    // Only `\"` is an escape. Other backslashes stay literal so files written
    // before the writer switched backslash values to single quotes (e.g.
    // `"C:\new"`) keep reading exactly as they always did.
    if (/(^|[^\\])"/.test(inner)) return undefined;
    return inner.replace(/\\"/g, '"');
  }
  // Single-quoted (YAML): backslashes are literal, `''` is one quote.
  if (inner.replace(/''/g, "").includes("'")) return undefined;
  return inner.replace(/''/g, "'");
}

/**
 * Strict reader for the flat scalar key/value frontmatter we write. Only
 * unindented `key: value` lines are entries. An indented line or a list item
 * belongs to the entry above it (a nested block): it is never promoted to an
 * entry, and that entry is reported in `structuralKeys`. Unknown keys are kept
 * (OKF consumers tolerate them). Malformed input (no closing fence, a
 * duplicate key after lower-casing, a malformed quoted scalar) is reported in
 * `problems`, never guessed. Numeric coercion/validation happens downstream.
 */
function parseFrontmatter(content: string): ParsedConcept {
  const normalized = content.replace(/^\uFEFF/, "");
  const lines = normalized.split(/\r?\n/);
  const frontmatter: Record<string, string> = Object.create(null) as Record<string, string>;
  const structuralKeys = new Set<string>();
  const problems: string[] = [];
  const unreliableKeys = new Set<string>();
  if (lines[0]?.trim() !== "---") {
    return { frontmatter, body: normalized, structuralKeys, problems, unreliableKeys, closed: true };
  }
  let index = 1;
  let closed = false;
  let openKey: string | undefined;
  for (; index < lines.length; index++) {
    const line = lines[index]!;
    if (line.trim() === "---") {
      index++;
      closed = true;
      break;
    }
    if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
    if (/^\s/.test(line) || line.startsWith("-")) {
      if (openKey !== undefined) structuralKeys.add(openKey);
      continue;
    }
    openKey = undefined;
    const separator = line.indexOf(":");
    if (separator === -1) continue;
    const key = line.slice(0, separator).trim().toLowerCase();
    if (!key) continue;
    // A duplicate is reported; its value still replaces the earlier one, as
    // before, for the readers that tolerate it (settings, overview).
    if (Object.hasOwn(frontmatter, key)) {
      problems.push(`duplicate key "${key}"`);
      unreliableKeys.add(key);
    }
    const raw = line.slice(separator + 1).trim();
    const value = stripFrontmatterQuotes(raw);
    if (value === undefined) {
      problems.push(`malformed quoted value for "${key}"`);
      unreliableKeys.add(key);
      continue;
    }
    frontmatter[key] = value;
    if (raw === "") openKey = key;
  }
  if (!closed) problems.push("no closing --- line");
  return { frontmatter, body: lines.slice(index).join("\n"), structuralKeys, problems, unreliableKeys, closed };
}

// Strings that a YAML parser would otherwise read as a non-string (so external
// OKF consumers keep them as strings). Numeric *fields* are serialized from a
// `number` and stay bare; only string values matching these are quoted.
const YAML_AMBIGUOUS_SCALAR = /^(?:true|false|null|yes|no|on|off|~|[+-]?(?:\d[\d_]*)(?:\.\d*)?(?:[eE][+-]?\d+)?|[+-]?\.\d+|\d{4}-\d{2}-\d{2}.*)$/i;

function serializeFrontmatterValue(value: string | number): string {
  // Numeric fields stay bare.
  if (typeof value === "number") return String(value);
  // Frontmatter scalars are single-line: collapse any newlines (e.g. from
  // OCR-derived reason/match text) to spaces so a value can never break out of
  // the `---` block or fail to round-trip. Mirrors the legacy table writer's
  // sanitizeMarkdownCell, then quotes anything YAML-significant or ambiguous.
  const text = value.replace(/[\r\n]+/g, " ");
  if (
    text === ""
    || /[:#]/.test(text)
    || /^\s|\s$/.test(text)
    || /^[>|&*!%@`"'[\]{}?-]/.test(text)
    || YAML_AMBIGUOUS_SCALAR.test(text)
  ) {
    // A double-quoted YAML scalar treats `\` as an escape, so a value with a
    // backslash is single-quoted (backslashes literal, `'` doubled).
    if (text.includes("\\")) return `'${text.replace(/'/g, "''")}'`;
    return `"${text.replace(/"/g, '\\"')}"`;
  }
  return text;
}

function buildConcept(frontmatter: Array<[string, string | number | undefined]>, body: string): string {
  const out = ["---"];
  for (const [key, value] of frontmatter) {
    if (value === undefined || value === "") continue;
    out.push(`${key}: ${serializeFrontmatterValue(value)}`);
  }
  out.push("---", "");
  const trimmedBody = body.replace(/\s+$/, "");
  if (trimmedBody) {
    out.push(trimmedBody, "");
  }
  return out.join("\n");
}

function buildMarkdownTable(headers: string[], rows: string[][]): string {
  return [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...rows.map(row => `| ${row.map(cell => sanitizeMarkdownCell(cell)).join(" | ")} |`),
  ].join("\n");
}

function emptyToUndefined(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function bundleRelativeLink(rel: string): string {
  return `/${rel.replace(/\\/g, "/")}`;
}

function isoNow(): string {
  return new Date().toISOString();
}

function listBundleMarkdownFiles(dir: string): string[] {
  const result: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = resolve(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".md")) {
        result.push(relative(dir, full));
      }
    }
  };
  walk(dir);
  return result;
}

function getBundleSignature(dir: string): string {
  if (!existsSync(dir)) return `${dir}:missing`;
  const parts = listBundleMarkdownFiles(dir).map((rel) => {
    const info = statSync(resolve(dir, rel));
    return `${rel}:${info.mtimeMs}:${info.size}`;
  });
  parts.sort();
  return `${dir}|${parts.join(",")}`;
}

// ---- Bundle reading -------------------------------------------------------

const AUTO_BOOKING_INT_FIELDS = [
  "purchase_article_id", "purchase_account_id", "purchase_account_dimensions_id", "liability_account_id", "reversed_vat_id",
] as const;
const AUTO_BOOKING_FIELDS = new Set<string>([
  "match", "category", "vat_rate_dropdown", "reason", ...AUTO_BOOKING_INT_FIELDS,
]);

/**
 * How the reader takes one auto-booking concept file: not a rule (a plain
 * note without a fence that does not declare a SupplierBookingRule), a rule,
 * or an invalid rule file (with its match when that is readable). Shared by
 * the bundle reader and the company-data import.
 */
export function inspectAutoBookingConcept(
  file: string,
  content: string,
): { kind: "ignored" } | { kind: "rule"; rule: AccountingAutoBookingRule } | { kind: "invalid"; entry: InvalidRuleFile } {
  const fenced = content.replace(/^\uFEFF/, "").split(/\r?\n/, 1)[0]?.trim() === "---";
  if (!fenced && !/^type:\s*["']?SupplierBookingRule["']?\s*$/im.test(content)) return { kind: "ignored" };
  const { frontmatter, structuralKeys, problems: parseProblems, unreliableKeys, closed } = parseFrontmatter(content);
  const problems = [...parseProblems];
  for (const key of structuralKeys) {
    if (AUTO_BOOKING_FIELDS.has(key)) problems.push(`"${key}" holds a nested block, not a value`);
  }
  for (const key of AUTO_BOOKING_INT_FIELDS) {
    if (emptyToUndefined(frontmatter[key]) !== undefined && parseOptionalInt(frontmatter[key]) === undefined) {
      problems.push(`"${key}" is not a whole number`);
    }
  }
  // The match is known only when the file names it once, as a plain value.
  const match = closed && !unreliableKeys.has("match") && !structuralKeys.has("match")
    ? emptyToUndefined(frontmatter.match)
    : undefined;
  if (problems.length === 0) {
    const parsed = autoBookingRuleSchema.safeParse({
      match: emptyToUndefined(frontmatter.match),
      category: emptyToUndefined(frontmatter.category)?.toLowerCase(),
      purchase_article_id: parseOptionalInt(frontmatter.purchase_article_id),
      purchase_account_id: parseOptionalInt(frontmatter.purchase_account_id),
      purchase_account_dimensions_id: parseOptionalInt(frontmatter.purchase_account_dimensions_id),
      liability_account_id: parseOptionalInt(frontmatter.liability_account_id),
      vat_rate_dropdown: emptyToUndefined(frontmatter.vat_rate_dropdown),
      reversed_vat_id: parseOptionalInt(frontmatter.reversed_vat_id),
      reason: emptyToUndefined(frontmatter.reason),
    });
    if (parsed.success) return { kind: "rule", rule: parsed.data };
    problems.push(...parsed.error.issues.map(issue => issue.message));
  }
  return { kind: "invalid", entry: { file, problem: problems.join("; "), ...(match !== undefined ? { match } : {}) } };
}

/** The readable auto-booking rules of `dir`, or of its not yet migrated `legacy` concepts: file → `savedRuleKey`. */
export function autoBookingRuleKeys(dir: string, legacy?: ReadonlyMap<string, string>): Map<string, string> {
  const files = legacy
    ? [...legacy].filter(([file]) => file.startsWith(`${AUTO_BOOKING_SUBDIR}/`)).map(([file, content]) => ({ file, inspected: inspectAutoBookingConcept(file, content) }))
    : inspectAutoBookingFolder(dir);
  return new Map(files.flatMap(({ file, inspected }) => inspected.kind === "rule" ? [[file, savedRuleKey(inspected.rule)] as const] : []));
}

function inspectAutoBookingFolder(dir: string): Array<{ file: string; inspected: ReturnType<typeof inspectAutoBookingConcept> }> {
  const subdir = resolve(dir, AUTO_BOOKING_SUBDIR);
  if (!existsSync(subdir)) return [];
  return readdirSync(subdir).sort().filter(name => name.endsWith(".md") && name !== "index.md").map(name => {
    const file = `${AUTO_BOOKING_SUBDIR}/${name}`;
    return { file, inspected: inspectAutoBookingConcept(file, readFileSync(resolve(subdir, name), "utf8")) };
  });
}

/**
 * The files a save of `input` may write: the ones that already hold this match and category (the owner may have
 * renamed them), else the default name. More than one means that nobody can tell which one is meant.
 */
function autoBookingRuleTargets(dir: string, input: { match: string; category?: string }): string[] {
  const holding = inspectAutoBookingFolder(dir)
    .filter(({ inspected }) => inspected.kind === "rule" && savedRuleKey(inspected.rule) === savedRuleKey(input)).map(({ file }) => file);
  return holding.length > 0 ? holding : [autoBookingConceptRelativeTarget(input.match, input.category)];
}

function readAutoBookingConcepts(dir: string, invalid: InvalidRuleFile[]): AccountingAutoBookingRule[] {
  const rules: AccountingAutoBookingRule[] = [];
  for (const { file, inspected } of inspectAutoBookingFolder(dir)) {
    if (inspected.kind === "ignored") {
      process.stderr.write(`WARNING: Ignoring ${file} in the accounting rules bundle: it has no frontmatter and is not a rule.\n`);
    } else if (inspected.kind === "rule") {
      rules.push(inspected.rule);
    } else {
      invalid.push(inspected.entry);
    }
  }
  return rules;
}

function readOwnerExpenseConcept(dir: string): AccountingRules["owner_expense_reimbursement"] {
  const file = resolve(dir, ...OWNER_EXPENSE_FILE);
  if (!existsSync(file)) return undefined;
  const { frontmatter, body } = parseFrontmatter(readFileSync(file, "utf8"));
  const rules: NonNullable<AccountingRules["owner_expense_reimbursement"]> = {};

  const mode = emptyToUndefined(frontmatter.default_vat_deduction_mode)?.toLowerCase();
  if (mode) {
    const parsed = ownerExpenseVatRuleSchema.safeParse({
      mode,
      ratio: parseOptionalRatio(frontmatter.default_vat_deduction_ratio),
    });
    if (parsed.success) {
      rules.default_vat_deduction_mode = parsed.data.mode;
      if (parsed.data.ratio !== undefined) {
        rules.default_vat_deduction_ratio = parsed.data.ratio;
      }
    }
  }

  const overrides: NonNullable<NonNullable<AccountingRules["owner_expense_reimbursement"]>["account_overrides"]> = {};
  for (const row of parseMarkdownTable(body.split(/\r?\n/))) {
    const accountId = row.expense_account;
    const parsed = ownerExpenseVatRuleSchema.safeParse({
      mode: row.vat_deduction_mode?.toLowerCase(),
      ratio: parseOptionalRatio(row.vat_deduction_ratio),
    });
    if (!accountId || !parsed.success) continue;
    overrides[accountId] = parsed.data;
  }
  if (Object.keys(overrides).length > 0) {
    rules.account_overrides = overrides;
  }

  return Object.keys(rules).length > 0 ? rules : undefined;
}

function readAnnualReportConcepts(dir: string): AccountingRules["annual_report"] {
  const settingsFile = resolve(dir, ...ANNUAL_REPORT_SETTINGS_FILE);
  const liabilityFile = resolve(dir, ...ANNUAL_REPORT_LIABILITY_FILE);
  const cashFlowFile = resolve(dir, ...ANNUAL_REPORT_CASHFLOW_FILE);

  let currentYearProfitAccount: number | undefined;
  if (existsSync(settingsFile)) {
    const { frontmatter } = parseFrontmatter(readFileSync(settingsFile, "utf8"));
    currentYearProfitAccount = parseOptionalInt(frontmatter.current_year_profit_account);
  }

  const liabilityClassification: Record<string, LiabilityClassificationRule> = {};
  if (existsSync(liabilityFile)) {
    const { body } = parseFrontmatter(readFileSync(liabilityFile, "utf8"));
    for (const row of parseMarkdownTable(body.split(/\r?\n/))) {
      const accountId = row.account_id;
      const classification = row.classification?.toLowerCase();
      if (!accountId || (classification !== "current" && classification !== "non_current")) continue;
      liabilityClassification[accountId] = classification;
    }
  }

  const cashFlowCategory: Record<string, CashFlowCategoryRule> = {};
  if (existsSync(cashFlowFile)) {
    const { body } = parseFrontmatter(readFileSync(cashFlowFile, "utf8"));
    for (const row of parseMarkdownTable(body.split(/\r?\n/))) {
      const accountId = row.account_id;
      const category = row.category?.toLowerCase();
      if (!accountId || (category !== "operating" && category !== "investing" && category !== "financing")) continue;
      cashFlowCategory[accountId] = category;
    }
  }

  if (
    currentYearProfitAccount === undefined &&
    Object.keys(liabilityClassification).length === 0 &&
    Object.keys(cashFlowCategory).length === 0
  ) {
    return undefined;
  }
  return {
    ...(currentYearProfitAccount !== undefined ? { current_year_profit_account: currentYearProfitAccount } : {}),
    ...(Object.keys(liabilityClassification).length > 0 ? { liability_classification: liabilityClassification } : {}),
    ...(Object.keys(cashFlowCategory).length > 0 ? { cash_flow_category: cashFlowCategory } : {}),
  };
}

function loadBundleRules(dir: string): LoadedAccountingRules {
  const invalid: InvalidRuleFile[] = [];
  const counterparties = readAutoBookingConcepts(dir, invalid);
  const rules = accountingRulesSchema.parse({
    auto_booking: counterparties.length > 0 ? { counterparties } : undefined,
    owner_expense_reimbursement: readOwnerExpenseConcept(dir),
    annual_report: readAnnualReportConcepts(dir),
  });
  return { rules, invalid };
}

// ---- Bundle writing -------------------------------------------------------

function stableShortHash(value: string): string {
  // FNV-1a 32-bit — deterministic, dependency-free, only used to disambiguate
  // degenerate slugs.
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function autoBookingConceptSlug(match: string, category?: string): string {
  const slugify = (value: string): string =>
    value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const normalized = normalizeAutoBookingRuleMatch(match);
  // The normalized match is already [a-z0-9], so distinct matches slugify to
  // distinct bases; only the degenerate empty case can collide. Disambiguate it
  // with a short stable hash so punctuation-only names cannot clobber each other.
  const base = slugify(normalized) || `rule-${stableShortHash(normalized || match)}`;
  const categorySlug = slugify(category ?? "");
  return categorySlug ? `${base}--${categorySlug}` : base;
}

function autoBookingConceptRelativeTarget(match: string, category?: string): string {
  return `${AUTO_BOOKING_SUBDIR}/${autoBookingConceptSlug(match, category)}.md`;
}

function compareCodePoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function findRuleMigrationConflicts(
  rules: AccountingAutoBookingRule[],
): Array<{ canonicalKey: string; sourceMatches: string[] }> {
  const sourcesByTarget = new Map<string, string[]>();

  for (const rule of rules) {
    const canonicalKey = autoBookingConceptRelativeTarget(rule.match, rule.category);
    const sourceMatches = sourcesByTarget.get(canonicalKey) ?? [];
    sourceMatches.push(rule.match);
    sourcesByTarget.set(canonicalKey, sourceMatches);
  }

  return [...sourcesByTarget.entries()]
    .filter(([, sourceMatches]) => sourceMatches.length > 1)
    .map(([canonicalKey, sourceMatches]) => ({
      canonicalKey,
      sourceMatches: [...sourceMatches].sort(compareCodePoints),
    }))
    .sort((a, b) => compareCodePoints(a.canonicalKey, b.canonicalKey));
}

function assertNoRuleMigrationConflicts(rules: AccountingRules): void {
  const conflicts = findRuleMigrationConflicts(rules.auto_booking?.counterparties ?? []);
  if (conflicts.length === 0) return;

  const details = conflicts
    .map(conflict =>
      `${conflict.canonicalKey} <= [${conflict.sourceMatches.map(source => JSON.stringify(source)).join(", ")}]`
    )
    .join("; ");
  throw new Error(
    `Normalized rule collision: ${details}. ` +
    "Resolve duplicate legacy rows so every normalized auto-booking target is unique before retrying migration.",
  );
}

function buildAutoBookingConcept(rule: AccountingAutoBookingRule): string {
  const oneLine = (value: string): string => value.replace(/[\r\n]+/g, " ").trim();
  const title = rule.category ? `${rule.match} — ${rule.category}` : rule.match;
  const body = rule.reason
    ? `Auto-booking rule for ${oneLine(rule.match)}. ${oneLine(rule.reason)}`
    : `Auto-booking rule for ${oneLine(rule.match)}.`;
  return buildConcept(
    [
      ["type", "SupplierBookingRule"],
      ["title", title],
      ["match", rule.match],
      ["category", rule.category],
      ["purchase_article_id", rule.purchase_article_id],
      ["purchase_account_id", rule.purchase_account_id],
      ["purchase_account_dimensions_id", rule.purchase_account_dimensions_id],
      ["liability_account_id", rule.liability_account_id],
      ["vat_rate_dropdown", rule.vat_rate_dropdown],
      ["reversed_vat_id", rule.reversed_vat_id],
      ["reason", rule.reason],
      ["timestamp", isoNow()],
    ],
    body,
  );
}

function writeAutoBookingConcept(
  dir: string, rule: AccountingAutoBookingRule, rel = autoBookingConceptRelativeTarget(rule.match, rule.category),
): { file: string; rel: string; action: "inserted" | "updated" } {
  const file = resolve(dir, rel);
  const action: "inserted" | "updated" = existsSync(file) ? "updated" : "inserted";
  mkdirSync(dirname(file), { recursive: true, mode: PRIVATE_DIR_MODE });
  writeFileSync(file, buildAutoBookingConcept(rule), PRIVATE_FILE_OPTIONS);
  return { file, rel, action };
}

function buildOwnerExpenseConcept(oe: NonNullable<AccountingRules["owner_expense_reimbursement"]>): string {
  const overrides = oe.account_overrides ?? {};
  const rows = Object.entries(overrides).map(([account, rule]) => [
    account,
    rule.mode,
    rule.ratio !== undefined ? String(rule.ratio) : "",
  ]);
  const body = rows.length > 0
    ? `# Schema\n\n${buildMarkdownTable(["expense_account", "vat_deduction_mode", "vat_deduction_ratio"], rows)}`
    : "";
  return buildConcept(
    [
      ["type", "OwnerExpenseVatPolicy"],
      ["title", "Owner expense VAT deduction policy"],
      ["default_vat_deduction_mode", oe.default_vat_deduction_mode],
      ["default_vat_deduction_ratio", oe.default_vat_deduction_ratio],
      ["timestamp", isoNow()],
    ],
    body,
  );
}

/** One renderer for migration and the import preview that precedes it. */
function legacyConcepts(rules: AccountingRules): Map<string, string> {
  const files = new Map<string, string>();
  for (const rule of rules.auto_booking?.counterparties ?? []) {
    files.set(autoBookingConceptRelativeTarget(rule.match, rule.category), buildAutoBookingConcept(rule));
  }
  if (rules.owner_expense_reimbursement) {
    files.set(OWNER_EXPENSE_FILE.join("/"), buildOwnerExpenseConcept(rules.owner_expense_reimbursement));
  }
  const ar = rules.annual_report;
  if (!ar) return files;

  if (ar.current_year_profit_account !== undefined) {
    const rel = ANNUAL_REPORT_SETTINGS_FILE.join("/");
    files.set(rel, buildConcept(
      [
        ["type", "AnnualReportSetting"],
        ["title", "Annual report settings"],
        ["current_year_profit_account", ar.current_year_profit_account],
        ["timestamp", isoNow()],
      ],
      "",
    ));
  }

  if (ar.liability_classification && Object.keys(ar.liability_classification).length > 0) {
    const rel = ANNUAL_REPORT_LIABILITY_FILE.join("/");
    const rows = Object.entries(ar.liability_classification).map(([account, classification]) => [account, classification]);
    files.set(rel, buildConcept(
      [
        ["type", "LiabilityClassification"],
        ["title", "Liability maturity classification overrides"],
        ["timestamp", isoNow()],
      ],
      `# Schema\n\n${buildMarkdownTable(["account_id", "classification"], rows)}`,
    ));
  }

  if (ar.cash_flow_category && Object.keys(ar.cash_flow_category).length > 0) {
    const rel = ANNUAL_REPORT_CASHFLOW_FILE.join("/");
    const rows = Object.entries(ar.cash_flow_category).map(([account, category]) => [account, category]);
    files.set(rel, buildConcept(
      [
        ["type", "CashFlowCategory"],
        ["title", "Cash flow statement category overrides"],
        ["timestamp", isoNow()],
      ],
      `# Schema\n\n${buildMarkdownTable(["account_id", "category"], rows)}`,
    ));
  }

  return files;
}

/** A migration stages all existing bundle contents, including non-rule state. */
function migrationEntryIsDirectory(path: string): boolean {
  const entry = lstatSync(path);
  if (!entry.isDirectory() && !entry.isFile()) throw new Error("Cannot safely migrate a bundle containing links or special files.");
  return entry.isDirectory();
}

function checkMigrationTree(path: string): void {
  if (!migrationEntryIsDirectory(path)) return;
  for (const child of readdirSync(path)) checkMigrationTree(resolve(path, child));
}

/** Match ensureBundle without writing or archiving anything during a dry run. */
export function pendingLegacyRules(bundle: { dir: string; legacyFile: string }) {
  if (bundleHasConcepts(bundle.dir) || !existsSync(bundle.legacyFile)) return undefined;
  if (lstatSync(bundle.dir, { throwIfNoEntry: false })) checkMigrationTree(bundle.dir);
  const bytes = readFileSync(bundle.legacyFile);
  const rules = parseMarkdownRules(bytes.toString("utf8"));
  assertNoRuleMigrationConflicts(rules);
  return { digest: createHash("sha256").update(bytes).digest("hex"), concepts: legacyConcepts(rules) };
}

function scaffoldBundle(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE });
  const logFile = resolve(dir, "log.md");
  if (!existsSync(logFile)) {
    writeFileSync(logFile, "# Log\n", PRIVATE_FILE_OPTIONS);
  }
}

function regenerateBundleIndex(dir: string): void {
  const lines: string[] = [
    "---",
    `okf_version: "${OKF_VERSION}"`,
    "type: Index",
    "title: Accounting knowledge",
    "---",
    "",
    "# Accounting knowledge",
    "",
    "Company-specific accounting knowledge the ledger cannot prove by itself, in Open Knowledge Format (OKF) v0.1.",
    "",
  ];
  for (const rel of listBundleMarkdownFiles(dir).sort()) {
    if (rel === "index.md" || rel === "log.md") continue;
    const { frontmatter } = parseFrontmatter(readFileSync(resolve(dir, rel), "utf8"));
    const title = frontmatter.title || rel;
    const type = frontmatter.type || "Concept";
    lines.push(`- [${title}](${bundleRelativeLink(rel)}) — ${type}`);
  }
  lines.push("");
  writeFileSync(resolve(dir, "index.md"), lines.join("\n"), PRIVATE_FILE_OPTIONS);
}

function appendBundleLog(dir: string, messages: string[]): void {
  if (messages.length === 0) return;
  const logFile = resolve(dir, "log.md");
  const existing = existsSync(logFile) ? readFileSync(logFile, "utf8") : "# Log\n";
  const lines = existing.split(/\r?\n/);
  const date = isoNow().slice(0, 10);
  const entries = messages.map(message => `- ${message}`);

  let titleIndex = lines.findIndex(line => line.trim() === "# Log");
  if (titleIndex === -1) {
    lines.unshift("# Log", "");
    titleIndex = 0;
  }
  const firstHeadingIndex = lines.findIndex((line, i) => i > titleIndex && /^##\s+/.test(line.trim()));
  if (firstHeadingIndex !== -1 && lines[firstHeadingIndex]!.trim() === `## ${date}`) {
    lines.splice(firstHeadingIndex + 1, 0, ...entries);
  } else {
    lines.splice(titleIndex + 1, 0, "", `## ${date}`, ...entries);
  }
  writeFileSync(logFile, `${lines.join("\n").replace(/\s+$/, "")}\n`, PRIVATE_FILE_OPTIONS);
}

/**
 * Convert a legacy single-file `accounting-rules.md` into an OKF bundle.
 * Non-destructive: the legacy file is moved aside to `<file>.migrated` so it
 * cannot silently diverge from the bundle, never deleted. Exported for tooling
 * and tests.
 */
type MigrationResult = {
  migrated: boolean;
  source: string;
  bundle: string;
  counterparties: number;
  files: string[];
};

export function migrateLegacyRulesToBundle(legacyFile: string, dir: string): MigrationResult {
  if (existsSync(legacyFile)) {
    let preflightRules: AccountingRules | undefined;
    try {
      preflightRules = parseMarkdownRules(readFileSync(legacyFile, "utf-8"));
    } catch {
      // Preserve the locked path's existing unreadable/invalid-source warning
      // and refusal semantics rather than duplicating diagnostics here.
    }
    if (preflightRules) assertNoRuleMigrationConflicts(preflightRules);
  }
  return withBundleLock(dir, () => migrateLegacyRulesToBundleLocked(legacyFile, dir));
}

function migrateLegacyRulesToBundleLocked(legacyFile: string, dir: string): MigrationResult {
  // Parse strictly so we can tell "legacy file genuinely empty" from "could not
  // read/parse it". We must never archive the only source after a failure.
  const legacyExists = existsSync(legacyFile);
  let rules: AccountingRules = {};
  let parsedCleanly = false;
  let parseError = "";
  try {
    rules = legacyExists ? parseMarkdownRules(readFileSync(legacyFile, "utf-8")) : {};
    parsedCleanly = true;
  } catch (error) {
    parseError = error instanceof Error ? error.message : String(error);
    process.stderr.write(`WARNING: Could not migrate accounting rules from ${legacyFile}: ${parseError}\n`);
  }
  // Data-safety gate: a legacy file that exists but could not be read/parsed may
  // hold rules we cannot see. Refuse to build an (empty) bundle that would
  // permanently shadow it — failing the write loudly is far safer for accounting
  // data than silently stranding the source. The operator fixes/moves it first.
  if (legacyExists && !parsedCleanly) {
    throw new Error(
      `Refusing to migrate ${legacyFile}: it exists but could not be read or parsed (${parseError}). ` +
      "Fix or move that file before writing accounting rules, so its contents are not lost.",
    );
  }
  assertNoRuleMigrationConflicts(rules);
  const counterparties = rules.auto_booking?.counterparties ?? [];

  const buildInto = (target: string): string[] => {
    scaffoldBundle(target);
    const concepts = legacyConcepts(rules);
    for (const [rel, content] of concepts) {
      const file = resolve(target, rel);
      mkdirSync(dirname(file), { recursive: true, mode: PRIVATE_DIR_MODE });
      writeFileSync(file, content, PRIVATE_FILE_OPTIONS);
    }
    regenerateBundleIndex(target);
    return [...concepts.keys()];
  };

  let files: string[];
  if (existsSync(dir) && bundleHasConcepts(dir)) {
    // `dir` is already an authoritative bundle (has real concepts). Merge the
    // legacy-derived concepts in place (writeAutoBookingConcept upserts by slug)
    // rather than replacing real concept files wholesale. The normal save path
    // never reaches here (ensureBundle returns early for an authoritative dir);
    // this only guards a direct migrateLegacyRulesToBundle() call from tooling.
    files = buildInto(dir);
  } else {
    // New or non-authoritative (reserved-only / empty) `dir`: build the bundle
    // fully in a staging sibling, then expose it via an atomic rename, so an
    // interrupted migration can never leave a half-written bundle that a later
    // run would treat as authoritative (and shadow the still-present legacy file).
    // Staging is a sibling of `dir` (same parent → same filesystem → atomic rename).
    const staging = `${dir}.migrating`;
    if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
    // A folder without rule concepts can still hold live state stores,
    // migration markers and other connections' private subdirectories.
    if (existsSync(dir)) {
      cpSync(dir, staging, {
        recursive: true, preserveTimestamps: true,
        filter: source => {
          migrationEntryIsDirectory(source);
          return true;
        },
      });
    }
    files = buildInto(staging);
    if (existsSync(dir)) {
      // Reserved-only/empty dir exists: we cannot rename onto a non-empty dir, so
      // move it aside, swap in the finished bundle, then drop the backup. A crash
      // mid-swap leaves `dir` intact or briefly absent (backup recoverable), never
      // a partially built bundle.
      const backup = `${dir}.replacing`;
      if (existsSync(backup)) rmSync(backup, { recursive: true, force: true });
      renameSync(dir, backup);
      try {
        renameSync(staging, dir);
      } catch (error) {
        renameSync(backup, dir); // roll back to the original directory
        throw error;
      }
      rmSync(backup, { recursive: true, force: true });
    } else {
      renameSync(staging, dir);
    }
  }

  // Archive the legacy file only after the bundle is in place AND only when it
  // was read/parsed cleanly, so a read/parse failure never moves the only
  // source aside and silently empties the rules.
  if (parsedCleanly && existsSync(legacyFile)) {
    const archived = `${legacyFile}.migrated`;
    try {
      if (!existsSync(archived)) {
        renameSync(legacyFile, archived);
      }
    } catch {
      // Leave the legacy file in place if it cannot be moved; the authoritative
      // bundle still takes precedence on the next read.
    }
  }

  appendBundleLog(dir, [
    `migrated ${counterparties.length} auto-booking rule(s) and ${files.length} concept file(s) from ${legacyFile}`,
  ]);
  regenerateBundleIndex(dir);

  return { migrated: true, source: legacyFile, bundle: dir, counterparties: counterparties.length, files };
}

function ensureBundle(dir: string, legacyFile: string): void {
  // An authoritative bundle (has real concepts) is ready to write to as-is.
  if (bundleHasConcepts(dir)) return;
  // Otherwise, if a legacy file still holds rules, migrate them in first so they
  // are never lost — even when a bare/reserved-only bundle dir already exists.
  if (existsSync(legacyFile)) {
    migrateLegacyRulesToBundle(legacyFile, dir);
    return;
  }
  // No legacy and no concepts: make sure a writable scaffold exists.
  if (isInitializedBundle(dir)) return;
  scaffoldBundle(dir);
  regenerateBundleIndex(dir);
}

function saveAutoBookingRuleToBundle(rule: AccountingAutoBookingRule, dir: string): {
  path: string;
  action: "inserted" | "updated";
  match: string;
  category?: string;
} {
  const targets = autoBookingRuleTargets(dir, rule);
  if (targets.length > 1) throw new Error(`Nothing was saved. Several files hold this booking rule: ${targets.join(", ")}.`);
  const { file, rel, action } = writeAutoBookingConcept(dir, rule, targets[0]);
  appendBundleLog(dir, [
    `${action} ${rel} (match: ${rule.match}${rule.category ? `, category: ${rule.category}` : ""})`,
  ]);
  regenerateBundleIndex(dir);
  resetAccountingRulesCache();
  return { path: file, action, match: rule.match, category: rule.category };
}

// ---- Browsable knowledge surface (for MCP resource exposure) --------------

export const ACCOUNTING_KNOWLEDGE_URI_BASE = "earveldaja://accounting_knowledge";

export interface AccountingKnowledgeConcept {
  /** Bundle-relative path, e.g. "auto-booking/openai--saas-subscriptions.md". */
  rel: string;
  /** Full MCP resource URI for this concept. */
  uri: string;
  title: string;
  description: string;
  type: string;
}

export interface AccountingKnowledgeOverview {
  /** `bundle` when an OKF bundle exists, `legacy-file` for the single-file
   *  store, `empty` when nothing has been written yet. */
  mode: "bundle" | "legacy-file" | "empty";
  /** Bundle directory or legacy file path that backs the knowledge. */
  root: string;
  /** Markdown to return for the top-level knowledge resource (the bundle
   *  `index.md`, the legacy file, or a short placeholder). */
  indexMarkdown: string;
  /** Individually addressable concept files (bundle mode only). */
  concepts: AccountingKnowledgeConcept[];
}

const EMPTY_KNOWLEDGE_NOTE = `# Accounting knowledge

No company-specific accounting knowledge has been recorded yet. Rules are created
on approval via \`save_auto_booking_rule\` and stored as an Open Knowledge Format
(OKF) v0.1 bundle. Until then, bookings rely on supplier history and reference data.
`;

function accountingKnowledgeConceptUri(rel: string): string {
  // Percent-encode each path segment (bundles are human-editable, so a concept
  // filename may contain spaces or reserved characters); slashes stay literal.
  const encoded = rel.replace(/\\/g, "/").split("/").map(encodeURIComponent).join("/");
  return `${ACCOUNTING_KNOWLEDGE_URI_BASE}/${encoded}`;
}

/** Lists the knowledge bundle for browsing as MCP resources. Read-only. */
export function getAccountingKnowledgeOverview(): AccountingKnowledgeOverview {
  const storage = resolveStorage();

  // Use the same authoritative test as loadAccountingRules()/getAccountingRulesPath():
  // a reserved-only bundle (index/log, no concepts) must NOT be surfaced as the
  // source while a legacy file still holds the rules the booking logic reads.
  if (storage.mode === "bundle" && bundleHasConcepts(storage.dir)) {
    const concepts: AccountingKnowledgeConcept[] = [];
    for (const raw of listBundleMarkdownFiles(storage.dir).sort()) {
      const rel = raw.replace(/\\/g, "/");
      if (rel === "index.md") continue;
      const { frontmatter } = parseFrontmatter(readFileSync(resolve(storage.dir, raw), "utf8"));
      const type = frontmatter.type || (rel === "log.md" ? "Log" : "Concept");
      concepts.push({
        rel,
        uri: accountingKnowledgeConceptUri(rel),
        title: frontmatter.title || rel,
        description: frontmatter.description || type,
        type,
      });
    }
    const indexFile = resolve(storage.dir, "index.md");
    const indexMarkdown = existsSync(indexFile)
      ? readFileSync(indexFile, "utf8")
      : EMPTY_KNOWLEDGE_NOTE;
    return { mode: "bundle", root: storage.dir, indexMarkdown, concepts };
  }

  const legacyFile = storage.mode === "file" ? storage.file : storage.legacyFile;
  if (existsSync(legacyFile)) {
    return {
      mode: "legacy-file",
      root: legacyFile,
      indexMarkdown: readFileSync(legacyFile, "utf8"),
      concepts: [],
    };
  }

  return {
    mode: "empty",
    root: storage.mode === "file" ? storage.file : storage.dir,
    indexMarkdown: EMPTY_KNOWLEDGE_NOTE,
    concepts: [],
  };
}

/**
 * Reads a single concept file from the knowledge bundle by its bundle-relative
 * path. Returns `undefined` for anything that is not a `.md` file inside the
 * bundle. Hardened against path traversal: the resolved path (symlinks
 * included) must stay within the bundle directory.
 */
export function readAccountingKnowledgeConcept(rel: string): { rel: string; text: string } | undefined {
  const storage = resolveStorage();
  if (storage.mode !== "bundle" || !bundleHasConcepts(storage.dir)) return undefined;

  const cleaned = rel.replace(/^\/+/, "");
  if (!cleaned || cleaned.includes("\0") || !cleaned.endsWith(".md")) return undefined;

  try {
    const resolved = resolve(storage.dir, cleaned);
    const relCheck = relative(storage.dir, resolved);
    if (relCheck.startsWith("..") || isAbsolute(relCheck)) return undefined;
    if (!existsSync(resolved)) return undefined;

    // Re-check containment after resolving symlinks (matches the file-read
    // posture used elsewhere in the server).
    const realBase = realpathSync(storage.dir);
    const realTarget = realpathSync(resolved);
    const relReal = relative(realBase, realTarget);
    if (relReal.startsWith("..") || isAbsolute(relReal)) return undefined;
    if (!realTarget.endsWith(".md")) return undefined;

    return { rel: relCheck.replace(/\\/g, "/"), text: readFileSync(realTarget, "utf8") };
  } catch {
    // Any fs/path error (null bytes, races, permission) is treated as "not found"
    // rather than leaking an internal error through the resource handler.
    return undefined;
  }
}

// ---- Company data transfer (export / import) -------------------------------

/**
 * Bundle-relative rule file paths a company export may carry: the reserved
 * index/log plus the concept files this module writes. Anything else in the
 * bundle dir (other connections' hashed subdirs, stray files) is never
 * exported and an import naming it is refused.
 */
const TRANSFERABLE_RULE_FILE = /^(?:index\.md|log\.md|owner-expense\/policy\.md|annual-report\/(?:settings|liability-classification|cash-flow-category)\.md|lightyear\/booking-frequency\.md|auto-booking\/[a-z0-9][a-z0-9-]{0,160}\.md)$/;

export function isTransferableRuleFile(rel: string): boolean {
  return TRANSFERABLE_RULE_FILE.test(rel);
}

/** The active bundle (dir + sibling legacy file); null in single-file EARVELDAJA_RULES_FILE mode. */
export function resolveActiveRulesBundle(): { dir: string; legacyFile: string } | null {
  const storage = resolveStorage();
  return storage.mode === "bundle" ? { dir: storage.dir, legacyFile: storage.legacyFile } : null;
}

/** Transferable rule files of a bundle dir, "/"-separated and sorted; [] when the dir is absent. */
export function listTransferableRuleFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return listBundleMarkdownFiles(dir)
    .map(rel => rel.replace(/\\/g, "/"))
    .filter(isTransferableRuleFile)
    .sort();
}

/** Frontmatter fields and table rows of a rule file, for row-level import diffs. */
export function parseRuleFileContent(content: string): { frontmatter: Record<string, string>; rows: Array<Record<string, string>> } {
  const { frontmatter, body } = parseFrontmatter(content);
  return { frontmatter, rows: parseMarkdownTable(body.split(/\r?\n/)) };
}

/**
 * Write imported rule files into the bundle. The caller holds the bundle lock.
 * A legacy single file is migrated first (never lost), each file is written
 * atomically 0600 (never through a symlink), then the log gets one entry per
 * message and index.md is regenerated.
 */
export function writeImportedRuleFiles(
  bundle: { dir: string; legacyFile: string },
  files: ReadonlyArray<{ rel: string; content: string }>,
  messages: string[],
  onWritten?: (rel: string) => void,
): void {
  ensureBundle(bundle.dir, bundle.legacyFile);
  for (const file of files) {
    if (!isTransferableRuleFile(file.rel) || file.rel === "index.md" || file.rel === "log.md") {
      throw new Error(`Refusing to import rule file ${file.rel}.`);
    }
    const target = resolve(bundle.dir, file.rel);
    const parent = dirname(target);
    mkdirSync(parent, { recursive: true, mode: PRIVATE_DIR_MODE });
    const relParent = relative(realpathSync(bundle.dir), realpathSync(parent));
    if (relParent.startsWith("..") || isAbsolute(relParent)) {
      throw new Error(`Refusing to import rule file ${file.rel}: its folder resolves outside the rules bundle.`);
    }
    writePrivateFile(target, file.content);
    onWritten?.(file.rel);
  }
  appendBundleLog(bundle.dir, messages);
  regenerateBundleIndex(bundle.dir);
  resetAccountingRulesCache();
}
