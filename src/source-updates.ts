import { isLhvIban } from "./lhv/lhv-tip.js";
import { todayInTallinn } from "./local-date.js";
import { tradeHistory } from "./lightyear/trade-history.js";
import { defaultUsdPoolStore } from "./lightyear/usd-pool.js";
import { readStatementBalances } from "./statement-balance-store.js";
import type { ApiContext } from "./tools/crud/shared.js";
import { wiseIdentifiedDimensionIds } from "./wise/bank-account-identity.js";

// Connected-source offers for accounting_inbox: which of the company's sources
// (an LHV bank account, a Wise account, Lightyear activity) the host could
// refresh through that provider's own MCP. The server cannot see the host's
// tool list, so this only names the provider, the tools the host needs and
// the workflow route; the workflow prompt decides whether to offer. Fixed
// first-party text and validated identifiers only (no bank-supplied text),
// added at final presentation outside the workflow envelope, so it never enters
// a plan fingerprint, digest or execution handle. Every read is best-effort: a
// failed read omits that provider's entry and never fails the inbox.

export interface LhvSourceAccount {
  accounts_dimensions_id: number;
  iban: string;
  /** Closing date of the newest CAMT / LHV MCP statement this server imported for the account. */
  last_imported_statement_date?: string;
  /** Day after `last_imported_statement_date` through yesterday in Tallinn (never today). */
  suggested_fetch_window?: { from: string; to: string };
}

export interface LightyearSourceAccount {
  lightyear_account: string;
  /** Date of the newest Lightyear booking this server recorded for the account. */
  booked_through?: string;
  /** Whether that newest booking was a monthly journal or a per-trade entry. */
  last_booking_style?: "monthly" | "per_trade";
  /** The first full calendar month after `booked_through`, when that month has already ended. */
  next_closed_month?: string;
}

interface SourceUpdateBase {
  mcp_tools: string[];
  workflow: "import-camt" | "import-wise" | "lightyear-booking";
  workflow_source: "lhv_mcp" | "wise_mcp" | "lightyear_mcp";
  message: string;
  message_et: string;
}

export type SourceUpdate =
  | SourceUpdateBase & { provider: "lhv"; accounts: LhvSourceAccount[] }
  | SourceUpdateBase & { provider: "wise"; accounts: Array<{ accounts_dimensions_id: number }> }
  | SourceUpdateBase & { provider: "lightyear"; accounts: LightyearSourceAccount[] };

const LHV_TEXT = {
  message: "Fresh LHV bank statement rows can be fetched through the connected LHV MCP (through yesterday, Tallinn time) and imported after the usual preview and approval.",
  message_et: "Värsked LHV konto väljavõtte read saab tuua ühendatud LHV MCP kaudu (kuni eilseni Tallinna aja järgi) ja importida pärast tavapärast eelvaadet ja kinnitust.",
};
const WISE_TEXT = {
  message: "Recent Wise activity (last 90 days) can be read through the connected Wise MCP for review, and verified EUR payments drafted on request. The full import with fees and transfers still uses the Wise CSV statement.",
  message_et: "Wise viimase 90 päeva tegevust saab lugeda ühendatud Wise MCP kaudu ülevaatuseks ja soovi korral kontrollitud EUR maksetest mustandid teha. Täielik import tasude ja ülekannetega käib endiselt Wise CSV väljavõttega.",
};
const LIGHTYEAR_TEXT = {
  message: "Lightyear activity can be read through the connected Lightyear MCP. A closed calendar month is booked as one monthly journal; the current month can only be shown until it ends. Per-trade entries still use the CSV statement.",
  message_et: "Lightyeari tegevust saab lugeda ühendatud Lightyear MCP kaudu. Lõppenud kalendrikuu kirjendatakse ühe kuukandena; jooksvat kuud saab enne kuu lõppu ainult vaadata. Tehingupõhised kanded käivad endiselt CSV väljavõttega.",
};

const IBAN = /^EE\d{18}$/;
const LIGHTYEAR_ACCOUNT = /^[A-Z0-9]{3,32}$/;

