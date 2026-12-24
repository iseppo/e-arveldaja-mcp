import type { PurchaseInvoice, SaleInvoice, Transaction } from "../../types/api.js";
import { storedBankAccountNo, storedTextEnd, stripCamtDescriptionMetadata } from "../../camt/duplicate-identity.js";
import { isInvalidatedPurchaseInvoice } from "../../purchase-invoice-status.js";
import { journalReferenceKey, journalReferenceStrength, textCarriesStrongReference } from "../../journal-reference-scan.js";
import {
  afterShortenedName, COMPLETE_DATE_SOURCE, foldText as fold, OTHER_NUMBER_WORD, REFUND, STATE_FEE, textWords as words,
} from "../../camt/state-treasury-text.js";
import { normalizeIban } from "../../resolution/bank-account-resolution.js";
import { STATE_TREASURY_IBANS } from "../state-treasury.js";
import {
  describeInvoiceState, invoiceLabel, isSaleCreditNoteOrUnknownType, namedInvoicePoolEntries, saleInvoiceNumber, splitPaymentOf, stateOf,
  type NamedInvoicePoolEntry,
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

/** An invoice label that ends right before the number. */
const INVOICE_LABEL = /(?<![\p{L}\d])(?:arve|invoice|inv|arv)(?:[\s.]*(?:nr|no|number))?[\s.:#]*$/u;

// The treasury's own payment text: "RKID:<20 digits> <paying body> <invoice number> <invoice date>", where the
// number's separators have become spaces ("2026_15" → "2026 15"). The import may have dropped the digits, the token, or the end
// of the body's name ("RKID NÄID.. 2026 15 02.03.2026").
const RKID_START = /^\s*rkid\b/u;
/** The import leaves out only the digits when all the rest fits. */
const RKID_WITHOUT_DIGITS = /^\s*rkid\s/u;
const RKID_TOKEN = /^\s*rkid(?::\s*\d{20}(?!\d))?(?=\s)/u;
const COMPLETE_DATE = new RegExp(COMPLETE_DATE_SOURCE, "gu");
/** From this length a stored description may have been cut (the API keeps 150 characters; a space at the cut is trimmed). */
const CUT_LENGTH = 149;

type TextWord = { word: string; start: number; end: number; date: boolean };

/** The words of the payment text without the RKID token; a complete date is one word of its own. */
function readText(tx: Transaction) {
  const visible = stripCamtDescriptionMetadata(tx.description ?? undefined) ?? "";
  const plain = fold(visible);
  // Nothing before the mark of a shortened name counts as text: "MA.. 15" is not MA-15.
  const shortened = afterShortenedName(plain);
  const body = shortened ?? plain.replace(RKID_TOKEN, "");
  const dates = [...body.matchAll(COMPLETE_DATE)].map(match => ({ word: match[0], start: match.index, end: match.index + match[0].length, date: true }));
  const inDate = (start: number) => dates.some(date => start >= date.start && start < date.end);
  const textWords: TextWord[] = [
    ...dates,
    ...[...body.matchAll(/[\p{L}\d]+/gu)].filter(match => !inDate(match.index))
      .map(match => ({ word: match[0], start: match.index, end: match.index + match[0].length, date: false })),
  ].sort((a, b) => a.start - b.start);
  return { visible, plain, body, words: textWords, dates: dates.map(date => date.word), rkid: RKID_START.test(plain), shortened };
}
type PaymentText = ReturnType<typeof readText>;

/** Where the number's words stand one after another in the text, as [first, last] word positions. */
function occurrences(read: PaymentText, number: string): Array<[number, number]> {
  const own = words(number);
  if (!own.some(word => /\d/u.test(word))) return [];
  return read.words.flatMap((_, first): Array<[number, number]> =>
    own.every((word, index) => read.words[first + index]?.date === false && read.words[first + index]!.word === word) ? [[first, first + own.length - 1]] : []);
}

/**
 * The words that hold every digit of the text outside its dates and, read together, spell the invoice's number
 * whatever its separators ("1024 2" for 1024/2). A number that leaves another digit out is only a part of what is named.
 */
function wholeNumberAt(read: PaymentText, number: string): [number, number] | undefined {
  const joined = words(number).join("");
  const digits = read.words.flatMap((word, index) => !word.date && /\d/u.test(word.word) ? [index] : []);
  if (!/\d/u.test(joined) || digits.length === 0) return undefined;
  for (let first = digits[0]!; first >= 0 && !read.words[first]!.date; first--) {
    for (let last = digits.at(-1)!; last < read.words.length && !read.words[last]!.date; last++) {
      const span = read.words.slice(first, last + 1);
      if (!span.some(word => word.date) && span.map(word => word.word).join("") === joined) return [first, last];
    }
  }
  return undefined;
}

/** As above, or by its digits alone when the name was shortened: the letters before them ("MA-15") may have gone with it. */
function mayNameNumber(read: PaymentText, number: string): boolean {
  return wholeNumberAt(read, number) !== undefined
    || (typeof read.shortened === "string" && wholeNumberAt(read, words(number).join("").replace(/^\p{L}+/u, "")) !== undefined);
}

/** The number is written as the invoice has it and is not glued to more text ("KO-1024", "1024-A"). */
function isWrittenWhole(read: PaymentText, [first, last]: [number, number], number: string): boolean {
  return occurrences(read, number).some(([from, to]) => from === first && to === last)
    && !/[\p{L}\d][-/_]$/u.test(read.body.slice(0, read.words[first]!.start)) && !/^[-/_][\p{L}\d]/u.test(read.body.slice(read.words[last]!.end));
}

const eur = (amount: number | null | undefined) => `${(amount ?? 0).toFixed(2)} EUR`;
const cents = (amount: number | null | undefined) => Math.round((amount ?? Number.NaN) * 100);
const withoutSpaces = (reference: string | null | undefined) => (reference ?? "").replace(/\s+/g, "");

/** The invoice asks to be paid to an account that is not the treasury's and with another reference than the payment carries. */
function accountAndReferenceDiffer(tx: Transaction, inv: PurchaseInvoice): boolean {
  const account = normalizeIban(inv.bank_account_no);
  const [paid, asked] = [withoutSpaces(tx.ref_number), withoutSpaces(inv.bank_ref_number)];
  return account !== undefined && !STATE_TREASURY_IBANS.includes(account) && account !== normalizeIban(storedBankAccountNo(tx))
    && paid !== "" && asked !== "" && paid !== asked;
}
const printedDate = (date: string | null | undefined) => date ? date.slice(0, 10).split("-").reverse().join(".") : undefined;

/**
 * The one open invoice the text names by its full number, equal to the payment to the cent, or why the row stays in
 * review. The body the text names is often the paying body's ministry, so it is never compared with the invoice's client.
 */
export function readStateTreasuryPayment(
  tx: Transaction,
  sales: readonly SaleInvoice[],
  purchases: readonly PurchaseInvoice[],
  pending: readonly Transaction[],
): StateTreasuryReading {
  const hold = (reason: string, blocks = true): StateTreasuryReading => ({ kind: "hold", blocks, reason });
  const eligibility = getInvoiceMatchEligibility(tx);
  const read = readText(tx);
  if (STATE_FEE.test(read.plain)) return hold("the payment text names a state fee (riigilõiv), not an invoice; book it as a state fee");
  if (REFUND.test(read.plain)) return hold("the payment text says it is a refund (tagastamine) or a repeated payment; ask what it returns");
  // Shortened in another way than the import does it, or without a complete date, the treasury's own text and any text at the storage limit may have lost a part of the number.
  const atLimit = (tx.description?.length ?? 0) >= CUT_LENGTH;
  const mayBeCut = read.shortened === null || (read.dates.length === 0 && (read.rkid || atLimit));
  const cut = "the payment text is cut short, so the invoice number may not be complete; read it from the bank statement";
  // The lost end may name another invoice, a contract or a refund. A text the import shortened before the number still has its end.
  const end = read.shortened !== undefined || RKID_WITHOUT_DIGITS.test(read.plain) ? "kept" : storedTextEnd(tx.description);
  const endMayBeLost = end === "lost" || (end === "unknown" && atLimit);
  const endLost = "the end of the payment text may be missing (e-arveldaja keeps 150 characters), and it could name another invoice, a refund or a part payment; read the whole text from the bank statement";

  const live = <T extends SaleInvoice | PurchaseInvoice>(rows: readonly T[]) => rows.filter(inv => inv.id !== undefined && !isInvalidatedPurchaseInvoice(inv));
  const pool: NamedInvoice[] = [
    ...(eligibility.allowSaleInvoices ? live(sales).map(inv => ({ type: "sale_invoice" as const, inv, number: saleInvoiceNumber(inv) })) : []),
    ...(eligibility.allowPurchaseInvoices ? live(purchases).map(inv => ({ type: "purchase_invoice" as const, inv, number: inv.number ?? "" })) : []),
  ];
  const label = (hit: NamedInvoice) => invoiceLabel(hit.type, hit.inv.id!, hit.number);
  const list = (hits: NamedInvoice[]) => [...hits].sort((a, b) => a.type.localeCompare(b.type) || a.inv.id! - b.inv.id!).map(label).join(", ");
  const hits = pool.filter(candidate => mayNameNumber(read, candidate.number));
  if (hits.length > 1) return hold(`the payment text fits several invoices: ${list(hits)}; ask which one it settles`);
  if (hits.length === 0) {
    if (mayBeCut) return hold(cut, false);
    const parts = pool.filter(candidate => occurrences(read, candidate.number).length > 0);
    return parts.length > 0
      ? hold(`the payment text gives several numbers or a longer one, of which ${list(parts)} is only a part; ask what the payment covers`)
      : hold(endMayBeLost ? endLost : "the payment text names no invoice of yours by its full number", false);
  }
  const hit = hits[0]!;
  const { type, inv, number } = hit;
  if (mayBeCut) return hold(`${cut} (it may be ${label(hit)})`);
  if (endMayBeLost) return hold(`${endLost} (what is left names ${label(hit)})`);
  const at = wholeNumberAt(read, number);
  if (!at || !isWrittenWhole(read, at, number)) return hold(`the payment text may name ${label(hit)}, but the number is written differently; check it`);

  const labelled = INVOICE_LABEL.test(read.body.slice(0, read.words[at[0]]!.start));
  if (!labelled && read.words.some(word => OTHER_NUMBER_WORD.test(word.word))) {
    return hold("the payment text names no invoice of yours by its full number: the number in it belongs to a contract, an order or a reference", false);
  }
  const invoiceDate = printedDate(inv.create_date);
  const otherDates = read.dates.filter(date => date !== invoiceDate);
  if (otherDates.length > 0) {
    return hold(`the payment text names ${label(hit)} and gives the date ${otherDates.join(", ")}, but the invoice ${invoiceDate ? `is dated ${invoiceDate}` : "has no date"}; check which invoice is meant`);
  }
  const ownForm = read.rkid && read.words[at[1] + 1]?.date === true;
  if (type === "sale_invoice") {
    if (read.dates.length === 0) {
      return hold(`the payment text gives no complete invoice date to compare with ${label(hit)}${invoiceDate ? `, dated ${invoiceDate}` : ""}`, false);
    }
    if (!labelled && !ownForm) return hold(`the payment text has the number of ${label(hit)}, but neither the treasury's RKID code nor the word „arve” shows that it is an invoice number`, false);
  } else if (!labelled && !ownForm && !textCarriesStrongReference(read.visible, number)) {
    return hold(`the payment text has the number of ${label(hit)}, but nothing shows that it is an invoice number`, false);
  } else if (journalReferenceStrength(journalReferenceKey(number)) !== "strong" && accountAndReferenceDiffer(tx, inv as PurchaseInvoice)) {
    // Many suppliers have an invoice 15; a long number identifies it although the treasury uses its own account and reference.
    return hold(`the number of ${label(hit)} is too short to identify it when both the bank account and the reference on the invoice differ from the payment's; check who was paid`);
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
    if (!!reference && other.ref_number?.trim() === reference) return true;
    // Broader than the match itself: any payment that may mean this invoice.
    const text = readText(other);
    return mayNameNumber(text, number) || occurrences(text, number).length > 0;
  });
  if (rivals.length > 0) {
    return hold(`transactions ${[tx, ...rivals].map(row => row.id).sort((a, b) => (a ?? 0) - (b ?? 0)).join(", ")} name ${label(hit)} for the same amount; decide which payment settles it`);
  }
  return { kind: "invoice", type, inv, number };
}
