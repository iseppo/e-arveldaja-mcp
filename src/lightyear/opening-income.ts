import { sandboxExternalText } from "../external-text-renderer.js";
import { isStrictDate } from "../strict-date.js";
import { parseLightyearDate, type AccountStatementRow } from "./csv.js";
import { normalizedCurrency } from "./fx.js";

/** Display the income page in statement order, preserving even amounts that do not reconcile. */
export function openingIncomeDetails(rows: readonly AccountStatementRow[]) {
  return rows.map(row => {
    const date = parseLightyearDate(row.date), currency = normalizedCurrency(row.ccy);
    return {
      reference: sandboxExternalText(row.reference),
      ...(row.broker_reference && row.broker_reference !== row.reference ? { broker_reference: sandboxExternalText(row.broker_reference) } : {}),
      date: isStrictDate(date) ? date : sandboxExternalText(date),
      type: row.type,
      ...(row.ticker ? { ticker: sandboxExternalText(row.ticker) } : {}),
      currency: /^[A-Z]{3}$/.test(currency) ? currency : sandboxExternalText(row.ccy),
      gross_amount: row.gross_amount,
      net_amount: row.net_amount,
      tax_amount: row.tax_amount,
      fee: row.fee,
    };
  });
}
