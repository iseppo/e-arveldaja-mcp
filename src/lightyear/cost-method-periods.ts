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
  recorded_at?: string;
}

export function validateCostMethodPeriods(rows: readonly CostMethodPeriod[]): CostMethodPeriod[] {
  const periods = [...rows].sort((a, b) => (a.from ?? "").localeCompare(b.from ?? ""));
  periods.forEach(({ method, from, reason, comparatives_considered }, i) => {
    const before = periods[i - 1];
    if (!["fifo", "weighted_average"].includes(method) || (before
      ? !from || !isStrictDate(from) || from === before.from || method === before.method ||
        !methodChangeSchema.safeParse({ from: before.method, reason, comparatives_considered }).success
      : from !== null || reason !== undefined || comparatives_considered !== undefined)) throw new Error("Invalid Lightyear cost method periods.");
  });
  return [...rows];
}

export const COST_METHOD_PERIODS_FILE = "lightyear-cost-method-periods.json";
export const costMethodPeriods = createConnectionScopedBundleStore<CostMethodPeriod>({
  fileName: COST_METHOD_PERIODS_FILE, label: "Lightyear cost method periods",
  keyOf: period => period.from ?? "", maxEntries: Number.MAX_SAFE_INTEGER, normalizeOwn: validateCostMethodPeriods,
});

/** The stored periods in order, without the time they were written. */
export function storedPeriods(): CostMethodPeriod[] {
  costMethodPeriods.reset();
  return (costMethodPeriods.read() ?? []).map(({ recorded_at: _written, ...period }) => period)
    .sort((a, b) => (a.from ?? "").localeCompare(b.from ?? ""));
}

/** Under the company's history lock. Repeating it writes nothing. */
export function savePeriods(periods: readonly CostMethodPeriod[], recorded_at: string): void {
  const stored = storedPeriods();
  const dropped = stored.filter(old => !periods.some(period => period.from === old.from)).map(old => old.from ?? "");
  if (dropped.length) costMethodPeriods.remove(dropped);
  const changed = periods.filter(period => !stored.some(old => isDeepStrictEqual(old, period)));
  if (changed.length) costMethodPeriods.upsert(changed.map(period => ({ ...period, recorded_at })));
}

/** The period containing a day. */
export const periodAt = (periods: readonly CostMethodPeriod[], date: string) => periods.filter(p => (p.from ?? "") <= date).at(-1);

/** v0.64.0 saved a change with its first trade, whose opening is the last day of the old method. */
export function periodAfter(as_of: string, method: CostMethod, { reason, comparatives_considered }: MethodChange): CostMethodPeriod {
  const { year, month, day } = parseStrictDate(as_of)!;
  const at = (...parts: number[]) => parts.map(part => String(part).padStart(2, "0")).join("-");
  return { method, from: [at(year, month, day + 1), at(year, month + 1, 1), at(year + 1, 1, 1)].find(isStrictDate)!, reason, comparatives_considered };
}
