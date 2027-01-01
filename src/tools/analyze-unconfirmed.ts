import { DUPLICATE_SCAN_WINDOW_DAYS, UNCONFIRMED_DUPLICATE_WINDOW_DAYS } from "../ledger-evidence/windows.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { registerTool } from "../mcp-compat.js";
import { toMcpJson, wrapUntrustedOcr } from "../mcp-json.js";
import type { ApiContext } from "./crud-tools.js";
import type { SaleInvoice, PurchaseInvoice, Transaction, Journal } from "../types/api.js";
import { readOnly } from "../annotations.js";
import { reportProgress } from "../progress.js";
import { isProjectTransaction } from "../transaction-status.js";
import { getInvoiceMatchEligibility, matchScore, buildInvoiceIndex, getIndexedCandidates } from "./bank-reconciliation.js";
import { normalizeCompanyName, sameCompanyIdentity } from "../company-name.js";
import {
  counterpartyIbanOf,
  evaluateTransferPair,
  hasMirrorOwnOriginEvidence,
  mirrorIbanConflict,
  hasUnverifiableCamtMarker,
  inferOneSidedTransfer,
  sourceIbanConflicts,
  feeDifferingJournalReason,
  exchangeDifferingJournalReason,
  exchangeDifferingTransferJournals,
  feeDifferingTransferJournals,
  journalNamesAnotherRowOf,
  journalRegistersRowOn,
  journalRegistersForeignRow,
  nearbyTransferJournals,
  possibleFeePair,
  isCamtCounterpartyIbanOmitted,
  journalEurNetCents,
  resolveTransfer,
  resolveWithReferences,
  transferReferencesOf,
  unverifiedMarkerTransferClaim,
  type OneSidedInference,
} from "../banking/reconciliation/inter-account-matcher.js";
import { runInterAccountMatching, runSuggestMatches } from "../banking/reconciliation/executor.js";
import type { InterAccountMatchResult, PairResult, SuggestMatchRow } from "../banking/reconciliation/types.js";
import { comparableTransactionAmount, isAmbiguousForeignInvoiceBase, sameAmountToTheCent } from "../banking/reconciliation/match-score.js";
import { isSaleCreditNoteOrUnknownType } from "../banking/reconciliation/document-reference.js";
import { legacyTruncatedCamtMarkerHint } from "../camt/duplicate-identity.js";
import { buildBankAccountLookups } from "./inter-account-utils.js";
import { toUtcDay } from "../date-utils.js";
import { bankTransactionDirection, storedTypeContradictsMarker, signedBankTransactionDirection } from "../bank-transaction-direction.js";
import { DIRECTION_TYPE_CONFLICT, DIRECTION_TYPE_CONFLICT_NEXT_ACTION, DIRECTION_TYPE_CONFLICT_REASON, saleCreditNoteNextAction } from "../banking/transaction-material-snapshot.js";
import { decodeInvoiceStatusCritical } from "../api/critical-codecs.js";
import { BookingGuard } from "../booking-guard.js";
import { ConnectionSwitchInterruptedError } from "../connection-safety.js";
import { HttpError } from "../http-client.js";
import { isSetupModeError } from "../server/setup-mode.js";
import { payrollRemainderRoutes, type PayrollRemainderRoute } from "../banking/payroll-remainder-route.js";

/** Known fee/charge patterns for expense detection */
const EXPENSE_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /\b(teenustasu|service fee|commission|tasud?)\b/i, label: "bank_fee" },
  { pattern: /\b(kaardimakse.*tasu|card.*fee|interchange)\b/i, label: "card_fee" },
  { pattern: /\b(intress|interest)\b/i, label: "interest" },
  { pattern: /\b(konto.*tasu|account.*fee|maintenance)\b/i, label: "account_fee" },
  { pattern: /\b(valuuta.*vahetuse?|currency.*exchange|fx fee)\b/i, label: "fx_fee" },
];

// Small-expense threshold in EUR. EUR-centric: foreign-currency transactions are compared
// by their nominal amount, which may differ from the EUR equivalent.
const MAX_EXPENSE_AMOUNT = 50;

const MS_PER_DAY = 86_400_000;

function shiftDate(date: string, days: number): string {
  return new Date(toUtcDay(date) + days * MS_PER_DAY).toISOString().slice(0, 10);
}

/** Rows of `candidate_invoices` per suggestion. */
const MAX_CANDIDATE_INVOICES = 10;

type InvoiceCandidate = { table: "sale_invoices" | "purchase_invoices"; id: number; confidence: number; reasons: string[] };

/** Each invoice once, best score first. */
function rankedCandidates(candidates: readonly InvoiceCandidate[]): InvoiceCandidate[] {
  return [...new Map(candidates.map(c => [`${c.table}:${c.id}`, c])).values()].sort((a, b) => b.confidence - a.confidence);
}

function candidateInvoices(candidates: readonly InvoiceCandidate[]): Pick<Suggestion, "candidate_invoices" | "candidate_invoice_count"> {
  const ranked = rankedCandidates(candidates);
  if (ranked.length === 0) return {};
  return {
    candidate_invoices: ranked.slice(0, MAX_CANDIDATE_INVOICES).map(c => ({ related_table: c.table, related_id: c.id })),
    candidate_invoice_count: ranked.length,
  };
}

interface Suggestion {
  transaction_id: number;
  date: string;
  amount: number;
  currency: string;
  description: string | null | undefined;
  bank_account_name: string | null | undefined;
  suggested_action:
    | "reimport_duplicate"
    | "likely_duplicate"
    | "confirm_invoice"
    | "confirm_inter_account"
    | "confirm_expense"
    | "manual_review";
  reason: string;
  confidence?: number;
  distribution?: { related_table: string; related_id?: number; related_sub_id?: number; amount: number };
  duplicate_journal_id?: number;
  duplicate_journal_ids?: number[];
  match_confidence?: number;
  /** The best-scoring matches, at most MAX_CANDIDATE_INVOICES; candidate_invoice_count is how many there are. */
  candidate_invoices?: Array<{ related_table: string; related_id: number }>;
  candidate_invoice_count?: number;
  /** Set on a review whose CAMT marker sig fails the checksum. */
  code?: "camt_marker_unverified" | "own_account_not_bookable" | "unregistered_iban_needs_mirror" | "source_iban_conflict" | "mirror_iban_conflict"
    | "direction_type_conflict" | "payroll_payment_link_in_e_arveldaja";
  /**
   * With code payroll_payment_link_in_e_arveldaja: link the payment to the payroll calculation in e-arveldaja (no journal, no
   * booking to the liability). `basis` "payroll_text" (explicit salary evidence) is checked before invoice ranking and lists
   * competing open invoices in `candidate_invoices` as evidence only; an amount-only basis is conditional advice given only
   * when no invoice matched.
   */
  payroll_guidance?: PayrollRemainderRoute;
}

