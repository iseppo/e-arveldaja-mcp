/**
 * A small independent model of the USD account at Lightyear, for the property test (lightyear-ledger.property.test.ts).
 * It must never import planner code: it says what the books should hold, the planners are measured against it.
 */
export interface Move {
  id: number;
  /** UTC, whole seconds: "2026-03-10T09:00:00Z". */
  at: string;
  kind: "income" | "buy" | "sell" | "in" | "out";
  /** USD cents that enter or leave the account, always positive. */
  usd: number;
  /** Conversions: EUR cents paid without the fee ("in") or received ("out"). */
  eur: number;
  /** Day on which it settled at Lightyear. */
  settled: string;
}
export type ModelRole = "auto_pair" | "partial" | "conversion_in" | "conversion_out" | "buy_relief" | "sell_in" | "distribution_in" | "held";
export interface ModelResult {
  roles: Map<number, ModelRole>;
  /** Trade of each conversion that is paired, whole or in part. */
  pairs: Map<number, number>;
  /** Undefined when a held group leaves the balance after it unknown. */
  pool?: { usd: number; eur: number };
  /** Pairs whose amounts differ by the tolerated cent: it stays out of the pool. */
  centPairs: number;
}

const seconds = (move: Move) => Date.parse(move.at) / 1000;
const halfUp = (numerator: number, denominator: number) => Math.floor((2 * numerator + denominator) / (2 * denominator));

/** Seconds from the first to the second of the only possible order. Undefined when they can never belong together. */
function gap(trade: Move, conversion: Move): number | undefined {
  if (trade.at.slice(0, 10) !== conversion.at.slice(0, 10)) return undefined;
  const wait = trade.kind === "buy" && conversion.kind === "in" ? seconds(trade) - seconds(conversion)
    : trade.kind === "sell" && conversion.kind === "out" ? seconds(conversion) - seconds(trade) : -1;
  return wait >= 0 && wait <= 60 ? wait : undefined;
}

/** `revalued`: the USD held at the end of this day is revalued at its rate. */
export function modelLedger(moves: readonly Move[], opening: { usd: number; eur: number }, rate: (day: string) => { usd: number; eur: number }, revalued?: string): ModelResult {
  const roles = new Map<number, ModelRole>(), pairs = new Map<number, number>();
  const open = (move: Move) => !roles.has(move.id);
  const conversions = moves.filter(move => move.kind === "in" || move.kind === "out"), trades = moves.filter(move => move.kind === "buy" || move.kind === "sell");
  /** Pairs what is unique on both sides. With `hold` the rest of the candidates is held. */
  const round = (role: ModelRole, hold: boolean, fits: (trade: Move, conversion: Move, wait: number) => boolean) => {
    const edges = trades.filter(open).flatMap(trade => conversions.filter(open).flatMap(conversion => {
      const wait = gap(trade, conversion);
      return wait !== undefined && fits(trade, conversion, wait) ? [[trade, conversion] as const] : [];
    }));
    for (const [trade, conversion] of edges) {
      const unique = edges.filter(edge => edge[0] === trade).length === 1 && edges.filter(edge => edge[1] === conversion).length === 1;
      if (unique) pairs.set(conversion.id, trade.id);
      if (unique || hold) for (const move of [trade, conversion]) roles.set(move.id, unique ? role : "held");
    }
  };
  round("auto_pair", false, (trade, conversion, wait) => wait === 0 && trade.usd === conversion.usd);
  round("auto_pair", true, (trade, conversion) => Math.abs(trade.usd - conversion.usd) <= 1);
  round("partial", true, (trade, conversion) => trade.kind === "buy" && conversion.usd < trade.usd);
  const alone = { income: "distribution_in", buy: "buy_relief", sell: "sell_in", in: "conversion_in", out: "conversion_out" } as const;
  for (const move of moves) if (open(move)) roles.set(move.id, alone[move.kind]);

  const byId = new Map(moves.map(move => [move.id, move]));
  const centPairs = [...pairs].filter(([conversion, trade]) => roles.get(trade) === "auto_pair" && byId.get(conversion)!.usd !== byId.get(trade)!.usd).length;
  if ([...roles.values()].includes("held")) return { roles, pairs, centPairs };
  let { usd, eur } = opening;
  const spend = (amount: number) => { const cost = amount === usd ? eur : halfUp(eur * amount, usd); usd -= amount; eur -= cost; };
  let before = revalued;
  const revalue = () => { const dealt = rate(before!); eur = halfUp(usd * dealt.eur, dealt.usd); before = undefined; };
  for (const move of [...moves].sort((a, b) => seconds(a) - seconds(b))) {
    if (before !== undefined && move.at.slice(0, 10) > before) revalue();
    const role = roles.get(move.id)!;
    if (role === "distribution_in" || role === "sell_in") { const dealt = rate(move.at.slice(0, 10)); usd += move.usd; eur += halfUp(move.usd * dealt.eur, dealt.usd); }
    else if (role === "conversion_in") { usd += move.usd; eur += move.eur; }
    else if (role === "conversion_out" || role === "buy_relief") spend(move.usd);
    else if (role === "partial" && move.kind === "buy") spend(move.usd - byId.get([...pairs].find(([, trade]) => trade === move.id)![0])!.usd);
  }
  if (before !== undefined) revalue();
  return { roles, pairs, centPairs, pool: { usd, eur } };
}

/** The unpaired movements of one second go both ways: the statement does not show their order. */
export function unclearSecond(moves: readonly Move[], roles: ReadonlyMap<number, ModelRole>): boolean {
  const inflow = new Set(["distribution_in", "sell_in", "conversion_in"]), outflow = new Set(["buy_relief", "conversion_out", "partial"]);
  return moves.some(move => inflow.has(roles.get(move.id)!) && moves.some(other => other.at === move.at && outflow.has(roles.get(other.id)!)));
}
