// Parts and notes of the annual report by report type. Checked 2027-01-02
// against RPS §§ 14–24 and RTJ 15 p 59–60 (small, micro) and p 5–58 (full),
// for years begun 2024–2026 (RTJ 15 of 2019) and from 2027 (RTJ 15 of 2026).
// The abridged lists are minimums: absence is never worded as "not needed".

export const NOTE_TOPICS = ["policies", "employees", "related_parties", "guarantees", "subsequent_events",
  "going_concern", "management_pay", "loans", "commitments", "share_capital", "inventory", "fixed_assets",
  "management_loans", "net_assets", "investment_property", "biological_assets", "securities",
  "unrecorded_transactions", "exceptional_items", "income_tax"] as const;
export type NoteTopic = typeof NOTE_TOPICS[number];
export type NoteLevel = "required" | "required_if_present" | "not_on_compulsory_list" | "check";
export type ReportType = "micro_abridged" | "small_abridged" | "full";
export interface Note { topic: NoteTopic; note_et: string; level: NoteLevel; rule: string; question: string }

export const GENERAL_NOTE_QUESTIONS: Partial<Record<NoteTopic, string>> = {
  policies: "Kinnita arvestuspõhimõtted ja muutused, sh hindamine ja varasemate vigade parandused.",
  employees: "Kontrolli tööjõukulu ja aasta keskmist töötajate arvu palgaandmetest.",
  related_parties: "Suhete kehtivus, tehingud, laenud, intress, alg- ja lõppsaldo ning tagatised?",
  guarantees: "Millised tagatised ja garantiid kehtisid bilansipäeval?",
  subsequent_events: "Millised hilisemad sündmused nõuavad korrigeerimist või avalikustamist?",
  going_concern: "Kas rahavoog ja rahastus toetavad tegevuse jätkuvust?",
  management_pay: "Kontrolli juhtkonna tasusid ja muid hüvesid.",
  loans: "Kontrolli nõudeid ja kohustisi lepingute, tähtaegade, sh järgmise 12 kuu osa, ja intresside alusel.",
  commitments: "Millised bilansivälised või tingimuslikud kohustised vajavad avalikustamist?",
  share_capital: "Võrdle osakapitali ja reserve registri, põhikirja ja otsustega.",
  inventory: "Võrdle varude kogust ja väärtust inventuuriga.",
  fixed_assets: "Kontrolli põhivarakaartide liikumisi, kasutusiga, kulumit ja allahindlusi.",
};

const note = (topic: NoteTopic, note_et: string, level: NoteLevel, rule: string, question = GENERAL_NOTE_QUESTIONS[topic] ?? ""): Note =>
  ({ topic, note_et, level, rule, question });
const managementLoans = "Kui ettevõte on andnud juhatuse või nõukogu liikmele laenu, ettemakse või garantii, näita summa, intress, tähtaeg, tagasimaksed ja allahindlused.";
const offBalance = "Näita kohustusi, mida bilansis ei ole, näiteks antud garantiid ja siduvad lepingud.";
const ownShares = "Kui ettevõte omandas või võttis tagatiseks oma osi, näita arv, nimiväärtus, osakaal, hind ja põhjus.";
const secured = "Kirjelda tagatisega kohustisi ning panditud vara ja selle bilansilist väärtust. RTJ 15 nimetab ainult pikaajalisi kohustisi, seadus mitte: küsi ka tagatisega lühiajalise võla kohta.";
const managementPay = note("management_pay", "Juhtkonna tasud", "check", "RPS § 21 lg 1",
  "Ei ole selge, kas see tuleb näidata: RTJ 15 lühendatud nimekirjas seda ei ole, kuid seadus ei nimeta suuruse erandit.");
const goingConcern = (rule: string) => note("going_concern", "Tegevuse jätkuvus", "check", rule,
  "Kui on kahtlus, kas ettevõte saab tegutsemist jätkata, kirjelda põhjust ja plaani.");

