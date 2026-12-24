import { describe, expect, it } from "vitest";
import { GOLDEN_CASES } from "../__fixtures__/camt-marker-golden.js";
import {
  buildDuplicateLookup, buildPossibleDuplicateLookup, extractCamtDescriptionMetadata, findDuplicateTransactionIds, findPossibleDuplicateMatches, isTrustedCamtDescriptionMetadata,
  renderCamtDescriptionDetailed, renderCamtDescriptionIbanOmitted, renderCamtDescriptionLegacyCut, renderEarlierStateTreasuryDescriptions,
  stripCamtDescriptionMetadata, trimCamtDescriptionToBudget,
} from "./duplicate-identity.js";
import { findCrossSourceMatches } from "./day-reconciliation.js";
import { computeCamtImportProjection } from "./projection.js";
import { computeExactMatchProjection } from "../banking/reconciliation/duplicate-policy.js";
import type { CamtParseResult, ParsedCamtEntry, Transaction } from "./types.js";
import type { BankAccount, PurchaseInvoice, SaleInvoice } from "../types/api.js";

// The state treasury's payment text: a 20-digit RKID token, the paying body, the invoice number and its date. Synthetic digits and names.
const DIM = 77;
const OWN = "EE382200221020145685";
const TREASURY_IBAN = "EE932200221023778606";
const TOKEN = "RKID:12345678901234567890 ";
const REST = "NÄIDIS- JA DIGIMIN 2026 15 02.03.2026";
const entry = (overrides: Partial<ParsedCamtEntry> = {}): ParsedCamtEntry => ({
  ...GOLDEN_CASES.issue_example!, direction: "CRDT", counterparty_iban: TREASURY_IBAN, counterparty_name: "RAHANDUSMINISTEERIUM",
  reference_number: undefined, end_to_end_id: undefined, instruction_id: undefined, bank_reference: "C8A32C96CA5FF1118B0F000000000001",
  description: TOKEN + REST, duplicate: false, duplicate_transaction_ids: [], ...overrides,
});
const lhv = (overrides: Partial<ParsedCamtEntry> = {}) => entry({
  source: "lhv", settlement_time: "2026-03-10T10:11:12+02:00", bank_reference: "0F0F0F0F-0F0F-0F0F-0F0F-0F0F0F0F0F0F", ...overrides,
});
/** As the API returns it: the bank reference and IBAN only in the marker. */
const stored = (e: ParsedCamtEntry, description: string | undefined, overrides: Partial<Transaction> = {}): Transaction => ({
  id: 501, status: "PROJECT", accounts_dimensions_id: DIM, type: e.direction === "CRDT" ? "D" : "C", amount: e.amount, date: e.date,
  cl_currencies_id: e.currency, bank_ref_number: null, bank_account_no: null, bank_account_name: e.counterparty_name ?? null,
  ref_number: e.reference_number ?? null, description, ...overrides,
} as Transaction);
const project = (entries: ParsedCamtEntry[], ledger: Transaction[]) => computeCamtImportProjection({
  loaded: { entries, statement_metadata: { iban: OWN, period: {} }, summary: {} } as CamtParseResult,
  accountsDimensionsId: DIM, dateFrom: undefined, dateTo: undefined, ledgerTransactions: ledger,
  journalCoverage: { journals: [], accountId: 1020, bankAccounts: [{ iban_code: OWN, account_no: OWN } as BankAccount], accountDimensions: [],
    interAccountResolver: () => ({ resolveInterAccount: () => ({ status: "none" }), hasOtherLabelledInterAccount: () => false }) },
  resolveClient: async () => ({}), reportProgress: async () => {},
});
const text = (description: string | undefined) => stripCamtDescriptionMetadata(description);

