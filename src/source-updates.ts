import { isLhvIban } from "./lhv/lhv-tip.js";
import { todayInTallinn } from "./local-date.js";
import { effectiveLightyearBookingFrequency, getLightyearBookingFrequencyHistory } from "./accounting-rules.js";
import { isMcpReference } from "./lightyear/cross-source.js";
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
  /**
   * From `last_imported_statement_date` itself (an earlier fetch may have ended mid-day; the overlap is
   * de-duplicated) through yesterday in Tallinn (never today). Absent once imported through yesterday.
   */
  suggested_fetch_window?: { from: string; to: string };
}

export interface LightyearSourceAccount {
  lightyear_account: string;
  /** Date of the newest Lightyear booking this server recorded for the account. */
  booked_through?: string;
  /** Whether that newest booking was a monthly journal or a per-trade entry. */
  last_booking_style?: "monthly" | "per_trade";
  /**
   * Monthly frequency for the next period (the recorded setting, else the last booking style): the first full
   * calendar month after `booked_through`, when that month has already ended (UTC).
   */
  next_closed_month?: string;
  /**
   * Per-trade frequency for the next period: the day after `booked_through`, or `booked_through` itself when that
   * per-trade booking came from the Account Statement CSV (the file may lack that day's later fills), so the window overlaps it; the duplicate
   * check handles the overlap. Absent when that day is today UTC or later (nothing closed to book yet).
   */
  next_from?: string;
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
  message: "Fresh LHV bank statement rows can be fetched through the LHV MCP (when connected) for the LHV accounts your LHV MCP can read, through yesterday in Tallinn time, and imported after the usual preview and approval. An outgoing payment made today can be imported right away to match it to its invoice (statement_period.provisional_row_ids). With the LHV MCP connected, no CAMT file is needed; if its login has expired, reconnect it (a CAMT file only if that is not possible).",
  message_et: "Värsked LHV konto väljavõtte read saab tuua LHV MCP kaudu (kui see on ühendatud) nende LHV kontode kohta, mida sinu LHV MCP lugeda saab, kuni eilseni Tallinna aja järgi, ja importida pärast tavapärast eelvaadet ja kinnitust. Täna tehtud väljamakse saab kohe importida ja arvega siduda (statement_period.provisional_row_ids). Kui LHV MCP on ühendatud, pole CAMT-faili vaja; kui selle sisselogimine on aegunud, ühenda see uuesti (CAMT-fail ainult siis, kui see ei õnnestu).",
};
const WISE_TEXT = {
  message: "Recent Wise activity (last 90 days) can be read through the Wise MCP (when connected) for review, with verified fee-free EUR payments, and card payments in other currencies at the EUR amount debited, drafted as unconfirmed bank transactions on request. The full import with fees and transfers still uses the Wise CSV statement.",
  message_et: "Wise viimase 90 päeva tegevust saab lugeda Wise MCP kaudu (kui see on ühendatud) ülevaatuseks ning soovi korral teha kontrollitud tasudeta EUR maksetest ja muus valuutas kaardimaksetest (EUR-is maha läinud summas) kinnitamata pangatehingute mustandid. Täielik import tasude ja ülekannetega käib endiselt Wise CSV väljavõttega.",
};
const LIGHTYEAR_TEXT = {
  message: "Lightyear activity can be read through the Lightyear MCP (when connected). Trades are booked per trade (through yesterday) or as one journal per closed month, as the company has chosen; income and money kept in USD too. Dollar movements of the last week can be held until they have settled. No CSV is needed.",
  message_et: "Lightyeari tegevust saab lugeda Lightyear MCP kaudu (kui see on ühendatud). Tehingud kirjendatakse ettevõtte valiku järgi kas tehinghaaval (kuni eilseni) või ühe kandena iga lõppenud kuu kohta; samuti tulud ja USD-s hoitav raha. Viimase nädala dollariliikumised võivad oodata, kuni need on arveldatud. CSV-d pole vaja.",
};

const IBAN = /^EE\d{18}$/;
// Lightyear's client-money accounts carry LHV's bank code (EE..7777…) but the LHV MCP cannot read them.
const LIGHTYEAR_IBAN = /^EE\d{2}7777/;
const LIGHTYEAR_NAME = /lightyear/i;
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

/** Broker dimensions the Lightyear USD pool is keyed to (best-effort evidence). */
function lightyearBrokerDimensions(): Set<number> {
  const ids = new Set<number>();
  try {
    for (const record of defaultUsdPoolStore.read() ?? []) {
      const id = record.pool_key?.broker_dimension_id;
      if (typeof id === "number") ids.add(id);
    }
  } catch {
    // optional evidence; the IBAN range and names still apply
  }
  return ids;
}

