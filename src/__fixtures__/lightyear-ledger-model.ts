/**
 * What must hold for the USD account at Lightyear whatever way it is booked, for the property test
 * (lightyear-ledger.property.test.ts). It works out the USD and its EUR value itself, from the rows and the rates, and must
 * never import planner code.
 */
export interface Move {
  id: number;
  ticker?: string;
  /** UTC, whole seconds: "2026-03-10T09:00:00Z". */
  at: string;
  kind: "income" | "buy" | "sell" | "in" | "out" | "eurbuy" | "eurincome" | "fund";
  /** Cents by which the row changes the USD held at Lightyear, cash and cash fund together. */
  usd: number;
  /** Cents by which it changes the EUR cash. */
  eur: number;
  /** A conversion's fee in EUR cents, at the rate it was dealt at. */
  fee: number;
  /** Cents, in the currency of the row: the fee of a trade, or the tax withheld from an income. */
  cost?: number;
  /** Signed EUR cents carried by an earlier booking. */
  entered?: number;
}
export interface Held { usd: number; eur: number; residual?: number }
interface Step { broker: number; fx: number; tax?: number }

// At one second inflows come first. Conversions precede orders, then ticker breaks the tie.
const tie = (row: Move) => (row.kind === "in" || row.kind === "out" ? "0" : "1") + (row.ticker ?? "");
const inOrder = (moves: readonly Move[]) => [...moves].sort((a, b) => a.at.localeCompare(b.at) || Number(a.usd < 0) - Number(b.usd < 0) || tie(a).localeCompare(tie(b)));
/** Cents divided and rounded half up. */
const share = (cents: number, numerator: number, denominator: number) => Math.floor((2 * cents * numerator + denominator) / (2 * denominator));

/**
 * The USD and its EUR value after the given rows, and what each row moves on the broker account and in the exchange result.
 * Income and a sale enter at the ECB rate of their day, a conversion at the EUR paid without the fee. What leaves takes the
 * average value of the USD held. Fees and withheld tax are expensed, a trade's at the ECB rate of its day. The exchange result is the difference to the ECB value of a purchase, or to the EUR received.
 */
export function valued(moves: readonly Move[], before: Held, rate: (day: string) => number): Held & { fx: number; broker: number; fees: number; tax: number; income: number; steps: Map<number, Step> } {
  let { usd, eur, residual = 0 } = before, fx = 0, broker = 0, fees = 0, tax = 0, income = 0;
  const steps = new Map<number, Step>();
  for (const move of inOrder(moves)) {
    const inEur = (cents: number) => share(cents, 100, Math.round(100 * rate(move.at.slice(0, 10)))), ecb = inEur(Math.abs(move.usd));
    // At zero USD the remaining EUR wait for valuation, even across a new purchase of dollars.
    if (usd === 0) residual = eur;
    const change = move.usd === 0 ? 0 : move.usd < 0 ? move.entered ?? -share(eur - residual, -move.usd, usd) : move.kind === "in" ? -move.eur - move.fee : move.entered ?? ecb;
    const result = move.kind === "buy" ? -change - ecb : move.kind === "out" ? -change - move.eur - move.fee : 0;
    const cost = move.usd === 0 ? move.cost ?? 0 : inEur(move.cost ?? 0);
    const distribution = move.kind === "income" || move.kind === "eurincome";
    steps.set(move.id, { broker: move.eur + change, fx: result, ...(distribution ? { tax: cost } : {}) });
    if (distribution) { tax += cost; income += move.eur + change + cost; } else fees += move.fee + cost;
    usd += move.usd; eur += change; fx += result; broker += move.eur + change;
  }
  return { usd, eur, ...(residual && usd ? { residual } : {}), fx, broker, fees, tax, income, steps };
}

/** The USD after the given rows, and whether the account can have paid each of them in order of time, what arrives in a second first. */
export function usdAfter(moves: readonly Move[], opening: number): { usd: number; payable: boolean } {
  let usd = opening, payable = true;
  for (const move of inOrder(moves)) { usd += move.usd; payable &&= usd >= 0; }
  return { usd, payable };
}
