import { isDeepStrictEqual } from "node:util";
import { createConnectionScopedBundleStore } from "../connection-scoped-bundle-store.js";
import { isStrictDate, parseStrictDate } from "../strict-date.js";
import { methodChangeSchema, type CostMethod, type MethodChange } from "./cost-basis.js";

/**
 * The company's cost method over time, for all its Lightyear accounts. It is the
 * owner's decision, so it depends on no journal: a failed or deleted one leaves it.
 */
export interface CostMethodPeriod extends Partial<Omit<MethodChange, "from">> {
  method: CostMethod;
  /** First day, the first day of a financial year. Null = since the beginning. */
  from: string | null;
  /** First period only: older versions let trades up to this day be booked with another method. */
  mixed_until?: string;
  recorded_at?: string;
}

export function validateCostMethodPeriods(rows: readonly CostMethodPeriod[]): CostMethodPeriod[] {
  const periods = [...rows].sort((a, b) => (a.from ?? "").localeCompare(b.from ?? ""));
  periods.forEach(({ method, from, mixed_until, reason, comparatives_considered }, i) => {
    const before = periods[i - 1];
    if (!["fifo", "weighted_average"].includes(method) || (mixed_until !== undefined && (before || !isStrictDate(mixed_until))) || (before
      ? !from || !isStrictDate(from) || from === before.from || method === before.method ||
        !methodChangeSchema.safeParse({ from: before.method, reason, comparatives_considered }).success
      : from !== null || reason !== undefined || comparatives_considered !== undefined)) throw new Error("Invalid Lightyear cost method periods.");
  });
  return [...rows];
}

export const COST_METHOD_PERIODS_FILE = "lightyear-cost-method-periods.json";
export const costMethodPeriods = createConnectionScopedBundleStore<CostMethodPeriod>({
  besideRulesFile: true,
  fileName: COST_METHOD_PERIODS_FILE, label: "Lightyear cost method periods",
  keyOf: period => period.from ?? "", maxEntries: Number.MAX_SAFE_INTEGER, normalizeOwn: validateCostMethodPeriods,
});

function ordered(rows: readonly CostMethodPeriod[]) {
  return rows.map(({ recorded_at: _written, ...period }) => period)
    .sort((a, b) => (a.from ?? "").localeCompare(b.from ?? ""));
}

/** The stored periods in order, without the time they were written. */
export function storedPeriods(): CostMethodPeriod[] {
  costMethodPeriods.reset();
  return ordered(costMethodPeriods.read() ?? []);
}

export function periodRecords(periods: readonly CostMethodPeriod[], recorded_at: string, existing: readonly CostMethodPeriod[]) {
  const stored = ordered(existing);
  if (isDeepStrictEqual(stored, periods)) return;
  const written = new Map(existing.map(period => [period.from, period.recorded_at]));
  return validateCostMethodPeriods(periods.map(period => ({ ...period,
    recorded_at: stored.some(old => isDeepStrictEqual(old, period)) ? written.get(period.from) ?? recorded_at : recorded_at })));
}

/** Under the company's history lock: the whole list in one write, so a failure keeps the previous one. Repeating it writes nothing. */
export function savePeriods(periods: readonly CostMethodPeriod[], recorded_at: string): void {
  costMethodPeriods.reset();
  const records = periodRecords(periods, recorded_at, costMethodPeriods.read() ?? []);
  if (records) costMethodPeriods.replace(records);
}

/** The period containing a day. */
export const periodAt = (periods: readonly CostMethodPeriod[], date: string) => periods.filter(p => (p.from ?? "") <= date).at(-1);

/** v0.64.0 saved a change with its first trade, whose opening is the last day of the old method. */
export function periodAfter(as_of: string, method: CostMethod, { reason, comparatives_considered }: MethodChange): CostMethodPeriod {
  const { year, month, day } = parseStrictDate(as_of)!;
  const at = (...parts: number[]) => parts.map(part => String(part).padStart(2, "0")).join("-");
  return { method, from: [at(year, month, day + 1), at(year, month + 1, 1), at(year + 1, 1, 1)].find(isStrictDate)!, reason, comparatives_considered };
}
