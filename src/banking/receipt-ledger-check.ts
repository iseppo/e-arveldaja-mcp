import type { Journal, Posting, PurchaseInvoice, SaleInvoice, Transaction } from "../types/api.js";
import { snapshotBankTransaction } from "./transaction-material-snapshot.js";
import { isTrustedCamtDescriptionMetadata } from "../camt/duplicate-identity.js";
import { positiveEurAmount, type EurAmountRow } from "./eur-amount-proof.js";
import { exactAmountToNumber, exactAmountsWithinCents, exactEuroAmount, sumExactAmounts, type ExactAmount } from "../money-cents.js";

/**
 * Post-confirm receipt-ledger invariant.
 *
 * Registering a bank transaction against an invoice is the one write where the
 * MCP server cannot see what it produced: the register call returns no journal
 * id, and the journal's client is copied from the TRANSACTION (the payer), not
 * from the linked invoice. When a third party pays someone else's invoice, the
 * receivable/payable leg therefore lands in the payer's client sub-ledger while
 * the invoice stays open in the invoice client's — silently.
 *
 * This module re-reads the ledger after such a confirm and asserts three
 * things about the registration journal: it exists and is unique, its client is
 * the invoice's client, and its postings actually move the transaction's own
 * bank account against the invoice's own receivable/payable account for the
 * transaction amount. Every account id comes from the records (`tx.accounts_id`,
 * sale `receivable_accounts_id`, purchase `liability_accounts_id`) — nothing is
 * hardcoded to 1020/1210/2310.
 *
 * Kept MCP-free: no tool-response or sandbox imports, so it stays a pure
 * checker plus one api entry point.
 */

export const RECEIPT_LEDGER_AMOUNT_TOLERANCE = 0.01;

export type ReceiptLedgerFailureCode =
  | "registration_journal_not_found"
  | "ledger_client_mismatch"
  | "ledger_posting_mismatch";

export type InvoiceTable = "sale_invoices" | "purchase_invoices";

export interface LinkedReceiptInvoice {
  paid_in_cash?: boolean;
  gross_price?: number;
  sale_invoice_type?: string;
  credit_sale_invoices_id?: number | null;
  table: InvoiceTable;
  id: number;
  clients_id: number | null;
  /**
   * The invoice's own ledger account: `receivable_accounts_id` for a sale,
   * `liability_accounts_id` for a purchase. `null` when the record does not
   * carry it — then the contra leg cannot be checked (and is reported as
   * unverified rather than passed off as verified).
   */
  ledger_accounts_id: number | null;
  /**
   * EUR magnitude of the distribution booked against THIS invoice, not the
   * transaction total. A transaction may settle an invoice alongside a GL row,
   * and an FX receipt splits into invoice amount + exchange difference, so the
   * contra leg must be measured against the invoice rows. `null` when the
   * amount is unknown — then the contra leg is reported as unverified.
   */
  amount: number | null;
}

export interface ReceiptLedgerFailureDetails {
  transaction_id: number | null;
  transaction_clients_id: number | null;
  invoice_clients_id: number | null;
  invoice_table: InvoiceTable | null;
  invoice_id: number | null;
  journal_id?: number;
  [key: string]: unknown;
}

export type ReceiptLedgerCheckResult =
  | { ok: true; journal_id?: number; skipped?: string; unverified?: string[] }
  | { ok: false; code: ReceiptLedgerFailureCode; details: ReceiptLedgerFailureDetails };

/**
 * Locate the registration journals of a confirmed bank transaction.
 *
 * Verified live: `operation_type === "TRANSACTION"` + `operations_id === tx.id`
 * is the only reliable link (the register call returns no journal id). Only
 * registered journals count — invalidating and re-confirming a transaction
 * leaves the superseded journal row behind, and every other ledger consumer
 * filters on `registered` too (see `buildInterAccountJournalIndex`). Returns
 * every live match so the caller can insist on exactly one.
 */
export function findRegistrationJournal(journals: readonly Journal[], txId: number): Journal[] {
  return journals.filter(j =>
    j.operation_type === "TRANSACTION"
    && j.operations_id === txId
    && j.registered === true
    && j.is_deleted !== true);
}

