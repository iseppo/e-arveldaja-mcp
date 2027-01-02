import type { Account } from "../types/api.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { FULL_NOTES_FROM_2027, GENERAL_NOTE_QUESTIONS, NOTE_LEVEL_NAMES, NOTE_TOPICS, REPORT_NOTES, REPORT_SCOPES, REPORT_TITLES, SEEN_NAMES, TWO_YEAR_RULE,
  reportParts, type Note, type NoteLevel, type NoteTopic, type ReportType } from "../estonian-tax-rules-annual-notes.js";
import type { WorksheetInput } from "./annual-worksheet-input.js";
import { loanRole } from "./year-check/loans.js";
import { principal } from "./year-check/holders.js";
import { capitalAccounts } from "./year-check/equity.js";
import { isStockAccount } from "./year-check/stock.js";

/** Accounts with an opening or closing balance or movements in the period. */
type Amounts = { account_id: number; amount: number }[];
interface Row { id: string; current_eur: number; sources?: Amounts; opening_sources?: Amounts; movements?: { active_accounts: number[] } }
export function activeAccounts(rows: Row[], chart: Account[]): Account[] {
  const active = new Set(rows.flatMap(row => [...(row.movements?.active_accounts ?? []),
    ...[...(row.sources ?? []), ...(row.opening_sources ?? [])].filter(a => a.amount !== 0).map(a => a.account_id)]));
  return chart.filter(a => active.has(a.id));
}
export function fixedAssetAccounts(rows: Row[], active: Account[]): number[] {
  return [...new Set([...active.filter(a => a.is_fixed_asset).map(a => a.id),
    ...(rows.find(r => r.id === "depreciation")?.movements?.active_accounts ?? [])])];
}