function lhvAccounts(
  bankAccounts: Awaited<ReturnType<ApiContext["readonly"]["getBankAccounts"]>>,
  dimensions: Awaited<ReturnType<ApiContext["readonly"]["getAccountDimensions"]>>,
  today: string,
): LhvSourceAccount[] {
  const brokers = lightyearBrokerDimensions();
  const byDimension = new Map<number, string>();
  for (const account of bankAccounts) {
    const id = account.accounts_dimensions_id;
    const iban = [account.iban_code, account.account_no].find(isLhvIban)?.replace(/\s+/g, "").toUpperCase();
    if (id === undefined || iban === undefined || !IBAN.test(iban) || byDimension.has(id)) continue;
    const dimension = dimensions.find(d => d.id === id);
    if (LIGHTYEAR_IBAN.test(iban) || brokers.has(id) || [account.account_name_est, account.account_name_eng, account.bank_name,
      dimension?.title_est, dimension?.title_eng].some(name => LIGHTYEAR_NAME.test(name ?? ""))) continue;
    byDimension.set(id, iban);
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
    return {
      accounts_dimensions_id,
      iban,
      ...(last !== undefined ? { last_imported_statement_date: last } : {}),
      ...(last !== undefined && last < yesterday ? { suggested_fetch_window: { from: last, to: yesterday } } : {}),
    };
  });
}

/** The recorded booking frequency of `account` for `month`, when one is readable. */
function recordedFrequency(account: string, month: string): "monthly" | "per_trade" | undefined {
  try {
    return effectiveLightyearBookingFrequency(getLightyearBookingFrequencyHistory(account), month)?.frequency;
  } catch {
    return undefined; // optional evidence; the last booking style still applies
  }
}

/** `todayUtc`: Lightyear dates and the booking tools' closed-period rules are UTC. */
function lightyearAccounts(fileAccounts: readonly string[], todayUtc: string): LightyearSourceAccount[] {
  const accounts = new Set(fileAccounts.filter(account => LIGHTYEAR_ACCOUNT.test(account)));
  const latest = new Map<string, { date: string; style: "monthly" | "per_trade"; csv: boolean }>();
  try {
    tradeHistory.reset(); // another process may have booked since the last read
    for (const row of tradeHistory.read() ?? []) {
      const account = row.lightyear_account;
      if (account === undefined || !LIGHTYEAR_ACCOUNT.test(account)) continue;
      accounts.add(account);
      // Income is always booked separately; an unresolved attempt (no journal) books nothing.
      if (row.kind === "Distribution" || row.journal_id === null) continue;
      const known = latest.get(account);
      const style = row.kind === "Mixed" || row.kind === "Monthly" ? "monthly" : "per_trade";
      const csv = row.kind === "Mixed" ? row.mixed_summary?.source !== "lightyear_mcp" : row.kind === "Monthly" || !isMcpReference(row.reference);
      if (known === undefined || row.date > known.date) latest.set(account, { date: row.date, style, csv });
      // Same day: a CSV booking there keeps the overlap (the file may lack that day's later fills).
      else if (row.date === known.date && csv && !known.csv) latest.set(account, { ...known, csv: true });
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
  const lastClosedMonth = addMonths(todayUtc.slice(0, 7), -1);
  const yesterdayUtc = addDays(todayUtc, -1);
  return [...accounts].sort().map(lightyear_account => {
    const booked = latest.get(lightyear_account);
    if (booked === undefined) return { lightyear_account };
    const nextDay = addDays(booked.date, 1);
    // A recorded change applies from a full month; a partly booked month is finished with its old style.
    const recorded = nextDay.endsWith("-01") ? recordedFrequency(lightyear_account, nextDay.slice(0, 7)) : undefined;
    const style = recorded ?? booked.style;
    const next = nextDay.endsWith("-01") ? nextDay.slice(0, 7) : addMonths(booked.date.slice(0, 7), 1);
    const from = booked.style === "per_trade" && booked.csv ? booked.date : nextDay;
    return {
      lightyear_account,
      booked_through: booked.date,
      last_booking_style: booked.style,
      ...(style === "monthly" && next <= lastClosedMonth ? { next_closed_month: next } : {}),
      ...(style === "per_trade" && from <= yesterdayUtc ? { next_from: from } : {}),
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
  const todayUtc = now.toISOString().slice(0, 10);
  const updates: SourceUpdate[] = [];
  try {
    const [bankAccounts, accountDimensions] = await Promise.all([
      api.readonly.getBankAccounts(),
      api.readonly.getAccountDimensions(),
    ]);
    const lhv = lhvAccounts(bankAccounts, accountDimensions, today);
    if (lhv.length > 0) {
      updates.push({
        provider: "lhv", mcp_tools: ["get_account_statement"], workflow: "import-camt", workflow_source: "lhv_mcp",
        accounts: lhv, ...LHV_TEXT,
      });
    }
    const wise = [...wiseIdentifiedDimensionIds(bankAccounts, accountDimensions)].sort((a, b) => a - b);
    if (wise.length > 0) {
      updates.push({
        provider: "wise", mcp_tools: ["wise_list_profiles", "wise_list_multi_currency_accounts", "wise_list_activities"], workflow: "import-wise", workflow_source: "wise_mcp",
        accounts: wise.map(accounts_dimensions_id => ({ accounts_dimensions_id })), ...WISE_TEXT,
      });
    }
  } catch {
    // A failed bank-account read omits the bank entries; it never fails the inbox.
  }
  if (lightyear !== null) {
    const accounts = lightyearAccounts(lightyear.fileAccounts, todayUtc);
    if (accounts.length > 0) {
      updates.push({
        provider: "lightyear", mcp_tools: ["listAccounts", "listActivity"], workflow: "lightyear-booking", workflow_source: "lightyear_mcp",
        accounts, ...LIGHTYEAR_TEXT,
      });
    }
  }
  return updates.length > 0 ? updates : undefined;
}
