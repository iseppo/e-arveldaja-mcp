import { AsyncLocalStorage } from "node:async_hooks";
import type { HttpClient } from "../http-client.js";
import { HttpError, type HttpMethod } from "../http-client.js";
import type { Transaction, TransactionDistribution, PurchaseInvoice, SaleInvoice, ApiResponse } from "../types/api.js";
import type { CreateBankTransactionPayload, UpdateBankTransactionRequest } from "../types/mutations.js";
import { classifyMutationFailure, isMutationIndeterminate, MutationIndeterminateError } from "../mutation-outcome.js";
import { BaseResource, cache } from "./base-resource.js";
import { accountBindingRefusal, AccountNotBankBindableError } from "../banking/account-binding-refusal.js";
import {
  compareBankTransactionMaterial, snapshotBankTransaction, changedLinkedInvoiceFields, TransactionMaterialDriftError,
  type BankTransactionMaterialSnapshot, type ExpectedLinkedInvoices, type InvoiceTable,
} from "../banking/transaction-material-snapshot.js";
export { TransactionMaterialDriftError } from "../banking/transaction-material-snapshot.js";
import type { AccountDistributionGuard, EquityBankApproval, EquityBankTransaction } from "../equity-journal-policy.js";

export interface TransactionConfirmOptions {
  autoFixClientsId?: boolean;
  reassignClientToInvoice?: boolean;
  expectedTransaction?: BankTransactionMaterialSnapshot;
  expectedLinkedInvoices?: ExpectedLinkedInvoices;
  approvedClientTransition?: { readonly from: number | null; readonly to: number };
  /** Owner approval for equity `accounts` rows (confirm_transaction only); see setAccountDistributionGuard. */
  equityApproval?: EquityBankApproval;
  /**
   * The client the caller approved and wrote (confirm_transaction replace_client): re-read right
   * before register; any other client throws TransactionClientChangedError and nothing is registered.
   */
  expectedClientsId?: number;
  /** Material immediately before an explicit client write by confirm_transaction. */
  clientWriteBaseline?: BankTransactionMaterialSnapshot;
}

/** The transaction's client changed after the caller wrote the approved one; nothing was registered. */
export class TransactionClientChangedError extends Error {
  readonly transactionId: number;
  readonly expectedClientsId: number;
  readonly actualClientsId: number | null;
  constructor(transactionId: number, expectedClientsId: number, actualClientsId: number | null) {
    super(
      `Transaction ${transactionId} clients_id is ${String(actualClientsId)} right before registration, not the approved ` +
      `${expectedClientsId}; nothing was confirmed.`,
    );
    this.name = "TransactionClientChangedError";
    this.transactionId = transactionId;
    this.expectedClientsId = expectedClientsId;
    this.actualClientsId = actualClientsId;
  }
}

function isHttpMethod(value: unknown): value is HttpMethod {
  return value === "GET" || value === "POST" || value === "PUT" ||
    value === "PATCH" || value === "DELETE";
}

/**
 * Rebuild the HttpError behind a MutationIndeterminateError's serialized cause
 * when that cause is itself an indeterminate HTTP outcome (network drop,
 * timeout, 5xx, 408 — see classifyMutationFailure).
 */
export function getNormalizedNetworkCause(error: unknown): HttpError | undefined {
  try {
    if (!isMutationIndeterminate(error)) return undefined;
    if (typeof error.cause !== "object" || error.cause === null) return undefined;
    const cause = error.cause as unknown as Record<string, unknown>;
    const status = cause.status;
    if (
      cause.name !== "HttpError" ||
      !(status === "network" || (
        typeof status === "number" &&
        Number.isFinite(status) &&
        classifyMutationFailure(new HttpError("", status, "GET", "/")) === "indeterminate"
      )) ||
      typeof cause.message !== "string" ||
      typeof cause.path !== "string" ||
      cause.path.trim() === "" ||
      !isHttpMethod(cause.method)
    ) {
      return undefined;
    }
    return new HttpError(cause.message, status as number | "network", cause.method, cause.path);
  } catch {
    return undefined;
  }
}