export const REPORT_NOTES: Record<ReportType, Note[]> = {
  micro_abridged: [
    note("policies", "Arvestuspõhimõtted", "required", "RTJ 15 p 60(a)",
      "Lisas tuleb öelda, et tegemist on mikroettevõtja lühendatud aruandega. Põhimõtete pikem kirjeldus ei ole kohustuslike lisade nimekirjas."),
    note("employees", "Keskmine töötajate arv", "required", "RPS § 21 lg 4, lg 3 p 13",
      "Näita aasta keskmist töötajate arvu, ka siis, kui see on 0."),
    note("guarantees", "Tagatisega kohustised", "required_if_present", "RPS § 21 lg 4, lg 3 p 6; RTJ 15 p 60(b)", secured),
    note("commitments", "Siduvad ja tingimuslikud kohustised", "required_if_present", "RPS § 21 lg 4, lg 3 p 4; RTJ 15 p 60(c)", offBalance),
    note("management_loans", "Juhtkonnale antud laenud, ettemaksed ja garantiid", "required_if_present", "RPS § 21 lg 4, lg 3 p 7; RTJ 15 p 60(d)", managementLoans),
    note("share_capital", "Tehingud oma osadega", "required_if_present", "RTJ 15 p 60(e)", ownShares),
    note("net_assets", "Netovara taastamise kava", "required_if_present", "RPS § 21 lg 4, § 24 lg 10; ÄS § 176",
      "Kui netovara on alla poole osakapitalist, kirjelda, kuidas omakapital taastatakse."),
    goingConcern("RPS § 16 p 2"), managementPay,
    note("related_parties", "Seotud osapooled (üldine lisa)", "not_on_compulsory_list", "RTJ 15 p 60",
      "Juhtkonnale antud laenud, ettemaksed ja garantiid tuleb siiski näidata, need on nimekirjas eraldi."),
    note("subsequent_events", "Sündmused pärast aruandekuupäeva", "not_on_compulsory_list", "RTJ 15 p 60",
      "Olulisest sündmusest tasub siiski teada anda."),
    note("loans", "Laenude tingimused", "not_on_compulsory_list", "RTJ 15 p 60"),
    note("inventory", "Varud", "not_on_compulsory_list", "RTJ 15 p 60"),
    note("fixed_assets", "Põhivara muutused", "not_on_compulsory_list", "RTJ 15 p 60"),
  ],
  small_abridged: [
    note("policies", "Arvestuspõhimõtted", "required", "RPS § 21 lg 3 p 1–2; RTJ 15 p 59(a)–(b), p 11",
      "Ütle, et aruanne on väikeettevõtja lühendatud aruanne ja koostatud EFS-i järgi. Kirjelda olulisi arvestuspõhimõtteid, sh väärtpaberite, varude, põhivara ja toetuste oma."),
    note("employees", "Keskmine töötajate arv", "required", "RPS § 21 lg 3 p 13; RTJ 15 p 59(p)",
      "Näita aasta keskmist töötajate arvu, ka siis, kui see on 0."),
    note("related_parties", "Seotud osapooled", "required_if_present", "RPS § 21 lg 3 p 5; RTJ 15 p 59(n), p 19 a–c, p 20",
      "Näita tehinguid ja saldosid omanike, juhatuse, nende lähedaste ja nende ettevõtetega."),
    note("management_loans", "Juhtkonnale antud laenud, ettemaksed ja garantiid", "required_if_present", "RPS § 21 lg 3 p 7; RTJ 15 p 59(m)", managementLoans),
    note("fixed_assets", "Materiaalsed ja immateriaalsed põhivarad", "required_if_present", "RPS § 21 lg 3 p 10; RTJ 15 p 59(d), p 33",
      "Näita rühmade kaupa soetusmaksumust, kulumit, jääkväärtust ja aasta muutusi."),
    note("investment_property", "Kinnisvarainvesteeringud", "required_if_present", "RTJ 15 p 59(e), p 36–37",
      "Näita kinnisvarainvesteeringute muutust aasta jooksul."),
    note("biological_assets", "Bioloogilised varad", "required_if_present", "RTJ 15 p 59(f), p 38, 40",
      "Näita pikaajaliste bioloogiliste varade muutust."),
    // RTJ 15 p 59(c): "õiglases väärtuses kajastatavate varade ja kohustiste suhtes", (iv) "olulised tuletisinstrumentide
    // kasutamisega seonduvad tingimused"; RPS § 21 lg 3 p 3: "nende kirjete saldode muutuste analüüsi".
    note("securities", "Õiglases väärtuses kajastatavad varad ja kohustised", "required_if_present", "RPS § 21 lg 3 p 3; RTJ 15 p 59(c)",
      "Näita õiglases väärtuses varade ja kohustiste summat, hindamise olulisi eeldusi, väärtuse muutuse kasumit või kahjumit, saldode muutuste analüüsi ning tuletisinstrumentide olulisi tingimusi ja mõju tulevastele rahavoogudele. Hindamise meetod on arvestuspõhimõtete lisas."),
    note("guarantees", "Tagatisega kohustised", "required_if_present", "RPS § 21 lg 3 p 6; RTJ 15 p 59(g)", secured),
    note("loans", "Üle 5 aasta tähtajaga kohustised", "required_if_present", "RPS § 21 lg 3 p 9; RTJ 15 p 59(h)",
      "Näita kohustisi, mille tähtajani on üle viie aasta."),
    note("commitments", "Tingimuslikud kohustised ja varad", "required_if_present", "RPS § 21 lg 3 p 4; RTJ 15 p 59(i)",
      offBalance + " Seotud osapooltega seotud kohustused näita eraldi."),
    note("share_capital", "Oma osad", "required_if_present", "RPS § 24 lg 11; RTJ 15 p 59(j)", ownShares),
    note("unrecorded_transactions", "Olulised bilansis kajastamata tehingud", "required_if_present", "RPS § 21 lg 3 p 12; RTJ 15 p 59(k)",
      "Kirjelda olulisi tehinguid, mida bilansis ei ole, näiteks osaluse optsioone."),
    note("exceptional_items", "Erandlikud tulud ja kulud", "required_if_present", "RPS § 21 lg 3 p 8; RTJ 15 p 59(l)",
      "Kirjelda ühekordseid tulusid ja kulusid, mis tulemust oluliselt mõjutasid."),
    note("subsequent_events", "Sündmused pärast aruandekuupäeva", "required_if_present", "RPS § 21 lg 3 p 11; RTJ 15 p 59(r)",
      "Kirjelda olulisi sündmusi pärast aasta lõppu."),
    goingConcern("RPS § 16 p 2; RTJ 15 p 16"), managementPay,
    note("inventory", "Varud", "not_on_compulsory_list", "RTJ 15 p 59"),
  ],
  full: [
    note("policies", "Arvestuspõhimõtted", "required", "RPS § 21 lg 1 p 1–2; RTJ 15 p 5–7, 11–14",
      "Nimeta standard (EFS), kirjelda olulisi arvestuspõhimõtteid ning selgita muudatusi ja parandatud vigu."),
    note("employees", "Tööjõukulud", "required", "RPS § 21 lg 1 p 5; RTJ 15 p 24", "Näita töötasu kogusummat ja keskmist töötajate arvu."),
    note("related_parties", "Seotud osapooled", "required", "RTJ 15 p 18–22",
      "Näita omanikke, tehinguid, saldosid, tingimusi ja allahindlusi seotud osapooltega."),
    note("management_pay", "Juhtkonna tasud", "required", "RPS § 21 lg 1 p 4; RTJ 15 p 21", "Näita juhtkonnale arvestatud tasu ja soodustusi."),
    note("share_capital", "Osakapital", "required", "RTJ 15 p 26", "Näita osade arvu, nimiväärtust ja muutusi, ka oma osi."),
    note("income_tax", "Tulumaks", "required_if_present", "RTJ 15 p 43–44",
      "Näita, kui suur tulumaks tekiks, kui kogu jaotamata kasum välja makstaks, ja selgita aasta tulumaksukulu."),
    note("loans", "Laenunõuded ja laenukohustised", "required_if_present", "RTJ 15 p 27, 30",
      "Näita summad, tähtajad, intressid ja valuutad. Kirjelda laenulepingu rikkumist."),
    note("guarantees", "Laenude tagatised", "required_if_present", "RTJ 15 p 27", "Kirjelda laenude tagatisi."),
    note("securities", "Finantsinvesteeringud", "required_if_present", "RTJ 15 p 28–29",
      "Näita investeeringute väärtust aasta alguses ja lõpus. Hindamise meetod on arvestuspõhimõtete lisas."),
    note("fixed_assets", "Materiaalsed ja immateriaalsed põhivarad", "required_if_present", "RTJ 15 p 33–34", "Näita põhivara muutust ja kulumi määrasid."),
    note("investment_property", "Kinnisvarainvesteeringud", "required_if_present", "RTJ 15 p 35–37", "Näita renditulu, kulusid ja vara muutust."),
    note("biological_assets", "Bioloogilised varad", "required_if_present", "RTJ 15 p 38–40", "Näita bioloogiliste varade muutust."),
    note("inventory", "Varud", "required_if_present", "RTJ 15 p 32", "Kirjelda varusid ja olulisi allahindlusi."),
    note("commitments", "Tingimuslikud kohustised ja varad", "required_if_present", "RTJ 15 p 42", "Kirjelda garantiisid ja võimalikke kohustisi."),
    note("subsequent_events", "Sündmused pärast aruandekuupäeva", "required_if_present", "RTJ 15 p 15", "Kirjelda olulisi sündmusi pärast aasta lõppu."),
    note("going_concern", "Tegevuse jätkuvus", "required_if_present", "RTJ 15 p 16–17", "Kui on kahtlus, kirjelda selle põhjust ja plaani."),
  ],
};

