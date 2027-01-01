import { createHash } from "node:crypto";
import { canonicalPlanJson } from "../plan-canonicalization.js";
import type { ApiContext } from "../tools/crud/shared.js";
import type { Journal, Transaction } from "../types/api.js";

// Verified payment allocations and settlement links, kept between reports so
// that the next month does not read every payment again. Lists never carry
// them, so each costs one request.
//
// A remembered detail is used only while its list row and journals are
// identical. Checked live 2027-01-01: cancelling and confirming a payment
// again keeps the journal ID and number but always creates new posting IDs.
// Without posting IDs there is no such proof and nothing is remembered.
const maxBytes = 16 * 1024 * 1024;
interface Memory { bytes: number; rows: Map<string, { evidence: string; json: string; bytes: number }> }
let memories = new WeakMap<ApiContext["transactions"], Memory>();

/** For clear_cache and an explicit `fresh`: read every detail again, of one company or of all. */
export function forgetVerifiedDetails(connection?: ApiContext["transactions"]): void {
  if (connection) memories.delete(connection);
  else memories = new WeakMap();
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
  const row = evidence && memories.get(connection)?.rows.get(key);
  return row && row.evidence === evidence ? JSON.parse(row.json) as T : undefined;
}

export function rememberDetail(connection: ApiContext["transactions"], key: string, evidence: string | undefined, value: unknown): void {
  if (!evidence) return;
  let memory = memories.get(connection);
  const json = JSON.stringify(value);
  const bytes = Buffer.byteLength(json) + key.length + 128;
  if (!memory || memory.bytes + bytes > maxBytes) memories.set(connection, memory = { bytes: 0, rows: new Map() });
  memory.bytes += bytes - (memory.rows.get(key)?.bytes ?? 0);
  memory.rows.set(key, { evidence, json, bytes });
}
