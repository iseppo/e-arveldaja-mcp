import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { decodeInvoiceStatusCritical } from "../api/critical-codecs.js";
import { classifyMutationFailure, WriteRefusedBeforeSendError } from "../mutation-outcome.js";
import { canonicalPlanJson } from "../plan-canonicalization.js";
import type { RuntimeSafetyContext } from "../runtime-safety-context.js";
import type { SaleInvoice } from "../types/api.js";
import { withSaleInvoiceLock } from "./invoice-lock.js";

// Sale-invoice edits whose result a confirmation has not seen (live 2026-12,
// GEAR N01: update and confirm sent together, the update failed, the old
// content was confirmed). In process only; a restart clears it.
//
// Each record belongs to one connection (API server + key). Which other
// connections it applies to comes from the company identities this process
// has learnt per connection (tax reference, VAT number, verified company
// name), accumulated and never forgotten, so a later failed lookup cannot
// drop a match:
// - same connection, or a shared identity → the record applies in full;
// - both sides know an identity of the same kind and none is shared →
//   another company: the record does not apply;
// - otherwise (one side unidentified) → a possible match, failing closed: its
//   hold applies until a fresh read in this connection shows the draft, and
//   that read does not clear the hold for the other connection.
// An edit is admitted (pending) synchronously when its call starts, before it
// queues for withSaleInvoiceLock, and settles under that lock. A request the
// MCP schema rejects before the handler runs is recorded as a failed edit.
//
// A confirm is refused when, for a record that applies:
// - the last edit did not apply (refused, rejected, unknown outcome) and no
//   fresh read started after it has shown that invoice as a PROJECT draft;
// - an edit is still pending, settled, or its hold was released by a read
//   after the confirm was requested (it was asked for without seeing them).
// The same check runs again synchronously right before the registration
// request is sent (after the client's rate-limit wait or a retry delay). A
// registration already sent cannot be recalled.

export type SaleInvoiceEditOutcome = "applied" | "failed" | "unknown";

export interface SaleInvoiceEditScope {
  /** API server. */
  readonly server: string;
  /** API server + connection fingerprint. */
  readonly connection: string;
}

interface EditRecord {
  readonly server: string;
  readonly connection: string;
  pending: number;
  settledAt: number;
  releasedAt: number;
  unapplied?: { readonly at: number; readonly admittedAt: number; readonly outcome: "failed" | "unknown" };
  /** Fresh draft reads by possibly-matching connections: they lift the hold there only. */
  readonly reviewedBy: Map<string, { readonly readStartedAt: number; readonly at: number }>;
}

type IdentityKind = "tax" | "vat" | "company";
const IDENTITY_KINDS: readonly IdentityKind[] = ["tax", "vat", "company"];

let clock = 0;
const records = new Map<number, EditRecord[]>();
/** Connection → identity kind → values learnt in this process. */
const identities = new Map<string, Map<IdentityKind, Set<string>>>();

type Relation = "same" | "related" | "possible" | "unrelated";

function learn(connection: string, kind: IdentityKind, value: string | null | undefined): void {
  const trimmed = value?.trim();
  if (!trimmed) return;
  const kinds = identities.get(connection) ?? new Map<IdentityKind, Set<string>>();
  identities.set(connection, kinds);
  const values = kinds.get(kind) ?? new Set<string>();
  kinds.set(kind, values);
  values.add(trimmed);
}

function relation(record: EditRecord, scope: SaleInvoiceEditScope): Relation {
  if (record.connection === scope.connection) return "same";
  if (record.server !== scope.server) return "unrelated";
  const mine = identities.get(scope.connection);
  const theirs = identities.get(record.connection);
  let decisive = false;
  for (const kind of IDENTITY_KINDS) {
    const a = mine?.get(kind);
    const b = theirs?.get(kind);
    if (!a?.size || !b?.size) continue;
    if ([...a].some(value => b.has(value))) return "related";
    decisive = true;
  }
  return decisive ? "unrelated" : "possible";
}

function applies(rel: Relation): boolean {
  return rel === "same" || rel === "related";
}

function recordFor(id: number, scope: SaleInvoiceEditScope): EditRecord {
  const list = records.get(id) ?? [];
  records.set(id, list);
  let record = list.find(candidate => candidate.connection === scope.connection);
  if (!record) {
    record = { server: scope.server, connection: scope.connection, pending: 0, settledAt: 0, releasedAt: 0, reviewedBy: new Map() };
    list.push(record);
  }
  return record;
}

/** A point in the edit order: take it before a read or when a confirm is requested. */
export function saleInvoiceEditClock(): number {
  return ++clock;
}

