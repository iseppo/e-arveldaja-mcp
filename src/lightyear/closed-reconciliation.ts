import { z } from "zod";
import { dayBefore } from "../financial-period.js";
import { isStrictDate } from "../strict-date.js";
import { evidenceDigest, type ClosedPeriodProof } from "./account-facts.js";
import { checkCashJournals, checkFundOffsets, closedCashDifferences } from "./closed-cash.js";
import { checkLink, checkOffset, checkSurvivingPurchase, closedLedger, exchangeFeeEntries, fundAggregate, isTransfer, statementIdentities, type ClosedEntry, type ClosedLedgerContext } from "./closed-ledger.js";
import { unrelatedInvestments } from "./closed-period.js";
import { CostBasisError, holdingsSchema, lotsDigest } from "./cost-basis.js";
import { refuseUnexplainedSplit, withSplits } from "./cost-comparison.js";
import { reviewedLedgerDigest } from "./coverage.js";
import { parseLightyearDate } from "./csv.js";
import { checkedOpening, historicalOrders, historicalPositionsSchema } from "./historical-positions.js";
import { HISTORY_FROM } from "./mcp-activity.js";
import { replayPositions } from "./positions.js";
import { extractTrades } from "./trade-extraction.js";

const id = z.number().int().positive().safe();
const cents = z.number().int().safe();
const reference = z.string().regex(/^(OR|IN|DD|RW|DT|WL)-[A-Z0-9]+$/).max(64);
const basis = historicalPositionsSchema.shape.cost_basis;
const evidence_id = basis.shape.reconciliation_id;
const offset = z.object({
  evidence_id,
  journal_ids: z.array(id),
  sales: z.array(z.object({ reference, investment_cents: cents, broker_cents: cents }).strict()),
  cash: z.array(z.object({ through: z.string().refine(isStrictDate), difference_cents: cents }).strict()),
}).strict();

export const closedPeriodSchema = z.object({
  statement_path: z.string().min(1).optional(),
  statement_ref: z.string().min(1).optional(),
  positions: historicalPositionsSchema.extend({
    cost_basis: basis.partial({ balances_and_fees_reconciled: true, complete_statement_confirmed: true }),
  }),
  links: z.array(z.object({ reference, journal_id: id,
    timing: z.object({ journal_date: z.string().refine(isStrictDate), evidence_id }).strict().optional(),
    net_fee_evidence: z.object({ evidence_id, fee_cents: cents.positive() }).strict().optional()
      .describe("Only for an untaxed receipt posted at net with no fee line. Identify the supporting record and the fee in original currency cents. The fee remains unresolved."),
    order_evidence: holdingsSchema.element.extend({ evidence_id, investment_cents: cents }).optional()
      .describe("Independent schedule with original units and signed EUR investment cents as posted. Required for USD, missing documents or unclear trade titles."),
  }).strict()).describe("Printed Account Statement references for conflicts. Document timing when the journal date differs from both trade and settlement. Use original purchase references on lots."),
  missing_sales: z.array(reference),
  unrelated_journal_ids: z.array(id),
  offsets: z.array(offset).describe("Per supporting record give every signed FIFO and cash difference in EUR cents, expected minus posted, and the registered offset journals. Include net-zero reallocations."),
  approval: z.object({
    review_id: z.string().regex(/^[a-f0-9]{64}$/), owner_confirmed: z.literal(true),
    unrelated_first_negative: z.object({ as_of: z.string().refine(isStrictDate), cents: cents.negative() }).strict().optional()
      .describe("If shown, acknowledge the first historical deficit on the separate holdings by exact date and signed cents. This leaves those books unchanged."),
  }).strict().optional(),
}).strict();

type Proposal = z.infer<typeof closedPeriodSchema>;
type Context = ClosedLedgerContext & { account_digest: string; activity_sha256: string; statement_sha256: string };
type Difference = { investment_cents: number; broker_cents: number; missing: boolean };
type Entries = ReadonlyMap<number, ClosedEntry>;

function add(sum: number, cents: number) {
  if (!Number.isSafeInteger(sum + cents)) throw new CostBasisError("The closed period exceeds exact EUR cents.");
  return sum + cents;
}