const LINKED_INVOICE_CLIENT_MISMATCH_NEXT_ACTION =
  "Re-run confirm_transaction with reassign_client_to_invoice: true to book the receipt under the invoice's " +
  "client, or fix the linked invoice; the journal client comes from the transaction's client and would land " +
  "the 1210/2310 entry in the wrong sub-ledger.";

/**
 * The payer on the bank transaction is not the client on the linked invoice.
 *
 * `journal.clients_id` is copied from `transaction.clients_id`, and postings
 * carry no client of their own, so registering this distribution would book the
 * receivable/payable leg into the payer's sub-ledger while the invoice stays
 * open in the invoice client's. Thrown before the register call — nothing is
 * mutated.
 */
export class LinkedInvoiceClientMismatchError extends Error {
  readonly category = "linked_invoice_client_mismatch";
  readonly transaction_id: number;
  readonly transaction_clients_id: number;
  readonly invoice_table: string;
  readonly invoice_id: number;
  readonly invoice_clients_id: number;
  readonly next_action = LINKED_INVOICE_CLIENT_MISMATCH_NEXT_ACTION;

  constructor(details: {
    transactionId: number;
    transactionClientsId: number;
    invoiceTable: string;
    invoiceId: number;
    invoiceClientsId: number;
  }) {
    super(
      `Transaction ${details.transactionId} is booked to client ${details.transactionClientsId}, but the linked ` +
      `${details.invoiceTable} ${details.invoiceId} belongs to client ${details.invoiceClientsId}. Confirming ` +
      `would post the receipt into the payer's client sub-ledger instead of the invoice client's.`,
    );
    this.name = "LinkedInvoiceClientMismatchError";
    this.transaction_id = details.transactionId;
    this.transaction_clients_id = details.transactionClientsId;
    this.invoice_table = details.invoiceTable;
    this.invoice_id = details.invoiceId;
    this.invoice_clients_id = details.invoiceClientsId;
  }
}

/**
 * The linked invoices belong to different clients. One journal has one client
 * (copied from the transaction), so whichever client the transaction carries —
 * auto-filled or already set — the other invoices' receipts would land in the
 * wrong sub-ledger. Thrown before any mutation; the payment must be split into
 * one transaction per client.
 */
export class LinkedInvoiceClientsAmbiguousError extends Error {
  readonly category = "linked_invoice_clients_ambiguous";
  readonly transaction_id: number;
  readonly invoice_clients_ids: number[];
  readonly next_action =
    "Split the payment into one bank transaction per client (one journal carries one client), then confirm " +
    "each against its own client's invoices; setting clients_id cannot make a mixed-client distribution valid.";

  constructor(details: { transactionId: number; invoiceClientsIds: number[]; transactionClientsId?: number | null }) {
    super(
      `Transaction ${details.transactionId} ` +
      (typeof details.transactionClientsId === "number" ? `is booked to client ${details.transactionClientsId}` : "has no client") +
      ` and its linked invoices belong to different clients (${details.invoiceClientsIds.join(", ")}); ` +
      `one journal has one client, so refusing to confirm.`,
    );
    this.name = "LinkedInvoiceClientsAmbiguousError";
    this.transaction_id = details.transactionId;
    this.invoice_clients_ids = details.invoiceClientsIds;
  }
}

// Caches a transaction register/invalidate can change: the transaction itself,
// the journal it creates/reverses, and the linked invoices' payment status.
const CONFIRM_AFFECTED_CACHES = [
  "/transactions",
  "/journals",
  "/sale_invoices",
  "/purchase_invoices",
] as const;

interface LinkedInvoiceClient {
  table: string;
  id: number;
  clientsId: number;
}

/** Snapshot before touching clients_id. VOID is the explicit invalidate/repair
 * cycle and must stay VOID until registration, just as PROJECT must stay PROJECT. */
export function clientWriteBaseline(id: number, tx: Transaction): BankTransactionMaterialSnapshot {
  const baseline = snapshotBankTransaction(tx);
  if (baseline.id !== id || baseline.is_deleted || baseline.invalid.length ||
      (baseline.status !== "PROJECT" && baseline.status !== "VOID")) {
    throw new TransactionMaterialDriftError(id, ["client_write_baseline"]);
  }
  return baseline;
}

