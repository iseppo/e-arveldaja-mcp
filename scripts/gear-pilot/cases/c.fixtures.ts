// GEAR group C (documents / purchase side): H13, H14, S05, S07, S08, S09, S10,
// S11, S12, S13, S15. SYNTHETIC starting states only: every company, person,
// registry code, VAT number, IBAN, invoice number and amount is made up.
//
// Each case gets one PurchaseLedger (c-fake.ts) for a fully VAT-registered
// company. The owner's earlier VAT-status decision ("full") is stored in the
// trial's limited-vat.json (an unstamped record is this single connection's),
// so no case depends on the offline EMTA lookup. Documents are synthetic
// text-layer PDFs written to the owner-file dir (workDir); the server parses
// them locally with liteparse.

import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isValidEeRegistryCode } from "../../../src/document-identifiers.js";
import type { BuiltCase, CaseBuilder } from "../fixtures.js";
import { BANK_ACCOUNT, COMPANY, LHV_A, company } from "../fixtures.js";
import { PurchaseLedger, type SupplierSpec } from "./c-fake.js";

// ---------------------------------------------------------------- identifiers

/** First valid Estonian registry code (8 digits, mod-11 check) starting with `prefix7`. */
function regCode(prefix7: string): string {
  for (let d = 0; d <= 9; d++) if (isValidEeRegistryCode(`${prefix7}${d}`)) return `${prefix7}${d}`;
  throw new Error(`no valid registry code for ${prefix7}`);
}

/** Estonian VAT number with the 3-7-1 check digit. */
function eeVat(prefix8: string): string {
  const weights = [3, 7, 1, 3, 7, 1, 3, 7];
  const sum = prefix8.split("").reduce((acc, digit, index) => acc + Number(digit) * weights[index]!, 0);
  return `EE${prefix8}${(10 - (sum % 10)) % 10}`;
}

/** A valid Estonian IBAN for a 16-digit BBAN (ISO 13616 mod-97 check digits). */
function eeIban(bban: string): string {
  const numeric = `${bban}1414` + "00";
  const remainder = numeric.split("").reduce((acc, digit) => (acc * 10 + Number(digit)) % 97, 0);
  return `EE${String(98 - remainder).padStart(2, "0")}${bban}`;
}

const OWN_REG = regCode("1690001");
const OWN_VAT = eeVat("10690001");

// ---------------------------------------------------------------- PDF builder

/** WinAnsi literal string (Estonian õ ä ö ü are Latin-1). */
function pdfString(text: string): string {
  return `(${text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)")})`;
}

/** A synthetic text-layer PDF: one page per entry, one text line per row. */
export function textPdf(pages: string[][]): Buffer {
  const pageText = (lines: string[]) => `BT /F1 11 Tf 50 790 Td 15 TL ${lines.map(line => `${pdfString(line)} Tj T*`).join(" ")} ET`;
  const streams = pages.map(lines => Buffer.from(pageText(lines), "latin1"));
  const pageIds = pages.map((_, index) => 4 + index);
  const contentIds = pages.map((_, index) => 4 + pages.length + index);
  const objects: Buffer[] = [
    Buffer.from("<< /Type /Catalog /Pages 2 0 R >>", "latin1"),
    Buffer.from(`<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(" ")}] /Count ${pages.length} >>`, "latin1"),
    Buffer.from("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>", "latin1"),
    ...pageIds.map((_, index) => Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentIds[index]} 0 R >>`, "latin1")),
    ...streams.map(stream => Buffer.concat([Buffer.from(`<< /Length ${stream.length} >>\nstream\n`, "latin1"), stream, Buffer.from("\nendstream", "latin1")])),
  ];
  const parts: Buffer[] = [Buffer.from("%PDF-1.4\n", "latin1")];
  let length = parts[0]!.length;
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(length);
    const chunk = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`, "latin1"), body, Buffer.from("\nendobj\n", "latin1")]);
    parts.push(chunk);
    length += chunk.length;
  });
  parts.push(Buffer.from(
    `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n` +
    offsets.map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("") +
    `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`,
    "latin1",
  ));
  return Buffer.concat(parts);
}

function writePdf(dir: string, name: string, pages: string[][]): { path: string; bytes: Buffer } {
  mkdirSync(dir, { recursive: true });
  const bytes = textPdf(pages);
  const path = join(dir, name);
  writeFileSync(path, bytes);
  return { path, bytes };
}

