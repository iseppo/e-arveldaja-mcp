import { verifiedPostingEurAmount } from "../account-postings.js";
import { addUtcDays } from "../date-utils.js";
import { accountFacts, type AccountFact, type AccountScope } from "../lightyear/account-facts.js";
import { investmentAccounts } from "../lightyear/closed-accounts.js";
import type { ReportingMethod } from "../lightyear/cost-basis.js";
import { isCashFundTitle } from "../lightyear/csv.js";
import { feeOfPurchase, followsAtOnce } from "../lightyear/exchange-fees.js";
import { canonicalPoolPostings } from "../lightyear/journal-evidence.js";
import { MONTH_NUMBER } from "../lightyear/movement-key.js";
import { baseNumber } from "../lightyear/numbers.js";
import type { Account, Journal } from "../types/api.js";

/** Whether the annual report allows the way shares and their purchase fees are booked. Reads only. See docs/share-purchase-fees.md. */
export const ANNUAL_REPORT_TYPES = ["micro", "small", "medium", "large"] as const;
export type AnnualReportType = typeof ANNUAL_REPORT_TYPES[number];

const LINKS = "https://www.fin.ee/sites/default/files/documents/";
const BOARD_ANSWER = LINKS + "2026-07/Toimkonnale%20esitatud%20k%C3%BCsimused%20ja%20vastused%2020260625_0.pdf";
const POINTS = "RTJ 1 p 7; RTJ 3 p 9, 11, 12, 14, 33";
/** The guidelines by the day on which the financial year begins, newest first. The points above mean the same in both. */
const EDITIONS = [
  { since: "2027-01-01", applies_to: "2027-01-01–", links: [LINKS + "2026-09/RTJ%201%20%C3%9CLDP%C3%95HIM%C3%95TTED_0.pdf", LINKS + "2026-09/RTJ%203%20FINANTSINSTRUMENDID.pdf"] },
  { since: "2024-01-01", applies_to: "2024-01-01–2026-12-31", links: [
    LINKS + "2020-10/RTJ%201%20RAAMATUPIDAMISE%20AASTAARUANDE%20KOOSTAMISE%20%C3%9CLDP%C3%95HIM%C3%95TTED.pdf",
    LINKS + "2025-02/20250211%20Lisa%203%20-%20RTJ%203%20-%20Finantsinstrumendid_0.pdf"] },
];

const AT_COST: ReportingMethod = "efs_micro_abridged_cost", AT_FAIR: ReportingMethod = "efs_fair_value";
const METHOD_ET: Record<ReportingMethod, string> = { efs_micro_abridged_cost: "soetusmaksumus", efs_fair_value: "õiglane väärtus" };
const day = (date: string) => date.split("-").reverse().join(".");
const euros = (cents: number) => `${(cents / 100).toFixed(2).replace(".", ",")} eurot`;
const LISTED = 20;

/** The saved facts, or null when they cannot be read. Nothing is saved without bundle storage. */
export function savedShareMethods(): AccountFact[] | null {
  try { return accountFacts.readOnly() ?? []; } catch { return null; }
}

/** The saved choices of each Lightyear account, cut to the period. */
function methodsIn(facts: readonly AccountFact[], from: string, to: string) {
  const choices = new Map<string, { scope: AccountScope; periods: { method: ReportingMethod; from: string }[] }>();
  const scope = (fact: AccountFact) => [fact.lightyear_account, fact.broker_account, fact.broker_dimension_id].join("|");
  for (const fact of facts) if (fact.kind === "start" && fact.historical_review)
    choices.set(scope(fact), { scope: fact, periods: [{ method: fact.historical_review.reporting_method, from: addUtcDays(fact.as_of, 1) }] });
  for (const fact of facts) if (fact.kind === "fee_method") {
    const earlier = fact.periods[0]!.changed_from;
    choices.set(scope(fact), { scope: fact, periods: [...(earlier ? [{ method: earlier, from: "0000-01-01" }] : []), ...fact.periods] });
  }
  return [...choices.values()].flatMap(({ scope, periods }) => periods.flatMap((period, i) => {
    const next = periods[i + 1]?.from, last = next ? addUtcDays(next, -1) : to;
    return period.from > to || last < from ? [] : [{ scope, lightyear_account: scope.lightyear_account, reporting_method: period.method, from: period.from > from ? period.from : from, to: last < to ? last : to }];
  }));
}