/** Both the API and confirm_transaction must prove that only their client
 * write is visible before using it or undoing it. */
export function matchesClientWrite(baseline: BankTransactionMaterialSnapshot, client: number, fresh: Transaction | undefined): boolean {
  return !!fresh && compareBankTransactionMaterial(baseline, fresh, {
    client: { from: baseline.clients_id, to: client },
  }).ok;
}

// Per-transaction confirm gate (same promise-chain pattern as the Wise execution
// lock): two in-process confirms of one transaction must not interleave their
// client auto-fix/reassign update with the other's register call.
const confirmLocks = new Map<string, Promise<void>>();
// Confirm locks the current async call chain holds, so confirm() inside withConfirmLock() does not wait on itself.
const heldConfirmLocks = new AsyncLocalStorage<ReadonlySet<string>>();

export class TransactionsApi extends BaseResource<Transaction> {
  constructor(client: HttpClient) {
    super(client, "/transactions");
  }

  private accountDistributionGuard?: AccountDistributionGuard;

  /**
   * Equity guard for `accounts` rows (share capital, retained-earnings floor),
   * run before anything is written by confirm. Every caller is covered; only
   * `options.equityApproval` can pass an exception, so callers without it fail closed.
   */
  public setAccountDistributionGuard(guard: AccountDistributionGuard): void {
    this.accountDistributionGuard = guard;
  }

  private async guardAccountDistributions(
    id: number,
    transaction: EquityBankTransaction,
    body: TransactionDistribution[],
    options: TransactionConfirmOptions | undefined,
    equityLock: { release?: () => void },
  ): Promise<void> {
    if (!this.accountDistributionGuard || !body.some(dist => dist.related_table === "accounts")) return;
    equityLock.release = await this.accountDistributionGuard({ transactionId: id, transaction, distributions: body, approval: options?.equityApproval });
  }

  public invalidateTransactionsAfterAmbiguousCleanup(): void {
    this.invalidateCache();
  }

  // Narrow the create/update boundary from the inherited `Partial<Transaction>`
  // to operation-specific request types. `create` accepts the derived-`type`
  // payload (only `createBankTransaction` calls it, at the single write
  // boundary); `update` is metadata-scoped + `clients_id` (incl. null-clear).
  // Both delegate to the base mutate/cache logic unchanged.
  override async create(data: CreateBankTransactionPayload): Promise<ApiResponse> {
    return super.create(data);
  }

  override async update(id: number, data: UpdateBankTransactionRequest): Promise<ApiResponse> {
    return super.update(id, data);
  }

  /**
   * Resolve the client of every linked invoice in a distribution. Invoices that
   * carry no client of their own cannot pin the journal's sub-ledger and are
   * left out.
   */
  private async resolveLinkedInvoiceClients(
    body: TransactionDistribution[],
  ): Promise<LinkedInvoiceClient[]> {
    const resolved: LinkedInvoiceClient[] = [];
    for (const dist of body) {
      if (!dist.related_id) continue;
      if (dist.related_table !== "purchase_invoices" && dist.related_table !== "sale_invoices") continue;
      const invoice = dist.related_table === "purchase_invoices"
        ? await this.client.get<PurchaseInvoice>(`/purchase_invoices/${dist.related_id}`)
        : await this.client.get<SaleInvoice>(`/sale_invoices/${dist.related_id}`);
      const clientsId = invoice?.clients_id;
      if (typeof clientsId !== "number") continue;
      resolved.push({ table: dist.related_table, id: dist.related_id, clientsId });
    }
    return resolved;
  }