describe("a state treasury text that does not fit gives up its RKID digits first", () => {
  it("keeps the invoice number, the date and a verifiable marker with the IBAN", async () => {
    const e = entry();
    const rendering = renderCamtDescriptionDetailed(e.description, e);
    expect(text(rendering.description)).toBe(`RKID ${REST}`);
    expect(rendering.truncated).toEqual({ stored_length: REST.length + 5, full_length: TOKEN.length + REST.length });
    expect(isTrustedCamtDescriptionMetadata(stored(e, rendering.description))).toBe(true);
    // The import may leave out a proven outside IBAN to save text; here it is what proves the treasury.
    const [created] = (await project([e], [])).descriptors;
    expect(text(created!.payload.description as string)).toBe(`RKID ${REST}`);
    expect(extractCamtDescriptionMetadata(created!.payload.description as string).bank_account_no).toBe(TREASURY_IBAN);
  });

  it("leaves a text that fits, and any other text, exactly as before", () => {
    const short = entry({ description: `${TOKEN}AMET 7 02.03.2026`, counterparty_iban: undefined });
    expect(text(renderCamtDescriptionDetailed(short.description, short).description)).toBe(short.description);
    for (const description of [`Makse ${TOKEN}${REST}`, `RKID:123 ${REST} ${REST}`, `${REST} ${REST} ${REST}`]) {
      const other = entry({ description });
      expect(renderCamtDescriptionDetailed(description, other).description).toBe(renderCamtDescriptionLegacyCut(description, other));
    }
  });

  it("then shortens the body's name, never the number and the date", () => {
    expect(trimCamtDescriptionToBudget(TOKEN + REST, REST.length + 5)).toBe(`RKID ${REST}`);
    expect(trimCamtDescriptionToBudget(TOKEN + REST, REST.length + 4)).toBe("RKID NÄIDIS- JA DIGI.. 2026 15 02.03.2026");
    expect(trimCamtDescriptionToBudget(TOKEN + REST, 30)).toBe("RKID NÄID.. 2026 15 02.03.2026");
    // A space at the cut goes too.
    expect(trimCamtDescriptionToBudget(TOKEN + REST, 34)).toBe("RKID NÄIDIS-.. 2026 15 02.03.2026");
    expect(trimCamtDescriptionToBudget(TOKEN + REST, 26)).toBe("RKID .. 2026 15 02.03.2026");
    // Everything from the first word with a digit is kept, not only the last number.
    expect(trimCamtDescriptionToBudget(`${TOKEN}NÄIDISMIN KO-10 osa 24/2 02.03.2026`, 34)).toBe("RKID N.. KO-10 osa 24/2 02.03.2026");
  });

  it.each([
    ["the number and the date do not fit", REST, 25],
    ["the text does not end with the date", `${REST} lisa`, 38],
    ["the date is not complete", "NÄIDIS- JA DIGIMIN 2026 15 02.03.20", 30],
    ["the date does not exist", "NÄIDIS- JA DIGIMIN 2026 15 02.13.2026", 30],
    ["the text has no name", "2026 15 AB 2026 16 02.03.2026", 28],
    ["the name says the number is no invoice number", "NÄIDISMINISTEERIUM LEPING 15 02.03.2026", 30],
    ["the name says it is a refund", "NÄIDISMINISTEERIUM TAGASTUS 15 02.03.2026", 30],
    ["the name says it is a state fee", "NÄIDISMINISTEERIUM RIIGILÕIV 15 02.03.2026", 30],
  ])("cuts from the end as before when %s", (_name, rest, budget) => {
    expect(trimCamtDescriptionToBudget(TOKEN + rest, budget)).toBe(rest.slice(0, budget).trimEnd());
  });

  it("drops trailing text parts before it cuts", () => {
    expect(trimCamtDescriptionToBudget(`${REST} | lisa`, 40)).toBe(REST);
    expect(trimCamtDescriptionToBudget(`${TOKEN}${REST} | lisa`, 40)).toBe(REST);
  });
});

const EARLIER = ["cut with its token (0.61.0)", "stored without the token", "stored with RKID, else without it", "stored with a shortened name"];