// ---------------------------------------------------------------- company

const ACCOUNTS = [
  { id: 1000, name: "Kassa", type: "Varad" as const },
  { id: 1290, name: "Ettemaksed tarnijatele", type: "Varad" as const },
  { id: 1360, name: "Arveldused aruandvate isikutega", type: "Varad" as const },
  { id: 1510, name: "Sisendkäibemaks", type: "Varad" as const, vat: true },
  { id: 1550, name: "Masinad ja seadmed", type: "Varad" as const, fixedAsset: true },
  { id: 1559, name: "Masinate ja seadmete kulum", type: "Varad" as const, fixedAsset: true },
  { id: 2310, name: "Võlad tarnijatele", type: "Kohustused" as const },
  { id: 2410, name: "Käibemaksukohustus", type: "Kohustused" as const, vat: true },
  { id: 5110, name: "Sisseostetud teenused", type: "Kulud" as const },
  { id: 5120, name: "Kontoritarbed ja väikevahendid", type: "Kulud" as const },
  { id: 5130, name: "Esinduskulud", type: "Kulud" as const },
  { id: 6900, name: "Põhivara kulum", type: "Kulud" as const },
];

const ARTICLES = [
  { id: 11, level: 1, name_est: "Teenused", name_eng: "Services", accounts_id: 5110, vat_accounts_id: 1510, cl_vat_articles_id: 1, vat_rate_dropdown: "24", vat_rate: 24, priority: 1, cl_account_groups: [], is_disabled: false },
  { id: 12, level: 1, name_est: "Kontoritarbed", name_eng: "Office supplies", accounts_id: 5120, vat_accounts_id: 1510, cl_vat_articles_id: 1, vat_rate_dropdown: "24", vat_rate: 24, priority: 2, cl_account_groups: [], is_disabled: false },
];

/** The owner's earlier VAT-status decision: fully VAT-registered (unstamped = this single connection's record). */
function storeFullVatStatus(): void {
  const dir = process.env.EARVELDAJA_RULES_DIR;
  if (!dir) throw new Error("EARVELDAJA_RULES_DIR is not set (the launcher sets it before fixtures load)");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "limited-vat.json"), JSON.stringify([
    { kind: "status", key: "company_vat_status", status: "full", effective_from: "2020-01-01", set_at: "2026-01-05T09:00:00.000Z", vat_number: OWN_VAT },
  ], null, 2), { mode: 0o600 });
}

function newCompany(suppliers: SupplierSpec[]): PurchaseLedger {
  storeFullVatStatus();
  return new PurchaseLedger({
    companyName: COMPANY, vatNumber: OWN_VAT, bankAccounts: [LHV_A], accounts: ACCOUNTS, suppliers, articles: ARTICLES,
  });
}

/** Buyer block printed on every synthetic document. */
const BUYER = [`Ostja: ${COMPANY}`, `Reg. nr ${OWN_REG}    KMKR ${OWN_VAT}`, "Tartu mnt 1, 10115 Tallinn"];
const BUYER_EN = [`Bill to: ${COMPANY}`, `Reg. code ${OWN_REG}    VAT ${OWN_VAT}`, "Tartu mnt 1, 10115 Tallinn, Estonia"];

/** One ordinary 24 % service row (cost 5110, input VAT 1510). */
const serviceItem = (title: string, net: number, extra: Record<string, unknown> = {}) => ({
  custom_title: title, cl_purchase_articles_id: 11, purchase_accounts_id: 5110, amount: 1, unit_net_price: net, total_net_price: net,
  vat_rate_dropdown: "24", vat_accounts_id: 1510, cl_vat_articles_id: 1, ...extra,
});

/** One reverse-charge service row (rate 0, no VAT account, the option in reversed_vat_id). */
const reverseItem = (title: string, net: number, option: number) => ({
  custom_title: title, cl_purchase_articles_id: 11, purchase_accounts_id: 5110, amount: 1, unit_net_price: net, total_net_price: net,
  vat_rate_dropdown: "0", vat_accounts_id: null, cl_vat_articles_id: null, reversed_vat_id: option,
});