function livePostings(journal: Journal): Posting[] {
  return (journal.postings ?? []).filter(p => p.is_deleted !== true);
}

/** EUR-equivalent magnitude — postings carry base_amount for multi-currency rows. */
function eurMagnitude(row: EurAmountRow, inheritedCurrency?: string | null): number {
  const proof=positiveEurAmount(row,inheritedCurrency);
  return proof.ok?proof.value:NaN;
}

function sumPostings(postings: readonly Posting[], currency?: string | null): number {
  return postings.reduce((total, p) => total + eurMagnitude(p,currency), 0);
}

/**
 * The postings' EUR magnitudes summed exactly (Astra EV3 P4: never rounded per posting, so five
 * EUR 20.004 postings are 100.02, not 100.00). Undefined when one is unproved, not finite or beyond
 * the safe cent range: the check then fails as a mismatch, never as a thrown range error.
 */
function exactPostingSum(postings: readonly Posting[], currency?: string | null): ExactAmount | undefined {
  return sumExactAmounts(postings.map(p => exactEuroAmount(eurMagnitude(p, currency))));
}

/** The invoices' distribution amounts summed exactly; undefined when one is missing or not finite. */
function exactInvoiceSum(invoices: readonly LinkedReceiptInvoice[]): ExactAmount | undefined {
  return sumExactAmounts(invoices.map(inv => typeof inv.amount === "number" ? exactEuroAmount(inv.amount) : undefined));
}

/** Both sums proved and within `toleranceCents`. */
function sumsAgree(actual: ExactAmount | undefined, expected: ExactAmount | undefined, toleranceCents: number): boolean {
  return actual !== undefined && expected !== undefined && exactAmountsWithinCents(actual, expected, toleranceCents);
}

function uniqueNumbers(values: readonly (number | null | undefined)[]): number[] {
  return [...new Set(values.filter((v): v is number => typeof v === "number"))];
}

/** Direction evidence comes from the source or constrained invoice semantics, never an unsigned GET type or postings. */
export function expectedReceiptBankDirection(tx: Transaction, invoices: readonly LinkedReceiptInvoice[], independent?: {direction:"D"|"C"; source:string}): {direction?:"D"|"C"; source:string} {
  const material=snapshotBankTransaction(tx);
  // A legacy marker (no dir=) that verifies as read was signed over this very type (CRDT → "D", DBIT → "C").
  if (material.direction_proof.verified && material.trusted_direction==="unknown") {
    return tx.type==="D"||tx.type==="C"?{direction:tx.type,source:"camt_checksum"}:{source:"unverified_source_marker"};
  }
  if (material.direction_proof.verified) return {direction:material.trusted_direction==="incoming"?"D":"C",source:"camt_checksum"};
  if (material.direction_proof.source==="wise_importer_marker" && material.trusted_direction!=="unknown") return {direction:material.trusted_direction==="incoming"?"D":"C",source:"wise_importer_marker"};
  if (material.direction_proof.marker_present) {
    const legacy=legacyMarkerDirection(tx,material.direction_proof);
    return legacy?{direction:legacy,source:"camt_checksum_legacy"}:{source:"unverified_source_marker"};
  }
  if (independent) return independent;
  const ordinary=invoices.length>0 && invoices.every(inv=>typeof inv.gross_price==="number" && Number.isFinite(inv.gross_price) && inv.gross_price>0
    && inv.paid_in_cash!==true && (inv.table==="purchase_invoices" || inv.sale_invoice_type==="INVOICE" && !inv.credit_sale_invoices_id));
  if (ordinary && new Set(invoices.map(inv=>inv.table)).size===1) return {direction:invoices[0]!.table==="sale_invoices"?"D":"C",source:"ordinary_invoice"};
  return {source:"direction_unproven"};
}

/**
 * Live 2026-10-28 (finding 6b): a CAMT marker written before `dir=` was signed over the row's then-stored type (CRDT → "D",
 * DBIT → "C"), but GET read every row back as "C" until 2026-12-17, so every legacy incoming row failed verification. Re-verify the signature
 * with both types; exactly one match gives the direction. A marker with `dir=`, a poisoned marker or one matching
 * neither type stays unverified (never a fallback to the invoice direction).
 */