function assignments(input: Proposal, context: Context, entries: Entries, offsets: Set<number>) {
  const links = new Map<string, ClosedEntry>(), used = new Set<number>([...offsets, ...input.unrelated_journal_ids]);
  const missing = new Set(input.missing_sales), blocked = new Set(context.blocking);
  const wanted = new Set(input.links.map(l => l.reference));
  const recorded = new Map<string, ClosedEntry[]>();
  for (const entry of entries.values()) {
    if (!entry.cash || fundAggregate(entry)) continue;
    // A printed bank reference binds the transaction even when the owner supplied no link.
    if (/^(DT|WL)-/.test(entry.document)) wanted.add(entry.document);
    else if (!entry.investment && entry.cash < 0) continue;
    recorded.set(entry.document, [...recorded.get(entry.document) ?? [], entry]);
  }
  const { documents, numbers } = statementIdentities(context, wanted);
  if (missing.size !== input.missing_sales.length || [...missing].some(ref => documents.get(ref)?.type !== "Sell" || recorded.has(ref)))
    throw new CostBasisError("Only a sale without its own investment journal can appear once in missing_sales.");
  for (const link of input.links) {
    const { reference, journal_id, timing } = link;
    const row = documents.get(reference), entry = entries.get(journal_id);
    if (!row || !entry || links.has(reference) || used.has(journal_id) || missing.has(reference))
      throw new CostBasisError("Link each original document and each journal only once. Check journal " + journal_id + ".");
    const original = recorded.get(reference);
    if (timing && entry.investment && entry.document !== reference)
      throw new CostBasisError("A trade entered on a different day needs its original document number. Check journal " + journal_id + ".");
    if (original?.length === 1 && original[0] !== entry)
      throw new CostBasisError("A different journal already has this original order number. Check journal " + journal_id + ".");
    if (!isTransfer(row) && entry.document && entry.document !== reference && entry.document !== row.isin && entry.document !== row.reference &&
        (!documents.has(entry.document) || (recorded.get(entry.document)?.length ?? 0) < 2))
      throw new CostBasisError("Check the original document number on journal " + journal_id + ". Only a documented shared number can refer to another order or receipt.");
    checkLink(context, row, entry, link);
    links.set(reference, entry);
    used.add(journal_id);
  }
  for (const id of blocked) if (!used.has(id) || input.unrelated_journal_ids.includes(id) ||
      (offsets.has(id) && !entries.get(id)?.investment))
    throw new CostBasisError("Link each disputed trade and receipt to the original document. Check journal " + id + ".");
  for (const [doc, row] of documents) {
    if (links.has(doc) || missing.has(doc)) continue;
    const matches = recorded.get(doc), entry = matches?.[0];
    if (!entry || matches!.length !== 1 || used.has(entry.id) ||
        (entry.day !== parseLightyearDate(row.date) && entry.day !== row.booked_on))
      throw new CostBasisError("Supply the printed reference and journal_id for each order without one matching dated journal, or identify a missing sale.");
    checkLink(context, row, entry, { reference: doc });
    links.set(doc, entry);
    used.add(entry.id);
  }
  for (const id of offsets) {
    const entry = entries.get(id);
    if (!entry) throw new CostBasisError("Check offset journal " + id + " on the selected accounts.");
    checkOffset(context, entry);
    if (fundAggregate(entry) && entry.document && links.get(entry.document)?.document !== entry.document)
      throw new CostBasisError("Identify the separate order sharing the combined cash-fund number on journal " + id + ".");
  }
  const exchangeFees = exchangeFeeEntries(context, entries.values());
  for (const { id } of exchangeFees.values()) {
    if (used.has(id)) throw new CostBasisError("Use the exchange fee before a purchase only as its cost. Check journal " + id + ".");
    used.add(id);
  }
  for (const entry of entries.values()) if (entry.investment && !used.has(entry.id))
    throw new CostBasisError("Identify every investment posting. Check journal " + entry.id + ".");
  for (const group of input.offsets) checkFundOffsets(context.rows, group.journal_ids.map(id => entries.get(id)!));
  const transfer_count = checkCashJournals(context, entries.values(), links, numbers, offsets);
  return { documents, numbers, links, missing, exchangeFees, transfer_count };
}

/** Replay every order with the registered purchase debits and exchange fees. A sale never takes
 * its cost from the original sale journal, even if the ending total agrees. */
