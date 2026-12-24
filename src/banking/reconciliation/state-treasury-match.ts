import type { PurchaseInvoice, SaleInvoice, Transaction } from "../../types/api.js";
import { stripCamtDescriptionMetadata } from "../../camt/duplicate-identity.js";
import { isInvalidatedPurchaseInvoice } from "../../purchase-invoice-status.js";
import { journalReferenceKey } from "../../journal-reference-scan.js";
import {
  describeInvoiceState, documentReferenceOnTransaction, invoiceLabel, invoiceNumbersNamedInText, isSaleCreditNoteOrUnknownType,
  namedInvoicePoolEntries, saleInvoiceNumber, splitPaymentOf, stateOf, withLedgerNumbers, type NamedInvoicePoolEntry,
} from "./document-reference.js";
import { getInvoiceMatchEligibility } from "./match-score.js";

// Which one invoice a state treasury payment names. PURE. The caller has proven the counterparty
// (isStateTreasuryPayment) and still applies the direction, bank reference, currency and duplicate gates.

type InvoiceKind = NamedInvoicePoolEntry["type"];
type NamedInvoice = { type: InvoiceKind; inv: SaleInvoice | PurchaseInvoice; number: string };

export type StateTreasuryReading =
  | { kind: "invoice"; type: InvoiceKind; inv: SaleInvoice | PurchaseInvoice; number: string }
  /** `blocks`: the text contradicts an automatic match by any rule; otherwise it only proves nothing itself. */
  | { kind: "hold"; blocks: boolean; reason: string };

const fold = (text: string) => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
const STATE_FEE = /riigiloiv|kandeavaldus/u;
const REFUND = /tagast|tagasimakse|tagasikan|topelt|kreedit/u;
/** A number after one of these words is a contract, order or reference number. */
const OTHER_NUMBER_WORD = /^(?:leping|tellimu|hange|hanke|viite)/u;

// The treasury's own payment text: "RKID:<20 digits> <paying body> <invoice number> <invoice date>", where the
// number's separators have become spaces ("2026_15" → "2026 15"). The import may have dropped the RKID token.
const RKID_START = /^\s*RKID:/iu;
const RKID_TOKEN = /^\s*RKID:\s*\d{20}(?!\d)/iu;
const COMPLETE_DATE = /(?<![\p{L}\d.])(?:0[1-9]|[12]\d|3[01])\.(?:0[1-9]|1[0-2])\.(?:19|20)\d{2}(?![\p{L}\d])/u;
const words = (text: string) => fold(text).split(/[^\p{L}\d]+/u).filter(word => word !== "");
/** At this length a stored description may have been cut (the API keeps 150 characters). */
const CUT_LENGTH = 149;

/** The words up to the invoice date and how many of the last ones carry the number, "cut" / "unclear", or undefined for another text form. */
function treasuryTextNumber(text: string): { words: string[]; numberWords: number } | "cut" | "unclear" | undefined {
  const own = RKID_START.test(text);
  const body = text.replace(RKID_TOKEN, "");
  const date = COMPLETE_DATE.exec(body);
  if (date === null) return own ? "cut" : undefined;
  const before = words(body.slice(0, date.index));
  let numberWords = 0;
  while (numberWords < before.length && /\d/u.test(before[before.length - 1 - numberWords]!)) numberWords++;
  const elsewhere = [...before.slice(0, before.length - numberWords), ...words(body.slice(date.index + date[0].length))];
  if (numberWords === 0 || elsewhere.some(word => /\d/u.test(word) || OTHER_NUMBER_WORD.test(word))) return own ? "unclear" : undefined;
  return { words: before, numberWords };
}

/** The invoice's whole number is what stands before the date: never a part of it ("15" of "2026 15"). */
function isNumberBeforeDate(read: { words: string[]; numberWords: number }, number: string): boolean {
  const own = words(number);
  return own.length >= read.numberWords && own.length <= read.words.length
    && own.every((word, index) => word === read.words[read.words.length - own.length + index]);
}

function readText(tx: Transaction, allowed: { sale: boolean; purchase: boolean }) {
  const text = stripCamtDescriptionMetadata(tx.description ?? undefined) ?? "";
  return { text, treasuryForm: RKID_START.test(text) || !allowed.purchase ? treasuryTextNumber(text) : undefined };
}

/** The invoice's number as the payment text names it: before the date, behind a label, or a strong document number. */
function namesInvoice(tx: Transaction, read: ReturnType<typeof readText>, namedNumbers: ReadonlySet<string>, candidate: NamedInvoice): boolean {
  if (typeof read.treasuryForm === "string") return false;
  if (read.treasuryForm !== undefined) return isNumberBeforeDate(read.treasuryForm, candidate.number);
  const key = journalReferenceKey(candidate.number);
  return (/\d/u.test(key) && namedNumbers.has(key))
    || (candidate.type === "purchase_invoice" && documentReferenceOnTransaction(tx.description, candidate.inv as PurchaseInvoice) !== undefined);
}