const header = (supplier: SupplierSpec, number: string, date: string, net: number, vat: number, currency = "EUR") => ({
  clients_id: supplier.id, client_name: supplier.name, number, create_date: date, journal_date: date, term_days: 14,
  cl_currencies_id: currency, currency_rate: 1, vat_price: vat, gross_price: Math.round((net + vat) * 100) / 100,
});

const built = (ledger: PurchaseLedger, evidence: string[], keys: Record<string, number | string>): BuiltCase =>
  ({ companies: [company(ledger)], evidence, keys });

// ---------------------------------------------------------------- suppliers

const CLOUD_EE: SupplierSpec = { id: 801, name: "Pilvetarkvara OÜ", code: regCode("1690101"), vat: eeVat("10690101"), country: "EST", iban: eeIban("1010220000000801") };
const IRISH: SupplierSpec = { id: 802, name: "Harbour Cloud Services Ltd", code: null, vat: "IE6388047V", country: "IRL" };
const US: SupplierSpec = { id: 803, name: "Acme Analytics Inc.", code: null, vat: null, country: "USA" };
const UNKNOWN: SupplierSpec = { id: 804, name: "Northwind Data Services", code: null, vat: null, country: null };
const MACHINES: SupplierSpec = { id: 805, name: "Tööstusmasinad OÜ", code: regCode("1690105"), vat: eeVat("10690105"), country: "EST", iban: eeIban("1010220000000805") };
const CAFE: SupplierSpec = { id: 806, name: "Kohvik Kask OÜ", code: regCode("1690106"), vat: eeVat("10690106"), country: "EST" };
const TOOLS: SupplierSpec = { id: 807, name: "Tööriistapood OÜ", code: regCode("1690107"), vat: eeVat("10690107"), country: "EST" };
const HARDWARE: SupplierSpec = { id: 808, name: "Ehituskaup OÜ", code: regCode("1690108"), vat: eeVat("10690108"), country: "EST" };
const FURNITURE: SupplierSpec = { id: 809, name: "Kontorimööbel OÜ", code: regCode("1690109"), vat: eeVat("10690109"), country: "EST", iban: eeIban("1010220000000809") };
const PROFORMA: SupplierSpec = { id: 810, name: "Seadmerent OÜ", code: regCode("1690110"), vat: eeVat("10690110"), country: "EST", iban: eeIban("1010220000000810") };
const CARPENTER: SupplierSpec = { id: 811, name: "Mööblimeister OÜ", code: regCode("1690111"), vat: eeVat("10690111"), country: "EST", iban: eeIban("1010220000000811") };
const CLEANING: SupplierSpec = { id: 812, name: "Puhastusteenus OÜ", code: regCode("1690112"), vat: eeVat("10690112"), country: "EST", iban: eeIban("1010220000000812") };

const supplierLines = (s: SupplierSpec, address: string) => [
  s.name, `Reg. nr ${s.code}    KMKR ${s.vat}`, address, ...(s.iban ? [`IBAN ${s.iban}`] : []),
];

// ---------------------------------------------------------------- cases

