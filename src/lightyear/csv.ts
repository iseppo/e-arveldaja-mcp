import { isStrictDate } from "../strict-date.js";
import { parseCSV } from "../csv.js";
import { stripSandboxMarkers } from "../sandbox-markers.js";
import { keyed } from "./movement-key.js";

// Known Lightyear cash-sweep / cash-equivalent instruments. Lightyear's capital
// gains report does not cover these, so we book buy/sell only for EUR-denominated
// sweeps where proceeds equal cost basis 1:1. Non-EUR sweeps (e.g. ICSUSSDP in USD)
// would need a proper cost-basis source to avoid FX drift on the investment account.
export const CASH_FUND_BY_CURRENCY = { EUR: "BRICEKSP", USD: "ICSUSSDP" } as const;
export const KNOWN_CASH_EQUIVALENT_TICKERS = new Set<string>(Object.values(CASH_FUND_BY_CURRENCY));

/** Does the title of an entry of these tools name a cash fund? That is money, also where an earlier entry put it beside the shares. */
export const isCashFundTitle = (title: string | null | undefined) => isCashEquivalentTicker(/^Lightyear (?:Buy|Sell|Cash-Equivalent Sell): [\d.]+ (\S+)/.exec(title ?? "")?.[1] ?? "");
export function isCashEquivalentTicker(ticker: string): boolean {
  return KNOWN_CASH_EQUIVALENT_TICKERS.has(ticker);
}

export const LIGHTYEAR_MAX_CSV_SIZE = 10 * 1024 * 1024; // 10 MB

export const EXPECTED_STATEMENT_HEADERS = ["Date", "Reference", "Ticker", "ISIN", "Type", "Quantity", "CCY", "Price/share", "Gross Amount", "FX Rate", "Fee", "Net Amt.", "Tax Amt."];
export const REQUIRED_GAINS_HEADERS = ["Date", "Ticker", "Name", "ISIN", "Country", "Fees (EUR)", "Quantity", "Cost Basis (EUR)", "Proceeds (EUR)", "Capital Gains (EUR)"] as const;

export interface AccountStatementRow {
  row_index: number;
  /** Its place in the file, when only a part of the file is used. */
  file_row?: number;
  date: string;           // DD/MM/YYYY HH:MM:SS
  /** The key of the movement (movement-key.ts). */
  reference: string;
  /** What the broker calls it (OR-xxx, CN-xxx, DT-xxx, WL-xxx, IN-xxx, RW-xxx). Tells two movements with one key apart. */
  broker_reference?: string;
  /** MCP selects by settlement day, which can be later than the movement. */
  booked_on?: string;
  ticker: string;
  security_name?: string;
  isin: string;
  type: "Buy" | "Sell" | "Conversion" | "Deposit" | "Withdrawal" | "Distribution" | "Dividend" | "Interest" | "Reward";
  quantity: number;
  /** Preserve fractional shares without first rounding them through a JS number. */
  quantity_text?: string;
  ccy: string;
  price_per_share: number;
  gross_amount: number;
  fx_rate: number;
  fee: number;
  net_amount: number;
  tax_amount: number;
  /** Set by the server: `fx_rate` was taken from the dealt amounts, because the printed rate is too short for them (dealt-rates.ts). */
  rate_from_amounts?: true;
}

export interface CapitalGainsRow {
  date: string;
  ticker: string;
  name: string;
  isin: string;
  country: string;
  fees_eur: number;
  quantity: number;
  cost_basis_eur: number;
  proceeds_eur: number;
  capital_gains_eur: number;
}

