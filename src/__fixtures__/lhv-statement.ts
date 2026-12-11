import { tallinnLocalTime } from "../lhv/statement-adapter.js";

// SYNTHETIC LHV MCP `get_account_statement` answers. Every name, IBAN, amount
// and id here is made up; the field names follow the LHV MCP output shape.

export const LHV_FIXTURE_IBAN = "EE997700000000000001";

export interface LhvFixtureRow {
  id: number;
  /** ISO instant with offset, e.g. "2026-03-10T08:15:30.120Z". */
  dtime: string;
  /** Signed: negative = DEBIT, positive = CREDIT (unless `direction` overrides). */
  amount: number;
  direction?: "DEBIT" | "CREDIT";
  description?: string | null;
  customerReference?: string | null;
  /** Counterparty name/IBAN; null = a card row (paymentData: null). */
  counterparty?: { name?: string; accountNo?: string } | null;
  currency?: string;
}

/** The UTC instant of a Europe/Tallinn local date + time (real DST rules). */
export function tallinnInstant(date: string, time: string): string {
  for (const offset of ["+02:00", "+03:00"]) {
    const iso = new Date(`${date}T${time}${offset}`).toISOString();
    if (tallinnLocalTime(Date.parse(iso)) === `${date} ${time}`) return iso;
  }
  throw new Error(`no Tallinn instant for ${date} ${time}`);
}

export function lhvTransaction(row: LhvFixtureRow): Record<string, unknown> {
  const direction = row.direction ?? (row.amount < 0 ? "DEBIT" : "CREDIT");
  const own = { name: "Synthetic Own OÜ", accountNo: LHV_FIXTURE_IBAN, regionId: "EE" };
  const other = row.counterparty === null
    ? undefined
    : { name: row.counterparty?.name ?? "Synthetic Partner OÜ", accountNo: row.counterparty?.accountNo ?? "EE111010220000000002", regionId: null };
  return {
    transactionType: row.counterparty === null
      ? { domain: "PMNT", family: "CCRD", subfamily: "POSD" }
      : { domain: "PMNT", family: "ICDT", subfamily: "OTHR" },
    settlementDtime: row.dtime,
    bankReference: 500000 + row.id,
    accountsTransactionId: row.id,
    cardTransactionId: null,
    customerReference: row.customerReference ?? null,
    description: row.description === undefined ? `Synthetic payment ${row.id}` : row.description,
    direction,
    paymentData: other === undefined
      ? null
      : direction === "DEBIT" ? { debtor: own, creditor: other } : { debtor: other, creditor: own },
    amount: row.amount,
    currency: row.currency ?? "EUR",
  };
}

export interface LhvFixtureOptions {
  iban?: string;
  from: string;
  to: string;
  rows: LhvFixtureRow[];
  /** Opening balance in EUR (default 1000). */
  opening?: number;
  /** Include STARTING/FINAL balances (default true). FINAL is left out when `to` is today. */
  balances?: boolean;
  /** Overrides the FINAL_BALANCE amount (to make an unbalanced statement). */
  finalOverride?: number;
  hasMore?: boolean;
  /** Wrap as `{ statement, success: true }` (the raw MCP answer). Default true. */
  wrapped?: boolean;
  today?: string;
}

export function lhvStatement(options: LhvFixtureOptions): Record<string, unknown> {
  const opening = options.opening ?? 1000;
  const openingCents = Math.round(opening * 100);
  const movement = options.rows.reduce((sum, row) => sum + Math.round(row.amount * 100), 0);
  const balances = options.balances === false
    ? []
    : [
        { balanceType: "STARTING_BALANCE", referenceDtime: tallinnInstant(options.from, "00:00:00.000").replace(".000Z", "Z"), currency: "EUR", amount: opening },
        ...(options.today !== undefined && options.to >= options.today
          ? []
          : [{
              balanceType: "FINAL_BALANCE",
              referenceDtime: tallinnInstant(options.to, "23:59:59.999"),
              currency: "EUR",
              amount: options.finalOverride ?? (openingCents + movement) / 100,
            }]),
      ];
  const statement = {
    iban: options.iban ?? LHV_FIXTURE_IBAN,
    transactions: options.rows.map(lhvTransaction),
    reservations: [],
    balances,
    hasMore: options.hasMore ?? false,
  };
  return options.wrapped === false ? statement : { statement, success: true };
}

export function lhvInline(statement: Record<string, unknown>): string {
  return `base64:json:${Buffer.from(JSON.stringify(statement), "utf8").toString("base64")}`;
}