interface PurchaseEntry { id: number | null; at_cost: boolean; accounts: number[]; at_fair: boolean; kind: "order" | "exchange" | "both"; /** Expensed. Undefined: the entry does not show it. */ fee?: number;
  /** Every account of the entry with its dimension. */ moved: string[]; /** Expenses of a month at cost, which are no fee of a purchase. */ unexplained?: number }
/** An entry of the Lightyear tools that books a purchase, and the fee that it left in expenses. */
function purchaseEntry(journal: Journal, chart: ReadonlyMap<number, Account>, investments: ReadonlySet<number>): PurchaseEntry | undefined {
  const number = baseNumber(journal.document_number ?? ""), title = journal.title ?? "", monthly = MONTH_NUMBER.test(number), single = title.startsWith("Lightyear Buy: ");
  if (!monthly && !/^(?:LY:)?OR-/i.test(number)) return undefined;
  const at_cost = title.includes(AT_COST), at_fair = title.includes(AT_FAIR), foreign = / FX \d/.test(title);
  const kind = !monthly && single && !foreign ? "order" : at_cost ? "exchange" : "both";
  const isShare = (id: number) => investments.has(id), isAsset = (id: number) => chart.get(id)?.account_type_est === "Varad";
  let postings: ReturnType<typeof canonicalPoolPostings>;
  try { postings = canonicalPoolPostings(journal.postings ?? [], journal); }
  catch { return single ? { id: journal.id ?? null, at_cost, at_fair, accounts: [], kind, moved: [] } : undefined; }
  const debits = postings.filter(p => p.type === "D"), assets = debits.filter(p => isAsset(p.accounts_id));
  // A purchase names its own share account, also one that the chart calls something else.
  const shares = single && assets.length === 1 ? assets : debits.filter(p => isShare(p.accounts_id));
  const sells = postings.some(p => p.type === "C" && isShare(p.accounts_id));
  if (!shares.length || (!monthly && !single && sells)) return undefined;
  const expenses = debits.filter(p => !isAsset(p.accounts_id)), sum = (rows: typeof debits) => rows.reduce((total, p) => total + p.amount_cents, 0);
  const entry = { id: journal.id ?? null, at_cost, at_fair, accounts: [...new Set(shares.map(p => p.accounts_id))], kind,
    moved: postings.map(p => `${p.accounts_id}/${p.accounts_dimensions_id ?? ""}`) } satisfies PurchaseEntry;
  if (!expenses.length) return { ...entry, fee: 0 };
  const pool = /\((\d+\.\d{2}) [A-Z]{3} USD-st, ECB (\d+(?:\.\d+)?)\)/.exec(title);
  if (pool) {
    // The share and its fee make up the ECB value. What is left is an exchange difference.
    const fee = Math.round(Number(pool[1]) * 100 / Number(pool[2])) - sum(shares), posted = expenses.find(p => Math.abs(p.amount_cents - fee) <= 1);
    return fee <= 0 ? { ...entry, fee: 0 } : posted ? { ...entry, fee: posted.amount_cents } : fee === 1 ? { ...entry, fee: 0 } : entry;
  }
  if (!monthly) return { ...entry, fee: sum(expenses) };
  const isExchange = (id: number) => id === 8500 || /valuuta|currency|exchange/i.test(`${chart.get(id)?.name_est} ${chart.get(id)?.name_eng}`);
  const fees = expenses.filter(p => !isExchange(p.accounts_id));
  if (!fees.length) return { ...entry, fee: 0 };
  // At cost a monthly entry has the fees of its purchases in their price. What is left is the fee of an exchange or a sale, or a loss.
  if (at_cost) return { ...entry, fee: 0, unexplained: sum(fees) };
  // Only a month of purchases alone shows their fees: a sale or an exchange debits the broker account too.
  if (assets.length > shares.length || new Set(fees.map(p => p.accounts_id)).size > 1) return entry;
  return { ...entry, fee: sum(fees) };
}