it("lists every earlier form of a state treasury text", () => {
  const texts = (e: ParsedCamtEntry) => renderEarlierStateTreasuryDescriptions(e.description, e).map(text);
  expect(texts(lhv())).toEqual([`${TOKEN}NÄID`, "NÄIDIS- JA DIGIMIN 2026 15 02.", "NÄIDIS- JA DIGIMIN 2026 15 02.", "RKID NÄID.. 2026 15 02.03.2026"]);
  expect(texts(entry()).slice(1, 3)).toEqual([REST, `RKID ${REST}`]);
  expect(texts(lhv({ description: REST }))).toEqual([]);
});

describe.each([
  ["CAMT", entry()],
  ["CAMT with several text parts", entry({ description: `${TOKEN}NÄIDISMIN 2026 15 | 02.03.2026 | selgitus` })],
  ["CAMT with a long name", entry({ description: `${TOKEN}NÄIDIS- JA KOMMUNIKATSIOONIMINISTEERIUM 2026 15 02.03.2026` })],
  ["CAMT that just fits whole", entry({ description: `${TOKEN}NÄIDISMIN 1024 2 02.03.2026` })],
  ["CAMT that just fits whole beside the long marker", entry({ description: `${TOKEN}NÄIDISMI 2 02.03.2026`, counterparty_iban: undefined, bank_reference: "C8A32C96CA5FF1118B0F000000000001C8A32C96CA5FF1" })],
  ["LHV MCP", lhv()],
  ["LHV MCP with a short name", lhv({ description: `${TOKEN}NÄIDISAMET 1024 02.03.2026` })],
  ["LHV MCP that says it is a refund", lhv({ description: `${TOKEN}NÄIDISMINISTEERIUM TAGASTUS 15 02.03.2026` })],
] as const)("re-import of a state treasury row: %s", (_name, e) => {
  const forms = {
    "stored now": renderCamtDescriptionDetailed(e.description, e).description,
    ...Object.fromEntries(renderEarlierStateTreasuryDescriptions(e.description, e).map((description, index) => [EARLIER[index]!, description])),
    ...(e.source === "lhv" ? {} : {
      "stored before the text trim": renderCamtDescriptionLegacyCut(e.description, e),
      "stored whole by the last release, without the IBAN": renderCamtDescriptionIbanOmitted(e.description, e),
    }),
  };
  // A long text never fitted whole, even without the IBAN.
  it.each(Object.entries(forms).filter(([, description]) => description !== undefined))("recognises the row %s", async (_form, description) => {
    const direct = stored(e, description, { bank_ref_number: e.bank_reference!,
      // An `x=i` row is stored without the IBAN.
      bank_account_no: extractCamtDescriptionMetadata(description).iban_omitted ? null : e.counterparty_iban! });
    for (const row of [stored(e, description), direct, stored(e, description, { status: "CONFIRMED", clients_id: 9 })]) {
      expect(findDuplicateTransactionIds(e, buildDuplicateLookup([row], DIM), new Set(), DIM)).toEqual([501]);
      // By the exact key alone too: a repeated bank reference turns the reference lookup off.
      expect(findDuplicateTransactionIds(e, buildDuplicateLookup([row], DIM), new Set([e.bank_reference!]), DIM)).toEqual([501]);
      const projection = await project([e], [row]);
      expect(projection.descriptors).toEqual([]);
      expect(projection.skipped).toEqual([expect.objectContaining({ duplicate_transaction_ids: [501] })]);
    }
  });

  it("does not take another payment's shortened row for this one", () => {
    const other = { ...e, bank_reference: `${e.bank_reference!.slice(0, -1)}2` };
    const row = stored(other, renderCamtDescriptionDetailed(other.description, other).description);
    expect(findDuplicateTransactionIds(e, buildDuplicateLookup([row], DIM), new Set(), DIM)).toEqual([]);
  });
});