function legacyMarkerDirection(tx: Transaction, proof: ReturnType<typeof snapshotBankTransaction>["direction_proof"]): "D"|"C"|undefined {
  if (proof.source!=="camt_checksum" || proof.verified || proof.poisoned || proof.source_direction!==null) return undefined;
  const matches=(["D","C"] as const).filter(type=>isTrustedCamtDescriptionMetadata({...tx,type}));
  return matches.length===1?matches[0]:undefined;
}

export function checkReceiptLedger(input: {
  tx: Transaction;
  invoices: readonly LinkedReceiptInvoice[];
  journals: readonly Journal[];
  expectedBankDirection?: "D" | "C";
  expectationSource?: string;
}): ReceiptLedgerCheckResult {
  const { tx, invoices, journals } = input;
  const txClientsId = tx.clients_id ?? null;
  const invoiceClientIds = uniqueNumbers(invoices.map(inv => inv.clients_id));
  // One journal carries one client, so a distribution spanning several invoice
  // clients has no satisfiable expectation — the client leg stays unverified.
  const invoiceClientsId = invoiceClientIds.length === 1 ? invoiceClientIds[0]! : null;
  const firstInvoice = invoices[0];
  const baseDetails: ReceiptLedgerFailureDetails = {
    transaction_id: tx.id ?? null,
    transaction_clients_id: txClientsId,
    invoice_clients_id: invoiceClientsId,
    invoice_table: firstInvoice?.table ?? null,
    invoice_id: firstInvoice?.id ?? null,
  };

  const matches = tx.id == null ? [] : findRegistrationJournal(journals, tx.id);
  if (matches.length !== 1) {
    // An ambiguous set is as unusable as an empty one — either way the single
    // registration journal this receipt should have produced was not found, and
    // the contract carries no separate code for "several".
    return {
      ok: false,
      code: "registration_journal_not_found",
      details: {
        ...baseDetails,
        journal_count: matches.length,
        journal_ids: matches.map(j => j.id).filter((id): id is number => id != null),
      },
    };
  }
  const journal = matches[0]!;
  const journalId = journal.id;
  const withJournal: ReceiptLedgerFailureDetails = {
    ...baseDetails,
    ...(journalId != null ? { journal_id: journalId } : {}),
  };

  if (invoiceClientsId !== null && (journal.clients_id ?? null) !== invoiceClientsId) {
    return {
      ok: false,
      code: "ledger_client_mismatch",
      details: { ...withJournal, journal_clients_id: journal.clients_id ?? null },
    };
  }

  // GET type is unreliable. Identify the bank account and compare its posted
  // side against independent source/invoice direction. Both bank sides fail.
  const expected = eurMagnitude(tx);
  const postings = livePostings(journal);
  const txProof=positiveEurAmount(tx);
  const invalidPosting=postings.map(posting=>({posting,proof:positiveEurAmount(posting,journal.cl_currencies_id)})).find(row=>!row.proof.ok);
  if (!txProof.ok || invalidPosting) {
    return {ok:false,code:"ledger_posting_mismatch",details:{...withJournal,
      leg:!txProof.ok?"transaction_amount":"posting_amount",
      amount_proof_reason:!txProof.ok?txProof.reason:invalidPosting!.proof.ok?undefined:invalidPosting!.proof.reason,
      ...(invalidPosting?{posting_accounts_id:invalidPosting.posting.accounts_id,posting_accounts_dimensions_id:invalidPosting.posting.accounts_dimensions_id??null}:{})}};
  }
  const unverified: string[] = [];
  const {direction:expectedDirection,source:expectationSource}=expectedReceiptBankDirection(tx,invoices,input.expectedBankDirection?{direction:input.expectedBankDirection,source:input.expectationSource??"approved_source"}:undefined);
  if (!expectedDirection) unverified.push("direction: no independently trusted statement or ordinary invoice direction");
  const contraDirection = expectedDirection === undefined ? undefined : expectedDirection === "D" ? "C" : "D";

  if (tx.accounts_id == null) {
    unverified.push("bank_leg: transaction record carries no accounts_id");
  } else {
    const bankPostings = postings.filter(p =>
      p.accounts_id === tx.accounts_id
      && (tx.accounts_dimensions_id == null || p.accounts_dimensions_id === tx.accounts_dimensions_id));
    const bankSides = [...new Set(bankPostings.map(p => p.type).filter((t): t is "D" | "C" => t === "D" || t === "C"))];
    const bankTotal = sumPostings(bankPostings,journal.cl_currencies_id);
    // Decided in integer cents (EV3-RECEIPT-LEDGER-CENT): a float sum put some one-cent differences above EUR 0.01.
    if (bankSides.length !== 1 || !Number.isFinite(bankTotal) || !Number.isFinite(expected) || (expectedDirection !== undefined && bankSides[0] !== expectedDirection) || !sumsAgree(exactPostingSum(bankPostings,journal.cl_currencies_id), exactEuroAmount(expected), Math.round(RECEIPT_LEDGER_AMOUNT_TOLERANCE * 100))) {
      return {
        ok: false,
        code: "ledger_posting_mismatch",
        details: {
          ...withJournal,
          leg: "bank",
          expected_amount: expected,
          posted_amount: bankTotal,
          expected_accounts_id: tx.accounts_id,
          expected_accounts_dimensions_id: tx.accounts_dimensions_id ?? null,
          posted_types: bankSides,
          expected_type: expectedDirection ?? null,
          expectation_source: expectationSource,
        },
      };
    }
  }

  // The contra leg answers for the INVOICE rows only. A transaction that also
  // carries a GL row, or an FX receipt whose exchange difference is booked
  // separately, posts less to the receivable/payable account than the bank leg
  // moves — comparing against the transaction total would fail those wrongly.
  const ledgerAccountIds = uniqueNumbers(invoices.map(inv => inv.ledger_accounts_id));
  if (invoices.some(inv => inv.ledger_accounts_id == null)) unverified.push("invoice_leg: some linked invoice accounts are unavailable");
  const contraExpected = invoices.some(inv => inv.amount == null || !Number.isFinite(inv.amount) || inv.amount <= 0)
    ? null
    : invoices.reduce((total, inv) => total + (inv.amount ?? 0), 0);
  if (ledgerAccountIds.length === 0) {
    unverified.push("invoice_leg: no invoice record carries a receivable/liability account id");
  } else if (contraExpected === null) {
    unverified.push("invoice_leg: the transaction carries no distribution amount for every linked invoice");
  } else {
    const contraPostings = postings.filter(p =>
      ledgerAccountIds.includes(p.accounts_id));
    const contraTotal = sumPostings(contraPostings,journal.cl_currencies_id);
    const perAccount = ledgerAccountIds.every(id=>{
      return sumsAgree(exactPostingSum(contraPostings.filter(p=>p.accounts_id===id),journal.cl_currencies_id),exactInvoiceSum(invoices.filter(inv=>inv.ledger_accounts_id===id)),Math.round(RECEIPT_LEDGER_AMOUNT_TOLERANCE * 100));
    });
    if (!Number.isFinite(contraTotal) || (contraDirection !== undefined && contraPostings.some(p=>p.type!==contraDirection)) || !perAccount || !sumsAgree(exactPostingSum(contraPostings,journal.cl_currencies_id), exactInvoiceSum(invoices), Math.round(RECEIPT_LEDGER_AMOUNT_TOLERANCE * 100))) {
      return {
        ok: false,
        code: "ledger_posting_mismatch",
        details: {
          ...withJournal,
          leg: "invoice",
          expected_amount: contraExpected,
          posted_amount: contraTotal,
          expected_accounts_ids: ledgerAccountIds,
          expected_type: contraDirection ?? null,
          posted_types: [...new Set(contraPostings.map(p=>p.type))],
          expectation_source: expectationSource,
        },
      };
    }
  }
  if (invoiceClientsId === null || invoices.some(inv=>inv.clients_id==null)) {
    unverified.push("client_leg: linked invoices carry no single clients_id");
  }

  return {
    ok: true,
    ...(journalId != null ? { journal_id: journalId } : {}),
    ...(unverified.length > 0 ? { unverified } : {}),
  };
}

