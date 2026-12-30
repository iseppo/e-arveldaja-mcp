import { isPosting } from "./journal-evidence.js";
import { LockBusyError } from "../file-lock.js";
import { sandboxExternalText } from "../external-text-renderer.js";
import { isStrictDate } from "../strict-date.js";
import type { Journal } from "../types/api.js";
import { factsOf } from "./account-facts.js";
import { AVERAGE_COST_TITLE, COST_METHOD_NAMES, methodTitle, type CostMethod, type MethodChange } from "./cost-basis.js";
import { periodAfter, periodAt, storedPeriods, type CostMethodPeriod } from "./cost-method-periods.js";
import { earlierPoolStore, earlierTrades, type EarlierPoolRecord, type EarlierTrade } from "./earlier-records.js";
import { memberHash } from "./movement-key.js";
import { baseNumber, claimOf } from "./numbers.js";

/** A trade of the plan that needs the company's cost method: an order with a calculated cost, or a sale at the broker's cost. */
export interface MethodTrade { date: string; cost_basis?: { method: CostMethod }; gains_method?: CostMethod }

/** A trade that shows the company's cost method. Without `method` it used the broker's cost and nothing says which. */
export interface MethodEvidence { reference: string; date: string; sale: boolean; method?: CostMethod }

/** The periods to save before the first journal. */
export interface CostMethodPlan {
  periods: CostMethodPeriod[];
  /** The periods an owner's decision changes, so that an older approval cannot undo a newer one. */
  before?: CostMethodPeriod[];
}

/** The owner's decisions about the method in one plan. */
export interface MethodDecision {
  /** The method used until now (`earlier_gains_method`). */
  stated?: CostMethod;
  /** `from` is the first day of the new financial year. */
  change?: { method: CostMethod; from: string; confirmed: MethodChange };
  /** During execution the approved periods are already saved. */
  saved?: boolean;
  /** A confirmed start replaces the former adjustment of earlier positions. */
  since?: string;
}

const reportingSuffix = / \[(?:efs_micro_abridged_cost|efs_fair_value)\]$/, undated = "an unknown date"; // sorts after every date
const showsMethod = (title: string) => title.startsWith("Lightyear Sell: ") && !reportingSuffix.test(title);

/**
 * Every booked trade that shows a cost method, over all the company's Lightyear accounts: a cost calculated from the confirmed
 * positions, the saved method of the broker's cost, or what the title says. A cash fund sold at par had no cost calculated and
 * counts for nothing. A deleted journal is no evidence.
 */