function parseNumber(label: string, fields: string[], column: number, row: number, header: string, required = false): number {
  const value = fields[column]!.trim();
  if (!required && value === "") return 0;
  // Validate grouping before removing separators. A decimal comma or a
  // partially readable amount cannot be interpreted as a different price.
  const parsed = Number(value.replace(/,/g, ""));
  // `.995`, `5.` and `1e308` read as parseFloat always did; `12junk` or `1,2,3` never.
  if (!/^[+-]?(?:(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) || !Number.isFinite(parsed)) {
    throw new Error(`${label} CSV row ${row}, column ${column + 1} (${header}): Unparseable numeric value.`);
  }
  return parsed;
}

const KNOWN_LIGHTYEAR_TYPES = new Set<AccountStatementRow["type"]>([
  "Buy", "Sell", "Conversion", "Deposit", "Withdrawal", "Distribution", "Dividend", "Interest", "Reward",
]);

function validateLightyearType(value: string): AccountStatementRow["type"] {
  if (KNOWN_LIGHTYEAR_TYPES.has(value as AccountStatementRow["type"])) {
    return value as AccountStatementRow["type"];
  }
  process.stderr.write(`WARNING: Unknown Lightyear transaction type: "${value}" — treating as-is, may be skipped by filters\n`);
  return value as AccountStatementRow["type"];
}

/** Rows whose type no Lightyear booking tool handles (unknown or mis-cased, e.g. `Fee`, `BUY`). */
export function unknownLightyearTypes(rows: readonly AccountStatementRow[]): { count: number; types: string[] } {
  const unknown = rows.filter(row => !KNOWN_LIGHTYEAR_TYPES.has(row.type));
  return { count: unknown.length, types: [...new Set(unknown.map(row => String(row.type)))].sort() };
}

export function parseLightyearDate(d: string): string {
  // DD/MM/YYYY HH:MM:SS -> YYYY-MM-DD
  const parts = d.split(" ")[0]!.split("/");
  if (parts.length === 3 && parts[2]!.length === 4) {
    return `${parts[2]}-${parts[1]}-${parts[0]}`;
  }
  return d;
}

/**
 * Strict statement timestamp "DD/MM/YYYY HH:MM:SS" → seconds, read in the
 * statement's own clock (as if UTC) so rows and end-of-day checkpoints order
 * consistently. Anything else is null.
 */
export function lightyearTimestampSeconds(value: string): number | null {
  const match = /^(\d{2})\/(\d{2})\/(\d{4}) (\d{2}):(\d{2}):(\d{2})$/.exec(value.trim());
  if (!match) return null;
  const [, dd, mm, yyyy, hh, mi, ss] = match;
  const day = `${yyyy}-${mm}-${dd}`;
  if (!isStrictDate(day) || Number(hh) > 23 || Number(mi) > 59 || Number(ss) > 59) return null;
  return Date.parse(`${day}T${hh}:${mi}:${ss}Z`) / 1000;
}

function validateHeaders(actual: string[], expected: string[], label: string): void {
  if (actual.length < expected.length) {
    throw new Error(
      `${label}: expected ${expected.length} columns, got ${actual.length}. ` +
      `Expected: ${expected.join(", ")}`
    );
  }
  for (let i = 0; i < expected.length; i++) {
    if (actual[i]!.trim() !== expected[i]) {
      throw new Error(
        `${label}: column ${i + 1} expected "${expected[i]}", got "${actual[i]!.trim()}". ` +
        `File may not be a valid Lightyear export.`
      );
    }
  }
}

function buildHeaderIndex<T extends readonly string[]>(actual: string[], required: T, label: string): Record<T[number], number> {
  const indexes = new Map<string, number>();
  for (let i = 0; i < actual.length; i++) {
    const header = actual[i]!.trim();
    if (indexes.has(header)) {
      throw new Error(`${label}: duplicate column "${header}". File may not be a valid Lightyear export.`);
    }
    indexes.set(header, i);
  }

  const missing = required.filter((header) => !indexes.has(header));
  if (missing.length > 0) {
    throw new Error(
      `${label}: missing required column${missing.length === 1 ? "" : "s"} ${missing.map(h => `"${h}"`).join(", ")}. ` +
      `File may not be a valid Lightyear export.`
    );
  }

  return Object.fromEntries(required.map((header) => [header, indexes.get(header)!])) as Record<T[number], number>;
}

export function parseAccountStatement(csv: string): AccountStatementRow[] {
  // Full-file RFC-4180 CSV parse (handles quoted newlines inside fields).
  // The old split-on-"\n" approach would corrupt any row whose name/reference
  // field contained an embedded newline, silently skipping or merging rows.
  const allRows = parseCSV(csv).filter(r => r.some(f => f.trim().length > 0));
  if (allRows.length < 2) return [];

  validateHeaders(allRows[0]!, EXPECTED_STATEMENT_HEADERS, "Account Statement CSV");

  const rows: AccountStatementRow[] = [];
  for (let i = 1; i < allRows.length; i++) {
    const fields = allRows[i]!;
    if (fields.length !== allRows[0]!.length) {
      throw new Error(`Account Statement CSV row ${i + 1}: expected ${allRows[0]!.length} columns, got ${fields.length}`);
    }

    const numberAt = (column: number) => parseNumber("Account Statement", fields, column, i + 1, EXPECTED_STATEMENT_HEADERS[column]!);
    rows.push({
      row_index: i - 1,
      date: fields[0]!,
      // Free-text columns drop literal sandbox delimiter tokens before they
      // reach LY:{reference} document numbers, journal titles or plan digests;
      // marker-free text is unchanged.
      reference: stripSandboxMarkers(fields[1]!),
      ticker: stripSandboxMarkers(fields[2]!),
      isin: stripSandboxMarkers(fields[3]!),
      type: validateLightyearType(fields[4]!),
      quantity: numberAt(5),
      quantity_text: fields[5]!.trim().replace(/,/g, ""),
      ccy: fields[6]!,
      price_per_share: numberAt(7),
      gross_amount: numberAt(8),
      fx_rate: numberAt(9),
      fee: numberAt(10),
      net_amount: numberAt(11),
      tax_amount: numberAt(12),
    });
  }
  return keyed(rows);
}

/** Keep the statement clock. A malformed day must never look like an absent FIFO row. */
function normalizedGainsDate(raw: string, row: number): string {
  const date = raw.trim()
    .replace(/^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}:\d{2}:\d{2}))?$/, "$3/$2/$1 $4")
    .trim()
    .replace(/^(\d{1,2})\/(\d{1,2})\//, (_, d: string, m: string) => `${d.padStart(2, "0")}/${m.padStart(2, "0")}/`);
  const timestamp = /^\d{2}\/\d{2}\/\d{4}$/.test(date) ? `${date} 00:00:00` : date;
  if (lightyearTimestampSeconds(timestamp) === null) throw new Error(`Capital Gains CSV row ${row}: invalid date or time.`);
  return date;
}