export interface ReceiptLedgerApi {
  transactions: { get(id: number): Promise<Transaction> };
  saleInvoices: { get(id: number): Promise<SaleInvoice> };
  purchaseInvoices: { get(id: number): Promise<PurchaseInvoice> };
  journals: {
    listAll(params?: { start_date?: string; end_date?: string }): Promise<Journal[]>;
    get(id: number): Promise<Journal>;
  };
}

export interface TransactionInvoiceLink {
  table: InvoiceTable;
  id: number;
  /** EUR magnitude booked against this invoice, or null when a row's amount is unknown. */
  amount: number | null;
}

/**
 * Distinct invoice links carried by a transaction's items
 * (relation_table/relation_id), each with the EUR amount booked against it.
 *
 * Several item rows may point at one invoice, so amounts are summed exactly over
 * their observed spellings (Astra EV4 M2: EUR 10.001 + 90.013 is 100.014, never the
 * float 100.01400000000001). A row whose amount is not a finite number makes the
 * whole invoice's amount unknown (`null`) rather than silently under-counting the
 * expectation.
 */
export function invoiceLinksFromTransaction(tx: Transaction): TransactionInvoiceLink[] {
  const order: Array<{ table: InvoiceTable; id: number; key: string }> = [];
  const sums = new Map<string, ExactAmount | null>();
  for (const item of tx.items ?? []) {
    const table = item.relation_table;
    const id = item.relation_id;
    if (typeof id !== "number" || id <= 0) continue;
    if (table !== "sale_invoices" && table !== "purchase_invoices") continue;
    const key = `${table}:${id}`;
    if (!sums.has(key)) {
      order.push({ table, id, key });
      sums.set(key, { units: 0n, scale: 2 });
    }
    const proof=positiveEurAmount(item,tx.cl_currencies_id);
    const running = sums.get(key);
    if (running === null || running === undefined) continue;
    sums.set(key, proof.ok ? sumExactAmounts([running, exactEuroAmount(proof.value)]) ?? null : null);
  }
  return order.map(({ table, id, key }) => {
    const sum = sums.get(key);
    return { table, id, amount: sum ? exactAmountToNumber(sum) : null };
  });
}

