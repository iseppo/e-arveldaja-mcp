import { isLhvIban } from "./lhv/lhv-tip.js";
import { todayInTallinn } from "./local-date.js";
import { effectiveLightyearBookingFrequency, getLightyearBookingFrequencyHistory } from "./accounting-rules.js";
import { factsOf, type StartFact } from "./lightyear/account-facts.js";
import { earlierPoolStore, earlierTrades } from "./lightyear/earlier-records.js";
import { coveredThrough, neededFrom } from "./lightyear/movement-list.js";
import { completeThroughOf } from "./lightyear/settlement.js";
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
  /** The last day whose movements these tools have read completely, or the confirmed start. */
  read_through?: string;
  /** The first day the next reading has to show: some days before `read_through`, because movements can appear late. Absent when nothing after `read_through` can be booked yet. */
  read_from?: string;
  /** With a monthly booking frequency: the first month after `read_through` that can already be booked. */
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
  message: "Fresh LHV bank statement rows can be fetched through the LHV MCP (when connected) for the LHV accounts your LHV MCP can read, through yesterday in Tallinn time, and imported after the usual preview and approval. An outgoing payment made today can be imported right away to match it to its invoice (statement_period.provisional_row_ids). With the LHV MCP connected, no CAMT file is needed; if its login has expired, reconnect it (a CAMT file only if that is not possible).",
  message_et: "Värsked LHV konto väljavõtte read saab tuua LHV MCP kaudu (kui see on ühendatud) nende LHV kontode kohta, mida sinu LHV MCP lugeda saab, kuni eilseni Tallinna aja järgi, ja importida pärast tavapärast eelvaadet ja kinnitust. Täna tehtud väljamakse saab kohe importida ja arvega siduda (statement_period.provisional_row_ids). Kui LHV MCP on ühendatud, pole CAMT-faili vaja; kui selle sisselogimine on aegunud, ühenda see uuesti (CAMT-fail ainult siis, kui see ei õnnestu).",
};
const WISE_TEXT = {
  message: "Recent Wise activity (last 90 days) can be read through the Wise MCP (when connected) for review, with verified fee-free EUR payments, and card payments in other currencies at the EUR amount debited, drafted as unconfirmed bank transactions on request. The full import with fees and transfers still uses the Wise CSV statement.",
  message_et: "Wise viimase 90 päeva tegevust saab lugeda Wise MCP kaudu (kui see on ühendatud) ülevaatuseks ning soovi korral teha kontrollitud tasudeta EUR maksetest ja muus valuutas kaardimaksetest (EUR-is maha läinud summas) kinnitamata pangatehingute mustandid. Täielik import tasude ja ülekannetega käib endiselt Wise CSV väljavõttega.",
};
const LIGHTYEAR_TEXT = {
  message: "Lightyear activity can be read through the Lightyear MCP (when connected). Trades are booked per trade or as one journal per closed month, as the company has chosen; income and money kept in USD too. Everything can be booked once it is older than a week, because Lightyear shows some movements only after a few days. No CSV is needed.",
  message_et: "Lightyeari tegevust saab lugeda Lightyear MCP kaudu (kui see on ühendatud). Tehingud kirjendatakse ettevõtte valiku järgi kas tehinghaaval või ühe kandena iga lõppenud kuu kohta; samuti tulud ja USD-s hoitav raha. Kirjendada saab kõike, mis on vanem kui nädal, sest osa liikumisi näitab Lightyear alles mõne päeva pärast. CSV-d pole vaja.",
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

/** The broker dimensions of the confirmed Lightyear accounts. It is optional evidence: the IBAN range and the names still apply without it. */
function lightyearBrokerDimensions(): Set<number> {
  return new Set(lightyearStarts().flatMap(start => start.broker_dimension_id ?? []));
}

function lightyearStarts(): StartFact[] {
  try { return factsOf("start"); } catch { return []; }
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
    return undefined; // optional evidence; the dates still apply
  }
}

/** `todayUtc`: Lightyear dates and the booking tools' closed-period rules are UTC. */
function lightyearAccounts(fileAccounts: readonly string[], todayUtc: string): LightyearSourceAccount[] {
  const starts = lightyearStarts(), found = [...fileAccounts, ...starts.map(start => start.lightyear_account), ...earlierTrades().flatMap(row => row.lightyear_account ?? [])];
  try { found.push(...(earlierPoolStore.readOnly() ?? []).map(row => row.pool_key.lightyear_account)); } catch { /* optional evidence */ }
  const complete = completeThroughOf(todayUtc), lastClosedMonth = addMonths(addDays(complete, 1).slice(0, 7), -1);
  return [...new Set(found.filter(account => LIGHTYEAR_ACCOUNT.test(account)))].sort().map(lightyear_account => {
    const start = starts.find(row => row.lightyear_account === lightyear_account);
    if (!start) return { lightyear_account };
    let read_through;
    try { read_through = coveredThrough(start, start.as_of); }
    catch { return { lightyear_account }; }
    const next = addDays(read_through, 1).slice(0, 7);
    return {
      lightyear_account, read_through,
      ...(read_through < complete ? { read_from: neededFrom(read_through) } : {}),
      ...(next <= lastClosedMonth && recordedFrequency(lightyear_account, next) === "monthly" ? { next_closed_month: next } : {}),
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