export function parseCapitalGains(csv: string): CapitalGainsRow[] {
  // Full-file RFC-4180 CSV parse — same rationale as parseAccountStatement:
  // capital-gains rows embed security names, which can contain commas and
  // quoted newlines; split-on-"\n" silently drops or merges those rows.
  const allRows = parseCSV(csv).filter(r => r.some(f => f.trim().length > 0));
  if (allRows.length < 2) return [];

  const headerIndex = buildHeaderIndex(allRows[0]!, REQUIRED_GAINS_HEADERS, "Capital Gains CSV");
  const expectedColumns = allRows[0]!.length;

  const rows: CapitalGainsRow[] = [];
  for (let i = 1; i < allRows.length; i++) {
    const fields = allRows[i]!;
    if (fields.length !== expectedColumns) {
      throw new Error(`Capital Gains CSV row ${i + 1}: expected ${expectedColumns} columns, got ${fields.length}`);
    }

    // Cap `name` at a defensive length so a malformed CSV with multi-line
    // or unusually long names can't smuggle bulk text. Real security names
    // fit easily under 128 chars; truncation makes the Lightyear-CSV trust
    // decision robust to format drift.
    const rawName = stripSandboxMarkers(fields[headerIndex.Name]!);
    const name = rawName.length > 128 ? rawName.slice(0, 128) + "…" : rawName;
    const numberAt = (header: keyof typeof headerIndex) => parseNumber("Capital Gains", fields, headerIndex[header], i + 1, header, header !== "Fees (EUR)");
    const cost = numberAt("Cost Basis (EUR)");
    const proceeds = numberAt("Proceeds (EUR)");
    const profit = numberAt("Capital Gains (EUR)");
    const quantity = numberAt("Quantity");
    // The gains export is fee-exclusive. Allow one cent for independent
    // rounding of the three figures, before any statement FX adjustment.
    if (cost < 0 || proceeds < 0 || quantity <= 0 ||
        Math.abs(proceeds - cost - profit) > 0.01000001) {
      throw new Error(`Capital Gains CSV row ${i + 1}: check quantity, cost basis and proceeds minus cost basis against the reported gain.`);
    }
    rows.push({
      date: normalizedGainsDate(fields[headerIndex.Date]!, i + 1),
      ticker: stripSandboxMarkers(fields[headerIndex.Ticker]!),
      name,
      isin: stripSandboxMarkers(fields[headerIndex.ISIN]!),
      country: stripSandboxMarkers(fields[headerIndex.Country]!),
      fees_eur: numberAt("Fees (EUR)"),
      quantity,
      cost_basis_eur: cost,
      proceeds_eur: proceeds,
      capital_gains_eur: profit,
    });
  }
  return rows;
}
