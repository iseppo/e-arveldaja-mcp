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
  message: "Connect LHV’s official MCP server separately to this assistant and grant statements:read. " +
    "Read statements only for accounts you authorised, through yesterday in Tallinn. Import after preview and approval. " +
    "For an outgoing EUR payment LHV booked today, request today alone (statement_period.provisional_row_ids). Review the preview and approve the import before matching it to the invoice. " +
    "If access expires, reconnect. Use a CAMT file only if you cannot reconnect. See https://lhv.ai/#setup",
  message_et: "Lisa samale abilisele eraldi LHV ametlik MCP-server ja luba väljavõtteid lugeda (statements:read). " +
    "Küsi ainult nende kontode väljavõtteid, millele andsid lugemisõiguse. Impordi andmed kuni eilseni Tallinna aja järgi pärast eelvaadet ja kinnitust. " +
    "Kui LHV on tänase väljamineva euromakse juba kontolt maha kandnud, küsi eraldi ainult tänast väljavõtet (statement_period.provisional_row_ids). Vaata eelvaade üle ja kinnita import, seejärel seo makse arvega. " +
    "Kui ligipääs aegub, ühenda LHV uuesti. CAMT-faili vajad vaid siis, kui see ei õnnestu. Juhend on aadressil https://lhv.ai/et-EE/#setup",
};
const WISE_TEXT = {
  message: "Connect Wise’s official MCP server separately to this assistant. Allow it to read current balances and the last 90 days of activity. " +
    "On request, it can prepare unconfirmed drafts for verified fee-free EUR payments and card payments in other currencies at the EUR amount debited. " +
    "For a full import with fees and transfers, use the Wise Transactions CSV. See https://docs.wise.com/mcp/wise-mcp#connect-to-wise-mcp",
  message_et: "Lisa samale abilisele eraldi Wise’i ametlik MCP-server. Luba lugeda kontode praegusi saldosid ja viimase 90 päeva tehinguid. " +
    "Soovi korral teeb abiline kontrollitud tasudeta EUR maksetest ja muus valuutas kaardimaksetest (EUR-is maha läinud summas) kinnitamata mustandid. " +
    "Täielikuks impordiks koos tasude ja ülekannetega kasuta Wise’i Transactions-vaate CSV-faili. Juhend on aadressil https://docs.wise.com/mcp/wise-mcp#connect-to-wise-mcp",
};
const LIGHTYEAR_TEXT = {
  message: "Connect Lightyear’s official MCP server separately to this assistant and allow it to read your company account. " +
    "With a complete history, you can review trades, income and USD holdings without a statement file. " +
    "Allow seven days for settlement before booking. Book trades individually or in one journal per closed month, as your company has chosen. " +
    "See https://lightyear.com/docs/mcp/connect",
  message_et: "Lisa samale abilisele eraldi Lightyeari ametlik MCP-server ja luba lugeda ettevõtte konto andmeid. " +
    "Kui tehingute ajalugu on täielik, saad tehingud, tulud ja dollarijäägi üle vaadata ilma väljavõttefailita. " +
    "Oota enne kirjendamist seitse päeva, sest osa tehinguid jõuab kontole hiljem. Kirjenda tehingud ettevõtte valiku järgi ükshaaval või ühe kandena iga lõppenud kuu kohta. " +
    "Juhend on aadressil https://lightyear.com/docs/mcp/connect",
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
