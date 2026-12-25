import { createHash } from "node:crypto";
import type { AccountStatementRow } from "./csv.js";

/**
 * The name of one Lightyear movement, the same from the Account Statement CSV and from Lightyear MCP: UTC second, type,
 * currency, security and quantity. It is the document number (LY:<key>) of the journal that books the movement, so the books
 * themselves show what is booked. It holds no amount, account id or source: amounts are compared after the match.
 *
 * Both legs of a conversion share one key. Two movements with one key cannot be told apart, so neither is booked by a tool.
 */
type RowType = AccountStatementRow["type"];
const PREFIX: Record<RowType, string> = { Buy: "OR", Sell: "OR", Conversion: "CN", Interest: "IN", Distribution: "IN", Dividend: "IN", Reward: "RW", Deposit: "DT", Withdrawal: "WL" };
const CURRENCY = /^[A-Z]{3}$/, TICKER = /^[A-Z0-9][A-Z0-9._+:/-]{0,31}$/;

/** A reference in the form of a key. References of the broker have no time in them. */
export const isMovementKey = (reference: string) => /^(?:OR|CN|IN|RW|DT|WL)-\d{8}T\d{6}-[A-Z]/.test(reference);
/** The day of the movement (UTC), out of its key. */
export const keyDay = (key: string) => `${key.slice(3, 7)}-${key.slice(7, 9)}-${key.slice(9, 11)}`;
/** What a monthly journal carries for each of its movements: its document number has no room for the keys. */
export const memberHash = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 12);
/** A monthly journal: its account, month and, from 0.65 on, a hash of each movement. */
export const MONTH_NUMBER = /^LY:MONTH:([A-Za-z0-9]+):(\d{4}-\d{2})(?: \d+((?: [0-9a-f]{12})+))?$/;
/** The reference of a monthly journal: readable first, then a hash of each movement in it, so that the journal itself says what it books. */
export const monthReference = (account: string, month: string, keys: readonly string[]) => `MONTH:${account}:${month} ${[keys.length, ...keys.map(memberHash)].join(" ")}`;
/** Whether a monthly journal has the number that its movements give. Versions up to 0.64 wrote only the account and the month. */
export const isMonthNumber = (number: string, account: string, month: string, keys: readonly string[]) => [`LY:MONTH:${account}:${month}`, `LY:${monthReference(account, month, keys)}`].includes(number);
/** References that journals of orders and conversions may carry. */
export const ORDER_REFERENCE = /^OR-[A-Z0-9][A-Z0-9._+:/-]{0,95}$/;
export const CONVERSION_REFERENCE = /^CN-[A-Z0-9][A-Z0-9._+:/-]{0,95}$/;

/** Statement clock (DD/MM/YYYY HH:MM:SS) as YYYYMMDDTHHMMSS. */
function clock(date: string): string | undefined {
  const [, day, month, year, hour, minute, second] = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})$/.exec(date.trim()) ?? [];
  if (!year || Number.isNaN(Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}Z`))) return undefined;
  return `${year}${month}${day}T${hour}${minute}${second}`;
}

export function movementKey(row: Pick<AccountStatementRow, "date" | "type" | "ccy" | "ticker" | "quantity">): string | undefined {
  const time = clock(row.date), ccy = row.ccy.trim().toUpperCase(), ticker = row.ticker.trim();
  if (!time || !CURRENCY.test(ccy) || (ticker !== "" && !TICKER.test(ticker)) || !Number.isFinite(row.quantity)) return undefined;
  const quantity = row.quantity ? row.quantity.toFixed(9).replace(/\.?0+$/, "") : "";
  return [PREFIX[row.type], time, row.type.toUpperCase(), ccy, ticker, quantity].filter(Boolean).join("-");
}

/** The key of a conversion, from the currency that left to the one that came. Undefined unless these are its two legs. */
function conversionKey(legs: readonly AccountStatementRow[]): string | undefined {
  const [out, into] = [...legs].sort((a, b) => a.gross_amount - b.gross_amount);
  if (legs.length !== 2 || !out || !into || out.gross_amount >= 0 || into.gross_amount <= 0 || out.date.trim() !== into.date.trim()) return undefined;
  const from = movementKey({ ...out, ticker: "", quantity: 0 }), to = into.ccy.trim().toUpperCase();
  return from && CURRENCY.test(to) && !from.endsWith(`-${to}`) ? `${from}-${to}` : undefined;
}

/**
 * Gives every row its key as the reference and keeps the broker's own one beside it. A row that is not well formed, and rows
 * that share a broker reference but are different movements, keep the broker's reference, and the later checks refuse them.
 */
export function keyed(rows: readonly AccountStatementRow[]): AccountStatementRow[] {
  const groups = new Map<string, AccountStatementRow[]>();
  for (const row of rows) if (row.reference.trim() !== "") groups.set(row.reference, [...(groups.get(row.reference) ?? []), row]);
  const keys = new Map<string, string>();
  for (const [reference, group] of groups) {
    const found = new Set(group.some(row => row.type === "Conversion") ? [group.every(row => row.type === "Conversion") ? conversionKey(distinct(group)) : undefined] : group.map(movementKey));
    const [key] = found;
    if (key !== undefined && found.size === 1) keys.set(reference, key);
  }
  return rows.map(row => {
    const key = keys.get(row.reference);
    return key === undefined ? row : { ...row, reference: key, broker_reference: row.reference };
  });
}

/** A file can hold the same line twice. */
const distinct = (rows: readonly AccountStatementRow[]) => [...new Map(rows.map(({ row_index: _, ...row }) => [JSON.stringify(row), row as AccountStatementRow])).values()];