type Seen = { seen_in_books: true | "not_seen" | "not_visible_in_books"; seen_et?: string };
const hidden: Seen = { seen_in_books: "not_visible_in_books" };
const euros = (n: number) => n.toLocaleString("et-EE", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " eurot";

/** What the books show about a conditional note. A topic left out is never visible in the ledger. */
function bookEvidence(rows: Row[], chart: Account[], relatedActivity: boolean, compliant: boolean | undefined) {
  const active = activeAccounts(rows, chart);
  const names = (a: Account) => a.name_est + " " + a.name_eng;
  const ids = (role: string, name: RegExp, except?: RegExp) => active.filter(a => a.account_type_est === role &&
    name.test(names(a)) && !except?.test(names(a))).map(a => a.id);
  const found = (accounts: number[], text: string, otherwise: Seen = { seen_in_books: "not_seen" }): Seen =>
    accounts.length ? { seen_in_books: true, seen_et: `Kontod ${[...new Set(accounts)].join(", ")}. ${text}` } : otherwise;
  const amount = (id: string) => rows.find(r => r.id === id)?.current_eur;
  const closing = new Map(rows.flatMap(r => r.sources ?? []).map(a => [a.account_id, a.amount]));
  const property = /kinnisvara\s?invest|investment propert/i;
  const properties = new Set(active.filter(a => property.test(names(a))).map(a => a.id));
  const debts = ids("Kohustused", /laen|loan|borrowings|kapitalirent|liising|lease|võlakir|bond|võlakohustus|pikaajali\S* võl/i, /intress|interest/i);
  const person = /aruandva|aruandja|accountable person|reporting person|omanik|osanik|juhatus|owner|shareholder|management board/i;
  const lent = [...active.filter(a => a.account_type_est === "Varad" && (principal(a) || loanRole(a) === "advance" || person.test(names(a)))).map(a => a.id),
    ...ids("Kohustused", person).filter(id => (closing.get(id) ?? 0) < 0)];
  const longTerm = new Set(activeAccounts(rows.filter(r => r.id === "long_liabilities"), chart)
    .filter(a => !/eraldis|sihtfinants|provision|grant/i.test(names(a))).map(a => a.id));

  // The same half-of-capital test as in year_check (year-check/equity.ts).
  const capital = capitalAccounts(chart).capital.map(a => closing.get(a.id) ?? 0).filter(n => n !== 0);
  const equity = amount("equity");
  const low = equity != null && capital.length === 1 && capital[0] > 0 && 2 * equity < capital[0];
  const netAssets: Seen = low ? { seen_in_books: true, seen_et: `Omakapital on ${euros(equity)} ja osakapital ${euros(capital[0])}.` }
    : compliant === false ? { seen_in_books: true, seen_et: "Profiilis on märgitud, et netovara ei vasta nõudele." }
    : equity != null && capital.length === 1 && capital[0] > 0 ? { seen_in_books: "not_seen" } : hidden;

  // RTJ 15 p 44, both editions: the components of "kasumiaruandes kajastatud tulumaksukulu".
  const taxExpense: Seen | undefined = amount("income_tax") ? { seen_in_books: true, seen_et: "Aastas on tulumaksukulu." } : undefined;
  const evidence: Partial<Record<NoteTopic, Seen>> = {
    guarantees: found(debts, "Laenu- või liisingukohustis. Tagatist kontodelt ei näe, küsi omanikult.", hidden),
    loans: found([...longTerm], "Pikaajaline kohustis. Tähtaega kontodelt ei näe, vaata lepingut."),
    management_loans: found(lent, "Laen, ettemakse või nõue. Kontrolli, kas saaja on juhatuse või nõukogu liige."),
    related_parties: relatedActivity ? { seen_in_books: true, seen_et: "Seotud osapooleks märgitud kliendiga on tehinguid." }
      : found(lent, "Kontrolli, kas teine pool on seotud osapool."),
    share_capital: found(ids("Omakapital", /\boma (?:osad|aktsiad)|own shares|treasury shares/i), "Oma osad."),
    net_assets: netAssets,
    fixed_assets: found(fixedAssetAccounts(rows, active).filter(id => !properties.has(id)), "Põhivara või kulum."),
    investment_property: found(ids("Varad", property), "Kinnisvarainvesteering."),
    biological_assets: found(ids("Varad", /bioloogili|biological/i), "Bioloogiline vara."),
    securities: found(ids("Varad", /aktsia|osalus|osad\b|osakud|väärtpaber|finantsinvesteering|võlakir|securit|\bshares\b|\bbonds?\b|financial investment/i,
      /tütar|sidus|subsidiar|associate|dividend|intress|interest|likvii|liquid/i), "Väärtpaberid."),
    inventory: found(active.filter(isStockAccount).map(a => a.id), "Varud."),
    income_tax: taxExpense ?? ((amount("retained") ?? 0) + (amount("net_profit") ?? 0) > 0
      ? { seen_in_books: true, seen_et: "Jaotamata kasum on olemas." } : { seen_in_books: "not_seen" }),
  };
  const allLoans = found([...debts, ...active.filter(a => a.account_type_est === "Varad" && principal(a)).map(a => a.id)], "Laen või liising.");
  return { evidence, allLoans, taxExpense };
}

interface Facts {
  from: string;
  /** Smallest category the figures allow, before doubts about unconfirmed records. */
  minimum: string | null;
  confirmed: boolean;
  supported: boolean;
  periodCovered: boolean;
  to: string;
  /** Category this year's figures point to, before the two-year rule. */
  figures: string | null;
  previousCategory?: string;
  rule?: { state: string; text?: string };
  assurance: string;
  rows: Row[];
  chart: Account[];
  relatedActivity: boolean;
}
const order = ["micro", "small", "medium", "large"];

/** Which list applies, or the reason why none is shown. */
function chooseReport(selected: string | undefined, f: Facts): { type: ReportType | null; caution_et?: string } {
  const none = (caution_et: string) => ({ type: null, caution_et });
  if (!f.supported) return none("Nimekiri on ainult tavalisele OÜ-le, kes koostab konsolideerimata aruande Eesti standardi (EFS) ja skeemi 1 järgi ega kuulu kontserni. Kinnita need andmed või kontrolli lisasid eraldi.");
  if (f.from < "2024-01-01") return none("Nimekiri on ainult majandusaastatele, mis algasid 01.01.2024 või hiljem.");
  if (!selected) return none("Vali enne aruande kategooria. Lisade nimekiri sõltub sellest.");
  const full = selected === "medium" || selected === "large";
  const type = full ? "full" : selected === "micro" ? "micro_abridged" : "small_abridged";
  if (!f.periodCovered) return { type, caution_et: (f.to > "2026-12-31" ? "2027. aastal või hiljem lõppeva aasta piirmäärade kontroll alles lisandub."
    : "Piirmäärade kontroll seda perioodi ei kata.") + " Nimekiri kehtib, kui ettevõte võib selle aruande valida. " + TWO_YEAR_RULE };
  // Any company may choose the full report, so its list is shown with the doubt beside it.
  const doubt = (reason: string) => full ? { type: "full" as const, caution_et: reason + " Täismahus aruande nimekiri kehtib, kui jääd selle aruande juurde." } : none(reason);
  const size = order.indexOf(selected);
  // RPS § 2 lg 6: a report at least as full as both the category held and this year's size is allowed whichever of them applies.
  const safe = !!f.figures && !!f.previousCategory && size >= order.indexOf(f.figures) && size >= order.indexOf(f.previousCategory);
  const state = f.rule?.state;
  const assetsOpen = "Varade summa võib veel muutuda.";
  const alsoOpen = f.confirmed ? "" : " " + assetsOpen;
  if (state === "unknown") return safe ? { type, caution_et: "Nimekiri ei ole veel lõplik. Vasta enne kategooria küsimusele." + alsoOpen }
    : doubt("Kategooria oleneb ühest vastusest: kas piirmäärad ületati ka eelmisel aastal?" + alsoOpen);
  if (state === "smaller" && !safe) return doubt("Väiksema kategooria valimist tuleb enne kontrollida.");
  if (state !== "smaller") {
    if (!f.minimum) return doubt("Kategooria ei ole kinnitatud. Kinnita aasta tulu, keskmine töötajate arv ja eelmisel aruandekuupäeval kehtinud kategooria.");
    if (size < order.indexOf(f.minimum)) return doubt("Valitud kategooria on lubatust väiksem. Vali kategooria uuesti.");
  }
  return { type, ...(!f.confirmed && { caution_et: assetsOpen + " Nimekiri kehtib, kui kategooria jääb samaks." }) };
}

interface ReportContents {
  /** Null when no list applies. `caution_et` then says why. */
  report_type: ReportType | null;
  title_et?: string;
  /** RPS § 2 lg 6 for this company: limits exceeded, the category that applies and what next year may bring. */
  category_rule_et?: string;
  caution_et?: string;
  edition?: string;
  levels_et?: Record<NoteLevel, string>;
  parts?: ReturnType<typeof reportParts>;
  seen_names_et?: typeof SEEN_NAMES;
  scope_et?: string;
}

/** One list: the notes of the chosen report type together with the owner's answers. */
export function noteReview(input: WorksheetInput, f: Facts) {
  const selected = input.profile?.selected;
  const { type, caution_et } = chooseReport(selected, f);
  const from2027 = f.from >= "2027-01-01";
  const { evidence, allLoans, taxExpense } = bookEvidence(f.rows, f.chart, f.relatedActivity, input.profile?.net_assets_compliant);
  if (type === "full") {
    evidence.loans = allLoans;
    // From 2027 the note is about dividends declared after the year end, and still about the tax expense.
    if (from2027) evidence.income_tax = taxExpense ?? hidden;
  }
  const seen = ({ topic, level }: Note): Partial<Seen> => {
    const shown = evidence[topic];
    if (level === "required_if_present") return shown ?? hidden;
    return level === "required" && shown?.seen_in_books === true ? shown : {};
  };
  const listed = type ? REPORT_NOTES[type].map(n => ({ ...n, question: (type === "full" && from2027 && FULL_NOTES_FROM_2027[n.topic]) || n.question, ...seen(n) })) : [];
  // Without a list, and for an answer outside it, the topic stays an open check.
  const extra = NOTE_TOPICS.filter(topic => !listed.some(n => n.topic === topic) &&
    ((!type && GENERAL_NOTE_QUESTIONS[topic]) || input.notes?.some(n => n.topic === topic)))
    .map(topic => ({ topic, level: "check" as NoteLevel, question: GENERAL_NOTE_QUESTIONS[topic] ??
      Object.values(REPORT_NOTES).flat().find(n => n.topic === topic)!.question }));
  const questions = [...listed, ...extra].map(row => {
    const reply = input.notes?.find(r => r.topic === row.topic);
    return { ...row, status: reply ? "owner_supplied" : "open",
      answer: wrapUntrustedOcr(reply?.answer), evidence: wrapUntrustedOcr(reply?.evidence) };
  });
  const category_rule = f.supported && f.rule?.text ? { category_rule_et: f.rule.text } : {};
  const report_contents: ReportContents = !type ? { report_type: null, caution_et, ...category_rule } : {
    report_type: type, title_et: REPORT_TITLES[type], ...(caution_et && { caution_et }), ...category_rule,
    edition: from2027 ? "majandusaasta algus 01.01.2027 või hiljem" : "majandusaasta algus 2024–2026",
    levels_et: NOTE_LEVEL_NAMES, seen_names_et: SEEN_NAMES, parts: reportParts(type, { selected, assurance: f.assurance, to: f.to, category: f.minimum,
      revenue: !!f.rows.find(r => r.id === "revenue")?.current_eur, lowNetAssets: evidence.net_assets?.seen_in_books === true }), scope_et: REPORT_SCOPES[type] };
  return { questions, report_contents };
}