  /**
   * Confirm a transaction with distribution rows.
   * If the transaction has no clients_id (common for card payments), automatically
   * sets it from the linked invoice before confirming. Without this, the API
   * rejects confirmation with "buyer or supplier is missing".
   * Roll back clients_id only on a definitive rejection. An ambiguous
   * registration leaves the client in place for manual reconciliation.
   *
   * Pass `{ autoFixClientsId: false }` to disable the implicit linked-invoice
   * client fix. The plan-bound reconciliation executor uses this so the client
   * update is booked as its own reviewed, enumerated command instead of a hidden
   * side effect of confirmation.
   *
   * When the transaction ALREADY has a client and it differs from the linked
   * invoice's, this throws `LinkedInvoiceClientMismatchError` before registering
   * (see that class for why). Pass `{ reassignClientToInvoice: true }` — the
   * caller's explicit approval — to move the transaction to the invoice's client
   * first instead; the same rollback rule applies.
   */
  async confirm(
    id: number,
    distributions?: TransactionDistribution[],
    options?: TransactionConfirmOptions,
  ): Promise<ApiResponse> {
    return this.withConfirmLock(id, async () => {
      // The equity guard's lock, held through registration and cache invalidation (Astra rr1 A1).
      const equityLock: { release?: () => void } = {};
      try {
        return await this.confirmUnlocked(id, distributions, options, equityLock);
      } finally {
        equityLock.release?.();
      }
    });
  }

  /**
   * Run `run` under this transaction's confirm lock (re-entrant: confirm() inside it does not
   * wait again). confirm_transaction's replace_client holds it from the client write through
   * registration and rollback (Astra full2 C1).
   */
  async withConfirmLock<T>(id: number, run: () => Promise<T>): Promise<T> {
    const lockKey = this.cacheKey(`${this.basePath}:${id}`);
    const held = heldConfirmLocks.getStore();
    if (held?.has(lockKey)) return run();
    const previous = confirmLocks.get(lockKey) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const tail = previous.then(() => gate);
    confirmLocks.set(lockKey, tail);
    await previous;
    try {
      return await heldConfirmLocks.run(new Set([...(held ?? []), lockKey]), run);
    } finally {
      release();
      if (confirmLocks.get(lockKey) === tail) confirmLocks.delete(lockKey);
    }
  }

  /**
   * Re-read the transaction uncached after a clients_id write and refuse to
   * register unless it still carries the value just written — another writer
   * (UI, other MCP client) may have changed it in between.
   */
  private async assertClientWritten(
    id: number, baseline: BankTransactionMaterialSnapshot, writtenClientsId: number, invoiceTable: string, invoiceId: number,
  ): Promise<void> {
    cache.invalidateExact(this.cacheKey(`${this.basePath}:${id}`));
    const fresh = await this.get(id);
    if (matchesClientWrite(baseline, writtenClientsId, fresh)) return;
    if (fresh?.clients_id === writtenClientsId) {
      throw new TransactionMaterialDriftError(id, ["client_write_readback"], null,
        { from: baseline.clients_id, to: writtenClientsId });
    }
    if (typeof fresh?.clients_id === "number") {
      throw new LinkedInvoiceClientMismatchError({
        transactionId: id,
        transactionClientsId: fresh.clients_id,
        invoiceTable,
        invoiceId,
        invoiceClientsId: writtenClientsId,
      });
    }
    throw new Error(
      `Transaction ${id} clients_id read back as ${String(fresh?.clients_id)} right after setting it to ` +
      `${writtenClientsId}; refusing to register. Freshly read the transaction before retrying.`,
    );
  }

