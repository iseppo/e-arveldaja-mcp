import { z } from "zod";
import { dayAfter } from "../financial-period.js";
import type { EcbRateDeps, FrozenFxOutcomes } from "../fx/ecb-rates.js";
import { isStrictDate } from "../strict-date.js";
import type { Journal } from "../types/api.js";
import type { AccountScope } from "./account-facts.js";
import { CostBasisError, costBasisSchema, decimal, holdingsFromLots, holdingsSchema, splitShape, units, validateOpeningLots, validStatementOrder } from "./cost-basis.js";
import { costComparisonSchema, openingFromHistory, splitQuantity, withSplits } from "./cost-comparison.js";
import { reviewedLedgerDigest } from "./coverage.js";
import { isCashEquivalentTicker, parseLightyearDate, type AccountStatementRow } from "./csv.js";
import type { FeePolicy } from "./fee-method.js";
import { moneyToSafeCents } from "./fx.js";
import { balancedEuroPostings, hasCorrectionMarker, isEurJournal, isPosting, journalBrokerNetCents } from "./journal-evidence.js";
import { HISTORY_FROM } from "./mcp-activity.js";
import { claimOf } from "./numbers.js";
import { samePositions } from "./positions.js";
import { isWholeHistory } from "./start.js";
import { onAccount } from "./trade-planner.js";

export const historicalPositionsSchema = z.object({
  investment_account: z.number().int().positive(),
  investment_dimension_id: z.number().int().positive().optional(),
  reporting_method: costComparisonSchema.shape.reporting_method,
  holdings: holdingsSchema,
  cost_basis: costBasisSchema.omit({ method_change: true }).extend({
    method: z.literal("fifo"),
    complete_statement_confirmed: z.literal(true).describe("The portfolio history is complete, with no missing orders, separate valuation adjustments or undeclared corporate actions."),
  }).describe("Include splits through as_of in both holdings and FIFO lots. A split dated the next calendar day changes only the next opening."),
  ...splitShape,
}).strict();

interface Context {
  rows: readonly AccountStatementRow[];
  journals: readonly Journal[];
  scope: AccountScope;
  as_of: string;
  investments: ReadonlySet<number>;
  ecb?: EcbRateDeps;
  frozen?: FrozenFxOutcomes;
  /** The saved treatment of purchase fees by day, when it has changed. */
  fees?: FeePolicy;
}

type Positions = z.infer<typeof historicalPositionsSchema>;
type ReviewPositions = Omit<Positions, "cost_basis"> & {
  cost_basis: Omit<Positions["cost_basis"], "balances_and_fees_reconciled" | "complete_statement_confirmed">;
};
class HistoricalPositionError extends CostBasisError {}
export type HistoricalPositionsPreview = Pick<Positions, "splits" | "no_split_isins"> & {
  carrying_cents: number; holdings: number;
  next_opening?: { isin: string; first_day: string; closing_quantity: string; opening_quantity: string; carrying_cents: number }[];
};
type Result = { ok: false; message: string } | { ok: true; fxOutcomes: FrozenFxOutcomes;
  lots: Positions["cost_basis"]["lots"]; evidence: HistoricalPositionsPreview & { ledger_sha256: string } };

// Only a dedicated investment account or dimension can support this exception.
// Compare individual signed costs too: two wrong postings can cancel at the close.
function investmentLedger(input: Positions, { journals, scope, investments, as_of }: Context) {
  const { investment_account: account, investment_dimension_id: dimension } = input;
  const ids = new Set<number>(), costs = new Map<string, number>();
  let carrying = 0;
  for (const journal of journals) {
    if (journal.is_deleted) continue;
    const day = journal.effective_date?.slice(0, 10);
    if (!isStrictDate(day)) return;
    if (day > as_of) continue;
    if (!journal.postings?.length) return;
    const lines = journal.postings.filter(p => !p.is_deleted);
    const broker = lines.filter(p => isPosting(p, scope.broker_account, scope.broker_dimension_id));
    const securities = lines.filter(p => investments.has(p.accounts_id));
    const selected = securities.filter(p => isPosting(p, account, dimension));
    if (dimension && lines.some(p => isPosting(p, account))) return;
    if (!selected.length && (!broker.length || !securities.length)) continue;
    if (!journal.registered || journal.operation_type !== "ENTRY" || hasCorrectionMarker(journal) || !journal.id || journal.id < 0 ||
        !Number.isSafeInteger(journal.id) || ids.has(journal.id) || !isEurJournal(journal) ||
        !balancedEuroPostings(lines) || lines.some(line => line.amount === 0) ||
        selected.length !== 1 || securities.length !== 1 || broker.length !== 1 ||
        lines.filter(p => p.accounts_id === scope.broker_account).length !== 1 || selected[0]!.type === broker[0]!.type) return;
    const entry = selected[0]!, cost = Math.round(entry.amount * 100) * (entry.type === "D" ? 1 : -1);
    carrying += cost;
    if (!Number.isSafeInteger(carrying)) return;
    const key = isExchangeFee(journal) ?? day + "/" + journalBrokerNetCents(journal, scope);
    if (costs.has(key)) return;
    costs.set(key, cost);
    ids.add(journal.id);
  }
  return { carrying, costs };
}

/** Both review paths check the same original shares and split dates. Only
 * the source of the EUR purchase costs differs. */
