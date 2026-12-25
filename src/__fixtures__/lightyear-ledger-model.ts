/**
 * What must hold for the USD account at Lightyear whatever way it is booked, for the property test
 * (lightyear-ledger.property.test.ts). It works out the USD and its EUR value itself, from the rows and the rates, and must
 * never import planner code.
 */
export interface Move {
  id: number;
  /** UTC, whole seconds: "2026-03-10T09:00:00Z". */
  at: string;
  kind: "income" | "buy" | "sell" | "in" | "out" | "eurbuy" | "eurincome" | "fund";
  /** Cents by which the row changes the USD held at Lightyear, cash and cash fund together. */
  usd: number;
  /** Cents by which it changes the EUR cash. */
  eur: number;
  /** A conversion's fee in EUR cents, at the rate it was dealt at. */
  fee: number;
  /** EUR cents at which an income was in the books before. */
  entered?: number;
}
export interface Held { usd: number; eur: number }

const inOrder = (moves: readonly Move[]) => [...moves].sort((a, b) => a.at.localeCompare(b.at) || b.usd - a.usd);
/** Cents divided and rounded half up. */
const share = (cents: number, numerator: number, denominator: number) => Math.floor((2 * cents * numerator + denominator) / (2 * denominator));

/**
 * The USD and its EUR value after the given rows, and what each row moves on the broker account and in the exchange result.
 * Income and a sale enter at the ECB rate of their day, a conversion at the EUR paid without the fee. What leaves takes the
 * average value of the USD held. The exchange result is the difference to the ECB value of a purchase, or to the EUR received.
 */
export function valued(moves: readonly Move[], before: Held, rate: (day: string) => number): Held & { fx: number; broker: number; steps: Map<number, { broker: number; fx: number }> } {
  let { usd, eur } = before, fx = 0, broker = 0;
  const steps = new Map<number, { broker: number; fx: number }>();
  for (const move of inOrder(moves)) {
    const ecb = share(Math.abs(move.usd), 100, Math.round(100 * rate(move.at.slice(0, 10))));
    const change = move.usd === 0 ? 0 : move.usd < 0 ? -share(eur, -move.usd, usd) : move.kind === "in" ? -move.eur - move.fee : move.entered ?? ecb;
    const result = move.kind === "buy" ? -change - ecb : move.kind === "out" ? -change - move.eur - move.fee : 0;
    steps.set(move.id, { broker: move.eur + change, fx: result });
    usd += move.usd; eur += change; fx += result; broker += move.eur + change;
  }
  return { usd, eur, fx, broker, steps };
}

/** The USD after the given rows, and whether the account can have paid each of them in order of time, what arrives in a second first. */
export function usdAfter(moves: readonly Move[], opening: number): { usd: number; payable: boolean } {
  let usd = opening, payable = true;
  for (const move of inOrder(moves)) { usd += move.usd; payable &&= usd >= 0; }
  return { usd, payable };
}