/** Full report for years begun 2027 or later. The micro and small lists did not change. */
export const FULL_NOTES_FROM_2027: Partial<Record<NoteTopic, string>> = {
  related_parties: "Näita omanikke, tehinguid, saldosid, tingimusi ja allahindlusi seotud osapooltega. Uus: näita eraldi neile antud garantiid ja siduvad kohustused (p 18(e)).",
  loans: "Näita summad, tähtajad, intressid ja valuutad. Uus: näita nõude summa enne ja pärast allahindlust (p 27(a)). Kirjelda laenulepingu rikkumist.",
  securities: "Näita investeeringute väärtust aasta alguses ja lõpus. Uus: näita soetusmaksumus, allahindlus ja bilansiline väärtus eraldi (p 29). Hindamise meetod on arvestuspõhimõtete lisas.",
  inventory: "Kirjelda varusid ja olulisi allahindlusi. Uus: näita kaupa, mille tagastamist oodatakse (p 32(c)).",
  income_tax: "Uus: näita pärast aasta lõppu välja kuulutatud dividendid ja nende tulumaks (p 43). Selgita aasta tulumaksukulu.",
};

export const REPORT_TITLES: Record<ReportType, string> = { micro_abridged: "Mikroettevõtja lühendatud aruanne",
  small_abridged: "Väikeettevõtja lühendatud aruanne", full: "Täismahus aruanne" };