describe("a state treasury row of the other source", () => {
  const outcome = (entries: ParsedCamtEntry[], ledger: Transaction[]) => {
    const result = findCrossSourceMatches({ entries, ledger, dimension: DIM, consumed: new Set(), closingDate: "2026-12-31" });
    return entries.map(item => result.matches.has(item) ? "match" : result.ambiguous.get(item)?.kind ?? "create");
  };
  // No counterparty: only the text can tell.
  const nameless = { counterparty_name: undefined, counterparty_iban: undefined };

  it.each([[entry(), lhv()], [lhv(), entry()], [entry(nameless), lhv(nameless)], [lhv(nameless), entry(nameless)]] as const)("is never created again, in whatever form it is stored", (first, second) => {
    for (const description of [renderCamtDescriptionDetailed(first.description, first).description, ...renderEarlierStateTreasuryDescriptions(first.description, first)]) {
      expect(outcome([second], [stored(first, description)])).toEqual([text(description) === TOKEN + REST ? "match" : "possible_duplicate"]);
    }
  });

  it("agrees by its text with a shortened name, but not with another name or number", () => {
    const agreed = (description: string) => {
      const second = entry({ ...nameless, description });
      const row = stored(lhv(nameless), renderCamtDescriptionDetailed(TOKEN + REST, lhv(nameless)).description);
      return findCrossSourceMatches({ entries: [second], ledger: [row], dimension: DIM, consumed: new Set(), closingDate: "2026-12-31" }).ambiguous.get(second)?.identity_agreed ?? false;
    };
    expect([TOKEN + REST, `${TOKEN}TEINE AMET 2026 15 02.03.2026`, `${TOKEN}NÄIDIS- JA DIGIMIN 2026 16 02.03.2026`].map(agreed)).toEqual([true, false, false]);
  });

  it("never proves a payment whose whole text looks like another one's shortened text", () => {
    const shortened = "RKID NÄID.. 2026 15 02.03.2026";
    const row = { ...stored(entry(nameless), shortened), description: `${shortened}\n[source_direction=CRDT]` };
    const plain = lhv({ ...nameless, description: shortened, bank_reference: "0F0F0F0F-0F0F-0F0F-0F0F-0F0F0F0F0F0E" });
    expect(outcome([lhv(nameless), plain], [row])).not.toContain("match");
  });

  it.each([REST, `RKID ${REST}`])("agrees by its text without the token, and never proves a payment whose own text lacks it (%s)", (shortened) => {
    const row = { ...stored(entry(nameless), shortened), description: `${shortened}\n[source_direction=CRDT]` };
    const withToken = lhv(nameless);
    const result = findCrossSourceMatches({ entries: [withToken], ledger: [row], dimension: DIM, consumed: new Set(), closingDate: "2026-12-31" });
    expect(result.ambiguous.get(withToken)).toMatchObject({ kind: "possible_duplicate", identity_agreed: true });
    const plain = lhv({ ...nameless, description: REST, bank_reference: "0F0F0F0F-0F0F-0F0F-0F0F-0F0F0F0F0F0E" });
    expect(outcome([withToken, plain], [row])).not.toContain("match");
    // The row stored without any trace of the token could be either payment; "RKID …" is only the first one's text.
    expect(outcome([withToken, plain], [row])).toEqual(shortened === REST ? ["possible_duplicate", "possible_duplicate"] : ["possible_duplicate", "create"]);
  });
});