/** The connection scope, synchronously (for admission); learns the verified company name. */
export function saleInvoiceConnectionScope(runtime: RuntimeSafetyContext | undefined): SaleInvoiceEditScope {
  const scope = runtime?.getActiveScope();
  const server = scope?.baseUrl ?? "?";
  const connection = `${server}|${scope?.connectionFingerprint ?? "unscoped"}`;
  learn(connection, "company", scope?.verifiedCompanyIdentity);
  return { server, connection };
}

/** The connection scope after learning this company's tax reference and VAT number (a failed lookup learns nothing). */
export async function saleInvoiceEditScope(
  runtime: RuntimeSafetyContext | undefined,
  api: { readonly readonly?: { getVatInfo?: () => Promise<{ tax_refnumber?: string | null; vat_number?: string | null } | undefined> } },
): Promise<SaleInvoiceEditScope> {
  const scope = saleInvoiceConnectionScope(runtime);
  try {
    const vat = await api.readonly?.getVatInfo?.();
    learn(scope.connection, "tax", vat?.tax_refnumber);
    learn(scope.connection, "vat", vat?.vat_number);
  } catch { /* nothing learnt; earlier identities stay */ }
  return scope;
}

interface Ticket { outcome?: SaleInvoiceEditOutcome; live: boolean }
const tracking = new AsyncLocalStorage<ReadonlyMap<number, Ticket>>();

function thrownOutcome(error: unknown): SaleInvoiceEditOutcome {
  return classifyMutationFailure(error) === "indeterminate" ? "unknown" : "failed";
}

/**
 * Run one sale-invoice edit: admitted now (before queueing), run under the
 * invoice lock, settled with its outcome. Nested within a live edit of the
 * same invoice (the guided façade around its operation) it only reports its
 * outcome to the outer edit, which settles once. An outer edit whose inner
 * operation never ran (an early refusal) settles as failed. The outer
 * ticket ends at settlement: work it left running counts as a new edit.
 */
export function runTrackedSaleInvoiceEdit<T>(
  id: number,
  scope: { readonly admission: SaleInvoiceEditScope; readonly resolve: () => Promise<SaleInvoiceEditScope> },
  run: () => Promise<T>,
  outcomeOf: (result: T) => SaleInvoiceEditOutcome,
): Promise<T> {
  const outer = tracking.getStore()?.get(id);
  if (outer?.live) {
    return run().then(
      result => { if (outer.live) outer.outcome = outcomeOf(result); return result; },
      error => { if (outer.live) outer.outcome = thrownOutcome(error); throw error; },
    );
  }
  const admitted = recordFor(id, scope.admission);
  admitted.pending++;
  const admittedAt = ++clock;
  const ticket: Ticket = { live: true };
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
      try { await scope.resolve(); } catch { /* identities learnt so far stay */ }
      const outcome = ticket.outcome ?? own;
      ticket.live = false;
      const at = ++clock;
      admitted.pending--;
      admitted.settledAt = at;
      if (outcome === "applied") {
        // A later applied edit supersedes earlier failures of this company
        // (proven matches only); a failure admitted after it stays.
        for (const record of records.get(id) ?? []) {
          if (record.unapplied && record.unapplied.admittedAt < admittedAt && applies(relation(record, scope.admission))) {
            delete record.unapplied;
          }
        }
      } else {
        admitted.unapplied = { at, admittedAt, outcome };
      }
    }
  }));
}

/**
 * An edit request refused before its handler ran (MCP input validation): the
 * edit was not applied. Recorded only when the caller identified the
 * connection and the invoice unambiguously.
 */
export function recordRejectedSaleInvoiceEdit(id: number, scope: SaleInvoiceEditScope): void {
  const record = recordFor(id, scope);
  const at = ++clock;
  record.settledAt = at;
  record.unapplied = { at, admittedAt: at, outcome: "failed" };
}

/**
 * The invoice an edit request names, for a request refused before its
 * handler ran: `update_sale_invoice`, or `manage_sale_invoice` with
 * mode "execute" and action "update", with a plain positive integer id.
 * Anything else (another tool or action, no or an unclear id) → undefined.
 */
export function saleInvoiceEditTarget(toolName: string, args: unknown): { readonly id: number; readonly connection: unknown } | undefined {
  if (typeof args !== "object" || args === null || Array.isArray(args)) return undefined;
  const params = args as Record<string, unknown>;
  const isEdit = toolName === "update_sale_invoice" ||
    (toolName === "manage_sale_invoice" && params.mode === "execute" && params.action === "update");
  if (!isEdit) return undefined;
  const raw = params.id;
  const id = typeof raw === "number" ? raw : typeof raw === "string" && /^[1-9]\d*$/.test(raw.trim()) ? Number(raw.trim()) : NaN;
  return Number.isSafeInteger(id) && id > 0 ? { id, connection: params.connection } : undefined;
}