function recordedFifo(input: Proposal, context: Context, assigned: ReturnType<typeof assignments>) {
  const { positions } = input, { documents, numbers, links, missing, exchangeFees } = assigned;
  const history = historicalOrders(positions, context);
  const adjusted = withSplits(history.orders, history.throughClose);
  refuseUnexplainedSplit(adjusted, new Map(history.orders.map(row => [row.row_index, row])),
    { splits: history.throughClose, no_split_isins: positions.no_split_isins });
  const rows = new Map(adjusted.map(r => [r.reference, r]));
  const orders = extractTrades(adjusted).trades.map(trade => ({ trade, row: rows.get(trade.reference)! }));
  const replay = replayPositions({
    investment_account: positions.investment_account, investment_dimension_id: positions.investment_dimension_id,
    orders, through: context.as_of, coverage: { groups: [], of: () => ({ state: "open" }) },
    planned: new Set(rows.keys()), held: new Map(),
    opening: { as_of: dayBefore(HISTORY_FROM), method: "fifo", reconciliation_id: positions.cost_basis.reconciliation_id, lots: [] },
    debitOf: trade => links.get(numbers.get(trade.reference)!)?.investment,
    exchangeFeeOf: trade => exchangeFees.get(trade.reference)?.investment ?? 0,
  });
  if (replay.open || orders.length !== history.orders.length)
    throw new CostBasisError("Cannot replay all FIFO trades. Check original order times, splits, fees and registered purchase debits.");
  const sales = new Map<string, Difference>(), corrections = new Map<number, number>();
  for (const { trade } of orders) {
    const cost = replay.of(trade.reference);
    if (!cost?.ok) throw new CostBasisError("A security order has no provable FIFO cost.");
    if (trade.type !== "Sell") continue;
    const doc = numbers.get(trade.reference)!, entry = links.get(doc);
    const investment_cents = -cost.basis.carrying_cents - (entry?.investment ?? 0);
    const broker_cents = trade.ccy === "EUR" ? Math.round(rows.get(trade.reference)!.net_amount * 100) - (entry?.cash ?? 0) : 0;
    if (investment_cents || broker_cents || missing.has(doc))
      sales.set(doc, { investment_cents, broker_cents, missing: missing.has(doc) });
    if (broker_cents && entry) corrections.set(entry.id, broker_cents);
  }
  const closing = replay.lots.map(lot => {
    const doc = numbers.get(lot.reference)!;
    checkSurvivingPurchase(context, documents.get(doc)!, doc, links.get(doc)!);
    return { ...lot, reference: doc };
  });
  const verified = checkedOpening(positions, history, closing);
  if (lotsDigest(history.lots) !== lotsDigest(closing))
    throw new CostBasisError("Use the printed purchase reference and exact remaining quantity on each FIFO lot.");
  return { ...verified, order_count: orders.length, sales, corrections };
}

/** Match every named difference exactly once. Require each evidence group to
 * balance both assets separately, including reallocations whose net is zero. */
function checkOffsets(groups: Proposal["offsets"], entries: Entries, sales: Map<string, Difference>, cash: Map<string, number>) {
  const ids = new Set<string>();
  for (const group of groups) {
    if (ids.has(group.evidence_id) || (!group.sales.length && !group.cash.length))
      throw new CostBasisError("Give each allocation a distinct supporting record and its individual differences.");
    ids.add(group.evidence_id);
    let investment = 0, broker = 0, needsJournal = false;
    for (const delta of group.sales) {
      const expected = sales.get(delta.reference);
      if (!expected || expected.investment_cents !== delta.investment_cents || expected.broker_cents !== delta.broker_cents)
        throw new CostBasisError("Check every signed sale difference against recorded purchase FIFO. Do not net different sales.");
      sales.delete(delta.reference);
      investment = add(investment, delta.investment_cents);
      broker = add(broker, delta.broker_cents);
      needsJournal ||= expected.missing || delta.broker_cents !== 0;
    }
    for (const delta of group.cash) {
      if (cash.get(delta.through) !== delta.difference_cents)
        throw new CostBasisError("Check the signed broker cash difference through " + delta.through + " and exclude sales already corrected separately.");
      cash.delete(delta.through);
      broker = add(broker, delta.difference_cents);
    }
    for (const id of group.journal_ids) {
      const entry = entries.get(id)!;
      investment = add(investment, -entry.investment);
      broker = add(broker, -entry.cash);
    }
    if (investment || broker || (needsJournal && !group.journal_ids.length))
      throw new CostBasisError("Match each group to its actual offsets. Reconcile investment and broker cash independently.");
  }
  if (sales.size || cash.size)
    throw new CostBasisError(`Document every difference including opposing amounts. Still unallocated: ${sales.size} sales and ${cash.size} cash intervals ending at zero USD.`);
}