export const NOTE_LEVEL_NAMES: Record<NoteLevel, string> = { required: "Kohustuslik", required_if_present: "Kohustuslik, kui ettevõttel on selline asi või tehing",
  not_on_compulsory_list: "Ei ole kohustuslike osade ega kohustuslike lisade nimekirjas", check: "Kontrolli eraldi: allikad erinevad või andmed puuduvad" };
/** Plain words for the two open values of `seen_in_books`. */
export const SEEN_NAMES = { not_seen: "Kontodelt ei tuntud ära, palun kinnita", not_visible_in_books: "Kontodelt ei ole näha, palun kinnita" };
const minimum = "Nimekiri on miinimum: lisa ka muu oluline info.";
const alsoCheck = " Kontrolli ka muudetud võrdlusandmeid (RPS § 22 lg 2), standardist kõrvalekaldumist (RPS § 21 lg 7), audiitori tasu ja toetusi (RPS § 21 lg 1–2).";
const subdivisions = " Kui bilansi alljaotus näidatakse bilansi asemel lisas, on see lisa kohustuslik (RPS § 18 lg 3²).";
export const REPORT_SCOPES: Record<ReportType, string> = {
  micro_abridged: minimum + " Kohustuslike lisade nimekirjas ei ole ka tööjõukulude kogusummat, müügitulu, makse ega finants- ja kinnisvarainvesteeringuid." + subdivisions + alsoCheck,
  small_abridged: minimum + " Kohustuslike lisade nimekirjas ei ole ka tööjõukulude kogusummat, müügitulu, makse, tulumaksu, eraldisi, rente ega soetusmaksumuses investeeringute summasid." + subdivisions + alsoCheck,
  full: minimum + " See on lühike valik. Täielikud nõuded on RTJ 15-s, sh müügitulu, maksud, rendid, eraldised, toetused, tütar- ja sidusettevõtjad ning audiitori tasu.",
};