  private async confirmUnlocked(
    id: number,
    distributions: TransactionDistribution[] | undefined,
    options: TransactionConfirmOptions | undefined,
    equityLock: { release?: () => void },
  ): Promise<ApiResponse> {
    const body = distributions ?? [];
    const autoFixClientsId = options?.autoFixClientsId !== false;
    const hasInvoiceDistribution = body.some(dist =>
      (dist.related_table === "purchase_invoices" || dist.related_table === "sale_invoices")
      && !!dist.related_id);

    // Value to restore if the register call fails after we touched clients_id
    // (`undefined` = we did not touch it, so there is nothing to roll back).
    let baseline = options?.expectedTransaction;
    let clientWrite: { from: number | null; to: number } | undefined;
    if (options?.expectedTransaction) {
      await this.guardAccountDistributions(id, {
        ...options.expectedTransaction, target_client_id: options.approvedClientTransition?.to,
      }, body, options, equityLock);
      clientWrite = await this.prepareReviewedConfirm(id, body, options);
    } else if (options?.expectedLinkedInvoices || options?.approvedClientTransition) {
      throw new TransactionMaterialDriftError(id, ["expectedTransaction"]);
    }
    // The client guard below gates registration on tx.clients_id: read it live,
    // not from the 120s per-id cache (RIK copies the live client into the journal).
    // It also gates registering at all: a confirm queued behind one that just
    // registered this row must see the live CONFIRMED status, not a cached PROJECT.
    // Only CONFIRMED is refused: the invalidate -> confirm repair cycle registers
    // the row again from its post-invalidate status (VOID or PROJECT).
    cache.invalidateExact(this.cacheKey(`${this.basePath}:${id}`));
    // The reviewed branch's final GET must be the last await before register;
    // its status/material checks already ran inside prepareReviewedConfirm.
    const tx = options?.expectedTransaction ? undefined : await this.get(id);
    if (options?.clientWriteBaseline && options.expectedClientsId !== undefined) {
      if (tx?.clients_id !== options.expectedClientsId) {
        throw new TransactionClientChangedError(id, options.expectedClientsId, tx?.clients_id ?? null);
      }
      if (!matchesClientWrite(options.clientWriteBaseline, options.expectedClientsId, tx)) {
        throw new TransactionMaterialDriftError(id, ["client_write_readback"], null,
          options.clientWriteBaseline.clients_id === options.expectedClientsId ? undefined
            : { from: options.clientWriteBaseline.clients_id, to: options.expectedClientsId });
      }
    }
    if (tx?.status === "CONFIRMED") {
      throw new Error(
        `Transaction ${id} is ${tx.status}, not PROJECT; refusing to register it again. ` +
        "Freshly read the transaction (and its journal) before retrying.",
      );
    }
    if (tx) {
      // Resolve the intended client before asking for an equity exception.
      // The guard must see both identities before even the first client PATCH.
      const invoices = hasInvoiceDistribution && (tx.clients_id || autoFixClientsId)
        ? await this.resolveLinkedInvoiceClients(body) : [];
      const invoiceClientsIds = [...new Set(invoices.map(r => r.clientsId))];
      if (invoiceClientsIds.length > 1) {
        throw new LinkedInvoiceClientsAmbiguousError({
          transactionId: id, transactionClientsId: tx.clients_id, invoiceClientsIds,
        });
      }
      const invoice = invoices[0];
      if (invoice && tx.clients_id && invoice.clientsId !== tx.clients_id && options?.reassignClientToInvoice !== true) {
        throw new LinkedInvoiceClientMismatchError({
          transactionId: id, transactionClientsId: tx.clients_id,
          invoiceTable: invoice.table, invoiceId: invoice.id, invoiceClientsId: invoice.clientsId,
        });
      }
      await this.guardAccountDistributions(id, { ...tx, target_client_id: invoice?.clientsId }, body, options, equityLock);
      if (invoice && invoice.clientsId !== tx.clients_id) {
        baseline = clientWriteBaseline(id, tx);
        // The invoice and equity reads can overlap an edit by another writer.
        cache.invalidateExact(this.cacheKey(`${this.basePath}:${id}`));
        const before = await this.get(id);
        if (!before || !compareBankTransactionMaterial(baseline, before).ok) {
          throw new TransactionMaterialDriftError(id, ["before_client_write"]);
        }
        await this.update(id, { clients_id: invoice.clientsId });
        clientWrite = { from: baseline.clients_id, to: invoice.clientsId };
        await this.assertClientWritten(id, baseline, invoice.clientsId, invoice.table, invoice.id);
      }
    }

    if (options?.expectedClientsId !== undefined) {
      cache.invalidateExact(this.cacheKey(`${this.basePath}:${id}`));
      const live = await this.get(id);
      if (live?.clients_id !== options.expectedClientsId) {
        throw new TransactionClientChangedError(id, options.expectedClientsId, live?.clients_id ?? null);
      }
      if (tx && !matchesClientWrite(options.clientWriteBaseline ?? clientWriteBaseline(id, tx), options.expectedClientsId, live)) {
        throw new TransactionMaterialDriftError(id, ["client_write_readback"], null,
          options.clientWriteBaseline && options.clientWriteBaseline.clients_id !== options.expectedClientsId
            ? { from: options.clientWriteBaseline.clients_id, to: options.expectedClientsId } : clientWrite);
      }
    }
    try {
      const result = await this.client.patch<ApiResponse>(`/transactions/${id}/register`, body);
      // Registering a transaction creates a journal server-side and flips the
      // linked invoices' payment status — bust the journal and invoice caches
      // too so list_journals / analyze_unconfirmed / auto-confirm don't serve
      // stale data (missing the journal, or an invoice still shown unpaid).
      this.invalidateConfirmCaches();
      return result;
    } catch (error) {
      this.invalidateCache();
      if (classifyMutationFailure(error) === "indeterminate") {
        // A status read cannot attribute another writer's CONFIRMED journal
        // to this request or rule out an in-flight commit after PROJECT.
        // Use it for guidance only. Never roll back the client or report success.
        let observation = "Readback did not establish the registration status.";
        let cause = error;
        try {
          const fresh = await this.get(id);
          if (fresh?.id === id && !fresh.is_deleted &&
              (fresh.status === "PROJECT" || fresh.status === "CONFIRMED" || fresh.status === "VOID")) {
            observation = `Readback showed ${fresh.status}.`;
          }
        } catch (readError) {
          cause = readError;
        } finally {
          this.invalidateConfirmCaches();
        }
        throw new MutationIndeterminateError({
          operation: "confirm",
          entity: "transaction",
          entityId: id,
          businessKey: "transaction:" + id,
          affectedCaches: [...CONFIRM_AFFECTED_CACHES],
          cause,
          nextAction: `${observation} Do not retry automatically. Freshly read transaction ${id} and verify its client, journal and distributions against the approved booking before any correction or retry.`,
        });
      }

      if (clientWrite && baseline) {
        cache.invalidateExact(this.cacheKey(`${this.basePath}:${id}`));
        const fresh = await this.get(id).catch(() => undefined);
        if (!matchesClientWrite(baseline, clientWrite.to, fresh)) {
          if (options?.expectedTransaction) {
            const comparison = fresh && compareBankTransactionMaterial(baseline, fresh, { client: clientWrite });
            throw new TransactionMaterialDriftError(id, comparison && !comparison.ok ? comparison.changedFields : ["material_read_unavailable"], null, clientWrite);
          }
          throw new Error(`Transaction ${id} registration was rejected. Its material changed or could not be verified. Client rollback skipped, manual review required.`);
        }
        try {
          await this.update(id, { clients_id: clientWrite.from });
        } catch (rollbackErr) {
          if (rollbackErr instanceof TransactionMaterialDriftError) throw rollbackErr;
          // A well-formed indeterminate cleanup outcome (network, 5xx, 408 —
          // raw, or wrapped by update()) means the clients_id restore may or
          // may not have committed. Malformed ambiguity falls through to the
          // compound manual-review error below.
          const normalizedCleanupCause = getNormalizedNetworkCause(rollbackErr) ??
            (rollbackErr instanceof HttpError && classifyMutationFailure(rollbackErr) === "indeterminate"
              ? rollbackErr
              : undefined);
          if (normalizedCleanupCause) {
            this.invalidateTransactionsAfterAmbiguousCleanup();
            throw new MutationIndeterminateError({
              operation: "rollback",
              entity: "transaction",
              entityId: id,
              businessKey: "transaction:" + id,
              affectedCaches: ["/transactions"],
              cause: normalizedCleanupCause,
              nextAction: "Freshly read transaction " + id +
                "; clients_id cleanup may or may not have committed.",
            });
          }
          const rollbackMsg = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
          process.stderr.write(
            `WARNING: Failed to roll back clients_id on transaction ${id}: ${rollbackMsg}\n`
          );
          throw new Error(
            `Transaction ${id} confirmation failed: ${error instanceof Error ? error.message : String(error)}. ` +
            `Rollback of clients_id also failed: ${rollbackMsg}. ` +
            `Transaction may have incorrect clients_id — manual review required.`
          );
        }
      }
      const refusal = body.some(row => row.related_table === "accounts")
        ? accountBindingRefusal(error, tx ?? options?.expectedTransaction) : undefined;
      if (refusal && error instanceof HttpError) throw new AccountNotBankBindableError(error, refusal);
      throw error;
    }
  }