export function methodEvidence(journals: readonly Journal[]): MethodEvidence[] {
  const costs = factsOf("sale_cost");
  return journals.filter(journal => !journal.is_deleted).flatMap((journal): MethodEvidence[] => {
    const number = baseNumber(String(journal.document_number ?? "")), claim = claimOf(number);
    const title = journal.title ?? "", date = journal.effective_date?.slice(0, 10) || undated, reference = number.replace(/^LY:/i, "");
    if (!/^(?:LY:\S|OR-)/i.test(number) || title.startsWith("Lightyear Cash-Equivalent Sell: ")) return [];
    const named = title.includes(AVERAGE_COST_TITLE) ? "weighted_average" : title.includes(methodTitle("fifo")) ? "fifo" : undefined;
    const saved = costs.filter(cost => (claim?.kind === "movement" ? cost.key === claim.key :
      claim?.kind === "month" && claim.account === cost.lightyear_account && claim.members.includes(memberHash(cost.key))) &&
      (!journal.postings?.length || journal.postings.some(posting => isPosting(posting, cost.broker_account, cost.broker_dimension_id))));
    if (saved.length) return saved.map(cost => ({ reference: cost.key, date: cost.day, sale: true, method: named ?? cost.method }));
    if (claim?.kind === "month" || reportingSuffix.test(title)) {
      return named ? [{ reference, date, sale: title.startsWith("Lightyear Sell: "), method: named }] : [];
    }
    return showsMethod(title) ? [{ reference, date, sale: true, ...(named ? { method: named } : {}) }] : [];
  }).sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * What the trades show when no period is saved. Those with a recorded method
 * decide, the latest day first. Without any, the broker's cost means FIFO. An
 * earlier such sale is superseded. One on the same day or later contradicts
 * weighted average (`conflict`), as do two methods on one day.
 */
function recordedMethod(evidence: readonly MethodEvidence[]): { methods: CostMethod[]; date: string; conflict?: string } | undefined {
  const brokerDate = evidence.filter(e => !e.method).at(-1)?.date;
  const date = evidence.filter(e => e.method).at(-1)?.date;
  if (!date) return brokerDate ? { methods: ["fifo"], date: brokerDate } : undefined;
  const methods = [...new Set(evidence.flatMap(e => e.method && e.date === date ? [e.method] : []))].sort();
  const conflict = methods.length > 1 ? date : methods[0] !== "fifo" && brokerDate && brokerDate >= date ? brokerDate : undefined;
  return { methods, date, ...(conflict ? { conflict } : {}) };
}

/** A booked trade that records another method than the company's on its day. */
const contradicts = (periods: readonly CostMethodPeriod[], e: MethodEvidence) =>
  !!e.method && e.date > (periods[0]?.mixed_until ?? "") && periodAt(periods, e.date)!.method !== e.method;

/** The saved periods, else what the booked trades show. */
export function currentPeriods(evidence: readonly MethodEvidence[], used: CostMethod | undefined, stored = storedPeriods()): CostMethodPeriod[] {
  return stored.length ? stored : periodsOf(evidence, used, []);
}

function periodsOf(evidence: readonly MethodEvidence[], used: CostMethod | undefined, changes: Array<{ from: CostMethod; period: CostMethodPeriod }>): CostMethodPeriod[] {
  const methods = changes.length ? [changes[0]!.from] : recordedMethod(evidence)?.methods;
  if (!methods) return [];
  const first: CostMethodPeriod = { method: used && methods.includes(used) ? used : methods[0]!, from: null };
  const periods = [first, ...changes.map(change => change.period)];
  const mixed_until = evidence.filter(e => isStrictDate(e.date) && contradicts(periods, e)).at(-1)?.date;
  return mixed_until ? [{ ...first, mixed_until }, ...periods.slice(1)] : periods;
}

/**
 * The periods that the records of versions up to 0.64 show. They are worked out once, when the owner confirms the start, and saved.
 * A replacement of a deleted journal speaks for itself, or keeps the record's method when its title shows none.
 */
export function earlierPeriods(journals: readonly Journal[]): CostMethodPeriod[] {
  if (storedPeriods().length) return [];
  let pool: EarlierPoolRecord[] = [];
  try { pool = earlierPoolStore.readOnly() ?? []; } catch { /* The titles and the orders still show it. */ }
  const rows = earlierTrades(), live = journals.filter(journal => !journal.is_deleted), ids = new Set(live.map(journal => journal.id)), numberOf = (journal: Journal) => journal.document_number?.trim() ?? "";
  const silent = new Set(live.filter(journal => !showsMethod(journal.title ?? "") && !journal.title?.startsWith("Lightyear Cash-Equivalent Sell: ")).map(numberOf));
  const isGone = (id: number | null | undefined) => id != null && !ids.has(id), refsOf = (row: EarlierTrade) => [row.reference, ...(row.mixed_summary?.rows ?? []).map(member => member.reference)];
  const gone = rows.filter(row => isGone(row.journal_id) && !silent.has("LY:" + row.reference)), history = rows.filter(row => row.journal_id !== null && !gone.includes(row));
  const goneRefs = new Set(gone.flatMap(refsOf)), known = new Set(history.flatMap(refsOf)), booked = new Set(history.map(row => row.journal_id));
  const goneFifo = new Set([...gone.filter(row => (row.gains_method ?? row.cost_basis?.method) === "fifo").map(row => row.reference), ...pool.flatMap(row => row.kind === "sell_in" && row.gains_method === "fifo" && isGone(row.journal_id) && row.ref ? [row.ref] : [])]);
  const atPar = new Set(live.filter(journal => journal.registered === true && journal.title?.startsWith("Lightyear Cash-Equivalent Sell: ")).map(journal => journal.id)), found = new Map<string, MethodEvidence>();
  const add = (reference: string, date: string, sale: boolean, method: CostMethod | undefined) => found.set(reference, { reference, date, sale, ...(method ? { method } : {}) });
  for (const row of history) for (const member of row.mixed_summary?.rows ?? [row]) {
    const sale = (member as { tradeType?: string }).tradeType === "Sell" || (member === row && row.kind === "Sell");
    if (!member.cost_basis && (!sale || row.at_par || atPar.has(row.journal_id!))) continue;
    add(member.reference, (member as { date?: string }).date ?? row.date, sale, member.cost_basis?.method ?? row.gains_method);
  }
  for (const { reference, date, sale, method } of methodEvidence(live.filter(journal => !booked.has(journal.id ?? null)))) {
    if (!known.has(reference)) add(reference, date, sale, method ?? (goneFifo.has(reference) ? "fifo" : undefined));
  }
  for (const row of pool) {
    if (row.record !== "event" || row.kind !== "sell_in" || !row.ref || row.journal_id === null || known.has(row.ref) || goneRefs.has(row.ref) || isGone(row.journal_id) || (found.has(row.ref) && !row.gains_method)) continue;
    add(row.ref, row.effective_date ?? undated, true, row.gains_method);
  }
  const changes = history.flatMap(row => {
    const basis = row.cost_basis ?? row.mixed_summary?.rows.find(member => member.cost_basis)?.cost_basis;
    return row.method_change && basis ? [{ from: row.method_change.from, period: periodAfter(basis.as_of, basis.method, row.method_change) }] : [];
  }).sort((a, b) => a.period.from!.localeCompare(b.period.from!));
  return periodsOf([...found.values()].sort((a, b) => a.date.localeCompare(b.date)), undefined, changes);
}

const names = (method: CostMethod) => COST_METHOD_NAMES[method];

/**
 * The one rule: each trade uses the method of the company's period containing
 * its day. Returns the periods to save before the first journal, or the hold.
 */
export function planCostMethod(trades: readonly MethodTrade[], shown: readonly MethodEvidence[], decision: MethodDecision = {}): CostMethodPlan | { hold: string } {
  const basis = trades.find(t => t.cost_basis)?.cost_basis;
  const method = basis?.method ?? trades.find(t => t.gains_method)?.gains_method ?? (trades.length ? "fifo" : undefined);
  const { stated, change, saved } = decision;
  if (!method && !stated && !change) return { periods: [] };
  const evidence = shown;
  let periods: CostMethodPeriod[];
  let known: boolean;
  try {
    const stored = storedPeriods();
    periods = currentPeriods(evidence, change?.confirmed.from ?? method, stored);
    known = stored.length > 0;
  } catch (error) {
    if (error instanceof LockBusyError) throw error;
    return { hold: "Lightyear cost method periods are unavailable. Restore the company history and repeat the preview." };
  }
  const before = periods;
  const last = periods.at(-1);
  if (stated && !saved && last?.method !== stated) {
    // Trades since a change in the same plan are the change's own to check.
    const against = evidence.filter(e => e.method && e.method !== stated && e.date >= (last?.from ?? "") && !(change && e.date >= change.from)).at(-1);
    if (against) return { hold: `earlier_gains_method says ${names(stated)}, but the trade ${sandboxExternalText("LY:" + against.reference)} (${against.date}) is recorded with ${names(against.method!)}. ` +
      `Only a method that no booked trade uses can be corrected. Continue with ${names(against.method!)}, or change the method at the start of a financial year.` };
    periods = last?.from ? periods.slice(0, -1) : [{ method: stated, from: null }];
  }
  /** How the owner can correct a period that rests on no recorded trade. */
  const correction = (period: CostMethodPeriod | undefined) => {
    if (!period || evidence.some(e => e.method === period.method && e.date >= (period.from ?? ""))) return "";
    const unmarked = evidence.filter(e => !e.method).at(-1);
    return (unmarked && !known ? ` Sales booked earlier from Lightyear's gains report without a recorded method count as FIFO (latest ${unmarked.date}).` : ` No booked trade is recorded with ${names(period.method)}.`) +
      " If the owner confirms that the company has used the other method until now, say so once with earlier_gains_method.";
  };
  if (change) {
    const { from, confirmed } = change;
    const to = change.method;
    if (confirmed.from === to) return { hold: `The method change names ${names(to)} as both the old and the new method.` };
    if (confirmed.restore_from && (from > (decision.since ?? "") || stated || (!saved && last?.from && last.method === to))) {
      return { hold: "Use restore_from only for a lost change on or before the confirmed start. Omit earlier_gains_method. For an existing change continue without method_change." };
    }
    // The owner can identify old unmarked sales, but cannot contradict a recorded method.
    const old = evidence.find(e => e.date >= from && (e.method ?? (confirmed.restore_from && e.date <= decision.since! ? to : confirmed.from)) !== to);
    if (old) return { hold: `The method cannot change from ${names(confirmed.from)} to ${names(to)} on ${from}: the trade of ${old.date} is already recorded with ${names(old.method ?? confirmed.from)}. ` +
      `One method applies to all securities and Lightyear accounts of a company for the whole financial year. Continue with ${names(old.method ?? confirmed.from)}.` + correction(periods.at(-1)) };
    if (!saved) {
      let current = periods.at(-1);
      // The owner moves the saved change to the proven first day of the financial year.
      if (current?.from && current.method === to && from !== current.from && from > (periods.at(-2)!.from ?? "")) {
        const { from: day } = current;
        const late = evidence.find(e => e.date >= day && e.date < from && (e.method ?? to) === to);
        if (late) return { hold: `The change to ${names(to)} cannot move from ${day} to ${from}: the trade ${sandboxExternalText("LY:" + late.reference)} of ${late.date} counts as ${names(to)}. Continue without method_change if ${day} is right. Otherwise: ` +
          `correct the trades booked with ${names(to)} before ${from} first (a draft can be deleted in e-arveldaja), then repeat the change.` };
        periods = periods.slice(0, -1);
        current = periods.at(-1);
      }
      if (current && (current.method !== confirmed.from || (current.from ?? "") >= from)) {
        return { hold: `The method change goes from ${names(confirmed.from)} to ${names(to)} on ${from}, but the company already uses ${names(current.method)}${current.from ? ` since ${current.from}` : ""}. Continue without method_change, or correct it.` + correction(current) };
      }
      periods = [...(current ? periods : [{ method: confirmed.from, from: null }]),
        { method: to, from, reason: confirmed.reason, comparatives_considered: confirmed.comparatives_considered }];
    }
  }
  // A reviewed FIFO opening is company evidence even when no journal title
  // records the method. An earlier_gains_method correction cannot rewrite it.
  if (!periods.length && method) periods = [{ method, from: null }];
  for (const { historical_review } of factsOf("start")) {
    if (historical_review && periodAt(periods, historical_review.as_of)?.method !== "fifo")
      return { hold: `The reviewed opening of ${historical_review.as_of} confirms FIFO. Use a documented method change from a later financial year.` };
  }
  const other = periods.length ? evidence.find(e => contradicts(periods, e)) : undefined;
  if (other) return { hold: `The trade ${sandboxExternalText("LY:" + other.reference)} of ${other.date} is booked with ${names(other.method!)}, but the company's saved method for that day is ${names(periodAt(periods, other.date)!.method)}. ` +
    "One method applies to all securities and Lightyear accounts of a company for the whole financial year. Check the entry with the owner before booking anything else. " +
    `Delete a mistaken draft in e-arveldaja and repeat the preview. If ${names(other.method!)} is the company's method and no trade is booked with another, the owner can say so with earlier_gains_method. ` +
    `If the company changed to it at the start of that financial year, give the change again (capital_gains_method_change or cost_basis.method_change).` };
  const plan = () => ({ periods, ...(stated || change ? { before } : {}) });
  if (!method) return plan();
  for (const { date } of trades) {
    const period = periodAt(periods, date)!;
    if (period.method === method) continue;
    const next = periods[periods.indexOf(period) + 1];
    return { hold: `This plan uses ${names(method)}, but the company's trades of ${date} are recorded with ${names(period.method)}. ` + (next
      ? `The company changed to ${names(next.method)} only on ${next.from}, the start of a financial year. Book earlier trades with ${names(period.method)}, in a separate statement.`
      : `One method applies to all securities and Lightyear accounts of a company and cannot change within a financial year. Continue with ${names(period.method)}. ` +
        "Only at the start of a financial year can the owner change it for a documented reason (RTJ 1 p 69-73): opening as_of = the last day of the previous financial year, with cost_basis.method_change, or a statement from the first day of the year with capital_gains_method_change. " +
        "If the change was lost and predates the confirmed start, give its first day in restore_from in that change." + correction(period)) };
  }
  const start = periodAt(periods, trades.at(-1)?.date ?? "")?.from ?? "";
  const recorded = recordedMethod(evidence.filter(e => e.date >= start));
  if (recorded?.conflict && !stated && (basis ? recorded.conflict > (decision.since ?? "") : !known)) {
    return { hold: `The books contradict themselves: the trades of ${recorded.date} are recorded with ${recorded.methods.map(names).join(" and ")}, but a sale of ${recorded.conflict} has a FIFO cost and no recorded change of method. ` +
      "Check that sale with the owner. Correct its cost to the company's method with a documented entry, then confirm a new start with the corrected opening lots. " +
      "If it was booked from a gains report exported with average cost, the owner can say so once with earlier_gains_method." };
  }
  return plan();
}

/** Booked sales which this report would value with another method. The duplicate stays skipped. */
export function duplicateMethodWarnings(duplicates: readonly { reference: string }[], evidence: readonly MethodEvidence[], method: CostMethod): string[] {
  const refs = new Set(duplicates.map(d => d.reference));
  if (!refs.size) return [];
  const periods = currentPeriods(evidence, undefined);
  const other = evidence.filter(e => e.sale && refs.has(e.reference) && (e.method ?? periodAt(periods, e.date)?.method) !== method);
  return other.length ? [`${other.length} sale(s) in this statement are already booked with ${names(method === "fifo" ? "weighted_average" : "fifo")}` +
    `${other.some(e => !e.method) ? " (assumed, because no method was saved)" : ""}, but the gains file uses ${names(method)}: ` +
    `${other.slice(0, 10).map(e => sandboxExternalText("LY:" + e.reference)).join(", ")}${other.length > 10 ? ", …" : ""}. They were not booked again. Check with the owner which report is the company's.`] : [];
}