/** Facts about the company that decide the level of a report part. */
interface PartFacts { selected?: string; revenue: boolean; lowNetAssets: boolean; assurance: string;
  /** Last day of the financial year. */
  to: string;
  /** Category after the two-year rule, null while it is not confirmed. */
  category: string | null }
/** RPS § 14 lg 1¹: "Mikroettevõtja, kes lähtub ... Eesti finantsaruandluse standardist, võib koostada majandusaasta aruande,
 * mis koosneb üksnes raamatupidamise aastaaruandest". The exemption follows the company, not the report it chooses.
 * Null while the category is not confirmed. */
export const managementReportExempt = (category: string | null) => category === null ? null : category === "micro";
const LAST_SHAREHOLDER_LIST_DAY = "2027-03-14";
export function reportParts(type: ReportType, f: PartFacts) {
  const part = (part_et: string, level: NoteLevel, rule: string, note_et?: string, seen?: boolean) => ({ part_et, level, rule,
    ...(note_et && { note_et }), ...(seen !== undefined && { seen_in_books: seen || "not_seen" as const }) });
  const full = type === "full";
  const statement = (name: string, rule: string) => full ? part(name, "required", "RPS § 15 lg 2; RTJ 2 p 5") : part(name, "not_on_compulsory_list", rule);
  const above = f.assurance === "audit_threshold" || f.assurance === "review_threshold";
  // RPS § 24 lg 10 ("omakapital ... ei vasta äriseadustikus kehtestatud nõuetele") and lg 11 (own shares acquired or taken as security).
  const topics = (f.lowNetAssets ? "Netovara on liiga väike. " : "") + "Kui omakapital ei vasta äriseadustiku nõuetele, kirjelda tegevusaruandes selle taastamist (RPS § 24 lg 10). " +
    "Kui ettevõte omandas või võttis tagatiseks oma osi, näita seal ka nende andmed (RPS § 24 lg 11).";
  const microMay = "Mikroettevõtja võib esitada ainult raamatupidamise aastaaruande ka siis, kui valib pikema aruande. ";
  const activity = () => {
    const exempt = managementReportExempt(f.category);
    if (exempt === false) return part("Tegevusaruanne", "required", "RPS § 14 lg 1, § 24", topics);
    if (exempt === null) return part("Tegevusaruanne", "check", "RPS § 14 lg 1¹", "Kategooria on kinnitamata. " + microMay + "Teistele on tegevusaruanne kohustuslik. " + topics);
    return part("Tegevusaruanne", f.lowNetAssets ? "check" : "not_on_compulsory_list", "RPS § 14 lg 1¹", type !== "micro_abridged" ? microMay + topics : f.lowNetAssets
      ? "Netovara on liiga väike. Seaduse järgi kirjelda taastamise kava lisas. RIK-i juhend nõuab sel juhul ka tegevusaruannet."
      : "Kui netovara on alla poole osakapitalist, nõuab RIK-i juhend ka tegevusaruannet.");
  };
  return [
    part("Bilanss ja kasumiaruanne", "required", full ? "RPS § 15 lg 2" : "RPS § 15 lg 2¹; RTJ 2 p 6"),
    statement("Rahavoogude aruanne", "RTJ 2 p 34"),
    statement("Omakapitali muutuste aruanne", "RTJ 2 p 45"),
    activity(),
    part("Kasumi jaotamise või kahjumi katmise ettepanek", "required", "ÄS § 179"),
    part("Müügitulu jaotus EMTAK-i järgi", "required_if_present", "ÄS § 179 lg 4, 6", undefined, f.revenue),
    // ÄS § 179 lg 4 until 14.03.2027: "Kui ... osanike andmed muutunud, esitatakse koos majandusaasta aruandega ka uus osanike nimekiri".
    // The text in force from 15.03.2027 (RT I, 31.12.2026, 3) no longer has that sentence.
    ...(f.to < LAST_SHAREHOLDER_LIST_DAY ? [part("Osanike nimekiri", "required_if_present", "ÄS § 179 lg 4",
      "Lisa uus nimekiri, kui osanike andmed on pärast eelmise aruande kinnitamist muutunud ja esitad aruande hiljemalt 14.03.2027. Hiljem kehtivas seaduses seda lauset enam ei ole.")] : []),
    f.assurance === "check_separately"
      ? part("Vandeaudiitori aruanne", "check", "AudS §§ 91–92", "Piirmäärad on kontrollimata.")
      : part("Vandeaudiitori aruanne", "required_if_present", "AudS §§ 91–92",
        above ? "Näitajad ületavad auditi või ülevaatuse piirmäära." : undefined, above),
    ...(f.selected === "large" ? [part("Kestlikkusaruanne", "check", "RPS § 24 lg 2, § 62 lg 18–20",
      "Kontrolli, kas kohustus kehtib sellele ettevõttele ja aastale.")] : []),
  ];
}

