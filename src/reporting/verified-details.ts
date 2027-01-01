import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { getBundleRecordIdentity } from "../accounting-rules.js";
import { getGlobalConfigDir, isSecurePrivateFile, writePrivateFile } from "../config.js";
import { addUtcDays } from "../date-utils.js";
import { isStrictDate } from "../strict-date.js";
import { todayInTallinn } from "../local-date.js";
import { asUpkeep } from "../invocation-stop.js";
import { isRecord } from "../record-utils.js";
import { canonicalPlanJson } from "../plan-canonicalization.js";
import type { ApiContext } from "../tools/crud/shared.js";
import type { Journal, Transaction } from "../types/api.js";

// Verified payment allocations and settlement links, kept between reports and
// server starts so that the next month does not read every payment again.
// Lists never carry them, so each costs one request.
//
// A remembered detail is used only while its list row and journals are
// identical. Checked live 2027-01-01: cancelling and confirming a payment
// again keeps the journal ID and number but always creates new posting IDs.
// Without posting IDs there is no such proof and nothing is remembered.
//
// The file is a cache: losing it costs requests, never correctness. It lies in
// the private config folder, not in the rules bundle, which may be shared.
const maxBytes = 16 * 1024 * 1024;
/** Raise when the format or the verification of a detail changes: older files are then ignored. */
const storeVersion = 1;
/** A safety net: every detail is read again at least this often. */
const maxAgeDays = 90;
interface Row { evidence: string; json: string; bytes: number; day: string }
interface Memory { identity: string; bytes: number; rows: Map<string, Row>; unsaved: boolean }
let memories = new WeakMap<ApiContext["transactions"], Memory>();
/** Files that should have been deleted but could not be: never read, only replaced. */
const discarded = new Set<string>();

/** Verified on a day that is neither in the future nor too long ago. */
const isCurrent = (day: unknown) => typeof day === "string" && isStrictDate(day) &&
  day <= todayInTallinn() && day > addUtcDays(todayInTallinn(), -maxAgeDays);
const onDisk = () => process.env.EARVELDAJA_DISABLE_VERIFIED_STORE !== "1";
const storeDir = () => resolve(getGlobalConfigDir(), "verified-payments");
const storeFile = (identity: string) => resolve(storeDir(), createHash("sha256").update(identity).digest("hex") + ".json");

/** For clear_cache and an explicit `fresh`: read every detail again, of the active company or of all. */
export function forgetVerifiedDetails(all = false): void {
  memories = new WeakMap();
  let files = [storeFile(getBundleRecordIdentity().stableIdentity)];
  if (all) {
    try {
      files = readdirSync(storeDir()).filter(name => /^[0-9a-f]{64}\.json$/.test(name)).map(name => resolve(storeDir(), name));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") reportStore("list", error);
    }
  }
  for (const file of files) {
    try {
      rmSync(file, { force: true });
    } catch (error) {
      discarded.add(file);
      reportStore("delete", error);
    }
  }
}

function reportStore(action: string, error: unknown): void {
  process.stderr.write(`WARNING: Could not ${action} the verified payment store (${(error as NodeJS.ErrnoException)?.code ?? "invalid"}). Reports read the payments again.\n`);
}

const isId = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

function validValue(key: string, value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return key.startsWith("payment/")
    ? value.length > 0 && value.every(item => isRecord(item) && isId(item.accounts_id))
    : value.every(isId);
}

function readStore(identity: string): Map<string, Row> {
  const rows = new Map<string, Row>();
  const file = storeFile(identity);
  if (!onDisk() || discarded.has(file) || !existsSync(file) || !isSecurePrivateFile(file, "verified payment store")) return rows;
  try {
    if (statSync(file).size > 2 * maxBytes) throw new Error("too large");
    const stored: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!isRecord(stored) || stored.version !== storeVersion || stored.identity !== identity || !Array.isArray(stored.rows)) return rows;
    for (const row of stored.rows) {
      if (!Array.isArray(row)) continue;
      const [key, evidence, day, value] = row as unknown[];
      if (typeof key !== "string" || !/^(payment|sale|purchase)\/\d+$/.test(key) || typeof evidence !== "string" ||
        !isCurrent(day) || !validValue(key, value)) continue;
      const json = JSON.stringify(value);
      rows.set(key, { evidence, json, day: day as string, bytes: Buffer.byteLength(json) + key.length + 128 });
    }
  } catch (error) {
    rows.clear();
    reportStore("read", error);
  }
  return rows;
}

