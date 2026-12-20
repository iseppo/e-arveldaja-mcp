import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { decodeInvoiceStatusCritical } from "../api/critical-codecs.js";
import { classifyMutationFailure } from "../mutation-outcome.js";
import { canonicalPlanJson } from "../plan-canonicalization.js";
import type { RuntimeSafetyContext } from "../runtime-safety-context.js";
import type { SaleInvoice } from "../types/api.js";
import { withSaleInvoiceLock } from "./invoice-lock.js";

// Sale-invoice edits whose result a confirmation has not seen (live 2026-12,
// GEAR N01: update and confirm sent together, the update failed, the old
// content was confirmed). In process only; a restart clears it.
//
// Each record belongs to one ledger scope: API server + connection, plus the
// ledger identity when known (tax reference, VAT number or verified company),
// so two API keys of one company share a hold and another company's invoice
// with the same id neither clears nor sets it. An edit is admitted (pending)
// synchronously when its call starts, before it queues for withSaleInvoiceLock,
// and settles under that lock.
//
// A confirm is refused when, for a record of its scope:
// - the last edit did not apply (refused, rejected, unknown outcome) and no
//   fresh read started after it has shown that invoice as a PROJECT draft;
// - an edit is still pending, settled, or its hold was released by a read
//   after the confirm was requested (it was asked for without seeing them).

export type SaleInvoiceEditOutcome = "applied" | "failed" | "unknown";

export interface SaleInvoiceEditScope {
  /** API server + connection fingerprint. */
  readonly connection: string;
  /** API server + ledger identity, when known. */
  readonly ledger?: string;
}

interface EditRecord {
  readonly connection: string;
  ledger?: string;
  pending: number;
  settledAt: number;
  releasedAt: number;
  unapplied?: { readonly at: number; readonly outcome: "failed" | "unknown" };
}

let clock = 0;
const records = new Map<number, EditRecord[]>();

function matches(record: EditRecord, scope: SaleInvoiceEditScope): boolean {
  return record.connection === scope.connection || (record.ledger !== undefined && record.ledger === scope.ledger);
}

function matching(id: number, scope: SaleInvoiceEditScope): EditRecord[] {
  return (records.get(id) ?? []).filter(record => matches(record, scope));
}

/** A point in the edit order: take it before a read or when a confirm is requested. */
export function saleInvoiceEditClock(): number {
  return ++clock;
}

/** The connection part of the scope, synchronously (for admission). */
export function saleInvoiceConnectionScope(runtime: RuntimeSafetyContext | undefined): SaleInvoiceEditScope {
  const scope = runtime?.getActiveScope();
  return { connection: `${scope?.baseUrl ?? "?"}|${scope?.connectionFingerprint ?? "unscoped"}` };
}

/** The full scope: connection plus ledger identity when it can be established. */
export async function saleInvoiceEditScope(
  runtime: RuntimeSafetyContext | undefined,
  api: { readonly readonly?: { getVatInfo?: () => Promise<{ tax_refnumber?: string | null; vat_number?: string | null } | undefined> } },
): Promise<SaleInvoiceEditScope> {
  const base = saleInvoiceConnectionScope(runtime);
  let company: string | undefined;
  try {
    const vat = await api.readonly?.getVatInfo?.();
    const tax = vat?.tax_refnumber?.trim();
    const vatNumber = vat?.vat_number?.trim();
    company = tax ? `tax:${tax}` : vatNumber ? `vat:${vatNumber}` : undefined;
  } catch { /* identity unknown: the connection alone scopes the record */ }
  const verified = runtime?.getActiveScope().verifiedCompanyIdentity;
  company ??= verified ? `company:${verified}` : undefined;
  const baseUrl = runtime?.getActiveScope().baseUrl ?? "?";
  return company ? { ...base, ledger: `${baseUrl}|${company}` } : base;
}

const tracking = new AsyncLocalStorage<ReadonlyMap<number, { outcome?: SaleInvoiceEditOutcome }>>();

function thrownOutcome(error: unknown): SaleInvoiceEditOutcome {
  return classifyMutationFailure(error) === "indeterminate" ? "unknown" : "failed";
}

/**
 * Run one sale-invoice edit: admitted now (before queueing), run under the
 * invoice lock, settled with its outcome. Nested within an edit of the same
 * invoice (the guided façade around its operation) it only reports its
 * outcome to the outer edit, which settles once. An outer edit whose inner
 * operation never ran (an early refusal) settles as failed.
 */