  /** Final locked guard for an already reviewed event. No inferred client target. */
  private async prepareReviewedConfirm(
    id: number, body: TransactionDistribution[], options: TransactionConfirmOptions,
  ): Promise<{ from: number | null; to: number } | undefined> {
    const expected = options.expectedTransaction!;
    let written: { from: number | null; to: number } | undefined;
    const drift = (fields: readonly string[], key: `${InvoiceTable}:${number}` | null = null): never => {
      throw new TransactionMaterialDriftError(id, fields, key, written);
    };
    const readTx = async (): Promise<Transaction> => {
      cache.invalidateExact(this.cacheKey(`${this.basePath}:${id}`));
      const fresh = await this.get(id);
      if (!fresh) return drift(["transaction_missing"]);
      const comparison = compareBankTransactionMaterial(expected, fresh, written ? { client: written } : {});
      if (!comparison.ok) return drift(comparison.changedFields);
      if (fresh.status !== "PROJECT" || fresh.is_deleted) return drift(["status"]);
      return fresh;
    };
    const links = new Map<`${InvoiceTable}:${number}`, { table: InvoiceTable; id: number }>();
    for (const row of body) {
      if (row.related_table !== "sale_invoices" && row.related_table !== "purchase_invoices") continue;
      if (!row.related_id) return drift(["invoice_link"]);
      links.set(`${row.related_table}:${row.related_id}`, { table: row.related_table, id: row.related_id });
    }
    const approvedInvoices = options.expectedLinkedInvoices;
    if (!approvedInvoices || Object.keys(approvedInvoices).length !== links.size) return drift(["expectedLinkedInvoices"]);
    const readInvoices = async (): Promise<number[]> => {
      const clients = new Set<number>();
      for (const [key, link] of links) {
        const approved = approvedInvoices[key];
        if (!approved || approved.table !== link.table || approved.id !== link.id) return drift(["expectedLinkedInvoices"], key);
        const fresh = await this.client.get<PurchaseInvoice | SaleInvoice>(`/${link.table}/${link.id}`);
        if (!fresh) return drift(["invoice_missing"], key);
        const changed = changedLinkedInvoiceFields(approved, fresh);
        if (changed.length) return drift(changed, key);
        if (typeof fresh.clients_id !== "number") return drift(["clients_id"], key);
        clients.add(fresh.clients_id);
      }
      if (clients.size > 1) return drift(["invoice_clients_ambiguous"]);
      return [...clients];
    };
    try {
      const initial = await readTx();
      const [invoiceClient] = await readInvoices();
      if (invoiceClient !== undefined && (initial.clients_id ?? null) !== invoiceClient) {
        const approved = options.approvedClientTransition;
        if (!approved || approved.from !== (initial.clients_id ?? null) || approved.to !== invoiceClient
          || (approved.from === null ? options.autoFixClientsId === false : options.reassignClientToInvoice !== true)) {
          return drift(["approvedClientTransition"]);
        }
        await readTx(); // Invoice reads may have awaited an external correction.
        await this.update(id, { clients_id: approved.to });
        written = { from: approved.from, to: approved.to };
        await readTx(); // The entire row, not just the client written above.
      }
      await readInvoices();
      await readTx(); // Last awaited read immediately before register in caller.
      return written;
    } catch (error) {
      if (error instanceof TransactionMaterialDriftError || error instanceof MutationIndeterminateError) throw error;
      // A known own write must remain visible even when a later read fails.
      if (written) return drift(["material_read_unavailable"]);
      throw error;
    }
  }

  private invalidateConfirmCaches(): void {
    for (const pattern of CONFIRM_AFFECTED_CACHES) this.invalidateCache(pattern);
  }

  async invalidate(id: number): Promise<ApiResponse> {
    // Invalidating a confirmed transaction reverses its journal and reopens the
    // linked invoices' payment status — same cross-namespace flush as confirm().
    return this.mutate(
      "invalidate",
      id,
      "transaction:" + id,
      CONFIRM_AFFECTED_CACHES,
      () => this.client.patch<ApiResponse>(`/transactions/${id}/invalidate`, {}),
      "Freshly read transaction " + id +
        " before any retry; invalidation may or may not have committed.",
    );
  }

}