export function historicalOrders(input: ReviewPositions, { as_of, rows, scope, investments }: Context) {
  const { investment_account, cost_basis, splits = [], no_split_isins = [] } = input;
  if (as_of !== cost_basis.as_of || investment_account === scope.broker_account || !investments.has(investment_account))
    throw new CostBasisError("Check the opening date and investment account.");
  validateOpeningLots(cost_basis);
  const { lots } = cost_basis;
  const orders = rows.filter(r => (r.type === "Buy" || r.type === "Sell") && !isCashEquivalentTicker(r.ticker));
  if (!orders.every(validStatementOrder) || new Set(orders.map(r => r.reference)).size !== orders.length)
    throw new CostBasisError("Check duplicate or invalid securities orders in the opening statement.");
  const traded = new Set(orders.map(r => r.isin)), next = dayAfter(as_of);
  if (splits.some(s => !traded.has(s.isin) || !isStrictDate(s.first_day) || s.first_day > next ||
      s.old_shares === s.new_shares || no_split_isins.includes(s.isin)) ||
      new Set(splits.map(s => s.isin + s.first_day)).size !== splits.length ||
      new Set(no_split_isins).size !== no_split_isins.length || no_split_isins.some(isin => !traded.has(isin)))
    throw new CostBasisError(`Check positions.splits through ${next}. Give each confirmed ratio once and use no_split_isins only for other traded securities.`);
  const throughClose = splits.filter(s => s.first_day <= as_of);
  const following = new Map(splits.filter(s => s.first_day === next).map(s => [s.isin, s]));
  if (!isWholeHistory(withSplits([...rows], throughClose)))
    throw new CostBasisError("The complete history must support every sale. Check missing orders and positions.splits effective by the close.");
  return { lots, orders, throughClose, following, next };
}

export function checkedOpening(input: ReviewPositions, history: ReturnType<typeof historicalOrders>, replayed: Positions["cost_basis"]["lots"]) {
  const { holdings, splits = [], no_split_isins = [] } = input;
  const { lots, following, next } = history;
  const held = new Map(holdings.map(h => [h.isin, units(h.quantity)])), computed = holdingsFromLots(replayed);
  if (held.size !== holdings.length || held.size !== computed.length ||
      computed.some(h => held.get(h.isin) !== units(h.quantity)) || !samePositions(lots, replayed, "fifo"))
    throw new CostBasisError("The broker quantities or reconciled FIFO lots disagree with the order history.");
  // The statement and journals above describe the close. A split before the
  // next session restates only surviving FIFO quantities, once, for approval.
  if ([...following.keys()].some(isin => !held.has(isin)))
    throw new HistoricalPositionError("A next-day split needs a verified holding at the preceding close.");
  const opening = lots.map(lot => {
    const split = following.get(lot.isin);
    return split ? { ...lot, quantity: splitQuantity(lot.quantity, split) } : lot;
  });
  const next_opening = holdingsFromLots(opening).filter(h => following.has(h.isin)).map(({ isin, quantity, carrying_cents }) =>
    ({ isin, first_day: next, closing_quantity: decimal(held.get(isin)!), opening_quantity: quantity, carrying_cents }));
  return { opening, evidence: { holdings: held.size,
    ...(splits.length && { splits }), ...(no_split_isins.length && { no_split_isins }), ...(next_opening.length && { next_opening }) } };
}

/** The entry of an exchange before a purchase, which holds only its fee on the investment account. It names the exchange itself. */
const isExchangeFee = ({ document_number }: Journal) => { const claim = claimOf(document_number ?? ""); return claim?.kind === "movement" && claim.key.startsWith("CN-") ? claim.key : undefined; };

/** The caller already checked full history, first deposit, settled day, account and cash. */
export async function checkHistoricalPositions(input: Positions, context: Context): Promise<Result> {
  const { scope, rows, as_of, ecb, frozen } = context;
  const { reporting_method, no_split_isins = [] } = input;
  const ledger = investmentLedger(input, context);
  if (!ledger) return { ok: false, message: "Use a dedicated investment account and dimension with registered individual trades. Check missing, mixed or unverifiable entries." };
  try {
    const history = historicalOrders(input, context), { orders, throughClose } = history;
    const replay = await openingFromHistory({ rows: [...rows], period: { from: HISTORY_FROM, to: as_of } }, [],
      { method: "fifo", reporting_method: context.fees ?? reporting_method, splits: throughClose, no_split_isins }, ecb, frozen,
      async () => ({ journals: context.journals, isInvestment: onAccount(input.investment_account, input.investment_dimension_id),
        isBroker: onAccount(context.scope.broker_account, context.scope.broker_dimension_id), lightyear_account: context.scope.lightyear_account }));
    const { opening, evidence } = checkedOpening(input, history, replay.lots);
    const dates = new Map(orders.map(row => [row.reference, parseLightyearDate(row.date)])), entries = replay.investmentEntries;
    for (const reference of new Set([...dates.keys(), ...entries.keys()])) {
      const entry = entries.get(reference), date = dates.get(reference), key = date === undefined ? reference : date + "/" + entry?.broker;
      if (!entry?.broker || ledger.costs.get(key) !== entry.investment)
        return { ok: false, message: "Match each trade by date, signed broker cash and FIFO cost. Check ambiguous or missing entries." };
      ledger.costs.delete(key);
    }
    if (ledger.costs.size || moneyToSafeCents(replay.total_carrying_eur) !== ledger.carrying)
      return { ok: false, message: "Individual investment postings or their closing balance differ from FIFO. Compare each order and the fee policy." };
    const ledger_sha256 = reviewedLedgerDigest(context.journals, scope, as_of, input);
    return { ok: true, lots: opening, fxOutcomes: replay.fxOutcomes,
      evidence: { ledger_sha256, carrying_cents: ledger.carrying, ...evidence } };
  } catch (error) {
    if (!(error instanceof CostBasisError)) throw error;
    return { ok: false, message: error instanceof HistoricalPositionError ? error.message : "Cannot verify FIFO. Check lots, trade data and ECB rates. Use positions.splits for confirmed exact splits or positions.no_split_isins for an owner-verified price jump without a split." };
  }
}
