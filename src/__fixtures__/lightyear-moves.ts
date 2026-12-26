import type { Move } from "./lightyear-ledger-model.js";
import { twinConversion, twinIncome, twinOrder, type Twin } from "./lightyear-twin.js";

/** Synthetic movements with their statement rows and Lightyear MCP items, and seeded histories of them. */
export const MARCH = ["2026-03-10", "2026-03-11", "2026-03-12"] as const;
export interface Row extends Move { twin: Twin; ref: string }
/** `usd`: cents that a trade pays or brings, an income brings after tax, or a conversion moves. `days`: to the settlement. */
export interface Spec { id: number; at: string; kind: Move["kind"]; usd: number; fee?: number; tax?: number; days?: number; sold?: boolean; interest?: boolean }

export const later = (at: string, seconds: number) => new Date(Date.parse(at) + 1000 * seconds).toISOString().slice(0, 19) + "Z";
export function movement(spec: Spec): Row {
  const { id, at, kind, usd, fee = 0, tax = 0, days = 0, sold = false, interest = false } = spec;
  const settled = later(at, 86400 * days), side = id % 2 ? "AMD" as const : "MSFT" as const;
  const eur = kind === "out" ? Math.round((usd - fee) / 1.25) : Math.round(usd / 1.25), rate = kind === "in" ? 1.25 : 0.8;
  const [twin, moved, cash] = kind === "income" ? [twinIncome(at, interest ? "Interest" : "Dividend", "USD", (usd + tax) / 100, tax / 100, settled), usd, 0]
    : kind === "eurincome" ? [twinIncome(at, "Interest", "EUR", usd / 100, 0, settled), 0, usd]
    : kind === "in" ? [twinConversion(at, "EUR", (eur + fee) / 100, usd / 100, fee / 100, settled, rate), usd, -eur - fee]
    : kind === "out" ? [twinConversion(at, "USD", usd / 100, eur / 100, fee / 100, settled, rate), -usd, eur]
    : kind === "buy" ? [twinOrder(at, "Buy", side, 1, (usd - fee) / 100, fee / 100, settled), -usd, 0]
    : kind === "sell" ? [twinOrder(at, "Sell", side, 1, (usd + fee) / 100, fee / 100, settled), usd, 0]
    : kind === "fund" ? [twinOrder(at, sold ? "Sell" : "Buy", "ICSUSSDP", usd / 100, 1, 0, settled), 0, 0]
    : [twinOrder(at, "Buy", "SAP", 1, usd / 100, 0, settled), 0, -usd];
  const ref = `${twin.rows[0]![1]}${id}`;
  twin.rows = twin.rows.map(row => row.map((value, index) => index === 1 ? ref : value));
  return { id, at, kind, ticker: twin.rows[0]![2], usd: moved, eur: cash, fee: kind === "in" ? fee : kind === "out" ? Math.round(fee / 1.25) : 0, cost: kind === "income" ? tax : kind === "buy" || kind === "sell" ? fee : 0, twin, ref };
}

export function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => { state = (state + 0x6D2B79F5) >>> 0; let t = Math.imul(state ^ (state >>> 15), 1 | state); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
/** Equal amounts, close times in both orders, bursts, conversions for a part, midnight, late settlement, cents, fees and tax. */
export function specs(seed: number): Spec[] {
  const next = random(seed), pick = <T>(from: readonly T[]): T => from[Math.floor(next() * from.length)]!;
  const rows: Spec[] = [], bases = [pick(["09:00:00", "23:59:30"]), "14:00:00"];
  const add = (at: string, kind: Move["kind"], usd: number, more: Partial<Spec> = {}) => {
    const days = pick([0, 0, 1, 3]), fee = kind === "in" || kind === "out" ? pick([0, 0, 35]) : kind === "buy" || kind === "sell" ? pick([0, 0, 100]) : 0;
    rows.push({ id: rows.length + 1, at, kind, usd, days, fee, tax: kind === "income" ? pick([0, 0, 600]) : 0, sold: kind === "fund" && pick([true, false]), ...more });
  };
  for (let group = 0, groups = 2 + Math.floor(next() * 3); group < groups; group++) {
    const at = later(`${pick(MARCH)}T${pick(bases)}Z`, pick([0, 0, 1, 20, 61, 3600])), usd = pick([5000, 5000, 3000]), cent = pick([0, 0, 0, 1, -1]);
    const shape = pick(["buy", "buy", "sell", "burst", "part", "two", "income", "skew", "alone", "alone", "other", "equal"] as const);
    if (shape === "buy") { add(at, "in", usd); add(later(at, pick([0, 1, 45, 90, 7200])), "buy", usd + cent); }
    else if (shape === "sell") { add(at, "sell", usd + cent); add(later(at, pick([0, 1, 45, 90, 7200])), "out", usd); }
    else if (shape === "burst") for (const wait of [0, 30]) { add(later(at, wait), "in", usd); add(later(at, wait + 1), "buy", usd); }
    else if (shape === "part") { add(at, "in", usd); add(later(at, 1), "buy", usd + 2000); }
    else if (shape === "two") { add(at, "in", usd); add(later(at, 25), "in", 1000); add(later(at, 35), "buy", usd + 1000); }
    else if (shape === "income") { add(at, "income", usd + cent); add(later(at, 15), "out", usd); if (pick([true, false])) add(later(at, 30), "sell", usd); }
    else if (shape === "skew") { add(at, "buy", usd); add(later(at, 1), "in", usd); }
    // Interest in both currencies with the same EUR value and title.
    else if (shape === "equal") { add(at, "income", usd, { interest: true, tax: 0 }); add(later(at, 3600), "eurincome", Math.round(usd / (at.startsWith("2026-03-11") ? 1.2 : 1.25))); }
    else if (shape === "alone") add(at, pick(["income", "buy", "sell", "in", "out"] as const), pick([5000, 5001, 4999, 3000]));
    else add(at, pick(["fund", "eurbuy"] as const), usd);
  }
  return rows.sort((a, b) => a.at.localeCompare(b.at));
}
export const history = (seed: number): Row[] => specs(seed).map(movement);
/** The statement does not show the order of two orders of one security in one second: refusing them is right. */
export const sameSecondOrders = (rows: readonly Row[]) => rows.some(row => rows.some(other => other.id < row.id && other.at === row.at && other.twin.rows[0]![2] === row.twin.rows[0]![2] && [row, other].every(({ kind }) => !["in", "out", "income", "eurincome", "fund"].includes(kind))));
