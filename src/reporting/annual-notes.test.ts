import { describe, expect, it } from "vitest";
import { makeAccount } from "../__fixtures__/accounting.js";
import type { Account } from "../types/api.js";
import { annualWorksheet, type WorksheetLine } from "./annual-worksheet.js";
import { worksheetSchema } from "./annual-worksheet-input.js";

const chart: Account[] = [
  makeAccount(1020, "D", "Varad", "Arvelduskontod", "Current accounts"),
  makeAccount(1410, "D", "Varad", "Laenunõuded", "Loan receivables"),
  makeAccount(1360, "D", "Varad", "Arveldused aruandvate isikutega", "Settlements with accountable persons"),
  makeAccount(1640, "D", "Varad", "Müügiks ostetud kaubad", "Merchandise"),
  makeAccount(1750, "D", "Varad", "Muud aktsiad ja väärtpaberid", "Other shares and securities"),
  makeAccount(1800, "D", "Varad", "Kinnisvarainvesteeringud", "Investment property", { is_fixed_asset: true }),
  makeAccount(1820, "D", "Varad", "Masinad ja seadmed", "Machinery", { is_fixed_asset: true }),
  makeAccount(2690, "C", "Kohustused", "Võlad omanikele", "Payables to owners"),
  makeAccount(2810, "C", "Kohustused", "Pikaajalised laenud", "Long-term loans"),
  makeAccount(2895, "C", "Kohustused", "Sihtfinantseerimine (Pikaajaline)", "Government grants"),
  makeAccount(2900, "C", "Omakapital", "Osakapital või aktsiakapital nimiväärtuses", "Share capital"),
  makeAccount(2930, "C", "Omakapital", "Oma osad või aktsiad", "Own shares"),
  makeAccount(2950, "D", "Omakapital", "Sissemaksmata osakapital", "Unpaid share capital"),
];
const ordinary = { legal_form: "OU", standard: "EFS", group: false, consolidated: false, special_rules: false, schema: "1",
  first_year: true, average_employees: 1, annual_income: 1000, audit_income: 1000 };
type Balances = Record<number, number>;
interface Options { tax?: number; from?: string; to?: string; balances?: Balances; equity?: number; result?: number; revenue?: number; assetsUnconfirmed?: boolean;
  relatedActivity?: boolean; notes?: unknown[]; assets?: number }

function sheet(profile: Record<string, unknown>, o: Options = {}) {
  const balances: Balances = { 1020: 5000, 2900: 2500, ...o.balances };
  const line = (id: string, from: number, to: number): WorksheetLine => {
    const components = Object.entries(balances).map(([account, amount]) => ({ account_id: Number(account), amount }))
      .filter(a => a.account_id >= from && a.account_id < to);
    return { id, amount: components.reduce((n, a) => n + a.amount, 0), components };
  };
  const rows: WorksheetLine[] = [
    line("current_assets", 1000, 1700), line("fixed_assets", 1700, 2000), { id: "assets", amount: o.assets ?? 5000 },
    line("current_liabilities", 2000, 2800), line("long_liabilities", 2800, 2900), line("other_equity", 2900, 2960),
    { id: "retained", amount: 0 }, { id: "equity", amount: o.equity ?? 5000 },
    { id: "revenue", amount: o.revenue ?? 1000 }, { id: "income_tax", amount: o.tax ?? 0 }, { id: "net_profit", amount: o.result ?? 100 },
  ];
  return annualWorksheet(worksheetSchema.parse({ profile: { ...ordinary, ...profile }, notes: o.notes }), {
    name: "Näidis OÜ", from: o.from ?? "2026-01-01", to: o.to ?? "2026-12-31", preliminary: false, assetsUnconfirmed: o.assetsUnconfirmed,
    retained: 0, openingRetained: 0, priorResult: 0, transfers: [], journals: [], rows, ledgerIssues: [], chart,
    relatedActivity: o.relatedActivity ?? false,
  });
}
type Sheet = ReturnType<typeof sheet>;
const row = (s: Sheet, topic: string) => s.questions.find(q => q.topic === topic);
const levels = (s: Sheet, level: string) => s.questions.filter(q => q.level === level).map(q => q.topic);
const part = (s: Sheet, name: string) => s.report_contents.parts?.find(p => p.part_et.startsWith(name));
const next = { from: "2027-01-01", to: "2027-12-31" };