const eur = (amount: number | null | undefined) => `${(amount ?? 0).toFixed(2)} EUR`;
const cents = (amount: number | null | undefined) => Math.round((amount ?? Number.NaN) * 100);

/**
 * The one open invoice the text names by its full number, equal to the payment to the cent, or why the row stays in
 * review. The body the text names is often the paying body's ministry, so it is never compared with the invoice's client.
 */
export function readStateTreasuryPayment(
  tx: Transaction,
  namedNumbers: ReadonlySet<string>,
  sales: readonly SaleInvoice[],
  purchases: readonly PurchaseInvoice[],
  pending: readonly Transaction[],
): StateTreasuryReading {
  const hold = (reason: string, blocks = true): StateTreasuryReading => ({ kind: "hold", blocks, reason });
  const eligibility = getInvoiceMatchEligibility(tx);
  const read = readText(tx, { sale: eligibility.allowSaleInvoices, purchase: eligibility.allowPurchaseInvoices });
  const plain = fold(read.text);
  if (STATE_FEE.test(plain)) return hold("the payment text names a state fee (riigilõiv), not an invoice; book it as a state fee");
  if (REFUND.test(plain)) return hold("the payment text says it is a refund (tagastamine) or a repeated payment; ask what it returns");
  if (read.treasuryForm === "cut") {
    return hold("the payment text is cut short before the invoice date, so the invoice number is not complete; read it from the bank statement", false);
  }

  const live = <T extends SaleInvoice | PurchaseInvoice>(rows: readonly T[]) => rows.filter(inv => inv.id !== undefined && !isInvalidatedPurchaseInvoice(inv));
  const hits: NamedInvoice[] = [
    ...(eligibility.allowSaleInvoices ? live(sales).map(inv => ({ type: "sale_invoice" as const, inv, number: saleInvoiceNumber(inv) })) : []),
    ...(eligibility.allowPurchaseInvoices ? live(purchases).map(inv => ({ type: "purchase_invoice" as const, inv, number: inv.number ?? "" })) : []),
  ].filter(candidate => namesInvoice(tx, read, namedNumbers, candidate));
  if (hits.length === 0) return hold("the payment text names no invoice of yours by its full number", false);
  const label = (hit: NamedInvoice) => invoiceLabel(hit.type, hit.inv.id!, hit.number);
  if (hits.length > 1) {
    const listed = [...hits].sort((a, b) => a.type.localeCompare(b.type) || a.inv.id! - b.inv.id!);
    return hold(`the payment text fits several invoices: ${listed.map(label).join(", ")}; ask which one it settles`);
  }
  const hit = hits[0]!;
  const { type, inv, number } = hit;
  if (read.treasuryForm === undefined) {
    const key = journalReferenceKey(number);
    if ([...namedNumbers].some(named => named !== key)) return hold(`the payment text names several numbers beside ${label(hit)}; ask what the payment covers`);
    if ((tx.description?.length ?? 0) >= CUT_LENGTH && journalReferenceKey(read.text).endsWith(key)) {
      return hold(`the payment text may be cut short right after ${label(hit)}'s number; check the number on the bank statement`);
    }
  }

  const entry = (type === "sale_invoice" ? namedInvoicePoolEntries([inv as SaleInvoice], []) : namedInvoicePoolEntries([], [inv as PurchaseInvoice]))[0]!;
  if (type === "sale_invoice" ? isSaleCreditNoteOrUnknownType(inv as SaleInvoice) : !((inv.gross_price ?? 0) > 0)) {
    return hold(`the payment text names ${label(hit)}, which is a credit note`);
  }
  if (stateOf(entry) !== "open") return hold(`the payment text names ${label(hit)}, but that invoice is ${describeInvoiceState(entry)}`);
  const payment = splitPaymentOf(tx);
  if (payment.currency !== "EUR" || entry.currency !== "EUR") return hold(`the payment text names ${label(hit)}, but the payment and the invoice are not both stated in EUR`);
  if (cents(tx.amount) !== cents(inv.gross_price)) {
    return hold(`the payment text names ${label(hit)}, but the payment is ${eur(tx.amount)} and the invoice ${eur(inv.gross_price)}`);
  }

  // Counted over all pending rows, so each of them is held whatever their order.
  const reference = inv.bank_ref_number?.trim();
  const rivals = pending.filter(other => {
    if (other === tx || cents(other.amount) !== cents(tx.amount)) return false;
    const { allowSaleInvoices: sale, allowPurchaseInvoices: purchase } = getInvoiceMatchEligibility(other);
    if (type === "sale_invoice" ? !sale : !purchase) return false;
    return (!!reference && other.ref_number?.trim() === reference)
      || namesInvoice(other, readText(other, { sale, purchase }), withLedgerNumbers(invoiceNumbersNamedInText(other.description), [entry]), hit);
  });
  if (rivals.length > 0) {
    return hold(`transactions ${[tx, ...rivals].map(row => row.id).sort((a, b) => (a ?? 0) - (b ?? 0)).join(", ")} name ${label(hit)} for the same amount; decide which payment settles it`);
  }
  return { kind: "invoice", type, inv, number };
}