/** One analyze_unconfirmed_transactions suggestion on the wire: the free text is sandbox-wrapped (absent when empty). */
export type AnalyzeUnconfirmedSuggestion = Omit<Suggestion, "description" | "bank_account_name"> & {
  description?: string;
  bank_account_name?: string;
};

/** The analyze_unconfirmed_transactions payload; summary counts suggestions per action (absent action = 0). */
export type AnalyzeUnconfirmedPayload = {
  total_unconfirmed: number;
  summary: Partial<Record<Suggestion["suggested_action"], number>>;
  suggestions: AnalyzeUnconfirmedSuggestion[];
};

function buildBankJournalDuplicateKey(
  accountsDimensionsId: number,
  type: "D" | "C",
  amount: number,
  date: string,
): string {
  return `${accountsDimensionsId}|${type}|${amount}|${date}`;
}

/** The row's EUR amount: `amount` for a EUR row, else a finite `base_amount` (never the nominal foreign amount). */
function rowEurAmount(tx: Transaction): number | undefined {
  if ((tx.cl_currencies_id ?? "EUR").toUpperCase() === "EUR") return tx.base_amount ?? tx.amount;
  return typeof tx.base_amount === "number" && Number.isFinite(tx.base_amount) ? tx.base_amount : undefined;
}

/**
 * Whether a journal books this row's money:its AGGREGATED EUR net on the
 * row's own bank dimension equals the row's signed amount to the cent
 * (incoming debits the bank) — the own-account half of reconcile's
 * `journalMovesTransfer`. An unsigned row has no provable side, so nothing
 * covers it; a foreign posting — or a foreign-currency row — without a EUR
 * base amount is not EUR-comparable.
 */
function journalCoversRow(journal: Journal | undefined, tx: Transaction): boolean {
  if (!journal) return false;
  const direction = bankTransactionDirection(tx);
  if (direction === "unknown") return false;
  const amountEur = rowEurAmount(tx);
  if (amountEur === undefined) return false;
  const net = journalEurNetCents(journal, tx.accounts_dimensions_id);
  if (net === undefined) return false;
  return net === (direction === "incoming" ? 1 : -1) * Math.round(Math.abs(amountEur) * 100);
}