function addDays(date: string, days: number): string {
  const d = new Date(date + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function addMonths(month: string, months: number): string {
  const d = new Date(month + "-01T00:00:00Z");
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 7);
}

function lhvAccounts(
  bankAccounts: Awaited<ReturnType<ApiContext["readonly"]["getBankAccounts"]>>,
  today: string,
): LhvSourceAccount[] {
  const byDimension = new Map<number, string>();
  for (const account of bankAccounts) {
    const id = account.accounts_dimensions_id;
    const iban = [account.iban_code, account.account_no].find(isLhvIban)?.replace(/\s+/g, "").toUpperCase();
    if (id !== undefined && iban !== undefined && IBAN.test(iban) && !byDimension.has(id)) byDimension.set(id, iban);
  }
  if (byDimension.size === 0) return [];
  let lastDates = new Map<number, string>();
  try {
    for (const record of readStatementBalances() ?? []) {
      if (record.source !== "camt" || !byDimension.has(record.dimensionId)) continue;
      const known = lastDates.get(record.dimensionId);
      if (known === undefined || record.date > known) lastDates.set(record.dimensionId, record.date);
    }
  } catch {
    lastDates = new Map(); // the statement history is optional evidence
  }
  const yesterday = addDays(today, -1);
  return [...byDimension].map(([accounts_dimensions_id, iban]) => {
    const last = lastDates.get(accounts_dimensions_id);
    const from = last === undefined ? undefined : addDays(last, 1);
    return {
      accounts_dimensions_id,
      iban,
      ...(last !== undefined ? { last_imported_statement_date: last } : {}),
      ...(from !== undefined && from <= yesterday ? { suggested_fetch_window: { from, to: yesterday } } : {}),
    };
  });
}

function lightyearAccounts(fileAccounts: readonly string[], today: string): LightyearSourceAccount[] {
  const accounts = new Set(fileAccounts.filter(account => LIGHTYEAR_ACCOUNT.test(account)));
  const latest = new Map<string, { date: string; style: "monthly" | "per_trade" }>();
  try {
    for (const row of tradeHistory.read() ?? []) {
      const account = row.lightyear_account;
      if (account === undefined || !LIGHTYEAR_ACCOUNT.test(account)) continue;
      accounts.add(account);
      if (row.kind === "Distribution") continue; // always booked separately
      const known = latest.get(account);
      if (known === undefined || row.date > known.date) {
        latest.set(account, { date: row.date, style: row.kind === "Mixed" || row.kind === "Monthly" ? "monthly" : "per_trade" });
      }
    }
  } catch {
    latest.clear(); // dates are optional; detection still uses the other evidence
  }
  try {
    for (const record of defaultUsdPoolStore.read() ?? []) {
      const account = record.pool_key?.lightyear_account;
      if (typeof account === "string" && LIGHTYEAR_ACCOUNT.test(account)) accounts.add(account);
    }
  } catch {
    // optional evidence
  }
  const lastClosedMonth = addMonths(today.slice(0, 7), -1);
  return [...accounts].sort().map(lightyear_account => {
    const booked = latest.get(lightyear_account);
    const next = booked === undefined ? undefined : addMonths(booked.date.slice(0, 7), 1);
    return {
      lightyear_account,
      ...(booked !== undefined ? { booked_through: booked.date, last_booking_style: booked.style } : {}),
      ...(next !== undefined && next <= lastClosedMonth ? { next_closed_month: next } : {}),
    };
  });
}

/**
 * The `source_updates` entries for the active company, or undefined when none.
 * `lightyear` is null when the Lightyear tools are not on this surface.
 */
export async function buildSourceUpdates(
  api: ApiContext,
  lightyear: { readonly fileAccounts: readonly string[] } | null,
  now: Date = new Date(),
): Promise<SourceUpdate[] | undefined> {
  const today = todayInTallinn(now);
  const updates: SourceUpdate[] = [];
  try {
    const [bankAccounts, accountDimensions] = await Promise.all([
      api.readonly.getBankAccounts(),
      api.readonly.getAccountDimensions(),
    ]);
    const lhv = lhvAccounts(bankAccounts, today);
    if (lhv.length > 0) {
      updates.push({
        provider: "lhv", mcp_tools: ["get_account_statement"], workflow: "import-camt", workflow_source: "lhv_mcp",
        accounts: lhv, ...LHV_TEXT,
      });
    }
    const wise = [...wiseIdentifiedDimensionIds(bankAccounts, accountDimensions)].sort((a, b) => a - b);
    if (wise.length > 0) {
      updates.push({
        provider: "wise", mcp_tools: ["wise_list_profiles", "wise_list_activities"], workflow: "import-wise", workflow_source: "wise_mcp",
        accounts: wise.map(accounts_dimensions_id => ({ accounts_dimensions_id })), ...WISE_TEXT,
      });
    }
  } catch {
    // A failed bank-account read omits the bank entries; it never fails the inbox.
  }
  if (lightyear !== null) {
    const accounts = lightyearAccounts(lightyear.fileAccounts, today);
    if (accounts.length > 0) {
      updates.push({
        provider: "lightyear", mcp_tools: ["listAccounts", "listActivity"], workflow: "lightyear-booking", workflow_source: "lightyear_mcp",
        accounts, ...LIGHTYEAR_TEXT,
      });
    }
  }
  return updates.length > 0 ? updates : undefined;
}