function open(connection: ApiContext["transactions"]): Memory {
  const identity = getBundleRecordIdentity().stableIdentity;
  let memory = memories.get(connection);
  if (!memory || memory.identity !== identity) {
    const rows = readStore(identity);
    memory = { identity, rows, bytes: [...rows.values()].reduce((sum, row) => sum + row.bytes, 0), unsaved: false };
    memories.set(connection, memory);
  }
  return memory;
}

/** Write what this report verified. Another server of the same company may have added rows meanwhile: keep them. */
export function saveVerifiedDetails(connection: ApiContext["transactions"]): void {
  const memory = memories.get(connection);
  if (!memory?.unsaved || !onDisk()) return;
  memory.unsaved = false;
  try {
    const rows = readStore(memory.identity);
    for (const [key, row] of memory.rows) rows.set(key, row);
    let bytes = 0;
    const kept = [...rows].reverse().filter(([, row]) => (bytes += row.bytes) <= maxBytes).reverse();
    const file = storeFile(memory.identity);
    asUpkeep(() => writePrivateFile(file, `{"version":${storeVersion},"identity":${JSON.stringify(memory.identity)},"rows":[` +
      kept.map(([key, row]) => `[${JSON.stringify(key)},${JSON.stringify(row.evidence)},${JSON.stringify(row.day)},${row.json}]`).join(",\n") + "]}\n"));
    discarded.delete(file);
  } catch (error) {
    reportStore("write", error);
  }
}

/** Identifies the exact state of a row; undefined when its journals cannot prove it. */
export function detailEvidence(identity: string, row: object, journals: readonly Journal[] | undefined): string | undefined {
  if (!journals?.length || !journals.every(j => Number.isSafeInteger(j.id) && j.postings?.length &&
    j.postings.every(p => Number.isSafeInteger(p.id) && p.id! > 0))) return undefined;
  const hash = createHash("sha256").update(canonicalPlanJson([identity, row]));
  for (const text of journals.map(j => canonicalPlanJson(j)).sort()) hash.update("\n" + text);
  return hash.digest("hex");
}

/** Evidence of a payment's allocations: its own row and its registration journals. */
export function paymentEvidence(identity: string, journals: readonly Journal[]): (tx: Transaction) => string | undefined {
  const registrations = new Map<number, Journal[]>();
  for (const j of journals) {
    if (!j.registered || j.is_deleted || j.operation_type !== "TRANSACTION" || j.operations_id == null) continue;
    const rows = registrations.get(j.operations_id);
    if (rows) rows.push(j); else registrations.set(j.operations_id, [j]);
  }
  return tx => detailEvidence(identity, tx, registrations.get(tx.id!));
}

export const paymentKey = (tx: Transaction) => "payment/" + tx.id;

export function recallDetail<T>(connection: ApiContext["transactions"], key: string, evidence: string | undefined): T | undefined {
  const row = evidence && open(connection).rows.get(key);
  return row && row.evidence === evidence && isCurrent(row.day) ? JSON.parse(row.json) as T : undefined;
}

export function rememberDetail(connection: ApiContext["transactions"], key: string, evidence: string | undefined, value: unknown[]): void {
  if (!evidence) return;
  const memory = open(connection);
  // Names and titles are not needed to verify a balance, so they are not kept.
  const json = JSON.stringify(value, (name, field: unknown) => name === "client_name" || name === "journals_title" ? undefined : field);
  const bytes = Buffer.byteLength(json) + key.length + 128;
  if (memory.bytes + bytes > maxBytes) {
    memory.bytes = 0;
    memory.rows.clear();
  }
  memory.bytes += bytes - (memory.rows.get(key)?.bytes ?? 0);
  memory.rows.set(key, { evidence, json, bytes, day: todayInTallinn() });
  memory.unsaved = true;
}