export function reconcileClosedPeriod(input: Proposal, context: Context) {
  const { positions, offsets, unrelated_journal_ids } = input;
  const { scope, journals, as_of, banks, account_digest, activity_sha256, statement_sha256 } = context;
  const unrelated = unrelatedInvestments({ ...positions, scope, as_of }, journals, banks, unrelated_journal_ids, 0);
  if (!unrelated.ok) throw new CostBasisError(unrelated.message);
  if (unrelated.cents < 0) throw new CostBasisError("The transactions for other holdings leave a negative balance. Check their purchase records.");
  const ids = offsets.flatMap(g => g.journal_ids), offsetIds = new Set(ids);
  if (offsetIds.size !== ids.length || unrelated_journal_ids.some(id => offsetIds.has(id)))
    throw new CostBasisError("Use each offset journal once and separately from unrelated holdings.");
  const entries = closedLedger(context, positions);
  const assigned = assignments(input, context, entries, offsetIds);
  const { opening, evidence, order_count, sales, corrections } = recordedFifo(input, context, assigned);
  let registered_cents = 0;
  const posted = [];
  for (const entry of entries.values()) {
    registered_cents = add(registered_cents, entry.investment);
    if (entry.cash && !offsetIds.has(entry.id))
      posted.push({ day: entry.day, broker_cents: add(entry.cash, corrections.get(entry.id) ?? 0) });
  }
  // An unposted EUR sale contributes its full cash change to the sale row.
  for (const doc of assigned.missing) {
    const row = assigned.documents.get(doc)!;
    if (row.ccy === "EUR") posted.push({ day: parseLightyearDate(row.date), broker_cents: sales.get(doc)!.broker_cents });
  }
  const cash = closedCashDifferences(context.rows, posted);
  const net_only_fees = input.links.flatMap(({ reference, journal_id, net_fee_evidence }) => net_fee_evidence
    ? [{ journal_id, currency: assigned.documents.get(reference)!.ccy, fee_cents: net_fee_evidence.fee_cents }] : []);
  const preview = { ...evidence, registered_cents, unrelated_cents: unrelated.cents, carrying_cents: add(registered_cents, -unrelated.cents),
    lot_count: opening.length, order_count, transfer_count: assigned.transfer_count,
    linked_receipts: [...assigned.documents.values()].filter(r => !isTransfer(r)).length - order_count,
    ...(net_only_fees.length && { net_only_fees }),
    sale_differences: sales.size, cash_differences: cash.size,
    timing_journal_ids: input.links.filter(l => l.timing).map(l => l.journal_id),
    offset_journal_ids: ids, unrelated_journal_ids,
    ...(unrelated.firstNegative && { unrelated_first_negative: unrelated.firstNegative }) };
  checkOffsets(offsets, entries, sales, cash);
  if (opening.reduce((sum, lot) => add(sum, lot.carrying_cents), 0) !== preview.carrying_cents)
    throw new CostBasisError("The investment ledger after verified unrelated holdings differs from the FIFO lots.");
  const rates = Object.values(context.receiptRates).map(r => r.ok ? [r.rate.requested_date, r.rate.rate_date, r.rate.rate] : r.code).sort();
  // Owner attestations are supplied only after the preview. The reviewed
  // facts, including the complete schedule, remain identical on both calls.
  const { balances_and_fees_reconciled: _fees, complete_statement_confirmed: _full, ...cost_basis } = positions.cost_basis;
  const allocation_sha256 = evidenceDigest([statement_sha256, { ...positions, cost_basis }, input.links,
    input.missing_sales, offsets, unrelated_journal_ids, unrelated.firstNegative ?? null, rates]);
  const closed_period: ClosedPeriodProof = { allocation_sha256, activity_sha256, opening_lots_sha256: lotsDigest(opening),
    unrelated_cents: unrelated.cents, unrelated_journal_ids };
  const ledger_sha256 = reviewedLedgerDigest(journals, scope, as_of, { ...positions, account_digest, closed_period });
  const links = input.links.filter(l => context.blocking.includes(l.journal_id));
  return { lots: opening, links, closed_period, evidence: { ...preview, ledger_sha256, allocation_sha256 } };
}
export type ClosedPeriodPreview = Omit<ReturnType<typeof reconcileClosedPeriod>["evidence"], "ledger_sha256">;