export function registerAnalyzeUnconfirmedTools(server: McpServer, api: ApiContext): void {

  registerTool(server, "analyze_unconfirmed_transactions",
    "Read-only analysis of unconfirmed bank transactions: payroll guidance, duplicates, invoice matches, own-account transfers and expense patterns.",
    {
      min_confidence: z.number().optional().describe("Minimum confidence for invoice matches 0-100 (default 40)"),
      accounts_dimensions_id: z.number().optional().describe("Filter to a specific bank account dimension ID"),
    },
    { ...readOnly, title: "Analyze Unconfirmed Transactions" },
    async ({ min_confidence, accounts_dimensions_id }) => {
      const threshold = min_confidence ?? 40;

      // Fetch all data in parallel
      const [allTx, allSales, allPurchases, bankAccounts, accountDimensions, invoiceInfo, allJournals] = await Promise.all([
        api.transactions.listAll({ reportOnly: true }),
        api.saleInvoices.listAll(),
        api.purchaseInvoices.listAll(),
        api.readonly.getBankAccounts(),
        api.readonly.getAccountDimensions(),
        api.readonly.getInvoiceInfo(),
        api.journals.listAllWithPostings(undefined, { reportOnly: true }),
      ]);

      // Filter unconfirmed transactions
      let unconfirmed = allTx.filter(isProjectTransaction);
      if (accounts_dimensions_id !== undefined) {
        unconfirmed = unconfirmed.filter(tx => tx.accounts_dimensions_id === accounts_dimensions_id);
      }
      // A row paying an open payroll liability is linked to the payroll calculation in e-arveldaja (A-S3): say so.
      // Advisory; an unreadable chart only drops the hint.
      let payrollRoutes = new Map<number, PayrollRemainderRoute>();
      try {
        payrollRoutes = payrollRemainderRoutes({ transactions: unconfirmed, journals: allJournals, accounts: await api.readonly.getAccounts() });
      } catch (error) {
        process.stderr.write(`analyze_unconfirmed_transactions: payroll guidance check skipped: ${error instanceof Error ? error.message : String(error)}\n`);
      }

      // Open invoices — the same fail-closed decode as the reconcile paths: a
      // malformed payment_status must not let a settled invoice look open.
      const openSales = allSales.filter((inv: SaleInvoice) => {
        const critical = decodeInvoiceStatusCritical(inv);
        return critical.payment_status !== "PAID" && critical.status === "CONFIRMED";
      });
      const openPurchases = allPurchases.filter((inv: PurchaseInvoice) => {
        const critical = decodeInvoiceStatusCritical(inv);
        return critical.payment_status !== "PAID" && critical.status === "CONFIRMED";
      });
      const saleIndex = buildInvoiceIndex(openSales);
      const purchaseIndex = buildInvoiceIndex(openPurchases);

      const { ownIbanToDimension, dimensionToIban, dimensionToTitle, dimensionToAccountsId, ownDimensionIds, ownIbansWithoutDimension } =
        buildBankAccountLookups(bankAccounts, accountDimensions);
      const companyLegalName = invoiceInfo.invoice_company_name ?? "";

      // reconcile_inter_account_transfers holds a transfer for review instead
      // of booking it when the target account carries a PROJECT row pointing
      // back at this account that is either a possible fee-deducted leg or an
      // equal-amount mirror without own-origin evidence (it cannot be deleted).
      // A confirm_inter_account distribution for such a row would double-book.
      const allProject = allTx.filter(isProjectTransaction);
      const inferenceLookups = {
        ownIbanToDimension, dimensionToIban, ownIbansWithoutDimension, companyName: normalizeCompanyName(companyLegalName), companyLegalName,
        targetAccountsDimensionsId: undefined,
      };
      const inferenceCache = new Map<number, OneSidedInference>();
      const selfConflicts = new Map<number, number>();
      for (const { tx, mirrors } of sourceIbanConflicts(allProject.filter(row => !hasUnverifiableCamtMarker(row)),
        inferenceLookups, inferenceCache, UNCONFIRMED_DUPLICATE_WINDOW_DAYS)) {
        selfConflicts.set(tx.id!, tx.id!);
        for (const { other } of mirrors) selfConflicts.set(other.id!, tx.id!);
      }
      // Journals whose other leg is shown to be a waiting row, as reconcile's
      // exact check settles it: each row takes at most one journal, and a row
      // that another waiting row pairs with proves none.
      let bookedForAnotherRowIds: Set<string> | undefined;
      const bookedForAnotherRow = (): ReadonlySet<string> => {
        if (bookedForAnotherRowIds) return bookedForAnotherRowIds;
        bookedForAnotherRowIds = new Set();
        const legGuard = BookingGuard.fromSnapshot(api, [...guard.journals], ownDimensionIds);
        for (const leg of allProject) {
          const { targetDimension } = inferOneSidedTransfer(leg, inferenceLookups, inferenceCache);
          if (!targetDimension || signedBankTransactionDirection(leg) === undefined) continue;
          if (allProject.some(other => other.accounts_dimensions_id === targetDimension &&
            [evaluateTransferPair(leg, other, inferenceLookups, UNCONFIRMED_DUPLICATE_WINDOW_DAYS),
              evaluateTransferPair(other, leg, inferenceLookups, UNCONFIRMED_DUPLICATE_WINDOW_DAYS)].some(pair => pair.kind !== "rejected"))) continue;
          const resolution = resolveWithReferences(transferReferencesOf(leg, guard.journals), (reference, consume) => resolveTransfer(legGuard, {
            sourceDim: leg.accounts_dimensions_id, targetDim: targetDimension, amount: Math.abs(comparableTransactionAmount(leg)),
            date: leg.date, maxGapDays: UNCONFIRMED_DUPLICATE_WINDOW_DAYS, reference,
          }, leg, consume), true);
          if (resolution.status === "matched" && !conflictingMirror(leg, resolution.journal_id)) bookedForAnotherRowIds.add(`${leg.accounts_dimensions_id}|${resolution.journal_id}`);
        }
        return bookedForAnotherRowIds;
      };
      // Two waiting rows can be one transfer. Reconcile's own dry matching says whether it books them as a pair or holds
      // them; it runs at most once, and only when another own account has a waiting own-transfer row within its search radius.
      // "failed": a read of that run failed, so no own-transfer row may be offered for booking on its own.
      let interAccountMatch: InterAccountMatchResult | "failed" | undefined;
      const pairOf = (tx: Transaction): PairResult | undefined =>
        interAccountMatch === "failed" ? undefined
          : interAccountMatch?.matchedPairs.find(row => row.outgoing_transaction_id === tx.id || row.incoming_transaction_id === tx.id);
      const reconcileReviewReason = (tx: Transaction, targetDim: number): string | undefined => {
        const txDirection = bankTransactionDirection(tx);
        for (const other of allProject) {
          if (other.id === tx.id || other.accounts_dimensions_id !== targetDim) continue;
          // A row reconcile books with its own other side is no candidate for this one.
          if (pairOf(other)) continue;
          if (Math.abs(toUtcDay(tx.date) - toUtcDay(other.date)) / MS_PER_DAY > UNCONFIRMED_DUPLICATE_WINDOW_DAYS) continue;
          const otherTarget = inferOneSidedTransfer(other, inferenceLookups, inferenceCache);
          if (otherTarget.targetDimension !== tx.accounts_dimensions_id) continue;
          const otherDirection = bankTransactionDirection(other);
          const directionsProven = txDirection !== "unknown" && otherDirection !== "unknown";
          if (directionsProven && txDirection === otherDirection) continue;
          const [source, mirror] = txDirection === "incoming" || otherDirection === "outgoing" ? [other, tx] : [tx, other];
          const sourceAmount = Math.abs(comparableTransactionAmount(source));
          const mirrorAmount = Math.abs(comparableTransactionAmount(mirror));
          if (sameAmountToTheCent(sourceAmount, mirrorAmount)) {
            if (storedTypeContradictsMarker(other)) {
              return `Own-account transfer with transaction ${other.id}, but for that row ${DIRECTION_TYPE_CONFLICT_REASON}. Reconcile holds both rows: correct transaction ${other.id} first.`;
            }
            if (hasMirrorOwnOriginEvidence(mirror, source, inferenceLookups)) continue;
            return `Own-account transfer with transaction ${other.id}, but ${mirror.id} has no own-origin evidence (its counterparty IBAN is not ${source.id}'s account), so reconcile holds the pair for review; check the bank statements before confirming.`;
          }
          const reciprocalIbans = otherTarget.reasons.includes("counterparty_iban_is_own_account") &&
            inferOneSidedTransfer(tx, inferenceLookups, inferenceCache).reasons.includes("counterparty_iban_is_own_account");
          const near = possibleFeePair(tx, other, UNCONFIRMED_DUPLICATE_WINDOW_DAYS, reciprocalIbans, UNCONFIRMED_DUPLICATE_WINDOW_DAYS);
          if (near?.exchangeOnly) {
            return `Possible currency exchange with transaction ${other.id} (${near.aAmount} vs ${near.bAmount} EUR): each bank states its own EUR value, and reconcile holds the pair for review. If they are the same transfer, book it once; otherwise confirm each separately.`;
          }
          if (near) {
            return `Possible fee-deducted transfer with transaction ${other.id} (${tx.amount} vs ${other.amount}); reconcile holds the pair for review. If they are the same transfer, book it once with the fee split; otherwise confirm each separately.`;
          }
        }
        const registersOwnRow = journalRegistersRowOn(tx.accounts_dimensions_id, allTx);
        const booksOther = (journal: Journal): boolean => registersOwnRow(journal) ||
          bookedForAnotherRow().has(`${tx.accounts_dimensions_id}|${journal.id}`);
        const namesAnotherRow = journalNamesAnotherRowOf(tx, allTx);
        const nearby = nearbyTransferJournals(allJournals, tx, targetDim, comparableTransactionAmount(tx),
          journal => booksOther(journal) || namesAnotherRow(journal));
        if (nearby.length > 0) {
          return `Journal(s) ${nearby.map(id => `#${id}`).join(", ")} already move ${comparableTransactionAmount(tx)} EUR on this account in this direction, with the other own account opposite, within 7 days, so this transfer may already be booked. Compare both bank statements. If it is, book nothing and delete this row after the owner approves (importing the statement again may bring it back); only a separate transfer is confirmed, after the owner approves.`;
        }
        const title = (dim: number) => dimensionToTitle.get(dim) ?? `dim:${dim}`;
        const feeJournalIds = feeDifferingTransferJournals(allJournals, {
          dimensionId: tx.accounts_dimensions_id, targetDim, amountsEur: [comparableTransactionAmount(tx)], date: tx.date,
          direction: signedBankTransactionDirection(tx), maxGap: UNCONFIRMED_DUPLICATE_WINDOW_DAYS,
        }, booksOther);
        if (feeJournalIds.length > 0) {
          return feeDifferingJournalReason(tx, comparableTransactionAmount(tx), title(tx.accounts_dimensions_id), title(targetDim), feeJournalIds, allJournals);
        }
        const exchangeJournalIds = exchangeDifferingTransferJournals(allJournals, tx, targetDim, journalRegistersForeignRow(allTx), booksOther);
        if (exchangeJournalIds.length > 0) {
          return exchangeDifferingJournalReason(tx, comparableTransactionAmount(tx), title(tx.accounts_dimensions_id), title(targetDim), exchangeJournalIds);
        }
        return undefined;
      };

      // The evidence any own-transfer advice below starts from. Wider than reconcile's inference, which ignores company
      // names shorter than four letters.
      const claimsOwnTransfer = (row: Transaction): boolean => {
        if (isCamtCounterpartyIbanOmitted(row)) return false;
        const iban = counterpartyIbanOf(row);
        return ownIbanToDimension.has(iban) || ownIbansWithoutDimension.has(iban) || sameCompanyIdentity(row.bank_account_name, companyLegalName);
      };
      const reconcileOutcome = async (tx: Transaction): Promise<{ pair?: PairResult; heldReason?: string }> => {
        if (!claimsOwnTransfer(tx) || !allProject.some(other => other.accounts_dimensions_id !== tx.accounts_dimensions_id &&
          Math.abs(toUtcDay(tx.date) - toUtcDay(other.date)) / MS_PER_DAY <= DUPLICATE_SCAN_WINDOW_DAYS && claimsOwnTransfer(other))) return {};
        try {
          interAccountMatch ??= await runInterAccountMatching(api, { maxDateGap: undefined, targetAccountsDimensionsId: undefined });
        } catch (error) {
          if (error instanceof ConnectionSwitchInterruptedError || isSetupModeError(error) || (error instanceof HttpError && error.status === 401)) throw error;
          process.stderr.write(`analyze_unconfirmed_transactions: transfer pair check failed: ${error instanceof Error ? error.message : String(error)}\n`);
          interAccountMatch = "failed";
        }
        if (interAccountMatch === "failed") {
          return { heldReason: "Looks like an own-account transfer, but a read failed, so it could not be checked whether another waiting row is its other side. Do not confirm it yet: run the analysis again, or compare both bank statements." };
        }
        const match = interAccountMatch;
        const id = tx.id!;
        const pair = pairOf(tx);
        if (pair) return { pair };
        if (match.matchedOneSided.some(row => row.transaction_id === id)) return {};
        const handled = match.skippedAlreadyHandled.find(row => row.transaction_id === id);
        return {
          heldReason: match.ambiguousPairs.find(row => row.outgoing_transaction_id === id || row.candidate_incoming_transaction_ids.includes(id))?.reason
            ?? [...match.ambiguousRefless, ...match.crossCurrencyPairs, ...match.errors].find(row => row.transaction_ids.includes(id))?.reason
            ?? (handled ? `Journal #${handled.existing_journal_id} already books this own-account transfer. Do not confirm the row; check the bank statements.`
              : "Looks like an own-account transfer, but reconcile does not book it by itself, and another own account has a waiting transfer row that may be its other side. Compare both bank statements; if they are one transfer, confirm only one of the rows."),
        };
      };

      // Build a broader index: journals with any posting touching a bank account dimension.
      // Key: "dimensionId|type|amount|date" -> Array of { journal_id, document_number }.
      // Storing document_number (which for TRANSACTION-type journals equals the source
      // transaction's bank_ref_number) lets us distinguish a re-import duplicate from a
      // legitimate same-day same-amount movement: the former shares the bank reference,
      // the latter doesn't.
      interface JournalMatch {
        journal_id: number;
        document_number?: string;
        operation_type?: string;
      }
      const bankJournalIndex = new Map<string, JournalMatch[]>();
      const journalById = new Map(allJournals.filter(j => j.id != null).map(j => [j.id!, j]));
      const confirmed = new Map(allTx.filter(row => row.status === "CONFIRMED" && !row.is_deleted).map(row => [row.id, row]));
      const conflictingMirror = (tx: Transaction, journalId: number) => {
        const journal = journalById.get(journalId);
        if (journal?.operation_type !== "TRANSACTION" || journal.operations_id == null) return false;
        const counterpart = confirmed.get(journal.operations_id);
        return !!counterpart && counterpart.accounts_dimensions_id !== tx.accounts_dimensions_id
          && ownDimensionIds.has(counterpart.accounts_dimensions_id) && mirrorIbanConflict(tx, counterpart, inferenceLookups);
      };
      for (const j of allJournals) {
        if (j.is_deleted || !j.registered || !j.postings) continue;
        for (const p of j.postings) {
          if (p.is_deleted || !p.accounts_dimensions_id) continue;
          if (!ownDimensionIds.has(p.accounts_dimensions_id)) continue;
          if (p.type !== "D" && p.type !== "C") continue;
          const amount = Math.round(((p.base_amount ?? p.amount) as number) * 100) / 100;
          const key = buildBankJournalDuplicateKey(p.accounts_dimensions_id, p.type, amount, j.effective_date);
          const entry: JournalMatch = {
            journal_id: j.id!,
            document_number: j.document_number ?? undefined,
            operation_type: j.operation_type ?? undefined,
          };
          const existing = bankJournalIndex.get(key);
          if (existing) {
            existing.push(entry);
          } else {
            bankJournalIndex.set(key, [entry]);
          }
        }
      }

      // Lane B snapshot: an own-account transfer is only suggested for
      // confirmation when no inter-account journal already covers it.
      const guard = await BookingGuard.load(api, { ownDimensionIds, reportOnly: true });

      const suggestions: Suggestion[] = [];
      let reconcileMatches: Map<number | undefined, SuggestMatchRow> | undefined;
      const total = unconfirmed.length;

      for (let i = 0; i < unconfirmed.length; i++) {
        const tx = unconfirmed[i]!;
        await reportProgress(i, total);

        const txDim = tx.accounts_dimensions_id;
        const conflict = selfConflicts.get(tx.id!);
        if (conflict !== undefined) {
          suggestions.push({
            transaction_id: tx.id!, date: tx.date, amount: tx.amount, currency: tx.cl_currencies_id,
            description: tx.description, bank_account_name: tx.bank_account_name,
            suggested_action: "manual_review", code: "source_iban_conflict",
            reason: `Transaction ${conflict} lists its own source account as counterparty. Check the statements before booking or deleting either side.`,
          });
          continue;
        }
        // The bank-posting side comes from the proven direction:
        // incoming debits the bank. Rows of unknown direction are checked
        // against both sides.
        const direction = bankTransactionDirection(tx);
        const postingSides: Array<"D" | "C"> =
          direction === "incoming" ? ["D"] : direction === "outgoing" ? ["C"] : ["D", "C"];
        const txDuplicateAmount = Math.round(((tx.base_amount ?? tx.amount) as number) * 100) / 100;
        const bankTitle = dimensionToTitle.get(txDim) ?? `dim:${txDim}`;
        const mirrorReview = (id: number): Suggestion => ({
          transaction_id: tx.id!, date: tx.date, amount: tx.amount, currency: tx.cl_currencies_id,
          description: tx.description, bank_account_name: tx.bank_account_name,
          suggested_action: "manual_review", code: "mirror_iban_conflict",
          reason: `Journal #${id} matches the amount but the counterparty account evidence conflicts. Check both statements before booking or deleting the row.`,
        });

        // Reconcile books the pair once and deletes the other row: confirming each leg would book the transfer twice, so
        // neither gets a distribution. Checked before the duplicate detection: reconcile has already ruled out the journals
        // that book the pair, so an unrelated journal of the same amount must not split the advice.
        const reconciled = hasUnverifiableCamtMarker(tx) ? {} : await reconcileOutcome(tx);
        if (reconciled.pair) {
          const { outgoing_transaction_id: outId, incoming_transaction_id: inId, confidence } = reconciled.pair;
          suggestions.push({
            transaction_id: tx.id!,
            date: tx.date,
            amount: tx.amount,
            currency: tx.cl_currencies_id,
            description: tx.description,
            bank_account_name: tx.bank_account_name,
            suggested_action: "confirm_inter_account",
            reason: `Transactions ${outId} and ${inId} are the two sides of one own-account transfer. Run reconcile_bank_transactions mode "inter_account_dry_run"; its plan, executed after the owner approves, books the pair once (confirms ${outId}, deletes the duplicate row ${inId}). Do not confirm either row on its own.`,
            match_confidence: confidence,
          });
          continue;
        }

        // --- 1. Duplicate detection: journal already exists for this amount/bank account within the date window ---
        let dupMatches: JournalMatch[] | undefined;
        {
          const found: JournalMatch[] = [];
          // Exact date first, then outward, so the nearest journal leads.
          for (let offset = 0; offset <= UNCONFIRMED_DUPLICATE_WINDOW_DAYS; offset++) {
            const dates = offset === 0 ? [tx.date] : [shiftDate(tx.date, -offset), shiftDate(tx.date, offset)];
            for (const date of dates) {
              for (const postingSide of postingSides) {
                for (const match of bankJournalIndex.get(buildBankJournalDuplicateKey(txDim, postingSide, txDuplicateAmount, date)) ?? []) {
                  if (!found.some(existing => existing.journal_id === match.journal_id)) found.push(match);
                }
              }
            }
          }
          dupMatches = found;
        }
        if (dupMatches && dupMatches.length > 0) {
          const conflict = dupMatches.find(match => conflictingMirror(tx, match.journal_id));
          if (conflict) {
            suggestions.push(mirrorReview(conflict.journal_id));
            continue;
          }
          // A shared bank reference promotes the suggestion from "possibly a duplicate"
          // to "this is clearly a re-import of the transaction that produced this journal".
          // Without the shared reference, two same-day same-amount movements can be
          // legitimate (e.g. two separate owner loan repayments on the same day).
          //
          // Only TRANSACTION-typed journals carry `document_number = bank_ref_number`.
          // For PURCHASE_INVOICE / SALE_INVOICE journals, `document_number` is the
          // invoice number — treating a coincidental "123" match as a re-import
          // would silently drop a real invoice payment.
          const txBankRef = (tx.bank_ref_number ?? "").trim().toUpperCase();
          const bankRefMatches = txBankRef
            ? dupMatches.filter(m =>
                m.operation_type === "TRANSACTION" &&
                (m.document_number ?? "").trim().toUpperCase() === txBankRef,
              )
            : [];
          const dupJournalIds = dupMatches.map(m => m.journal_id);

          // The index keys single postings, so a shared reference alone does not
          // prove the journal books THIS row: deletion advice needs a signed
          // direction and the journal's aggregated net on the row's bank
          // dimension equal to the row's signed EUR amount.
          const coveringMatch = bankRefMatches.find(m => journalCoversRow(journalById.get(m.journal_id), tx));
          if (coveringMatch) {
            const match = coveringMatch;
            // Use the journal's document_number (already trimmed+uppercased in the
            // match comparison) rather than tx.bank_ref_number to avoid rendering
            // whitespace-only raw values. Still JSON.stringify to escape any hostile
            // characters in CAMT-imported references before LLM surfaces them.
            const safeRef = JSON.stringify((match.document_number ?? "").slice(0, 100));
            // A row with payroll guidance is never deleted with delete_transaction (B5): keep the duplicate evidence and
            // name the permitted exits (astra r2).
            const payroll = payrollRoutes.get(tx.id!);
            if (payroll) {
              suggestions.push({
                transaction_id: tx.id!,
                date: tx.date,
                amount: tx.amount,
                currency: tx.cl_currencies_id,
                description: tx.description,
                bank_account_name: tx.bank_account_name,
                suggested_action: "manual_review",
                code: "payroll_payment_link_in_e_arveldaja",
                reason: `Bank reference ${safeRef} is already booked as journal #${match.journal_id} near ${tx.date} in ${bankTitle}, ` +
                  "but this row may be a salary payment, so delete_transaction keeps it. Check it with the owner: a duplicate CAMT row is removed only with " +
                  "cleanup_camt_possible_duplicate; any other correction is made in the e-arveldaja UI. " + payroll.next_action,
                duplicate_journal_id: match.journal_id,
                duplicate_journal_ids: dupJournalIds,
                payroll_guidance: payroll,
              });
              continue;
            }
            suggestions.push({
              transaction_id: tx.id!,
              date: tx.date,
              amount: tx.amount,
              currency: tx.cl_currencies_id,
              description: tx.description,
              bank_account_name: tx.bank_account_name,
              suggested_action: "reimport_duplicate",
              confidence: 95,
              reason: `Bank reference ${safeRef} already booked as journal #${match.journal_id} near ${tx.date} in ${bankTitle} — safe to delete this PROJECT row once the owner approves.`,
              duplicate_journal_id: match.journal_id,
              duplicate_journal_ids: dupJournalIds,
            });
            continue;
          }
          if (bankRefMatches.length > 0) {
            const match = bankRefMatches[0]!;
            const safeRef = JSON.stringify((match.document_number ?? "").slice(0, 100));
            suggestions.push({
              transaction_id: tx.id!,
              date: tx.date,
              amount: tx.amount,
              currency: tx.cl_currencies_id,
              description: tx.description,
              bank_account_name: tx.bank_account_name,
              suggested_action: "manual_review",
              reason: direction === "unknown"
                ? `Bank reference ${safeRef} is already booked as journal #${match.journal_id} near ${tx.date} in ${bankTitle}, but this row carries no signed statement direction, so it cannot be proven that the journal books this row's money; check the bank statement before deleting or confirming it.`
                : rowEurAmount(tx) === undefined
                ? `Bank reference ${safeRef} is already booked as journal #${match.journal_id} near ${tx.date} in ${bankTitle}, but this ${tx.cl_currencies_id} row has no EUR base amount, so it cannot be proven that the journal books this row's money; check the bank statement before deleting or confirming it.`
                : `Bank reference ${safeRef} is already booked as journal #${match.journal_id} near ${tx.date} in ${bankTitle}, but that journal's net on this bank account is not ${txDuplicateAmount} EUR in this row's direction, so it does not cover this row; verify before deleting or confirming it.`,
            });
            continue;
          }

          const isAmbiguous = dupMatches.length > 1;
          const confidence = isAmbiguous ? 55 : 70;
          const dupJournalId = dupMatches[0]!.journal_id;
          const ambiguitySuffix = isAmbiguous
            ? ` (${dupMatches.length} matching journals — ambiguous, verify manually)`
            : "";
          const refSuffix = txBankRef
            ? ` Existing bank reference differs — could be a legitimate same-day movement rather than a re-import.`
            : ` Current transaction has no bank_ref_number, so re-import vs legitimate duplicate cannot be distinguished automatically.`;
          suggestions.push({
            transaction_id: tx.id!,
            date: tx.date,
            amount: tx.amount,
            currency: tx.cl_currencies_id,
            description: tx.description,
            bank_account_name: tx.bank_account_name,
            suggested_action: "likely_duplicate",
            confidence,
            reason: `Journal #${dupJournalId} already exists with amount ${txDuplicateAmount} within ${UNCONFIRMED_DUPLICATE_WINDOW_DAYS} day(s) of ${tx.date} in ${bankTitle}${ambiguitySuffix}.${refSuffix}`,
            duplicate_journal_id: dupJournalId,
            duplicate_journal_ids: dupJournalIds,
          });
          continue;
        }

        // The confirm refuses such a row (it would book the wrong way round), so nothing is suggested for it.
        if (storedTypeContradictsMarker(tx) && !hasUnverifiableCamtMarker(tx)) {
          suggestions.push({
            transaction_id: tx.id!, date: tx.date, amount: tx.amount, currency: tx.cl_currencies_id,
            description: tx.description, bank_account_name: tx.bank_account_name,
            suggested_action: "manual_review", code: DIRECTION_TYPE_CONFLICT,
            reason: `Not to be confirmed: ${DIRECTION_TYPE_CONFLICT_REASON}. ${DIRECTION_TYPE_CONFLICT_NEXT_ACTION}`,
          });
          continue;
        }

        // --- 2. Inter-account detection ---
        // Before suggesting a transfer confirm, ask Lane B whether an
        // inter-account journal already covers it (e.g. the mirror leg was
        // confirmed first). Returns a replacement suggestion, or undefined.
        const alreadyBookedTransfer = (targetDim: number): Suggestion | undefined => {
          const resolution = resolveWithReferences(transferReferencesOf(tx, guard.journals), reference => resolveTransfer(guard, {
            sourceDim: txDim,
            targetDim,
            amount: txDuplicateAmount,
            date: tx.date,
            maxGapDays: UNCONFIRMED_DUPLICATE_WINDOW_DAYS,
            reference,
          }, tx, false), false);
          if (resolution.status === "none") return undefined;
          if (resolution.status === "matched" && conflictingMirror(tx, resolution.journal_id)) return mirrorReview(resolution.journal_id);
          const targetTitle = dimensionToTitle.get(targetDim) ?? `dim:${targetDim}`;
          const base = {
            transaction_id: tx.id!,
            date: tx.date,
            amount: tx.amount,
            currency: tx.cl_currencies_id,
            description: tx.description,
            bank_account_name: tx.bank_account_name,
          };
          // Mirror-leg deletion advice needs a proven direction: an unsigned
          // row matches a journal moving the money either way.
          if (resolution.status === "matched" && direction === "unknown") {
            return {
              ...base,
              suggested_action: "manual_review",
              reason: `Journal #${resolution.journal_id} books an own-account transfer ${bankTitle} <-> "${targetTitle}" of ${txDuplicateAmount} EUR (within ${UNCONFIRMED_DUPLICATE_WINDOW_DAYS} day), but this row carries no signed statement direction, so it cannot be proven to be that journal's mirror leg; check the bank statement before deleting or confirming it.`,
            };
          }
          if (resolution.status === "matched") {
            return {
              ...base,
              suggested_action: "likely_duplicate",
              confidence: 70,
              reason: `Own-account transfer ${bankTitle} <-> "${targetTitle}" is already booked as journal #${resolution.journal_id} (within ${UNCONFIRMED_DUPLICATE_WINDOW_DAYS} day). Do not confirm; this PROJECT row is likely the mirror leg — verify it, and delete it only after the owner approves.`,
              duplicate_journal_id: resolution.journal_id,
              duplicate_journal_ids: [resolution.journal_id],
            };
          }
          if (resolution.status === "uncovered") {
            return {
              ...base,
              suggested_action: "manual_review",
              reason: `Journal #${resolution.journal_id} matches this own-account transfer ${bankTitle} <-> "${targetTitle}" by reference or key, but it does not move ${txDuplicateAmount} EUR in this row's direction, so it is not this row's booking; verify before confirming.`,
            };
          }
          return {
            ...base,
            suggested_action: "manual_review",
            reason: `A same-amount own-account transfer ${bankTitle} <-> "${targetTitle}" collides with an existing journal that its reference cannot disambiguate; verify before confirming.`,
          };
        };
        const heldForReview = (reason: string): Suggestion => ({
          transaction_id: tx.id!,
          date: tx.date,
          amount: tx.amount,
          currency: tx.cl_currencies_id,
          description: tx.description,
          bank_account_name: tx.bank_account_name,
          suggested_action: "manual_review",
          reason,
        });
        const counterpartyIban = counterpartyIbanOf(tx);
        let isInterAccount = false;

        // A CAMT marker whose sig fails the checksum has an unverifiable
        // statement identity: never suggest an inter-account confirm for it.
        const markerUnverified = hasUnverifiableCamtMarker(tx);
        if (markerUnverified && unverifiedMarkerTransferClaim(tx, inferenceLookups)) {
          suggestions.push({
            ...heldForReview("Looks like an own-account transfer, but the CAMT statement marker fails the signature check, so its statement identity (counterparty IBAN, direction) cannot be verified; check the bank statement and resolve it manually." +
              (legacyTruncatedCamtMarkerHint(tx) ? ` ${legacyTruncatedCamtMarkerHint(tx)}` : "")),
            code: "camt_marker_unverified",
          });
          isInterAccount = true;
        }

        // Check counterparty IBAN matches own bank account
        // One IBAN can back several own accounts (LHV multi-currency).
        const ibanTargets = !markerUnverified && counterpartyIban && ownIbanToDimension.has(counterpartyIban)
          ? [...ownIbanToDimension.get(counterpartyIban)!].filter(d => d !== txDim)
          : [];
        if (ibanTargets.length > 1 && reconciled.heldReason) {
          suggestions.push(heldForReview(reconciled.heldReason));
          isInterAccount = true;
        } else if (ibanTargets.length > 1) {
          suggestions.push({
            transaction_id: tx.id!,
            date: tx.date,
            amount: tx.amount,
            currency: tx.cl_currencies_id,
            description: tx.description,
            bank_account_name: tx.bank_account_name,
            suggested_action: "confirm_inter_account",
            reason: `Counterparty IBAN ${counterpartyIban} belongs to several own accounts — specify target manually`,
            match_confidence: 60,
          });
          isInterAccount = true;
        } else if (ibanTargets.length === 1) {
          const targetDim = ibanTargets[0]!;
          const booked = alreadyBookedTransfer(targetDim);
          const heldReason = booked ? undefined : reconcileReviewReason(tx, targetDim) ?? reconciled.heldReason;
          if (booked) {
            suggestions.push(booked);
            isInterAccount = true;
          } else if (heldReason) {
            suggestions.push(heldForReview(heldReason));
            isInterAccount = true;
          } else {
            const targetTitle = dimensionToTitle.get(targetDim) ?? `dim:${targetDim}`;
            const accountsId = dimensionToAccountsId.get(targetDim);
            suggestions.push({
              transaction_id: tx.id!,
              date: tx.date,
              amount: tx.amount,
              currency: tx.cl_currencies_id,
              description: tx.description,
              bank_account_name: tx.bank_account_name,
              suggested_action: "confirm_inter_account",
              reason: `Counterparty IBAN ${counterpartyIban} matches own account "${targetTitle}"`,
              match_confidence: 90,
              ...(accountsId ? {
                distribution: {
                  related_table: "accounts",
                  related_id: accountsId,
                  related_sub_id: targetDim,
                  amount: txDuplicateAmount,
                },
              } : {}),
            });
            isInterAccount = true;
          }
        }

        // The counterparty IBAN is an own bank account without a dimension: never
        // suggest a different own account by name (reconcile holds it too).
        if (!isInterAccount && !markerUnverified && counterpartyIban && ownIbansWithoutDimension.has(counterpartyIban)) {
          suggestions.push({
            ...heldForReview(`Own-account transfer to ${counterpartyIban}, a bank account without an accounting dimension; give it a dimension in e-arveldaja, then reconcile.`),
            code: "own_account_not_bookable",
          });
          isInterAccount = true;
        }

        // Check counterparty name matches company name
        // Same name AND legal form, as reconcile's one-sided inference requires.
        if (!isInterAccount && !markerUnverified && !isCamtCounterpartyIbanOmitted(tx)) {
          if (sameCompanyIdentity(tx.bank_account_name, companyLegalName)) {
            const otherDimensions = [...dimensionToIban.keys()].filter(d => d !== txDim);
            const booked = otherDimensions.length === 1 ? alreadyBookedTransfer(otherDimensions[0]!) : undefined;
            const heldReason = !booked && otherDimensions.length === 1 ? reconcileReviewReason(tx, otherDimensions[0]!) : undefined;
            if (booked) {
              suggestions.push(booked);
              isInterAccount = true;
            } else if (heldReason) {
              suggestions.push(heldForReview(heldReason));
              isInterAccount = true;
            } else if (otherDimensions.length > 0 && counterpartyIban && !ownIbanToDimension.has(counterpartyIban)) {
              // An explicit IBAN that is not a registered own account (an unregistered own
              // account or a payment provider's pooled IBAN): reconcile books it only once
              // the other account's mirror row proves the transfer.
              suggestions.push({
                ...heldForReview(`Counterparty name matches the company, but its counterparty IBAN is not a registered own bank account; reconcile_inter_account_transfers books it only once the other account's mirror row proves the transfer. Register the account in e-arveldaja or check the statements before confirming.`),
                code: "unregistered_iban_needs_mirror",
              });
              isInterAccount = true;
            } else if (otherDimensions.length > 0 && reconciled.heldReason) {
              suggestions.push(heldForReview(reconciled.heldReason));
              isInterAccount = true;
            } else if (otherDimensions.length === 1) {
              const targetDim = otherDimensions[0]!;
              const targetTitle = dimensionToTitle.get(targetDim) ?? `dim:${targetDim}`;
              const accountsId = dimensionToAccountsId.get(targetDim);
              suggestions.push({
                transaction_id: tx.id!,
                date: tx.date,
                amount: tx.amount,
                currency: tx.cl_currencies_id,
                description: tx.description,
                bank_account_name: tx.bank_account_name,
                suggested_action: "confirm_inter_account",
                reason: `Counterparty name ${wrapUntrustedOcr(tx.bank_account_name ?? undefined)} matches company name, target: "${targetTitle}"`,
                match_confidence: 80,
                ...(accountsId ? {
                  distribution: {
                    related_table: "accounts",
                    related_id: accountsId,
                    related_sub_id: targetDim,
                    amount: txDuplicateAmount,
                  },
                } : {}),
              });
              isInterAccount = true;
            } else if (otherDimensions.length > 1) {
              suggestions.push({
                transaction_id: tx.id!,
                date: tx.date,
                amount: tx.amount,
                currency: tx.cl_currencies_id,
                description: tx.description,
                bank_account_name: tx.bank_account_name,
                suggested_action: "confirm_inter_account",
                reason: `Counterparty name ${wrapUntrustedOcr(tx.bank_account_name ?? undefined)} matches company name, but multiple target accounts exist — specify target manually`,
                match_confidence: 60,
              });
              isInterAccount = true;
            }
          }
        }

        if (isInterAccount) continue;

        // --- 3. Invoice matching ---
        let bestInvoiceMatch: {
          type: "sale_invoice" | "purchase_invoice";
          id: number;
          confidence: number;
        } | undefined;
        // Every candidate at or above the threshold, for the Tier A tie check.
        const invoiceCandidates: InvoiceCandidate[] = [];
        const { allowSaleInvoices, allowPurchaseInvoices } = getInvoiceMatchEligibility(tx);

        if (allowSaleInvoices) {
          for (const inv of getIndexedCandidates(saleIndex, tx.ref_number, tx.amount, tx.base_amount)) {
            const { confidence, reasons } = matchScore(tx, inv, tx.amount);
            if (confidence >= threshold) invoiceCandidates.push({ table: "sale_invoices", id: inv.id!, confidence, reasons });
            if (confidence >= threshold && (!bestInvoiceMatch || confidence > bestInvoiceMatch.confidence)) {
              bestInvoiceMatch = { type: "sale_invoice", id: inv.id!, confidence };
            }
          }
        }

        if (allowPurchaseInvoices) {
          for (const inv of getIndexedCandidates(purchaseIndex, tx.ref_number, tx.amount, tx.base_amount)) {
            const { confidence, reasons } = matchScore(tx, inv, tx.amount);
            if (confidence >= threshold) invoiceCandidates.push({ table: "purchase_invoices", id: inv.id!, confidence, reasons });
            if (confidence >= threshold && (!bestInvoiceMatch || confidence > bestInvoiceMatch.confidence)) {
              bestInvoiceMatch = { type: "purchase_invoice", id: inv.id!, confidence };
            }
          }
        }

        // Payroll first (M3): a row with explicit salary evidence (its text or reference names payroll, or the owner's
        // Wise "salary" answer) is linked to the payroll calculation in e-arveldaja; a competing open invoice is shown as
        // evidence only, never as a distribution. An amount-only payroll hint never outranks an invoice match (step 4).
        const payrollRoute = payrollRoutes.get(tx.id!);
        if (payrollRoute?.basis === "payroll_text") {
          const competing = rankedCandidates(invoiceCandidates);
          const competingText = competing.slice(0, MAX_CANDIDATE_INVOICES).map(c => `open ${c.table === "sale_invoices" ? "sale" : "purchase"} invoice ${c.id}`).join(", ")
            + (competing.length > MAX_CANDIDATE_INVOICES ? ` and ${competing.length - MAX_CANDIDATE_INVOICES} more` : "");
          suggestions.push({
            transaction_id: tx.id!,
            date: tx.date,
            amount: tx.amount,
            currency: tx.cl_currencies_id,
            description: tx.description,
            bank_account_name: tx.bank_account_name,
            suggested_action: "manual_review",
            code: "payroll_payment_link_in_e_arveldaja",
            reason: payrollRoute.next_action + (competing.length > 0
              ? ` The amount also matches ${competingText}: evidence only. Confirm it against an invoice only after the owner says this payment is not salary.`
              : ""),
            payroll_guidance: payrollRoute,
            ...candidateInvoices(competing),
          });
          continue;
        }

        if (bestInvoiceMatch && isAmbiguousForeignInvoiceBase(invoiceCandidates)) {
          suggestions.push({
            transaction_id: tx.id!,
            date: tx.date,
            amount: tx.amount,
            currency: tx.cl_currencies_id,
            description: tx.description,
            bank_account_name: tx.bank_account_name,
            suggested_action: "manual_review",
            reason: `ambiguous_foreign_invoice_base: ${invoiceCandidates.length} open invoices compete on a foreign-currency invoice base amount; pick the invoice manually.`,
            ...candidateInvoices(invoiceCandidates),
          });
          continue;
        }

        if (bestInvoiceMatch?.type === "sale_invoice" && openSales.some(inv => inv.id === bestInvoiceMatch!.id && isSaleCreditNoteOrUnknownType(inv))) {
          suggestions.push({
            ...heldForReview(`The amount matches sale_invoice ${bestInvoiceMatch.id}, which is a credit note (money owed to the customer). ${saleCreditNoteNextAction(tx.type)}`),
            candidate_invoices: [{ related_table: "sale_invoices", related_id: bestInvoiceMatch.id }],
          });
          continue;
        }

        if (bestInvoiceMatch) {
          // Reconciliation decides (ties, numbers in the payment text, currency, payer, direction, exchange difference):
          // a distribution is passed on only when it offers one and asks for no review.
          reconcileMatches ??= new Map((await runSuggestMatches(api, {
            minConfidence: threshold, blockOnDuplicate: undefined, transactionIds: unconfirmed.flatMap(row => row.id === undefined ? [] : [row.id]),
          })).matches.map(row => [row.transaction_id, row]));
          const match = reconcileMatches.get(tx.id);
          const duplicateJournalIds = match?.possible_duplicate_postings?.map(suspect => suspect.journal_id) ?? [];
          if (match?.distribution && !match.manual_review_required && !match.fx_difference_distribution && duplicateJournalIds.length === 0) {
            const best = match.best_match;
            suggestions.push({
              transaction_id: tx.id!,
              date: tx.date,
              amount: tx.amount,
              currency: tx.cl_currencies_id,
              description: tx.description,
              bank_account_name: tx.bank_account_name,
              suggested_action: "confirm_invoice",
              // best.number is OCR-seeded for purchase invoices
              // (supplier receipt → create_purchase_invoice_from_pdf). Wrap it
              // inline in the reason prose so the LLM sees the number sandboxed
              // even though the surrounding prose is developer-controlled.
              reason: `Matches ${best.type} #${wrapUntrustedOcr(best.number) ?? ""} (${best.match_reasons.join(", ")})`,
              match_confidence: best.confidence,
              distribution: match.distribution,
            });
            continue;
          }
          const why = [
            match?.manual_review_required,
            match?.fx_note,
            duplicateJournalIds.length > 0 ? `Journals ${duplicateJournalIds.join(", ")} may already book this payment.` : undefined,
          ].filter(Boolean).join(" ");
          suggestions.push({
            ...heldForReview(`Open invoices match this row, but it needs a review before it is confirmed. ${why ? `${why} ` : ""}`
              + `See reconcile_bank_transactions mode "suggest" with transaction_ids: [${tx.id}] and min_confidence: ${threshold} for the full match.`),
            ...candidateInvoices(invoiceCandidates),
            ...(duplicateJournalIds.length > 0 ? { duplicate_journal_ids: duplicateJournalIds } : {}),
          });
          continue;
        }

        // --- 4. Payroll liability (amount only, no invoice matched): conditional advice, never a journal ---
        if (payrollRoute) {
          suggestions.push({
            transaction_id: tx.id!,
            date: tx.date,
            amount: tx.amount,
            currency: tx.cl_currencies_id,
            description: tx.description,
            bank_account_name: tx.bank_account_name,
            suggested_action: "manual_review",
            code: "payroll_payment_link_in_e_arveldaja",
            reason: payrollRoute.next_action,
            payroll_guidance: payrollRoute,
          });
          continue;
        }

        // --- 5. Expense detection ---
        const desc = (tx.description ?? "").toLowerCase();
        const absAmount = Math.abs(tx.amount);
        // Only outgoing bank transactions should be suggested as expenses.
        if (bankTransactionDirection(tx) === "outgoing" && absAmount <= MAX_EXPENSE_AMOUNT) {
          const matchedPattern = EXPENSE_PATTERNS.find(ep => ep.pattern.test(desc));
          if (matchedPattern) {
            suggestions.push({
              transaction_id: tx.id!,
              date: tx.date,
              amount: tx.amount,
              currency: tx.cl_currencies_id,
              description: tx.description,
              bank_account_name: tx.bank_account_name,
              suggested_action: "confirm_expense",
              reason: `Small ${matchedPattern.label} (${absAmount} ${tx.cl_currencies_id || "EUR"}): ${wrapUntrustedOcr(tx.description ?? undefined)}`,
              match_confidence: 70,
            });
            continue;
          }
        }

        // --- 6. Fallback: manual review ---
        suggestions.push({
          transaction_id: tx.id!,
          date: tx.date,
          amount: tx.amount,
          currency: tx.cl_currencies_id,
          description: tx.description,
          bank_account_name: tx.bank_account_name,
          suggested_action: "manual_review",
          reason: "No automatic match found",
        });
      }

      // Group counts by action
      const actionCounts: Record<string, number> = {};
      for (const s of suggestions) {
        actionCounts[s.suggested_action] = (actionCounts[s.suggested_action] ?? 0) + 1;
      }

      // description + bank_account_name are CAMT/Wise-origin text. Wrap at
      // the MCP boundary so counterparty-controlled bytes reach the LLM
      // sandboxed. In-memory suggestions[] keeps the plain strings so any
      // internal logic continues to see the raw values.
      const sanitizedSuggestions = suggestions.map(s => ({
        ...s,
        description: wrapUntrustedOcr(s.description ?? undefined),
        bank_account_name: wrapUntrustedOcr(s.bank_account_name ?? undefined),
      }));

      return {
        content: [{
          type: "text",
          text: toMcpJson({
            total_unconfirmed: unconfirmed.length,
            summary: actionCounts,
            suggestions: sanitizedSuggestions,
          } satisfies AnalyzeUnconfirmedPayload),
        }],
      };
    }
  );
}
