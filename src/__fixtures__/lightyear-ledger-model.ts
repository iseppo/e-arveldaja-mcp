/**
 * What must hold for the USD account at Lightyear whatever way it is booked, for the property test
 * (lightyear-ledger.property.test.ts). Only conservation of cash and USD: it knows no booking rule, and must never import
 * planner code.
 */
export interface Move {
  id: number;
  /** UTC, whole seconds: "2026-03-10T09:00:00Z". */
  at: string;
  kind: "income" | "buy" | "sell" | "in" | "out" | "eurbuy" | "fund";
  /** Cents by which the row changes the USD held at Lightyear, cash and cash fund together. */
  usd: number;
  /** Cents by which it changes the EUR cash. */
  eur: number;
}
export interface Held { usd: number; eur: number }

/** The USD after the given rows, and whether the account can have paid each of them in order of time, what arrives in a second first. */
export function usdAfter(moves: readonly Move[], opening: number): { usd: number; payable: boolean } {
  let usd = opening, payable = true;
  for (const move of [...moves].sort((a, b) => a.at.localeCompare(b.at) || b.usd - a.usd)) { usd += move.usd; payable &&= usd >= 0; }
  return { usd, payable };
}

/**
 * The broker account holds the EUR cash and the USD at its carrying amount. So what the entries move on it is the EUR cash of
 * the booked rows and the change of the pool, to the cent.
 */
export const brokerMoves = (booked: readonly Move[], before: Held, after: Held) => booked.reduce((sum, move) => sum + move.eur, 0) + after.eur - before.eur;