// Review 2026-12-24: from the statement to the match, with 1024 and 1024/2 open for the same amount.
describe("an imported state treasury receipt is matched only by its whole invoice number and date", () => {
  const sale = (id: number, number: string): SaleInvoice => ({
    id, number, clients_id: 801, client_name: "Näidisamet", gross_price: 610, base_gross_price: 610, payment_status: "NOT_PAID", status: "CONFIRMED",
    cl_currencies_id: "EUR", sale_invoice_type: "INVOICE", create_date: "2026-03-02",
  } as SaleInvoice);
  const sales = [sale(501, "1024"), sale(502, "1024/2")];
  const received = (source: "camt" | "lhv", description: string) =>
    (source === "lhv" ? lhv : entry)({ amount: 610, currency: "EUR", date: "2026-03-10", description });
  const match = (payload: object, open = sales, threshold = 90) => {
    const row = { ...payload, id: 1, status: "PROJECT", is_deleted: false, bank_ref_number: null, bank_account_no: null } as unknown as Transaction;
    const projection = computeExactMatchProjection([row], open, [], threshold, [], open, undefined, new Set([700]));
    return projection.confirms[0]?.invoiceId ?? projection.skipped[0]?.reason;
  };
  const created = async (e: ParsedCamtEntry) => (await project([e], [])).descriptors[0]!.payload;
  const matched = async (source: "camt" | "lhv", description: string) => match(await created(received(source, description)));

  it.each([
    ["lhv", "TERVISEAMET ARVE 1024 2 02.03.2026"], ["lhv", "KAITSEMINISTEERIUM ARVE 1024 2 02.03.2026"], ["lhv", "NÄIDIS- JA TEADUSMINIST 1024 2 02.03.2026"],
    ["lhv", "AMET ARVE 1024 2 02.03.2026"], ["lhv", "NÄIDISMIN 1024 2 02.03.2026"],
    ["camt", "NÄIDIS- JA KOMMUNIKATSIOONIMINISTEERIUM ARVE 1024 2 02.03.2026"], ["camt", "NÄIDIS- JA KOMMUNIKATSIOONIMINISTRI AMET 1024 2 02.03.2026"],
    ["camt", "TERVISEAMET ARVE 1024 2 02.03.2026"], ["camt", "NÄIDISMIN 1024 2 02.03.2026"],
  ] as const)("%s, confirms the longer number, the name shortened or not: %s", async (source, body) => {
    expect(await matched(source, TOKEN + body)).toBe(502);
    expect(await matched(source, TOKEN + body.replace("1024 2", "1024"))).toBe(501);
  });

  it.each([
    ["lhv", "NÄIDISMINISTEERIUM LEPING 1024 2 02.03.2026"], ["lhv", "NÄIDISMINISTEERIUM TAGASTUS 1024 02.03.2026"],
    ["lhv", "NÄIDISMINISTEERIUM ARVED 1024 2, 1025, 1026 02.03.2026"], ["lhv", "NÄIDISMINISTEERIUM ARVE 1024 02.03.2026 lisa ja muud"],
    ["camt", "NÄIDIS- JA KOMMUNIKATSIOONIMINISTEERIUM ARVE 1024 2 02.03.2026 lisa"],
  ] as const)("%s, holds a text whose number and date cannot both be kept: %s", async (source, body) => {
    expect(await matched(source, TOKEN + body)).toMatch(/^state_treasury_review: /);
  });

  // What followed the invoice's date is gone from the stored text, which reads like a whole one.
  const LOST = "TAGASTAMINE, osaline makse lepingu 77 alusel";
  it.each([
    ["lhv", "cut at the space after the date", `${TOKEN}NÄIDISAME ARVE 1024 02.03.2026 ${LOST}`, "NÄIDISAME ARVE 1024 02.03.2026"],
    ["camt", "cut at the space after the date", `${TOKEN}NÄIDIS- JA KOMMUNIKATSIOONIAMET. ARVE 1024 02.03.2026 ${LOST}`, "NÄIDIS- JA KOMMUNIKATSIOONIAMET. ARVE 1024 02.03.2026"],
    ["camt", "cut one character before the limit", `${TOKEN}NÄIDIS- JA KOMMUNIKATSIOONIAMET ARVE 1024 02.03.2026 ${LOST}`, "NÄIDIS- JA KOMMUNIKATSIOONIAMET ARVE 1024 02.03.2026"],
    ["camt", "cut inside the lost text", `${TOKEN}NÄIDISAMET ARVE 1024 02.03.2026 selgitus: ${LOST}`, "NÄIDISAMET ARVE 1024 02.03.2026 selgitus: TAGASTAMINE"],
    ["lhv", "without the token", `NÄIDISAME ARVE 1024 02.03.2026 ${LOST}`, "NÄIDISAME ARVE 1024 02.03.2026"],
    ["camt", "whole text parts dropped, without the token", `NÄIDISAMET ARVE 1024 02.03.2026 | ${LOST}`, "NÄIDISAMET ARVE 1024 02.03.2026"],
  ] as const)("%s, holds a text that lost its end: %s", async (source, _name, description, kept) => {
    const payload = await created(received(source, description));
    expect(text(payload.description as string)).toBe(kept);
    expect(match(payload)).toMatch(kept.includes("TAGAST") ? /refund/ : /^state_treasury_review: .*bank statement/);
  });

  it("holds a row that an earlier version stored without its end", async () => {
    const holds = async (source: "camt" | "lhv", description: string, form: number, kept: string) => {
      const e = received(source, description);
      const earlier = renderEarlierStateTreasuryDescriptions(description, e)[form];
      expect(text(earlier)).toBe(kept);
      expect(match({ ...await created(e), description: earlier })).toMatch(/^state_treasury_review: .*bank statement/);
    };
    await holds("camt", `${TOKEN}NÄIDISAMET 1024 02.03.2026 ${LOST}`, 0, `${TOKEN}NÄIDISAMET 1024 02.03.2026`);
    await holds("camt", `${TOKEN}NÄIDISAMETI 1024 02.03.2026 ${LOST}`, 0, `${TOKEN}NÄIDISAMETI 1024 02.03.2026`);
    for (const name of ["AMET", "AMETIKE"]) await holds("camt", `${TOKEN}${name} 1024 02.03.2026  ${LOST} | ${LOST}`, 0, `${TOKEN}${name} 1024 02.03.2026  ${LOST}`.slice(0, 53).trimEnd());
    await holds("camt", `${TOKEN}AMET 1024 02.03.2026 | ${LOST}`, 0, `${TOKEN}AMET 1024 02.03.2026`);
    await holds("camt", `${TOKEN}NÄIDISAMET ARVE 1024 02.03.2026 | ${LOST}`, 1, "NÄIDISAMET ARVE 1024 02.03.2026");
  });

  // Second review 2026-12-24.
  it("confirms a text that may have lost its end by no other rule either", async () => {
    const e = { ...received("camt", `${TOKEN}AMET 2026 99 02.03.2026 koolituskulude korrigeerimine TAGASTAMINE`), reference_number: "77" };
    const row = { ...await created(e), clients_id: null };
    const referenced = [{ ...sales[0]!, bank_ref_number: "77" }];
    expect(match(row, referenced)).toMatch(/^state_treasury_review: .*bank statement/);
    // Nor to the ministry's own invoice, nor above the default confidence.
    const own = [{ ...referenced[0]!, clients_id: 700 }];
    for (const threshold of [90, 95]) expect(match({ ...row, clients_id: 700 }, own, threshold)).toMatch(/^state_treasury_review: .*bank statement/);
    expect(match({ ...row, clients_id: 700, description: "Makse\n[source_direction=CRDT]" }, own, 95)).toBe(501);
  });

  it.each([
    ["two spaces before the lost end", `${TOKEN}NÄIDIS- JA KOMMUNIKATSIOONIAME ARVE 1024 02.03.2026  TAGASTAMINE`],
    ["a text with RKID but no digits", `RKID NÄIDISAMET ARVE 1024 02.03.2026 | ${LOST}`],
    ["a longer one", `RKID NÄIDIS- JA MUU AMET ARVE 1024 02.03.2026 | ${LOST}`],
    ["a part dropped just below the limit", `NÄIDIS- JA KULTUURIAMET ARVE 1024 02.03.2026 | ${LOST}`],
  ])("holds a new row that lost its end below 149 characters: %s", async (_name, description) => {
    const payload = await created(received("camt", description));
    expect(text(payload.description as string)).toMatch(/ARVE 1024 02\.03\.2026$/);
    expect((payload.description as string).length).toBeLessThan(149);
    expect(match(payload)).toMatch(/^state_treasury_review: .*bank statement/);
  });

  it("keeps the bare word RKID beside a cut text of no row, also without a bank reference", () => {
    const e = entry({ bank_reference: undefined, description: `RKID NÄIDIS- JA KOMMUNIKATSIOONIMINISTEERIUM NING MUUD ASUTUSED JA AMETID ARVE 1024 02.03.2026 ${LOST}` });
    const now = renderCamtDescriptionDetailed(e.description, e).description;
    expect(text(now)).toMatch(/^NÄIDIS- .* ARVE 1024 02\.03\.2026/);
    for (const description of [now, ...renderEarlierStateTreasuryDescriptions(e.description, e)]) {
      expect(findPossibleDuplicateMatches(e, buildPossibleDuplicateLookup([stored(e, description)], DIM))[0]?.match_reasons).toContain("description");
    }
  });

  it("warns about a possible duplicate in whatever form a row without a bank reference is stored", () => {
    const e = entry({ bank_reference: undefined, counterparty_name: undefined, description: `${TOKEN}${"A".repeat(49)} 1024 02.03.2026` });
    const now = renderCamtDescriptionDetailed(e.description, e).description;
    expect(text(now)).toBe(`RKID ${"A".repeat(49)} 1024 02.03.2026`);
    for (const description of [now, ...renderEarlierStateTreasuryDescriptions(e.description, e)]) {
      expect(findPossibleDuplicateMatches(e, buildPossibleDuplicateLookup([stored(e, description)], DIM))).toEqual([expect.objectContaining({ id: 501, match_reasons: ["description"] })]);
    }
  });

  it("does not take the length for a cut when the marker shows a whole text", async () => {
    const paid = async (overrides: Partial<ParsedCamtEntry>, number: string) => {
      const e = entry({ amount: 610, currency: "EUR", direction: "DBIT", settlement_time: "2026-03-10T10:11:12+02:00", ...overrides });
      const payload = await created(e);
      expect((payload.description as string).length).toBeGreaterThanOrEqual(147);
      const invoice = { id: 601, number, clients_id: 801, client_name: "Näidisamet", gross_price: 610, base_gross_price: 610, payment_status: "NOT_PAID",
        status: "CONFIRMED", cl_currencies_id: "EUR", create_date: "2026-03-02" } as PurchaseInvoice;
      const row = { ...payload, id: 1, status: "PROJECT", is_deleted: false, clients_id: 700, bank_ref_number: null, bank_account_no: null } as unknown as Transaction;
      const projection = computeExactMatchProjection([row], [], [invoice], 90, [invoice], [], undefined, new Set([700]));
      return projection.confirms[0]?.invoiceId ?? projection.skipped[0]?.reason;
    };
    expect(await paid({ description: "Arve nr. 11562662", instruction_id: "72" }, "11562662")).toBe(601);
    expect(await paid({ description: "Arve nr. 1156266200001", reference_number: "2800000001", structured_reference: true }, "1156266200001")).toBe(601);
  });

  it("still confirms a whole text, also near the storage limit when the marker or the shortened token shows that it is whole", async () => {
    for (const [source, description, length] of [
      ["camt", "ARVE 1024 02.03.2026", 135], ["camt", "NÄIDISAMETI KANTSELEI ARVE 1024 02.03.2026", 150], ["lhv", "ARVE 1024 02.03.2026", 149], ["lhv", "ARVE 1024, 02.03.2026", 150],
      ["camt", `${TOKEN}1024 02.03.2026`, 149], ["camt", `${TOKEN}NÄIDISAMET 1024 02.03.2026`, 146], ["camt", `${TOKEN}AMET JA MUUD NÄIDISED 1024 02.03.2026`, 150],
      ["camt", "RKID NÄIDISAMET JA MUUD NÄIDISED ASUTUSED 1024 02.03.2026", 150],
      ["lhv", `${TOKEN}AMET 1024 02.03.2026`, 145], ["lhv", `${TOKEN}NÄIDISAMET 1024 02.03.2026`, 150],
    ] as const) {
      const payload = await created(received(source, description));
      expect.soft([(payload.description as string).length, match(payload)], payload.description as string).toEqual([length, 501]);
    }
  });
});
