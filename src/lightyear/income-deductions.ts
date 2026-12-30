import { addUtcDays } from "../date-utils.js";
import { LIGHTYEAR_REPLACEMENT_DAYS } from "../ledger-evidence/windows.js";
import { isStrictDate } from "../strict-date.js";
import type { Journal } from "../types/api.js";
import type { AccountScope } from "./account-facts.js";
import type { Coverage } from "./coverage.js";
import { parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { boundedIeeeNoise, moneyToSafeCents, normalizedCurrency } from "./fx.js";
import { isEurJournal, isPosting } from "./journal-evidence.js";
import { isMovementKey } from "./movement-key.js";
import { isActivityReference, legacyIncome } from "./numbers.js";
import { replayFrozenFx, type FrozenFxOutcomes } from "../fx/ecb-rates.js";
import { usdCentsToEurCents } from "./usd-pool.js";
import type { Movement } from "./movements.js";

export interface Evidence {
  scope: AccountScope;
  journals: readonly Journal[];
  journalStates: Coverage["journalStates"];
  statementState?: Coverage["of"];
  allRows?: readonly AccountStatementRow[];
  incomeAccounts: ReadonlySet<number>;
  tax_account?: number;
  fee_account?: number;
}

interface Charge {
  account?: number;
  journal_id?: number;
  amount_eur?: number;
}

export interface IncomeDeductionCheck {
  status: "matched_eur" | "consistent_usd" | "review";
  reason?: string;
  receipt_journal_id?: number;
  receipt_journal_date?: string;
  receipt_hint?: { journal_id: number; date: string; basis: "coverage" | "nearby_eur_net" };
  tax?: Charge;
  fee?: Charge;
}

function cents(value: number) {
  const amount = moneyToSafeCents(value);
  return amount !== null && amount / 100 === value && amount >= 0 ? amount : null;
}

function scopedReceipt(journal: Journal, scope: AccountScope) {
  const { id, effective_date: date } = journal;
  if (!id || id < 0 || !Number.isSafeInteger(id) || !isStrictDate(date) || journal.registered !== true ||
    !journal.postings?.length || !isEurJournal(journal)) return;
  const broker = journal.postings.filter(p => !p.is_deleted && p.accounts_id === scope.broker_account);
  const debit = broker[0];
  if (broker.length !== 1 || !debit || debit.type !== "D" || !isPosting(debit, scope.broker_account, scope.broker_dimension_id)) return;
  const paid = cents(debit.amount);
  if (paid) return { id, date, paid };
}

// Each independently rounded EUR amount must admit the same positive EUR/USD ratio.
// This does not establish which historical rate should have been used.
function consistentRate(pairs: [number, number][]): boolean {
  let low = 0, high = Infinity;
  for (const [usd, eur] of pairs) {
    low = Math.max(low, (eur - 0.5) / usd);
    high = Math.min(high, (eur + 0.5) / usd);
  }
  return low < high;
}

/** Generated receipt numbers bind the balance sheet only. Reclassifying income
 * is fine, but dropping a deduction can leave the broker debit unchanged.
 * Only true requires reassignment. An additional fee is advisory. */
export function changedIncomeAmounts(journal: Journal, row: Movement, scope: AccountScope, rates?: FrozenFxOutcomes): boolean | "additional_fee" {
  const { tax, fee } = row.incomeParts ?? {};
  if (tax === undefined || fee === undefined) return false;
  const deductions: number[] = [];
  let net = 0, gross = 0;
  for (const p of journal.postings ?? []) {
    if (p.is_deleted) continue;
    const amount = moneyToSafeCents(p.amount);
    if (!amount || amount < 0 || Math.abs(amount / 100 - p.amount) > boundedIeeeNoise(p.amount) ||
      (p.type !== "D" && p.type !== "C")) return true;
    if (isPosting(p, scope.broker_account, scope.broker_dimension_id)) {
      if (p.type !== "D") return true;
      net += amount;
    } else if (p.type === "C") gross += amount;
    else deductions.push(amount);
  }
  if (gross !== net + deductions.reduce((sum, amount) => sum + amount, 0)) return true;
  // Splitting the original income across credits is a reclassification.
  // Adding a deduction where none existed changes the gross receipt.
  if (!tax && !fee) return deductions.length !== 0;
  const expected = [tax, fee].sort((a, b) => b - a);
  deductions.sort((a, b) => b - a);
  if (deductions.length > expected.length) return true;
  if (row.usd === undefined) {
    // An owner can gross up a fee-only receipt without losing any of the
    // original deduction. Flag that difference but keep the covered cash.
    if (!tax && row.eur === net && deductions.length === 1 && deductions[0]! > fee) return "additional_fee";
    return row.eur !== net || expected.some((x, i) => (deductions[i] ?? 0) !== x);
  }
  const rate = replayFrozenFx(rates ?? {}, "USD", row.date);
  if (rate.ok) return usdCentsToEurCents(row.usd, rate.rate.rate) !== net ||
    expected.some((x, i) => (deductions[i] ?? 0) !== usdCentsToEurCents(x, rate.rate.rate));
  // At first adoption a rate may be unavailable. Still require the receipt
  // and both deductions to admit one common exchange rate after rounding.
  const pairs: [number, number][] = [[row.usd, net]];
  for (const [i, x] of expected.entries()) {
    if (x) pairs.push([x, deductions[i] ?? 0]);
    else if (deductions[i]) return true;
  }
  return !consistentRate(pairs);
}

/** Reconcile only an exact-reference receipt and its linked deduction lines.
 * The outcome is a preview diagnostic, never evidence for changing coverage. */
export function incomeDeductionChecks(rows: readonly AccountStatementRow[], evidence: Evidence): (IncomeDeductionCheck | undefined)[] {
  const { scope, journals, journalStates, tax_account, fee_account } = evidence;
  const occurrences = new Map<string, number>(), byRef = new Map<string, Journal[]>();
  const byDay = new Map<string, { id: number; date: string; paid: number; ref: string }[]>();
  const hasActivity = rows.some(row => row.broker_reference && isActivityReference(row.broker_reference));
  // Automatic coverage can claim a receipt outside the selected year without an owner assignment.
  const bookedIds = new Set<number>();
  for (const { broker_reference: ref, reference } of evidence.allRows ?? rows) {
    if (ref) occurrences.set(ref, (occurrences.get(ref) ?? 0) + 1);
    const state = hasActivity ? evidence.statementState?.(reference) : undefined;
    if (state?.state === "booked") for (const id of state.ids) bookedIds.add(id);
  }
  for (const journal of journals) {
    const number = journal.document_number;
    if (journal.is_deleted || typeof number !== "string" || !legacyIncome(number) ||
      (journal.id !== undefined && journalStates.get(journal.id) === "excluded")) continue;
    const ref = number.replace(/^LY:/, "");
    if (hasActivity) {
      const receipt = scopedReceipt(journal, scope);
      if (receipt) {
        const group = byDay.get(receipt.date) ?? [];
        group.push({ ...receipt, ref });
        byDay.set(receipt.date, group);
      }
    }
    if (!occurrences.has(ref)) continue;
    const found = byRef.get(ref);
    if (found) found.push(journal);
    else byRef.set(ref, [journal]);
  }

  return rows.map(row => {
    if (row.tax_amount === 0 && row.fee === 0) return undefined;
    const result: IncomeDeductionCheck = {
      status: "review", ...(row.tax_amount ? { tax: { account: tax_account } } : {}), ...(row.fee ? { fee: { account: fee_account } } : {}),
    };
    const review = (reason: string): IncomeDeductionCheck => ({ ...result, reason });
    const net = cents(row.net_amount), gross = cents(row.gross_amount), tax = cents(row.tax_amount), fee = cents(row.fee);
    const date = parseLightyearDate(row.date), currency = normalizedCurrency(row.ccy);
    if (!net || !gross || tax === null || fee === null || net + tax + fee !== gross || !isStrictDate(date)) return review("invalid_statement_amounts");
    if (currency !== "EUR" && currency !== "USD") return review("unsupported_currency");
    const ref = row.broker_reference;
    if (!ref || ref === row.reference || isMovementKey(ref)) return review("no_broker_reference");
    const state = evidence.statementState?.(row.reference);
    if (isActivityReference(ref)) {
      // Local IDs cannot prove a CSV link. Never compare USD nominal cash with an EUR debit.
      // Use the same date tolerance as corrected payment timestamps.
      const nearby = [];
      for (let offset = -LIGHTYEAR_REPLACEMENT_DAYS; offset <= LIGHTYEAR_REPLACEMENT_DAYS; offset++) {
        nearby.push(...byDay.get(addUtcDays(date, offset)) ?? []);
      }
      const prefix = row.type === "Dividend" ? "DD-" : row.type === "Reward" ? "RW-" : "IN-";
      const hints = nearby.filter(receipt => state?.state === "booked" ? state.ids.includes(receipt.id)
        : currency === "EUR" && receipt.paid === net && receipt.ref.startsWith(prefix) &&
          !bookedIds.has(receipt.id) && journalStates.get(receipt.id) !== "assigned");
      if (hints.length === 1) {
        const hint = hints[0]!;
        result.receipt_hint = { journal_id: hint.id, date: hint.date, basis: state?.state === "booked" ? "coverage" : "nearby_eur_net" };
      }
      return review("original_reference_unavailable");
    }
    if (occurrences.get(ref) !== 1) return review("ambiguous_reference");
    const candidates = byRef.get(ref);
    if (!candidates) return review("no_linked_entry");
    if (candidates.some(j => j.effective_date?.slice(0, 10) !== date)) {
      // Only a navigation hint. A different day always blocks reconciliation.
      const mismatch = review("date_mismatch");
      if (candidates.length !== 1) return mismatch;
      const receipt = scopedReceipt(candidates[0]!, scope);
      if (!receipt || journalStates.get(receipt.id) === "assigned") return mismatch;
      return { ...mismatch, receipt_journal_id: receipt.id, receipt_journal_date: receipt.date };
    }
    if (candidates.some(j => j.registered !== true)) return review("unregistered_entry");
    if (new Set(candidates.map(j => j.id)).size !== candidates.length) return review("ambiguous_reference");
    // An unresolved hand entry can still be compared. An assigned one must
    // belong to this movement, not an owner decision about another payment.
    if (candidates.some(j => j.id !== undefined && journalStates.get(j.id) === "assigned" &&
      !(state?.state === "booked" && state.ids.includes(j.id)))) return review("unresolved_assignment");

    // Exactly one broker debit. A separate deduction can credit either the
    // same income account (gross-up) or the scoped broker (cash withdrawal).
    let grossEur = 0, netEur = 0, income: string | undefined, verifiedIncome = false;
    const missingAccount = tax && !tax_account ? "tax_account_required" : fee && !fee_account ? "fee_account_required" : undefined;
    const pairs: [number, number][] = [];
    for (const journal of candidates) {
      const id = journal.id;
      if (!id || id < 0 || !Number.isSafeInteger(id) || !journal.postings?.length || !isEurJournal(journal)) return review("invalid_journal");
      let total = 0, credits = 0, reducesCash = false;
      for (const p of journal.postings) {
        if (p.is_deleted) continue;
        const amount = cents(p.amount);
        if (!amount || !Number.isSafeInteger(p.accounts_id) || p.accounts_id <= 0 || (p.type !== "D" && p.type !== "C")) return review("invalid_journal");
        const signed = p.type === "D" ? amount : -amount;
        total += signed;
        if (p.type === "C") credits++;
        if (p.accounts_id === scope.broker_account) {
          if (!isPosting(p, scope.broker_account, scope.broker_dimension_id)) return review("wrong_dimension");
          if (p.type === "D") {
            if (result.receipt_journal_id) return review("ambiguous_receipt");
            result.receipt_journal_id = id;
          } else reducesCash = true;
          netEur += signed;
        } else if (p.type === "C") {
          const account = p.accounts_id + "/" + (p.accounts_dimensions_id ?? "");
          if ((income && income !== account) || p.accounts_id === tax_account || p.accounts_id === fee_account) return review("account_mismatch");
          income = account;
          verifiedIncome = evidence.incomeAccounts.has(p.accounts_id);
          grossEur += amount;
        } else {
          if (tax && fee && tax_account && tax_account === fee_account) return review("ambiguous_accounts");
          const charge = result.tax && p.accounts_id === tax_account ? result.tax : p.accounts_id === fee_account ? result.fee : undefined;
          if (!charge) return review(missingAccount ?? "account_mismatch");
          if (charge.journal_id) return review("ambiguous_deduction");
          charge.journal_id = id;
          charge.amount_eur = amount / 100;
          pairs.push([charge === result.tax ? tax : fee, amount]);
        }
      }
      if (credits !== 1 || total !== 0 || (reducesCash && result.receipt_journal_id === id)) return review("invalid_journal");
    }
    if (!result.receipt_journal_id || !income || netEur <= 0 || !Number.isSafeInteger(grossEur)) return review("no_receipt");
    if (!result.tax?.journal_id && !result.fee?.journal_id) {
      if (currency === "USD") return review("fx_amount_unverified");
      return review(net !== netEur ? "amount_mismatch" : "net_only");
    }
    if (missingAccount) return review(missingAccount);
    if (!verifiedIncome) return review("income_account_unverified");
    if ((tax && !result.tax?.journal_id) || (fee && !result.fee?.journal_id)) return review("incomplete_deductions");
    pairs.push([net, netEur], [gross, grossEur]);
    if (currency === "EUR" ? pairs.some(([expected, actual]) => expected !== actual) : !consistentRate(pairs)) return review("amount_mismatch");
    result.status = currency === "EUR" ? "matched_eur" : "consistent_usd";
    return result;
  });
}