describe("annual report parts and notes", () => {
  it("lists the micro minimum and keeps management loans apart from the general related-party note", () => {
    const s = sheet({ selected: "micro" });
    expect(s.report_contents).toMatchObject({ report_type: "micro_abridged" });
    expect(s.report_contents.caution_et).toBeUndefined();
    expect(levels(s, "required")).toEqual(["policies", "employees"]);
    expect(levels(s, "required_if_present")).toEqual(["guarantees", "commitments", "management_loans", "share_capital", "net_assets"]);
    expect(levels(s, "check")).toEqual(["going_concern", "management_pay"]);
    expect(row(s, "related_parties")).toMatchObject({ level: "not_on_compulsory_list", question: expect.stringContaining("tuleb siiski näidata") });
    expect(row(s, "employees")?.question).toContain("kui see on 0");
    expect(part(s, "Rahavoogude")?.level).toBe("not_on_compulsory_list");
    expect(part(s, "Tegevusaruanne")?.level).toBe("not_on_compulsory_list");
    expect(part(s, "Kasumi jaotamise")?.level).toBe("required");
    expect(part(s, "Müügitulu")).toMatchObject({ level: "required_if_present", seen_in_books: true });
    expect(part(sheet({ selected: "micro" }, { revenue: 0 }), "Müügitulu")?.seen_in_books).toBe("not_seen");
  });

  it("lists the small minimum, also when a micro company chooses it", () => {
    const s = sheet({ selected: "small" });
    expect(s.report_contents.report_type).toBe("small_abridged");
    expect(levels(s, "required")).toEqual(["policies", "employees"]);
    expect(levels(s, "required_if_present")).toEqual(["related_parties", "management_loans", "fixed_assets", "investment_property",
      "biological_assets", "securities", "guarantees", "loans", "commitments", "share_capital", "unrecorded_transactions",
      "exceptional_items", "subsequent_events"]);
    expect(levels(s, "not_on_compulsory_list")).toEqual(["inventory"]);
    // RTJ 15 p 59(c) and RPS § 21 lg 3 p 3.
    expect(row(s, "securities")?.question).toMatch(/varade ja kohustiste.*saldode muutuste analüüsi.*tuletisinstrumentide/);
  });

  it("gives a short full list that points to RTJ 15", () => {
    for (const selected of ["medium", "large"]) {
      const s = sheet({ selected });
      expect(s.report_contents).toMatchObject({ report_type: "full", scope_et: expect.stringContaining("Täielikud nõuded on RTJ 15-s") });
      expect(levels(s, "required")).toEqual(["policies", "employees", "related_parties", "management_pay", "share_capital"]);
      expect(part(s, "Rahavoogude")?.level).toBe("required");
      expect(!!part(s, "Kestlikkusaruanne")).toBe(selected === "large");
    }
  });

  it("follows the start date of the financial year", () => {
    const old = sheet({ selected: "medium" }, { from: "2026-07-01", to: "2027-06-30" });
    expect(old.report_contents.edition).toContain("2024–2026");
    expect(row(old, "income_tax")).toMatchObject({ question: expect.stringContaining("kogu jaotamata kasum"), seen_in_books: true });
    const recent = sheet({ selected: "medium" }, next);
    expect(recent.report_contents.edition).toContain("2027");
    expect(row(recent, "income_tax")).toMatchObject({ question: expect.stringContaining("välja kuulutatud dividendid"), seen_in_books: "not_visible_in_books" });
    // RTJ 15 p 44: the components of the year's income tax expense, in both editions.
    expect(row(sheet({ selected: "medium" }, { ...next, tax: -22 }), "income_tax")).toMatchObject({ seen_in_books: true });
    expect(row(sheet({ selected: "medium" }, { result: -50, tax: -22 }), "income_tax")).toMatchObject({ seen_in_books: true });
    expect(row(sheet({ selected: "medium" }, { result: -50 }), "income_tax")).toMatchObject({ seen_in_books: "not_seen" });
    expect(row(recent, "related_parties")?.question).toContain("18(e)");
    for (const selected of ["micro", "small"]) {
      const [a, b] = [sheet({ selected }), sheet({ selected }, next)];
      expect(b.questions).toEqual(a.questions);
      expect(b.report_contents.caution_et).toMatch(/piirmäärade kontroll alles lisandub.*Üks aasta üle piirmäärade kategooriat ei muuda/);
    }
  });

  it("shows no list before 2024, for other entities, or without an allowed category", () => {
    const cases: [Sheet, string][] = [
      [sheet({ selected: "micro" }, { from: "2023-07-01", to: "2024-06-30" }), "01.01.2024"],
      [sheet({ selected: "micro", legal_form: "other" }), "tavalisele OÜ-le"],
      [sheet({ selected: "small", standard: "other" }), "tavalisele OÜ-le"],
      [sheet({ selected: "large", consolidated: true }), "tavalisele OÜ-le"],
      [sheet({}), "Vali enne aruande kategooria"],
      [sheet({ selected: "micro", annual_income: 1_000_000 }, { assets: 500_000 }), "lubatust väiksem"],
      [sheet({ selected: "micro", average_employees: undefined }), "ei ole kinnitatud"],
      [sheet({ selected: "micro", first_year: false }), "ei ole kinnitatud"],
    ];
    for (const [s, reason] of cases) {
      expect(s.report_contents).toMatchObject({ report_type: null, caution_et: expect.stringContaining(reason) });
      expect(s.report_contents.parts).toBeUndefined();
      expect(s.questions).toHaveLength(12);
      expect(new Set(s.questions.map(q => q.level))).toEqual(new Set(["check"]));
    }
  });

  describe("two-year rule", () => {
    const over = { first_year: false, previous_category: "micro", annual_income: 950_000, average_employees: 3 };
    const big = { assets: 500_000, revenue: 940_000 };
    const plain = (s: Sheet) => s.report_contents.category_rule_et?.replace(/\s/g, " ");

    it("keeps the category and its list in the first year over the limits", () => {
      const s = sheet({ ...over, selected: "micro", previous_exceeded: false }, big);
      expect(s.report_contents.report_type).toBe("micro_abridged");
      expect(plain(s)).toContain("tulu 950 000 eurot (piir 900 000); varad 500 000 eurot (piir 450 000).");
      expect(plain(s)).not.toContain("töötajaid");
      expect(plain(s)).toMatch(/jääb kategooriaks mikroettevõtja.*järgmisel aastal ületatakse jälle.*väikeettevõtja ja selle pikem lisade nimekiri/);
    });

    it("moves to the next category in the second year over the limits", () => {
      const profile = { ...over, previous_exceeded: true };
      expect(sheet({ ...profile, selected: "micro" }, big).report_contents).toMatchObject({ report_type: null,
        caution_et: expect.stringContaining("lubatust väiksem"), category_rule_et: expect.stringMatching(/teine aasta järjest, seega kehtib nüüd väikeettevõtja/) });
      expect(sheet({ ...profile, selected: "small" }, big).report_contents.report_type).toBe("small_abridged");
    });

    it("asks one question and shows no final list while the previous year is unknown", () => {
      for (const [selected, report_type] of [["micro", null], ["small", "small_abridged"]])
        expect(sheet({ ...over, selected }, big).report_contents).toMatchObject({ report_type, caution_et: expect.stringMatching(/üh(est|ele)|ei ole veel lõplik/),
          category_rule_et: expect.stringMatching(/Kas ettevõte ületas vähemalt kaks piirmäära kolmest ka eelmisel aruandekuupäeval\?/) });
      expect(sheet({ ...over, selected: "medium" }, big).report_contents).toMatchObject({ report_type: "full", caution_et: expect.stringContaining("ei ole veel lõplik") });
    });

    it("keeps a move to a smaller category a check without claiming that two years are needed", () => {
      const profile = { first_year: false, previous_category: "small" };
      const s = sheet({ ...profile, selected: "micro" });
      expect(s.report_contents).toMatchObject({ report_type: null, caution_et: expect.stringContaining("tuleb enne kontrollida") });
      expect(plain(s)).toMatch(/juba esimesel aruandekuupäeval.*ainult kategooria kaotamise kohta/);
      const held = sheet({ ...profile, selected: "small" });
      expect(held.report_contents.report_type).toBe("small_abridged");
      expect(held.report_contents.caution_et).toBeUndefined();
    });

    it("offers sales revenue when only total income pushes the company over", () => {
      const profile = { ...over, selected: "micro", previous_exceeded: false };
      expect(plain(sheet(profile, { ...big, revenue: 800_000 }))).toContain("Müügitulu (800 000 eurot) järgi jääks ettevõte piiridesse");
      expect(plain(sheet(profile, big))).not.toContain("piiridesse");
      expect(plain(sheet(profile, big))).toContain("võib kogutulu asemel võrrelda müügitulu");
    });

    it("says that one limit alone changes nothing, and is silent within the limits", () => {
      const profile = { ...over, annual_income: 1000, selected: "micro" };
      expect(plain(sheet(profile, big))).toMatch(/^Üle mikroettevõtja piirmäära on sel aastal varad.*Üks ületatud piirmäär kolmest kategooriat ei muuda\. Üks aasta üle piirmäärade kategooriat ei muuda/);
      expect(sheet(profile, big).report_contents.report_type).toBe("micro_abridged");
      expect(plain(sheet(profile))).toBeUndefined();
    });

    it("uses this year's figures alone in the first financial year", () => {
      expect(plain(sheet({ selected: "small", annual_income: 950_000 }, big))).toContain("Esimesel aastal eelmist aruandekuupäeva ei ole");
    });
  });

  it("marks the list as conditional while total assets can still change", () => {
    expect(sheet({ selected: "micro" }, { assetsUnconfirmed: true }).report_contents)
      .toMatchObject({ report_type: "micro_abridged", caution_et: expect.stringContaining("võib veel muutuda") });
    expect(sheet({ selected: "micro", annual_income: 1_000_000 }, { assets: 500_000, assetsUnconfirmed: true }).report_contents.report_type).toBeNull();
    // Both doubts at once: the previous year's answer is missing and the assets can still change.
    const over = { annual_income: 1_000_000, first_year: false, previous_category: "micro" as const };
    for (const selected of ["micro", "small", "medium"] as const) {
      const caution = (assetsUnconfirmed: boolean) => sheet({ ...over, selected }, { assets: 500_000, assetsUnconfirmed }).report_contents.caution_et;
      expect(caution(true)).toMatch(/kategooria.*Varade summa võib veel muutuda\./i);
      expect(caution(false)).not.toContain("Varade summa");
    }
  });

  it("names the accounts behind a possible management loan, and still asks when none is seen", () => {
    for (const selected of ["micro", "small"]) {
      const seen = row(sheet({ selected }, { balances: { 1410: 800, 1360: 50, 2690: -20 } }), "management_loans");
      expect(seen).toMatchObject({ seen_in_books: true, seen_et: expect.stringContaining("1360, 2690") });
      expect(seen).toMatchObject({ seen_et: expect.stringMatching(/1410.*Kontrolli, kas saaja on juhatuse/) });
      const unseen = sheet({ selected }, { balances: { 2690: 20 } });
      expect(row(unseen, "management_loans")).toMatchObject({ level: "required_if_present", seen_in_books: "not_seen", status: "open" });
      expect(unseen.report_contents.seen_names_et?.not_seen).toBe("Kontodelt ei tuntud ära, palun kinnita");
    }
  });

  it("compares net assets with half of the share capital", () => {
    const at = (equity: number, patch = {}) => sheet({ selected: "micro", ...patch }, { equity });
    expect(row(at(1250), "net_assets")).toMatchObject({ seen_in_books: "not_seen" });
    const low = at(1249.99);
    expect(row(low, "net_assets")).toMatchObject({ seen_in_books: true, seen_et: expect.stringContaining("osakapital 2") });
    expect(part(low, "Tegevusaruanne")).toMatchObject({ level: "check", note_et: expect.stringMatching(/kava lisas.*RIK-i juhend nõuab/) });
    expect(row(at(5000, { net_assets_compliant: false }), "net_assets")).toMatchObject({ seen_in_books: true });
    expect(row(sheet({ selected: "micro" }, { balances: { 2900: 0 } }), "net_assets")).toMatchObject({ seen_in_books: "not_visible_in_books" });
    expect(part(sheet({ selected: "small" }, { equity: 0 }), "Tegevusaruanne")).toMatchObject({ level: "check", note_et: expect.stringContaining("Netovara on liiga väike") });
  });

  it("asks for a management report by the company's own category, not by the chosen report", () => {
    // RPS § 14 lg 1¹ frees the micro-enterprise itself, also when it chooses a longer report.
    for (const selected of ["small", "medium"])
      expect(part(sheet({ selected }), "Tegevusaruanne")).toMatchObject({ level: "not_on_compulsory_list", rule: "RPS § 14 lg 1¹", note_et: expect.stringMatching(/Mikroettevõtja.*oma osi/) });
    const small = part(sheet({ selected: "small", annual_income: 1_000_000 }, { assets: 500_000, revenue: 1_000_000 }), "Tegevusaruanne");
    // RPS § 24 lg 10 and 11 apply whether or not the books prove them.
    expect(small).toMatchObject({ level: "required", note_et: expect.stringMatching(/§ 24 lg 10.*oma osi.*§ 24 lg 11/) });
    expect(part(sheet({ selected: "medium", average_employees: undefined }), "Tegevusaruanne")).toMatchObject({ level: "check", note_et: expect.stringContaining("kinnitamata") });
  });

  it("mentions the shareholder list only while the report can be filed before 15.03.2027", () => {
    // ÄS § 179 lg 4, the text valid until 14.03.2027.
    expect(part(sheet({ selected: "micro" }), "Osanike nimekiri")).toMatchObject({ level: "required_if_present", note_et: expect.stringContaining("14.03.2027") });
    expect(part(sheet({ selected: "micro" }, next), "Osanike nimekiri")).toBeUndefined();
  });

  it("warns on a full list while the category is not confirmed", () => {
    expect(sheet({ selected: "medium" }).report_contents.caution_et).toBeUndefined();
    for (const s of [sheet({ selected: "medium", average_employees: undefined }), sheet({ selected: "medium", first_year: false }),
      sheet({ selected: "medium" }, { assetsUnconfirmed: true }), sheet({ selected: "medium" }, next)])
      expect(s.report_contents).toMatchObject({ report_type: "full", caution_et: expect.any(String) });
  });

  it("uses no internal names in the owner's text", () => {
    const over = { first_year: false, previous_category: "micro", annual_income: 950_000 };
    const sheets = [...["micro", "small", "medium", undefined].flatMap(selected => [{}, next, { equity: 0 }, { assets: 500_000 }, { assetsUnconfirmed: true }]
      .flatMap(o => [sheet({ selected }, o), sheet({ ...over, selected }, o), sheet({ ...over, selected, previous_exceeded: true }, o)])),
      sheet({ first_year: false, previous_category: "small", selected: "micro" }), sheet({ selected: "micro", average_employees: undefined })];
    const texts = (value: unknown, key = ""): string[] => typeof value === "string" ? (/_et$|^question$/.test(key) || key === "text" ? [value] : [])
      : value && typeof value === "object" ? Object.entries(value).flatMap(([k, v]) => texts(v, /_et$/.test(key) && !Array.isArray(value) ? "text" : k)) : [];
    for (const s of sheets) for (const t of texts([s.report_contents, s.questions])) expect(t).not.toMatch(/[a-z]_[a-z]|category|attention/);
  });

  it("reports other conditional notes from the accounts and leaves hidden facts to the owner", () => {
    const s = sheet({ selected: "small" }, { relatedActivity: true,
      balances: { 1750: 10, 1800: 20, 1820: 30, 2810: 40, 2895: 50, 2930: -5 } });
    const accounts = (topic: string) => (row(s, topic) as { seen_et?: string }).seen_et?.match(/^Kontod ([\d, ]+)\./)?.[1];
    expect(["securities", "investment_property", "fixed_assets", "guarantees", "loans", "share_capital"].map(accounts))
      .toEqual(["1750", "1800", "1820", "2810", "2810", "2930"]);
    expect(row(s, "related_parties")).toMatchObject({ seen_in_books: true });
    for (const topic of ["commitments", "subsequent_events", "unrecorded_transactions", "exceptional_items"])
      expect(row(s, topic)).toMatchObject({ seen_in_books: "not_visible_in_books" });
    expect(row(sheet({ selected: "small" }), "guarantees")).toMatchObject({ seen_in_books: "not_visible_in_books" });
  });

  it("keeps an owner's answer on a topic outside the chosen list", () => {
    const notes = [{ topic: "inventory", answer: "Kaup loetud", evidence: "Leht" }, { topic: "net_assets", answer: "Korras", evidence: "Bilanss" }];
    const s = sheet({ selected: "small" }, { notes });
    expect(row(s, "inventory")).toMatchObject({ level: "not_on_compulsory_list", status: "owner_supplied" });
    expect(row(s, "net_assets")).toMatchObject({ level: "check", status: "owner_supplied", answer: expect.stringContaining("Korras") });
  });

  it("never says that a note is not needed", () => {
    const low = { equity: 0, balances: { 1410: 1, 2810: 1 } };
    const all = ["micro", "small", "medium", "large", undefined].flatMap(selected =>
      [{}, next, low, { assetsUnconfirmed: true }].map(o => sheet({ selected }, o)))
      .map(s => JSON.stringify([s.report_contents, s.questions])).join("\n");
    expect(all).toContain("ega kohustuslike lisade nimekirjas");
    expect(all).not.toMatch(/ei ole vaja|pole vaja|ei vaja|ei pea|ei ole nõutav|ei nõuta|mittevajalik|tarbetu|not needed|not required|ei ole kohustuslik(?!e)/i);
  });

  it("stays compact", () => {
    for (const selected of ["micro", "small", "medium"]) {
      const s = sheet({ selected });
      expect(Buffer.byteLength(JSON.stringify([s.report_contents, s.questions]))).toBeLessThan(8500);
    }
  });
});