/** What RPS § 2 lg 6 does with the category held on the previous report date. */
export type CategoryRuleState = "first_year_over" | "second_year_over" | "unknown" | "smaller" | "new_company" | "same";
interface CategoryRuleFacts {
  state: CategoryRuleState;
  /** Category held so far, and the one this year's figures point to. */
  held: string;
  figures: string;
  /** This year's figures above the limits of the category held, with the limit. */
  exceeded: string[];
  /** Sales revenue, when it would keep the company within the limits and total income does not. */
  salesWithin?: string;
}
const categoryNames: Record<string, string> = { micro: "mikroettevõtja", small: "väikeettevõtja",
  medium: "keskmise suurusega ettevõtja", large: "suurettevõtja" };
export const TWO_YEAR_RULE = "Üks aasta üle piirmäärade kategooriat ei muuda. Kui kaks piirmäära kolmest ületatakse teist aastat järjest, läheb ettevõte suuremasse kategooriasse (RPS § 2 lg 6).";

/** The two-year rule in plain words. Undefined when no limit was exceeded and nothing changes. */
export function categoryRuleText({ state, held, figures, exceeded, salesWithin }: CategoryRuleFacts): string | undefined {
  const now = categoryNames[held], next = categoryNames[figures];
  if (state === "smaller") return `Selle aasta näitajad mahuvad väiksemasse kategooriasse (${next}). Kategooria tingimused (RPS § 3 p 14–16) saavad täidetud juba esimesel aruandekuupäeval ja kahe aasta reegel (RPS § 2 lg 6) on kirjas ainult kategooria kaotamise kohta. Kontrolli üleminekut enne, kui valid väiksema kategooria. Seni jäta kategooriaks ${now}.`;
  if (!exceeded.length) return;
  const over = `Üle ${now} piirmäära on sel aastal ${exceeded.join("; ")}.`;
  // The figures still fit the category held, so at most one limit is exceeded.
  if (state === "same") return `${over} Üks ületatud piirmäär kolmest kategooriat ei muuda. ${TWO_YEAR_RULE}`;
  const sales = salesWithin
    ? ` Müügitulu (${salesWithin}) järgi jääks ettevõte piiridesse. Kui põhitulu tuleb kaupade ja teenuste müügist, võib kogutulu asemel võrrelda müügitulu. Kui soovid seda, palu võrrelda müügituluga.`
    : " Kui põhitulu tuleb kaupade ja teenuste müügist, võib kogutulu asemel võrrelda müügitulu.";
  const longer = held === "micro" || held === "small" ? " ja selle pikem lisade nimekiri" : "";
  const results: Record<Exclude<CategoryRuleState, "smaller" | "same">, string> = {
    first_year_over: `Eelmisel aruandekuupäeval ei ületatud kahte piirmäära kolmest, seega jääb kategooriaks ${now} ja kehtib selle lisade nimekiri. Kui järgmisel aastal ületatakse jälle kaks piirmäära kolmest, läheb ettevõte suuremasse kategooriasse, praeguste näitajate järgi on see ${next}${longer}.`,
    second_year_over: `See on teine aasta järjest, seega kehtib nüüd ${next}${longer} (RPS § 2 lg 6). Järgmisel aastal võrdle näitajaid uue kategooria piirmääradega.`,
    unknown: `Kas ettevõte ületas vähemalt kaks piirmäära kolmest ka eelmisel aruandekuupäeval? Kui ei, jääb kategooriaks ${now}. Kui jah, kehtib nüüd ${next}${longer} (RPS § 2 lg 6).`,
    new_company: `Esimesel aastal eelmist aruandekuupäeva ei ole, seega on kategooria selle aasta näitajate järgi ${next}.`,
  };
  return `${over} ${results[state]}${sales}`;
}
