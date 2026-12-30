import { createHash } from "node:crypto";
import { z } from "zod";
import { isStrictDate } from "../strict-date.js";
import { CASH_FUND_BY_CURRENCY, KNOWN_CASH_EQUIVALENT_TICKERS } from "./csv.js";
import { moneyToSafeCents } from "./fx.js";
import { endOfDaySeconds } from "./pool-order.js";
import { replayEurForHistoricalClose, replayUsdOpening, type OpeningReplayRow } from "./usd-pool.js";

const balance = z.object({
  currency: z.enum(["EUR", "USD"]),
  amount: z.number().finite().nonnegative().refine(value => {
    const cents = moneyToSafeCents(value);
    return cents !== null && cents / 100 === value;
  }, "Use whole cents."),
});
const savings = balance.extend({
  instrumentId: z.string().min(1).max(128),
  type: z.literal("MUTUAL_FUND").optional(),
});

function uniqueCurrencies(rows: readonly { currency: string }[]) {
  return new Set(rows.map(row => row.currency)).size === rows.length;
}

// Strip unrelated day metadata (portfolios, rates, unpaid interest, etc.).
export const historicalCloseSchema = z.object({
  account_id: z.string().regex(/^[A-Za-z0-9_-]{3,96}$/),
  date: z.string().refine(isStrictDate),
  cash: z.array(balance).max(2).refine(uniqueCurrencies, "Duplicate cash currency."),
  savings: z.array(savings).max(2).refine(uniqueCurrencies, "Duplicate savings currency."),
}).describe("One getBalanceHistory day for as_of with the listAccounts account_id. Include both cash and savings arrays, even when empty.");

interface CashContext {
  as_of: string;
  account_digest: string | undefined;
  savingsInstruments: ReadonlyMap<string, string> | undefined;
  rows: readonly OpeningReplayRow[];
  /** Opening exceptions need this only when repeated references require independent cash evidence. */
  allowSuccessfulReplay?: boolean;
}

interface CashAmounts {
  cash_cents: number; savings_cents: number;
  replay_cash_cents: number; replay_savings_cents: number;
  matches: boolean;
}

/** Caller must establish full activity coverage. A successful replay can still disagree with the broker. */
export function compareHistoricalCash(input: unknown, context: CashContext):
  { ok: true; eur: CashAmounts; usd: CashAmounts } | { ok: false; message: string } {
  const parsed = historicalCloseSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: "Check both cash and savings in the original Lightyear closing day." };
  const { account_id, date, cash, savings } = parsed.data;
  const { rows, account_digest, as_of } = context;
  if (date !== as_of || createHash("sha256").update(account_id).digest("hex") !== account_digest) {
    return { ok: false, message: "The closing day and account must match the opening date and activity account." };
  }
  const instruments = context.savingsInstruments;
  const symbols = [...(instruments?.values() ?? [])];
  if (symbols.includes("") || savings.some(row => instruments?.get(row.instrumentId) !== CASH_FUND_BY_CURRENCY[row.currency] ||
    symbols.filter(symbol => symbol === CASH_FUND_BY_CURRENCY[row.currency]).length !== 1)) {
    return { ok: false, message: "Match each savings balance to one unique BRICEKSP (EUR) or ICSUSSDP (USD) instrument by the closing day." };
  }
  const until = endOfDaySeconds(date);
  const tickers = KNOWN_CASH_EQUIVALENT_TICKERS;
  const strict = replayUsdOpening(rows, until, tickers, "EUR");
  if (strict.ok ? !context.allowSuccessfulReplay : strict.failure.reason !== "negative_cash") {
    return { ok: false, message: "Only a temporary EUR cash shortfall can be checked against a historical close." };
  }
  // Bound both component sums and their total before replaying in integer cents.
  let turnover = 0;
  for (const row of rows) {
    if (row.ts === null || !Number.isSafeInteger(row.ts)) return { ok: false, message: "A movement has no valid time." };
    if (row.ts > until) continue;
    const currency = row.ccy.trim().toUpperCase();
    if (currency !== "EUR" && currency !== "USD") continue;
    const cents = row.cash_delta === null ? null : moneyToSafeCents(row.cash_delta);
    if (cents === null || cents / 100 !== row.cash_delta || !Number.isSafeInteger(turnover + Math.abs(cents))) {
      return { ok: false, message: "A cash movement cannot be verified." };
    }
    turnover += Math.abs(cents);
    if (tickers.has(row.ticker) && (row.type === "Buy" || row.type === "Sell")) {
      const expected = Math.abs(row.quantity) * (row.type === "Buy" ? -1 : 1);
      if (row.ticker !== CASH_FUND_BY_CURRENCY[currency] || !expected || row.cash_delta !== expected) {
        return { ok: false, message: "A cash fund trade does not exchange matching units and cash at par." };
      }
    }
  }
  const eur = strict.ok ? strict : replayEurForHistoricalClose(rows, until, tickers);
  const usd = replayUsdOpening(rows, until, tickers);
  if (!eur.ok || !usd.ok) {
    return { ok: false, message: "The full replay cannot verify the EUR and USD holdings at the close." };
  }
  const compare = (currency: "EUR" | "USD", value: typeof eur.value): CashAmounts => {
    const cash_cents = moneyToSafeCents(cash.find(row => row.currency === currency)?.amount ?? 0)!;
    const savings_cents = moneyToSafeCents(savings.find(row => row.currency === currency)?.amount ?? 0)!;
    return { cash_cents, savings_cents, replay_cash_cents: value.cash_cents, replay_savings_cents: value.fund_units_cents,
      matches: cash_cents === value.cash_cents && savings_cents === value.fund_units_cents };
  };
  return { ok: true, eur: compare("EUR", eur.value), usd: compare("USD", usd.value) };
}

/** An opening also requires agreement with the separately established USD position. */
export function checkHistoricalClose(input: unknown, context: CashContext & { usd_cents: number }):
  { ok: true; cash_cents: number; fund_units_cents: number } | { ok: false; message: string } {
  const compared = compareHistoricalCash(input, context);
  if (!compared.ok) return compared;
  const { eur, usd } = compared;
  if (usd.replay_cash_cents + usd.replay_savings_cents !== context.usd_cents)
    return { ok: false, message: "The full replay cannot verify the EUR and USD holdings at the close." };
  if (!eur.matches || !usd.matches)
    return { ok: false, message: (eur.matches ? "USD" : "EUR") + " cash and savings must each match Lightyear's closing day." };
  return { ok: true, cash_cents: eur.cash_cents, fund_units_cents: eur.savings_cents };
}