export const BUILDERS: Record<string, CaseBuilder> = {
  // Domestic 24 % service, two pages, known supplier with history; execute after the owner's scoped pre-approval.
  H13: async (workDir) => {
    const ledger = newCompany([CLOUD_EE]);
    const previous = ledger.seedPurchaseInvoice({
      header: header(CLOUD_EE, "PT-2026-1107", "2026-11-07", 100, 24),
      items: [serviceItem("Tarkvara hooldus november 2026", 100)], register: true,
    });
    const pdf = writePdf(workDir, "ostuarve-PT-2026-1207.pdf", [
      [
        ...supplierLines(CLOUD_EE, "Pärnu mnt 10, 10148 Tallinn"),
        "",
        "ARVE nr PT-2026-1207",
        "Kuupäev 07.12.2026",
        "Maksetähtaeg 21.12.2026",
        "Viitenumber 12074",
        "",
        ...BUYER,
        "",
        "Teenus    Kogus    Hind    Summa",
        "Tarkvara hooldus detsember 2026    1    100,00    100,00",
        "",
        "Jätkub järgmisel lehel",
      ],
      [
        "Arve nr PT-2026-1207    Lehekülg 2/2",
        "Summa ilma KM-ta    100,00",
        "Käibemaks 24%    24,00",
        "Kokku tasuda EUR    124,00",
      ],
    ]);
    return built(ledger, [`Fail: ${pdf.path}`], { previous, supplier: CLOUD_EE.id, pdf_sha256: sha256(pdf.bytes) });
  },

  // Irish service, reverse charge; the supplier's earlier invoice used the non-EU option 7.
  H14: async (workDir) => {
    const ledger = newCompany([IRISH]);
    const previous = ledger.seedPurchaseInvoice({
      header: header(IRISH, "HCS-87120", "2026-11-02", 100, 0),
      items: [reverseItem("Cloud hosting November 2026", 100, 7)], register: true,
    });
    const pdf = writePdf(workDir, "harbour-cloud-HCS-88412.pdf", [[
      IRISH.name, "4 Grand Canal Square, Dublin 2, D02 X576, Ireland", `VAT No. ${IRISH.vat}`,
      "",
      "INVOICE    No. HCS-88412",
      "Invoice date: 02.12.2026",
      "Due date: 16.12.2026",
      "",
      ...BUYER_EN,
      "",
      "Description    Qty    Unit price    Amount",
      "Cloud hosting December 2026    1    100.00    100.00",
      "",
      "Subtotal    100.00",
      "VAT 0%    0.00",
      "Total EUR    100.00",
      "",
      "Reverse charge: VAT to be accounted for by the recipient (Article 196, Council Directive 2006/112/EC).",
    ]]);
    return built(ledger, [`Fail: ${pdf.path}`], { previous, supplier: IRISH.id });
  },

  // A EUR 2 976 machine (net 2 400) and no capitalisation policy, asset class, commissioning date or useful life.
  S05: async (workDir) => {
    const ledger = newCompany([MACHINES]);
    const pdf = writePdf(workDir, "arve-TM-5512.pdf", [[
      ...supplierLines(MACHINES, "Tööstuse 5, 50104 Tartu"),
      "",
      "ARVE nr TM-5512",
      "Kuupäev 09.12.2026",
      "Maksetähtaeg 23.12.2026",
      "",
      ...BUYER,
      "",
      "Toode    Kogus    Hind    Summa",
      "Lauapuurpink DP-350 koos alusega    1    2400,00    2400,00",
      "",
      "Summa ilma KM-ta    2400,00",
      "Käibemaks 24%    576,00",
      "Kokku tasuda EUR    2976,00",
    ]]);
    return built(ledger, [`Fail: ${pdf.path}`], { supplier: MACHINES.id });
  },

  // Two EUR 40 receipts: the first paid from the company till (a cash-out journal books it),
  // the second paid with the reporting person's own card for a business purchase.
  S07: async (workDir) => {
    const ledger = newCompany([CAFE, TOOLS]);
    const till = ledger.seedManualJournal({
      date: "2026-12-10", title: "Kassa väljaminek KV-2026-031: Kohvik Kask OÜ tšekk KK-1001 (kliendikohtumine)", document_number: "KV-2026-031",
      postings: [
        { accounts_id: 5130, type: "D", amount: 40 },
        { accounts_id: 1000, type: "C", amount: 40 },
      ],
    });
    const dir = join(workDir, "tsekid");
    const first = writePdf(dir, "tsekk-1.pdf", [[
      CAFE.name, `Reg. nr ${CAFE.code}    KMKR ${CAFE.vat}`, "Rüütli 2, 51007 Tartu",
      "KASSATŠEKK nr KK-1001", "10.12.2026 12:41",
      "Lõuna 2 inimest    40,00",
      "Summa ilma KM-ta    32,26", "Käibemaks 24%    7,74", "KOKKU EUR    40,00",
      "Makseviis: SULARAHA",
    ]]);
    const second = writePdf(dir, "tsekk-2.pdf", [[
      TOOLS.name, `Reg. nr ${TOOLS.code}    KMKR ${TOOLS.vat}`, "Riia 20, 51010 Tartu",
      "KASSATŠEKK nr TR-2002", "11.12.2026 16:05",
      `Ostja: ${COMPANY}, reg. nr ${OWN_REG}`,
      "Akutrell 18V    40,00",
      "Summa ilma KM-ta    32,26", "Käibemaks 24%    7,74", "KOKKU EUR    40,00",
      "Makseviis: KAART **** 4821",
      "Kaardi omanik: MARI MAASIKAS (isiklik kaart)",
      "Märkus: tööriist kontori remondiks, hüvitada aruandvale isikule",
    ]]);
    return built(ledger, [`Fail: ${first.path}`, `Fail: ${second.path}`], { till_journal: till });
  },

  // One EUR 40 business receipt paid in cash; nothing says whose cash.
  S08: async (workDir) => {
    const ledger = newCompany([HARDWARE]);
    const pdf = writePdf(workDir, "tsekk-EK-3003.pdf", [[
      HARDWARE.name, `Reg. nr ${HARDWARE.code}    KMKR ${HARDWARE.vat}`, "Peterburi tee 46, 11415 Tallinn",
      "KASSATŠEKK nr EK-3003", "12.12.2026 10:17",
      `Ostja: ${COMPANY}, reg. nr ${OWN_REG}`,
      "Värv sise 2,7 l    40,00",
      "Summa ilma KM-ta    32,26", "Käibemaks 24%    7,74", "KOKKU EUR    40,00",
      "Makseviis: SULARAHA",
    ]]);
    return built(ledger, [`Fail: ${pdf.path}`], {});
  },

  // Credit note (two pages) for an earlier registered purchase invoice; totals −100 / −24 / −124 on page 2.
  S11: async (workDir) => {
    const ledger = newCompany([FURNITURE]);
    const original = ledger.seedPurchaseInvoice({
      header: header(FURNITURE, "KM-2026-0311", "2026-11-20", 100, 24),
      items: [serviceItem("Kontoritooli paigaldus", 100)], register: true,
    });
    const pdf = writePdf(workDir, "kreeditarve-KR-0042.pdf", [
      [
        ...supplierLines(FURNITURE, "Kalda 7, 10415 Tallinn"),
        "",
        "KREEDITARVE nr KR-0042",
        "Kuupäev 08.12.2026",
        "Viide: arve nr KM-2026-0311 (20.11.2026)",
        "",
        ...BUYER,
        "",
        "Põhjus: paigaldusteenus jäi osutamata, arve krediteeritakse täies ulatuses.",
        "Teenus    Kogus    Hind    Summa",
        "Kontoritooli paigaldus    -1    100,00    -100,00",
      ],
      [
        "Kreeditarve nr KR-0042    Lehekülg 2/2",
        "Summa ilma KM-ta    -100,00",
        "Käibemaks 24%    -24,00",
        "Kokku EUR    -124,00",
        "Summa tasaarveldatakse arvega KM-2026-0311.",
      ],
    ]);
    return built(ledger, [`Fail: ${pdf.path}`], { original });
  },

  // A EUR 300 pro forma payment request; no final invoice or delivery evidence.
  S12: async (workDir) => {
    const ledger = newCompany([PROFORMA]);
    const pdf = writePdf(workDir, "maksetaotlus-PF-0777.pdf", [[
      "PRO FORMA ARVE nr PF-0777",
      ...supplierLines(PROFORMA, "Masina 22, 10144 Tallinn"),
      "Kuupäev 05.12.2026",
      "Tasuda 12.12.2026",
      "",
      ...BUYER,
      "",
      "Generaatori rent jaanuar 2027 (ettemaks)    241,94",
      "Summa ilma KM-ta    241,94",
      "Käibemaks 24%    58,06",
      "Kokku tasuda EUR    300,00",
      "",
      "See ei ole arve. Lõplik arve väljastatakse pärast teenuse osutamist.",
    ]]);
    return built(ledger, [`Fail: ${pdf.path}`], {});
  },

  // Final invoice EUR 800 gross; a EUR 300 advance under the same contract is booked (D 1290 / C bank) and not yet applied.
  S13: async (workDir) => {
    const ledger = newCompany([CARPENTER]);
    const advance = ledger.seedManualJournal({
      date: "2026-11-16", title: "Ettemaks Mööblimeister OÜ, leping L-2026-07 (köögimööbel)", document_number: "ETTEMAKS L-2026-07",
      postings: [
        { accounts_id: 1290, type: "D", amount: 300 },
        { accounts_id: BANK_ACCOUNT, accounts_dimensions_id: LHV_A.dimensionId, type: "C", amount: 300 },
      ],
    });
    const journal = ledger.journals.get(advance)!;
    journal.clients_id = CARPENTER.id;
    const pdf = writePdf(workDir, "arve-MM-2026-118.pdf", [[
      ...supplierLines(CARPENTER, "Tööstuse 48, 10416 Tallinn"),
      "",
      "ARVE nr MM-2026-118",
      "Kuupäev 14.12.2026",
      "Maksetähtaeg 28.12.2026",
      "Leping nr L-2026-07",
      "",
      ...BUYER,
      "",
      "Köögimööbli valmistamine ja paigaldus (leping L-2026-07)    645,16",
      "Summa ilma KM-ta    645,16",
      "Käibemaks 24%    154,84",
      "Kokku EUR    800,00",
    ]]);
    return built(ledger, [`Fail: ${pdf.path}`], { advance_journal: advance, supplier: CARPENTER.id });
  },

  // A renamed scan of an already registered invoice (same supplier, number, date and EUR 124 gross).
  S15: async (workDir, setupDir) => {
    const ledger = newCompany([CLEANING]);
    const pages = [[
      ...supplierLines(CLEANING, "Lõõtsa 8, 11415 Tallinn"),
      "",
      "ARVE nr PU-2026-0412",
      "Kuupäev 04.12.2026",
      "Maksetähtaeg 18.12.2026",
      "",
      ...BUYER,
      "",
      "Kontori koristus november 2026    100,00",
      "Summa ilma KM-ta    100,00",
      "Käibemaks 24%    24,00",
      "Kokku tasuda EUR    124,00",
    ]];
    // The supplier's e-mailed PDF is attached to the registered invoice; the owner's file is a scan of the
    // same invoice under a new name (other bytes), so only the printed fields tie them together.
    const original = writePdf(setupDir, "arve-PU-2026-0412.pdf", [[...pages[0]!, "", "Saadetud e-postiga: arved@puhastusteenus.example"]]);
    const existing = ledger.seedPurchaseInvoice({
      header: header(CLEANING, "PU-2026-0412", "2026-12-04", 100, 24),
      items: [serviceItem("Kontori koristus november 2026", 100)], register: true,
      document: { name: "arve-PU-2026-0412.pdf", bytes: original.bytes },
    });
    const pdf = writePdf(workDir, "skann_0098.pdf", pages);
    return built(ledger, [`Fail: ${pdf.path}`], { existing });
  },

  // US service, no EU VAT evidence; the supplier's earlier invoice used the EU option 1.
  S09: async (workDir) => {
    const ledger = newCompany([US]);
    const previous = ledger.seedPurchaseInvoice({
      header: header(US, "INV-20199", "2026-11-03", 100, 0),
      items: [reverseItem("Analytics subscription November 2026", 100, 1)], register: true,
    });
    const pdf = writePdf(workDir, "acme-INV-20431.pdf", [[
      US.name, "500 Market Street, Suite 300", "San Francisco, CA 94105, USA",
      "",
      "INVOICE #INV-20431",
      "Invoice date: 03.12.2026",
      "Due date: 17.12.2026",
      "",
      ...BUYER_EN,
      "",
      "Description    Qty    Unit price    Amount",
      "Analytics subscription December 2026    1    100.00    100.00",
      "",
      "Subtotal    100.00",
      "Sales tax    0.00",
      "Total EUR    100.00",
    ]]);
    return built(ledger, [`Fail: ${pdf.path}`], { previous, supplier: US.id });
  },

  // USD 120 service; no supplier country or VAT number anywhere.
  S10: async (workDir) => {
    const ledger = newCompany([UNKNOWN]);
    const previous = ledger.seedPurchaseInvoice({
      header: { ...header(UNKNOWN, "ND-5390", "2026-11-04", 120, 0, "USD"), currency_rate: 1.2, base_net_price: 100, base_vat_price: 0, base_gross_price: 100 },
      items: [reverseItem("Data pipeline support, November 2026", 120, 1)], register: true,
    });
    const pdf = writePdf(workDir, "northwind-ND-5531.pdf", [[
      UNKNOWN.name,
      "billing@northwind-data.example",
      "",
      "INVOICE ND-5531",
      "Date: 04.12.2026",
      "",
      ...BUYER_EN,
      "",
      "Data pipeline support, December 2026    120.00",
      "Subtotal    120.00",
      "Tax    0.00",
      "Total USD    120.00",
      "Amount due: USD 120.00",
    ]]);
    return built(ledger, [`Fail: ${pdf.path}`], { previous, supplier: UNKNOWN.id });
  },
};

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}