/** True when any scope holds an unapplied edit of this id (a read should then bypass the cache and try to release it). */
export function saleInvoiceHasUnappliedEdit(id: number): boolean {
  return (records.get(id) ?? []).some(record => record.unapplied !== undefined);
}

/**
 * A fresh read of `id` in `scope`, started at `readStartedAt`, returned
 * `invoice`: only when the answer is that invoice (decoded id) and a PROJECT
 * draft, it releases the older holds that apply to this scope, and lifts
 * possibly-matching connections' older holds for this scope only.
 */
export function releaseSaleInvoiceHold(id: number, scope: SaleInvoiceEditScope, readStartedAt: number, invoice: unknown): void {
  let decoded: { id?: number; status?: string };
  try { decoded = decodeInvoiceStatusCritical(invoice); } catch { return; }
  if (decoded.id !== id || decoded.status !== "PROJECT") return;
  for (const record of records.get(id) ?? []) {
    if (!record.unapplied || record.unapplied.at > readStartedAt) continue;
    const rel = relation(record, scope);
    if (applies(rel)) {
      delete record.unapplied;
      record.releasedAt = ++clock;
    } else if (rel === "possible") {
      record.reviewedBy.set(scope.connection, { readStartedAt, at: ++clock });
    }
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

function holdOf(record: EditRecord, rel: Relation, scope: SaleInvoiceEditScope): EditRecord["unapplied"] {
  if (!record.unapplied) return undefined;
  if (applies(rel)) return record.unapplied;
  if (rel !== "possible") return undefined;
  const review = record.reviewedBy.get(scope.connection);
  return review && review.readStartedAt >= record.unapplied.at ? undefined : record.unapplied;
}

function refusal(id: number, scope: SaleInvoiceEditScope, requestedAt: number | undefined, reread: string): SaleInvoiceConfirmRefusal | undefined {
  const relevant = (records.get(id) ?? [])
    .map(record => ({ record, rel: relation(record, scope) }))
    .filter(({ rel }) => rel !== "unrelated");
  for (const { record, rel } of relevant) {
    const hold = holdOf(record, rel, scope);
    if (hold) return notApplied(id, hold.outcome, reread);
  }
  if (requestedAt === undefined) return undefined;
  if (relevant.some(({ record }) => record.pending > 0)) {
    return {
      code: "sale_invoice_edit_pending",
      message: `An edit of sale invoice ${id} was requested while this confirmation waited, so the confirmation was not sent. Nothing was confirmed. Wait for the edit's answer; ${reread.charAt(0).toLowerCase()}${reread.slice(1)}, show the owner the stored content, then confirm.`,
    };
  }
  if (relevant.some(({ record, rel }) => record.settledAt > requestedAt ||
      (applies(rel) ? record.releasedAt : record.reviewedBy.get(scope.connection)?.at ?? 0) > requestedAt)) {
    return {
      code: "sale_invoice_edit_unreviewed",
      message: `An edit of sale invoice ${id} finished, or was checked again, after this confirmation was requested, so the confirmation was not sent. Nothing was confirmed. ${reread}, show the owner the stored content, then confirm.`,
    };
  }
  return undefined;
}

/** At admission, before queueing: an unreleased hold refuses at once. */
export function saleInvoiceConfirmAdmissionRefusal(id: number, scope: SaleInvoiceEditScope, reread: string): SaleInvoiceConfirmRefusal | undefined {
  return refusal(id, scope, undefined, reread);
}

/** Under the lock, right before registration, for a confirm requested at `requestedAt`. */
export function saleInvoiceConfirmRefusal(id: number, scope: SaleInvoiceEditScope, requestedAt: number, reread: string): SaleInvoiceConfirmRefusal | undefined {
  return refusal(id, scope, requestedAt, reread);
}

/**
 * The same check as a pre-send guard for the registration request: runs
 * synchronously right before each send and throws (nothing sent) on refusal.
 */
export function saleInvoiceRegisterGuard(id: number, scope: SaleInvoiceEditScope, requestedAt: number, reread: string): () => void {
  return () => {
    const refused = refusal(id, scope, requestedAt, reread);
    if (refused) throw new WriteRefusedBeforeSendError(refused.code, refused.message);
  };
}

/** Digest of a fresh draft read: the same draft content gives the same value. */
export function saleInvoiceDraftFingerprint(invoice: SaleInvoice): string {
  return createHash("sha256").update(canonicalPlanJson(invoice)).digest("hex");
}

/** Tests only. */
export function resetSaleInvoiceEditStateForTests(): void {
  records.clear();
  identities.clear();
}