const keyTime = (number: string, rest: RegExp) => {
  const [, y, mo, d, h, mi, s, tail] = /^(?:LY:)?(?:CN|OR)-(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)-(.+)$/.exec(number) ?? [];
  return tail && rest.test(tail) ? Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)) / 1000 : undefined;
};
const usdCents = (title: string, pattern: RegExp) => { const amount = pattern.exec(title)?.[1]; return amount === undefined ? 0 : Math.round(Number(amount) * 100); };

/**
 * What exchanges into dollars left in expenses, and how much of it arose from one purchase, as src/lightyear/exchange-fees.ts ties them.
 * Only numbers made from the time of both movements can show that. An exchange without a fee has no entry, so what is found here is a
 * question and proves nothing. `nearby` also has the drafts.
 */
function dollarExchanges(journals: readonly Journal[], nearby: readonly Journal[], chart: ReadonlyMap<number, Account>, shares: ReadonlySet<number>) {
  const numbered = nearby.map(journal => ({ journal, number: baseNumber(journal.document_number ?? ""), title: journal.title ?? "" })), registered = new Set(journals);
  // Both take money from the same account and dimension at the broker.
  const credits = ({ postings }: Journal) => (postings ?? []).filter(p => !p.is_deleted && p.type === "C" && chart.get(p.accounts_id)?.account_type_est === "Varad").map(p => `${p.accounts_id}/${p.accounts_dimensions_id ?? ""}`);
  const isBeside = (one: Journal, other: Journal) => { const keys = credits(one); return credits(other).some(key => keys.includes(key)); };
  const exchanges = numbered.filter(({ number, title }) => /^(?:LY:)?CN-/i.test(number) && /^Lightyear Conversion: .*\(USD-sse\)/.test(title))
    .map(row => ({ ...row, ts: keyTime(row.number, /^CONVERSION-EUR-USD$/) }));
  const buys = numbered.map(row => ({ ...row, ts: keyTime(row.number, /^BUY-USD-/), usd: usdCents(row.title, /\((\d+\.\d{2}) USD USD-st, ECB /) }));
  // Purchases whose entry does not show the time: made by hand, for a month or by an earlier version.
  const untimed = buys.filter(({ journal, number, ts }) => registered.has(journal) && ts === undefined && keyTime(number, /./) === undefined &&
    journal.postings?.some(p => !p.is_deleted && p.type === "D" && shares.has(p.accounts_id)));
  const ids: number[] = [];
  let count = 0, cents = 0, tied = 0, hidden = 0, unknown = 0;
  for (const { journal, title, ts } of exchanges) {
    if (!registered.has(journal)) continue;
    let fee = 0, spent = 0;
    try { for (const p of canonicalPoolPostings(journal.postings ?? [], journal)) if (p.type === "D") { fee += p.amount_cents; if (chart.get(p.accounts_id)?.account_type_est !== "Varad") spent += p.amount_cents; } }
    catch { count++; unknown++; continue; }
    if (!spent) continue;
    const near = ts === undefined ? [] : buys.filter(buy => buy.ts !== undefined && followsAtOnce(buy.ts - ts) && isBeside(journal, buy.journal)), [buy] = near, day = journal.effective_date;
    const rivals = buy ? exchanges.filter(other => other.ts !== undefined && followsAtOnce(buy.ts! - other.ts) && isBeside(buy.journal, other.journal)).length : 0;
    const converted = usdCents(title, /→ (\d+\.\d{2}) USD/), isOne = near.length === 1 && rivals === 1 && buy!.journal.effective_date === day;
    const missing = isOne && converted && buy!.usd ? Math.max(0, feeOfPurchase(fee, converted, buy!.usd) - (fee - spent)) : 0;
    if (ts === undefined || (isOne && !(converted && buy!.usd)) || (!near.length && untimed.some(row => row.journal.effective_date === day ||
      (MONTH_NUMBER.test(row.number) && row.journal.effective_date.slice(0, 7) === day.slice(0, 7))))) hidden++;
    if (missing) { tied += missing; ids.push(journal.id ?? 0); }
    count++;
    cents += spent - missing;
  }
  return { ids: ids.filter(id => id > 0), tied: { count: ids.length, cents: tied }, view: count ? { count, fees_eur: cents / 100, of_one_purchase: { count: ids.length, fees_eur: tied / 100 },
    entries_that_cannot_show_it: hidden, entries_with_unknown_fee: unknown,
    note_et: [`Dollarite ostmise vahetustasusid, mida kanded ühe ostuga ei seo, on kuludes ${euros(cents)}${unknown ? ` (${unknown} kande tasu ei ole teada)` : ""}. Kulu on õige, kui vahetust ei tehtud ühe aktsiaostu jaoks.`,
      ...(hidden ? [`${hidden} kannet ei näita, kas vahetus tehti ühe ostu jaoks. Seda näeb Lightyeari väljavõttelt: siis järgneb ost samal või järgmisel sekundil.`] : [])].join(" ") } : undefined };
}

/** Entries not made by these tools that do not fit shares at cost. They prove nothing, so the owner is asked. */
function handEntries(journals: readonly Journal[], chart: ReadonlyMap<number, Account>, shares: ReadonlySet<number>, ours: ReadonlySet<number>) {
  const revalued: number[] = [], expensed: number[] = [], isType = (type: string) => (p: { accounts_id: number }) => chart.get(p.accounts_id)?.account_type_est === type;
  for (const journal of journals) {
    if (/^LY[:-]/i.test(baseNumber(journal.document_number ?? "")) || purchaseEntry(journal, chart, shares)) continue;
    const postings = (journal.postings ?? []).filter(p => !p.is_deleted), debits = postings.filter(p => p.type === "D");
    if (!debits.some(p => ours.has(p.accounts_id))) continue;
    if (postings.some(p => p.type === "C" && isType("Tulud")(p))) revalued.push(journal.id ?? 0);
    if (debits.some(isType("Kulud"))) expensed.push(journal.id ?? 0);
  }
  return { revalued, expensed };
}

/** The accounts that hold or moved shares in the period. Subsidiaries, associates and real estate follow other rules. */
function shareAccounts(accounts: readonly Account[], journals: readonly Journal[], from: string, facts: readonly AccountFact[]) {
  // The money at the broker is no share, whatever its account is called.
  const cash = new Set(facts.map(fact => "broker_account" in fact ? fact.broker_account : undefined)), named = new Set([...investmentAccounts(accounts)].filter(id => id === 1550 || id === 1551 || !cash.has(id))), ids = new Set(accounts.filter(a => a.account_type_est === "Varad" &&
    (named.has(a.id) || !cash.has(a.id) && /aktsia|\bshares\b/i.test(`${a.name_est} ${a.name_eng}`)) && !/tütar|sidus|kinnisvara|subsidiar|associate|property/i.test(`${a.name_est} ${a.name_eng}`)).map(a => a.id));
  const active = new Set<number>(), balances = new Map<number, number>();
  for (const journal of journals) for (const posting of journal.postings ?? []) {
    if (posting.is_deleted || !ids.has(posting.accounts_id)) continue;
    if (journal.effective_date >= from) active.add(posting.accounts_id);
    try { balances.set(posting.accounts_id, (balances.get(posting.accounts_id) ?? 0) + (posting.type === "D" ? 1 : -1) * Math.round(verifiedPostingEurAmount(posting, journal) * 100)); }
    catch { active.add(posting.accounts_id); }
  }
  return { ids, present: [...ids].filter(id => active.has(id) || balances.get(id)).sort((a, b) => a - b) };
}

/** Undefined when the company has no shares in the period. */
export function shareMethodCheck({ reportType, standard, period: { from, to }, accounts, journals: all, facts }: {
  /** "standard": a fuller report than the micro one, whose size is not known. */
  reportType: AnnualReportType | "standard" | undefined; /** RTJ 1 and RTJ 3 belong to the Estonian one. */ standard?: "EFS" | "other" | undefined; period: { from: string; to: string }; accounts: readonly Account[]; journals: readonly Journal[]; facts: readonly AccountFact[] | null;
}) {
  const undeleted = all.filter(j => !j.is_deleted && j.effective_date <= to && !isCashFundTitle(j.title)), journals = undeleted.filter(j => j.registered), chart = new Map(accounts.map(a => [a.id, a]));
  const { ids, present } = shareAccounts(accounts, journals, from, facts ?? []);
  const ever = journals.flatMap(journal => { const entry = purchaseEntry(journal, chart, ids); return entry ? [{ ...entry, date: journal.effective_date }] : []; });
  const entries = ever.filter(entry => entry.date >= from);
  if (!present.length && !entries.length) return undefined;

  const saved = methodsIn(facts ?? [], from, to), isMicro = reportType === "micro";
  const expensed = entries.filter(entry => entry.fee !== 0), cost = entries.filter(entry => entry.at_cost);
  const fair = entries.filter(entry => entry.at_fair), wrong = reportType && !isMicro ? cost : entries.filter(entry => entry.at_fair || entry.fee !== 0);
  const cents = (kind: PurchaseEntry["kind"]) => expensed.reduce((total, entry) => total + (entry.kind === kind ? entry.fee ?? 0 : 0), 0);
  const fees = { order: cents("order"), exchange: cents("exchange"), both: cents("both") }, unknown = expensed.filter(entry => entry.fee === undefined).length;
  const edition = standard === "other" ? undefined : EDITIONS.find(({ since }) => from >= since);
  // Only at cost can such a fee belong to the price of the shares.
  const dollars = isMicro && edition ? dollarExchanges(journals.filter(j => j.effective_date >= from), undeleted.filter(j => j.effective_date >= from), chart, ids) : undefined;
  const named = wrong.flatMap(entry => entry.id ?? []), listed = [...named, ...(dollars?.ids ?? [])];
  const list = (ids: readonly number[]) => `${ids.slice(0, LISTED).join(", ")}${ids.length > LISTED ? ` ja veel ${ids.length - LISTED}` : ""}`;

  // Accounts whose shares these tools book in this period, or for which a choice of this period is saved.
  const ours = new Set([...entries, ...(saved.length ? ever : [])].flatMap(entry => entry.accounts));
  if (saved.length) for (const fact of facts ?? []) if (fact.kind === "start" && fact.historical_review) ours.add(fact.historical_review.investment_account);
  // A choice says something about this period only when its own investment account had shares.
  const reviewed = (scope: AccountScope) => (facts ?? []).flatMap(fact => fact.kind === "start" && fact.historical_review && fact.lightyear_account === scope.lightyear_account &&
    fact.broker_account === scope.broker_account && fact.broker_dimension_id === scope.broker_dimension_id ? [fact.historical_review.investment_account] : []);
  const isAt = (scope: AccountScope) => (key: string) => scope.broker_dimension_id === null ? key.startsWith(`${scope.broker_account}/`) : key === `${scope.broker_account}/${scope.broker_dimension_id}`;
  const keysOf = (journal: Journal) => (journal.postings ?? []).filter(p => !p.is_deleted).map(p => `${p.accounts_id}/${p.accounts_dimensions_id ?? ""}`);
  // Without a movement in the period, what is on the account can be the shares of another holder. A revaluation is no holding of its own.
  const isMixed = (scope: AccountScope, id: number) => {
    const moved = journals.filter(journal => keysOf(journal).some(key => key.startsWith(`${id}/`))), isOwn = (journal: Journal) => keysOf(journal).some(isAt(scope));
    return !moved.some(journal => journal.effective_date >= from && isOwn(journal)) && moved.some(journal => !isOwn(journal) &&
      journal.postings!.some(p => !p.is_deleted && p.accounts_id !== id && !["Tulud", "Kulud"].includes(chart.get(p.accounts_id)?.account_type_est ?? "")));
  };
  const unsure = new Set<AccountScope>();
  const live = saved.filter(({ scope }) => [...new Set([...reviewed(scope), ...ever.filter(entry => entry.moved.some(isAt(scope))).flatMap(entry => entry.accounts)])].filter(id => present.includes(id))
    .filter(id => { const mixed = isMixed(scope, id); if (mixed) { ours.delete(id); unsure.add(scope); } return !mixed; }).length);
  const others = present.filter(id => !ours.has(id));
  const inMonths = entries.filter(entry => entry.unexplained), unexplained = inMonths.reduce((sum, entry) => sum + entry.unexplained!, 0);
  // Entries that show neither a method nor a fee decide nothing.
  const isOpen = !saved.length && entries.length > 0 && !entries.some(entry => entry.at_cost || entry.at_fair || entry.fee !== 0) && facts !== null;

  const chosen = (row: typeof saved[number]) => `Lightyeari kontol ${row.lightyear_account} on ${day(row.from)}–${day(row.to)} valitud ${METHOD_ET[row.reporting_method]}.`;
  const conflicts: string[] = [], questions: string[] = [];
  if (standard === "other") questions.push("Aktsiate arvestus. Ettevõte ei koosta aruannet Eesti finantsaruandluse standardi järgi, seega RTJ 1 ja RTJ 3 põhjal järeldust ei tehta. Kontrolli koos raamatupidajaga, mida kasutatav standard aktsiate ja ostutasude kohta nõuab.");
  else if (!edition) questions.push("Aktsiate arvestus. Majandusaasta algas enne 01.01.2024, seega järeldust ei tehta. Kontrolli, millised RTJ 1 ja RTJ 3 reeglid sel aastal kehtisid.");
  else if (!reportType) questions.push("Aktsiate arvestus. Millise aastaaruande ettevõte esitab: mikroettevõtja lühendatud, väikeettevõtja lühendatud või täismahus aruande? " +
    "Sellest sõltub, kas aktsiad on soetusmaksumuses või õiglases väärtuses ja kuhu läheb ostutasu. Väiksus üksi seda ei otsusta." +
    (saved.length ? ` Praegu on valitud ${[...new Set(saved.map(row => METHOD_ET[row.reporting_method]))].join(" ja ")}.` : ""));
  else {
    const against = live.filter(row => (row.reporting_method === AT_COST) !== isMicro);
    if (against.length || wrong.length) conflicts.push([
      "Aktsiate arvestus ei sobi valitud aruandega.",
      isMicro ? "Mikroettevõtja lühendatud aruandes on aktsiad soetusmaksumuses ja ostutasu aktsia hinnas. Õiglast väärtust kasutada ei tohi, ka mitte noteeritud aktsiatel (RTJ 1 p 7)."
        : "Väikeettevõtja lühendatud ja täismahus aruandes on noteeritud aktsiad õiglases väärtuses, ostutasu on kulu ja aasta lõpus viiakse väärtus turuhinnale (RTJ 3 p 11, 14, 33).",
      ...(new Set(live.map(row => row.reporting_method)).size > 1 ? ["Aasta jooksul on kasutatud kaht meetodit."] : []),
      ...against.map(chosen),
      ...(isMicro && fair.length ? [`Õiglases väärtuses on ${fair.length} ${fair.length > 1 ? "ostukannet" : "ostukanne"}.`] : []),
      ...(!wrong.length || (isMicro && !expensed.length) ? [] : isMicro ? [`Ostutasu on kuludes ${expensed.length} ostukandes: ${[
        ...(fees.order ? [`tellimuse tasud ${euros(fees.order)}`] : []), ...(fees.exchange ? [`valuutavahetuse tasud ${euros(fees.exchange)}`] : []),
        ...(fees.both ? [`tellimuse ja valuutavahetuse tasud eristamata ${euros(fees.both)}`] : []), ...(unknown ? [`${unknown} kande tasu ei ole teada`] : [])].join(", ")}.`]
        : [`Soetusmaksumuses on ${wrong.length} ostukannet. Nendes sisalduvat tasu kanded ei näita.`]),
      ...(named.length ? [`Vaata üle kanded ${list(named)}.`] : []),
      isMicro ? "Mikroettevõtja võib esitada ka väikeettevõtja lühendatud aruande, siis kehtib õiglane väärtus." : "Noteerimata aktsiad, mille väärtust ei saa usaldusväärselt mõõta, jäävad soetusmaksumusse.",
      ...(isMicro ? [] : ["Kuidas soetusmaksumuselt õiglasele väärtusele üle minna, on juhendi docs/share-purchase-fees.md osas „Moving to the other method”."]),
      "Kas summa on oluline ja mida parandada, otsustavad omanik ja raamatupidaja (RTJ 1 p 80–85). Ühtegi kannet ei muudetud.",
    ].join(" "));
    if (facts === null) questions.push("Aktsiate arvestus. Salvestatud ostutasu valikut ei saanud lugeda. Kontrolli, kas aktsiad on soetusmaksumuses või õiglases väärtuses.");
    const asked = isOpen ? present : others;
    if (asked.length) questions.push(`Aktsiate arvestus. Kontol ${asked.join(", ")} on aktsiaid või muid investeeringuid, mille arvestusviisi Lightyeari kirjed selle aasta kohta ei näita. ` +
      "Kas need on soetusmaksumuses või õiglases väärtuses ja kuhu on kirjendatud ostutasud?" + saved.filter(({ scope }) => unsure.has(scope)).map(row => ` ${chosen(row)} Kas see kehtib ka nende kohta?`).join(""));
    if (dollars?.tied.count) questions.push(`Aktsiate arvestus. Dollarite ostmise vahetustasu on kuludes ${euros(dollars.tied.cents)}, kuigi kohe pärast vahetust osteti aktsiaid: kanded ${list(dollars.ids)}. ` +
      "Kas vahetus tehti selle ostu jaoks? Siis kuulub tasu aktsia hinda. Tasuta vahetustel kannet ei ole, seega kontrolli Lightyeari väljavõttelt, kas samal ajal oli veel mõni vahetus.");
    if (isMicro && !isOpen) {
      const hand = handEntries(journals.filter(j => j.effective_date >= from), chart, ids, ours);
      const entriesOf = (found: number[]) => `${found.length > 1 ? "kanded" : "kanne"} ${list(found)}`;
      if (hand.revalued.length) questions.push(`Aktsiate arvestus. Käsitsi tehtud kandes on aktsiate väärtus suurenenud koos tuluga: ${entriesOf(hand.revalued)}. Kas aktsiad viidi turuväärtusele? Mikroettevõtja lühendatud aruandes on need soetusmaksumuses.`);
      if (hand.expensed.length) questions.push(`Aktsiate arvestus. Käsitsi tehtud kandes on aktsiate kõrval kulu: ${entriesOf(hand.expensed)}. Kas see on ostutasu? Mikroettevõtja lühendatud aruandes kuulub see aktsia hinda.`);
    }
  }
  return {
    status: conflicts.length ? "conflict" as const : questions.length ? "needs_answer" as const : "compatible" as const,
    report_type: reportType ?? null,
    rules: edition ? { applies_to: edition.applies_to, points: POINTS, links: [...edition.links, ...(isMicro ? [BOARD_ANSWER] : [])] } : null,
    saved_methods: saved.map(({ scope: _, ...row }) => row),
    purchases: { count: entries.length, at_cost: cost.length, with_expensed_fee: expensed.length, order_fees_eur: fees.order / 100, exchange_fees_eur: fees.exchange / 100,
      order_and_exchange_fees_eur: fees.both / 100, entries_with_unknown_fee: unknown, journal_ids: listed.slice(0, LISTED), more_journals: Math.max(0, listed.length - LISTED) },
    ...(dollars?.view ? { dollar_exchanges: dollars.view } : {}),
    ...(unexplained ? { unexplained_expenses: { amount_eur: unexplained / 100, journal_ids: inMonths.flatMap(entry => entry.id ?? []).slice(0, LISTED),
      note_et: `Kuukannetes on kuludes ${euros(unexplained)}, mille päritolu kanne ei näita: see võib olla valuutavahetuse või müügi tasu või müügikahjum. Ostude tellimustasud on nendes kannetes aktsiate hinnas.` } } : {}),
    attention: [...conflicts, ...questions],
    next_et: conflicts.length || questions.length ? null : isMicro ? "Kontrolli, kas aktsiate väärtus on langenud ja vajab allahindlust." : "Kontrolli, et noteeritud aktsiad on aasta lõpus viidud turuväärtusele.",
  };
}
export type ShareMethodCheck = NonNullable<ReturnType<typeof shareMethodCheck>>;