export function runTrackedSaleInvoiceEdit<T>(
  id: number,
  scope: { readonly admission: SaleInvoiceEditScope; readonly resolve: () => Promise<SaleInvoiceEditScope> },
  run: () => Promise<T>,
  outcomeOf: (result: T) => SaleInvoiceEditOutcome,
): Promise<T> {
  const outer = tracking.getStore()?.get(id);
  if (outer) {
    return run().then(
      result => { outer.outcome = outcomeOf(result); return result; },
      error => { outer.outcome = thrownOutcome(error); throw error; },
    );
  }
  const list = records.get(id) ?? [];
  records.set(id, list);
  let record = list.find(candidate => candidate.connection === scope.admission.connection);
  if (!record) {
    record = { connection: scope.admission.connection, pending: 0, settledAt: 0, releasedAt: 0 };
    list.push(record);
  }
  const admitted = record;
  admitted.pending++;
  const ticket: { outcome?: SaleInvoiceEditOutcome } = {};
  const store = new Map(tracking.getStore() ?? []);
  store.set(id, ticket);
  return withSaleInvoiceLock(id, () => tracking.run(store, async () => {
    let own: SaleInvoiceEditOutcome = "failed";
    try {
      const result = await run();
      own = outcomeOf(result);
      return result;
    } catch (error) {
      own = thrownOutcome(error);
      throw error;
    } finally {
      try {
        const full = await scope.resolve();
        if (full.ledger !== undefined) admitted.ledger = full.ledger;
      } catch { /* keep the connection scope */ }
      const outcome = ticket.outcome ?? own;
      const at = ++clock;
      admitted.pending--;
      admitted.settledAt = at;
      if (outcome === "applied") delete admitted.unapplied;
      else admitted.unapplied = { at, outcome };
    }
  }));
}

/** True when any scope holds an unapplied edit of this id (a read should then bypass the cache and try to release it). */
export function saleInvoiceHasUnappliedEdit(id: number): boolean {
  return (records.get(id) ?? []).some(record => record.unapplied !== undefined);
}

/**
 * A fresh read of `id` in `scope`, started at `readStartedAt`, returned
 * `invoice`: it releases the holds of that scope older than the read, only
 * when the answer is that invoice (decoded id) and a PROJECT draft.
 */
export function releaseSaleInvoiceHold(id: number, scope: SaleInvoiceEditScope, readStartedAt: number, invoice: unknown): void {
  let decoded: { id?: number; status?: string };
  try { decoded = decodeInvoiceStatusCritical(invoice); } catch { return; }
  if (decoded.id !== id || decoded.status !== "PROJECT") return;
  for (const record of matching(id, scope)) {
    if (!record.unapplied || record.unapplied.at > readStartedAt) continue;
    delete record.unapplied;
    record.releasedAt = ++clock;
  }
}

export interface SaleInvoiceConfirmRefusal {
  readonly code: "sale_invoice_edit_not_applied" | "sale_invoice_edit_pending" | "sale_invoice_edit_unreviewed";
  readonly message: string;
}

function notApplied(id: number, outcome: "failed" | "unknown", reread: string): SaleInvoiceConfirmRefusal {
  const what = outcome === "unknown" ? "has an unknown outcome (it may or may not have been saved)" : "was not applied";
  return {
    code: "sale_invoice_edit_not_applied",
    message: `The last edit of sale invoice ${id} ${what}. Nothing was confirmed. ${reread}, show the owner the content it actually has now, and confirm only after the owner approves that content.`,
  };
}

/** At admission, before queueing (connection scope): an unreleased hold refuses at once. */
export function saleInvoiceConfirmAdmissionRefusal(id: number, scope: SaleInvoiceEditScope, reread: string): SaleInvoiceConfirmRefusal | undefined {
  const held = matching(id, scope).find(record => record.unapplied);
  return held?.unapplied ? notApplied(id, held.unapplied.outcome, reread) : undefined;
}

/** Under the lock, right before registration (full scope), for a confirm requested at `requestedAt`. */
export function saleInvoiceConfirmRefusal(id: number, scope: SaleInvoiceEditScope, requestedAt: number, reread: string): SaleInvoiceConfirmRefusal | undefined {
  const mine = matching(id, scope);
  const held = mine.find(record => record.unapplied);
  if (held?.unapplied) return notApplied(id, held.unapplied.outcome, reread);
  if (mine.some(record => record.pending > 0)) {
    return {
      code: "sale_invoice_edit_pending",
      message: `An edit of sale invoice ${id} was requested while this confirmation waited, so the confirmation was not sent. Nothing was confirmed. Wait for the edit's answer; ${reread.charAt(0).toLowerCase()}${reread.slice(1)}, show the owner the stored content, then confirm.`,
    };
  }
  if (mine.some(record => record.settledAt > requestedAt || record.releasedAt > requestedAt)) {
    return {
      code: "sale_invoice_edit_unreviewed",
      message: `An edit of sale invoice ${id} finished, or was checked again, after this confirmation was requested, so the confirmation was not sent. Nothing was confirmed. ${reread}, show the owner the stored content, then confirm.`,
    };
  }
  return undefined;
}

/** Digest of a fresh draft read: the same draft content gives the same value. */
export function saleInvoiceDraftFingerprint(invoice: SaleInvoice): string {
  return createHash("sha256").update(canonicalPlanJson(invoice)).digest("hex");
}

/** Tests only. */
export function resetSaleInvoiceEditStateForTests(): void {
  records.clear();
}