/**
 * Re-read a just-confirmed transaction and assert the receipt invariant.
 *
 * Only invoice-linked confirms are checked — a transaction booked straight to
 * GL accounts has no invoice client to compare against, so it returns
 * `{ ok: true, skipped: "no_invoice_distribution" }`.
 */
export async function verifyInvoiceReceiptLedger(
  api: ReceiptLedgerApi,
  txId: number,
): Promise<ReceiptLedgerCheckResult> {
  const tx = await api.transactions.get(txId);
  const links = invoiceLinksFromTransaction(tx);
  if (links.length === 0) return { ok: true, skipped: "no_invoice_distribution" };

  const invoices: LinkedReceiptInvoice[] = [];
  for (const link of links) {
    if (link.table === "sale_invoices") {
      const invoice = await api.saleInvoices.get(link.id);
      invoices.push({
        table: "sale_invoices",
        id: link.id,
        clients_id: invoice?.clients_id ?? null,
        ledger_accounts_id: invoice?.receivable_accounts_id ?? null,
        amount: link.amount,
        gross_price: invoice.gross_price,
        paid_in_cash: invoice.paid_in_cash,
        sale_invoice_type: invoice.sale_invoice_type,
        credit_sale_invoices_id: invoice.credit_sale_invoices_id,
      });
    } else {
      const invoice = await api.purchaseInvoices.get(link.id);
      invoices.push({
        table: "purchase_invoices",
        id: link.id,
        clients_id: invoice?.clients_id ?? null,
        ledger_accounts_id: invoice?.liability_accounts_id ?? null,
        amount: link.amount,
        gross_price: invoice.gross_price,
        paid_in_cash: invoice.paid_in_cash,
      });
    }
  }

  // One day of journals, not the whole ledger: the registration journal's
  // effective_date is the transaction's date, and `/journals` filters that
  // range server-side. Only the candidates that came back without postings are
  // then fetched individually.
  const sameDay = await api.journals.listAll({ start_date: tx.date, end_date: tx.date });
  const journals: Journal[] = [];
  for (const candidate of findRegistrationJournal(sameDay, txId)) {
    journals.push(candidate.id != null && (candidate.postings?.length ?? 0) === 0
      ? await api.journals.get(candidate.id)
      : candidate);
  }
  return checkReceiptLedger({ tx, invoices, journals });
}
