/**
 * One synthetic movement written both ways: as the rows of the statement CSV and as an item of Lightyear MCP listActivity.
 * Times are UTC in both, also in summer. MCP gives the rate with five decimals. The CSV prints it on the leg paid, and
 * 1 / rate cut off after five decimals on the leg received.
 */
const SECURITIES = {
  AMD: { type: "COMMON_STOCK", currency: "USD", symbol: "AMD", isin: "US0079031078" },
  MSFT: { type: "COMMON_STOCK", currency: "USD", symbol: "MSFT", isin: "US5949181045" },
  SAP: { type: "COMMON_STOCK", currency: "EUR", symbol: "SAP", isin: "DE0007164600" },
  BRICEKSP: { type: "FUND", currency: "EUR", symbol: "BRICEKSP", isin: "IE000GWTNRJ7" },
  ICSUSSDP: { type: "FUND", currency: "USD", symbol: "ICSUSSDP", isin: "IE00B44QSF52" },
} as const;
export type TwinSecurity = keyof typeof SECURITIES;
export type TwinItem = { type: string; bookedTime: string } & Record<string, unknown>;
export interface Twin { rows: string[][]; item: TwinItem }

const money = (amount: number, currency: string) => ({ amount: Number(amount.toFixed(2)), currency });
const printed = (value: number) => value.toFixed(2);
/** "2026-03-10T14:00:00Z" as the statement prints it. */
const csvTime = (iso: string) => `${iso.slice(8, 10)}/${iso.slice(5, 7)}/${iso.slice(0, 4)} ${iso.slice(11, 19)}`;

export function twinOrder(time: string, side: "Buy" | "Sell", security: TwinSecurity, quantity: number, price: number, fee = 0, bookedTime = time): Twin {
  const { currency, isin } = SECURITIES[security], net = quantity * price, cash = side === "Buy" ? net + fee : net - fee;
  return {
    rows: [[csvTime(time), `OR-${time.replace(/\D/g, "")}`, security, isin, side, String(quantity), currency, String(price), printed(side === "Buy" ? cash : net), "0", printed(fee), printed(side === "Buy" ? net : cash), "0"]],
    item: { type: SECURITIES[security].type === "FUND" ? side === "Buy" ? "SAVINGS_DEPOSIT" : "SAVINGS_WITHDRAWAL" : "ORDER", state: "COMPLETE", time, bookedTime, instrumentId: security,
      amount: money(side === "Buy" ? -cash : cash, currency),
      details: { side: side.toUpperCase(), filledQuantity: quantity, fillTime: time, averagePrice: { amount: price, currency }, valueExcludingFees: money(net, currency),
        totalCostOrProceeds: money(cash, currency), fees: fee ? { EXECUTION_FEE: money(fee, currency) } : {}, conversions: [] } },
  };
}
/** An investment plan's execution: several orders in one item, whose outer amount covers them all. */
export function twinPlan(orders: readonly Twin[], bookedTime: string): Twin {
  const total = orders.reduce((sum, { item }) => sum + (item.amount as { amount: number }).amount, 0), first = orders[0]!.item;
  return {
    rows: twinRows(orders),
    item: { type: "INVESTMENT_PLAN_ORDER", state: "COMPLETE", time: first.time, bookedTime, amount: money(total, (first.amount as { currency: string }).currency),
      details: { investmentPlanId: "plan-example", side: "BUY", requestedAmount: first.amount, fees: {}, fillTime: first.time,
        orders: orders.map(({ item }) => ({ instrumentId: item.instrumentId, state: "COMPLETE", details: item.details })) } },
  };
}
/** `paid` leaves in `from`, fee included; `received` arrives in the other currency. */
export function twinConversion(time: string, from: "EUR" | "USD", paid: number, received: number, fee = 0, bookedTime = time, rate = Number((received / (paid - fee)).toFixed(5))): Twin {
  const to = from === "EUR" ? "USD" : "EUR", ref = `CN-${time.replace(/\D/g, "")}`;
  const source = [csvTime(time), ref, from, "", "Conversion", "", from, "", printed(-paid), rate.toFixed(5), printed(fee), printed(fee - paid), "0"];
  const target = [csvTime(time), ref, to, "", "Conversion", "", to, "", printed(received), (Math.floor(1e5 / rate) / 1e5).toFixed(5), "0", printed(received), "0"];
  return {
    rows: [source, target],
    item: { type: "CONVERSION", state: "COMPLETE", time, bookedTime, amount: money(received, to),
      details: { fromAmount: money(paid, from), toAmount: money(received, to), rate, fee: money(fee, from) } },
  };
}
export function twinIncome(time: string, kind: "Dividend" | "Interest" | "Distribution", currency: "EUR" | "USD", gross: number, tax = 0, bookedTime = time): Twin {
  const fund = kind === "Distribution", security: TwinSecurity = fund ? currency === "EUR" ? "BRICEKSP" : "ICSUSSDP" : currency === "USD" ? "AMD" : "SAP", shown = kind !== "Interest";
  return {
    rows: [[csvTime(time), `IN-${time.replace(/\D/g, "")}`, shown ? security : "", shown ? SECURITIES[security].isin : "", kind, "", currency, "", printed(gross), "0", "0", printed(gross - tax), printed(tax)]],
    item: { type: fund ? "INTEREST" : kind.toUpperCase(), state: "COMPLETE", time, bookedTime, ...(shown ? { instrumentId: security } : {}), amount: money(gross - tax, currency),
      details: { grossAmount: money(gross, currency), netAmount: money(gross - tax, currency), taxAmount: money(tax, currency), originalCurrency: currency, payoutCurrency: currency, ...(fund ? { isSavingsInstrument: true } : {}) } },
  };
}
/** A negative amount is a withdrawal. */
export function twinDeposit(time: string, amount: number, currency: "EUR" | "USD" | "GBP" = "EUR"): Twin {
  const isIn = amount > 0;
  return {
    rows: [[csvTime(time), `${isIn ? "DT" : "WL"}-${time.replace(/\D/g, "")}`, "", "", isIn ? "Deposit" : "Withdrawal", "", currency, "", printed(amount), "0", "0", printed(amount), "0"]],
    item: { type: isIn ? "DEPOSIT" : "WITHDRAWAL", state: "COMPLETE", time, bookedTime: time, amount: money(amount, currency), details: { amount: money(Math.abs(amount), currency) } },
  };
}

export const twinRows = (twins: readonly Twin[]) => twins.flatMap(twin => twin.rows);
/** listActivity answers, newest first, `size` items a page (a full page is 50 in Lightyear). */
export function twinPages(twins: readonly Twin[], size = 50) {
  const items = twins.map(twin => twin.item).sort((a, b) => b.bookedTime.localeCompare(a.bookedTime));
  return Array.from({ length: Math.max(1, Math.ceil(items.length / size)) }, (_, page) => ({
    page, response: { hasMore: (page + 1) * size < items.length, items: items.slice(page * size, (page + 1) * size), instruments: SECURITIES },
  }));
}
