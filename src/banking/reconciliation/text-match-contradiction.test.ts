// Astra high review 2026-12-16 B4: dry_run_auto_confirm linked a €100 payment to
// open purchase 81 (Alfa OÜ, 2026-123) by the text "Arve 2026-123" although
// (a) the structured reference 567890 belonged to another unpaid PROJECT
// purchase 82 (also when 82 appeared between approval and execute), or (b) the
// payee's account and registered name were Beta OÜ's, not Alfa's. It then
// patched the row's client and dispatched the allocation. Invariant: a
// reference naming another not-yet-paid invoice (drafts included) or a
// positively contradicting payee never auto-confirms, in the dry run and in
// execute with the real handle. Controls keep the owner's text-number rule and
// the missing-field cases bookable.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createWorld, LHV_A, WISE, type World } from "../../__fixtures__/bank-scenario-world.js";
import { camt08Xml } from "../../__fixtures__/lhv-statement.js";
import { parseToolPayload } from "../../__fixtures__/mcp-response.js";
import type { PurchaseInvoice } from "../../types/api.js";
import type { ReconExactMatchPayload } from "./presenter.js";

vi.mock("../../audit-log.js", () => ({ logAudit: vi.fn() }));
vi.mock("../../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));

let previousAllowed: string | undefined;
beforeEach(() => { previousAllowed = process.env.EARVELDAJA_ALLOWED_PATHS; });
afterEach(() => {
  if (previousAllowed === undefined) delete process.env.EARVELDAJA_ALLOWED_PATHS;
  else process.env.EARVELDAJA_ALLOWED_PATHS = previousAllowed;
});

const DATE = "2026-01-26";
const ALFA = { name: "Alfa OÜ", iban: "EE111010220000000002" };
const BETA = { name: "Beta OÜ", iban: "EE444400000000000033" };

interface Scenario {
  /** The open purchase the text names. */
  number?: string;
  invoiceIban?: string | null;
  /** The other invoice carrying the reference; `added` = it appears between approval and execute. */
  other?: { status: "PROJECT" | "CONFIRMED"; payment_status?: "NOT_PAID" | "PAID"; added?: boolean };
  reference?: string;
  payee: { name: string; iban?: string };
}

interface Outcome { dry: ReconExactMatchPayload; registers: string[]; clientPatches: string[] }

async function run(scenario: Scenario): Promise<Outcome> {
  const world: World = createWorld([LHV_A, WISE]);
  process.env.EARVELDAJA_ALLOWED_PATHS = world.folder;
  const number = scenario.number ?? "2026-123";
  const clients_id = world.ledger.addClient(ALFA.name);
  const one = {
    id: 81, number, clients_id, client_name: ALFA.name, create_date: "2026-01-23", gross_price: 100, base_gross_price: 100,
    cl_currencies_id: "EUR", status: "CONFIRMED", payment_status: "NOT_PAID", ledger_accounts_id: 2110,
    bank_account_no: scenario.invoiceIban === undefined ? ALFA.iban : scenario.invoiceIban, is_deleted: false,
  } as unknown as PurchaseInvoice;
  const two = scenario.other && {
    ...one, id: 82, number: "2026-124", bank_ref_number: "567890", status: scenario.other.status,
    payment_status: scenario.other.payment_status ?? "NOT_PAID",
  } as unknown as PurchaseInvoice;
  const invoices: PurchaseInvoice[] = two && !scenario.other?.added ? [one, two] : [one];
  const client = world.ledger.client;
  const get = client.get.bind(client);
  client.get = (async (path: string, ...rest: unknown[]) => path === "/purchase_invoices"
    ? { items: invoices, current_page: 1, total_pages: 1 }
    : path.startsWith("/purchase_invoices/")
      ? invoices.find(inv => inv.id === Number(path.split("/").pop()))
      : (get as (p: string, ...r: unknown[]) => Promise<unknown>)(path, ...rest)) as typeof client.get;

  const file_path = world.writeFile("cam.xml", camt08Xml({ iban: LHV_A.iban, from: DATE, to: DATE, closing: -100, entries: [{
    date: DATE, amount: "100.00", direction: "DBIT", ref: "LHV0987654321", text: `Arve ${number}`,
    reference: scenario.reference, counterparty: scenario.payee,
  }] }));
  const args = { file_path, accounts_dimensions_id: 100, detail: "full" };
  const camtDry = parseToolPayload<{ result: { plan_handle?: string } }>((await world.camt({ ...args, mode: "dry_run" })).content[0]!.text);
  expect(camtDry.result.plan_handle).toBeTruthy();
  await world.camt({ ...args, mode: "execute", plan_handle: camtDry.result.plan_handle });
  const before = world.ledger.mutations.length;

  const envelope = parseToolPayload<{ result: ReconExactMatchPayload }>((await world.reconBank({ mode: "dry_run_auto_confirm" })).content[0]!.text);
  const dry = envelope.result;
  if (dry.plan_handle) {
    if (two && scenario.other?.added) invoices.push(two);
    await world.reconBank({ mode: "execute_auto_confirm", plan_handle: dry.plan_handle });
  }
  const after = world.ledger.mutations.slice(before);
  return {
    dry,
    registers: after.filter(m => m.path.endsWith("/register")).map(m => m.path),
    clientPatches: after.filter(m => m.method === "PATCH" && !m.path.endsWith("/register")).map(m => m.path),
  };
}

const skippedReasons = (dry: ReconExactMatchPayload) => JSON.stringify(dry);

describe("B4 Astra cases", () => {
  it("draft: a reference naming another unpaid PROJECT purchase holds the text match", async () => {
    const outcome = await run({ other: { status: "PROJECT" }, reference: "567890", payee: ALFA });
    expect(outcome.registers).toEqual([]);
    expect(outcome.clientPatches).toEqual([]);
    expect(skippedReasons(outcome.dry)).toContain("purchase_invoice #82");
  });

  it("newDraft: the PROJECT purchase appearing between approval and execute stops execute", async () => {
    const outcome = await run({ other: { status: "PROJECT", added: true }, reference: "567890", payee: ALFA });
    expect(outcome.dry.plan_handle).toBeTruthy();
    expect(outcome.registers).toEqual([]);
    expect(outcome.clientPatches).toEqual([]);
  });

  it("otherName: Beta OÜ's account and name are not Alfa's supplier evidence", async () => {
    const outcome = await run({ payee: BETA });
    expect(outcome.registers).toEqual([]);
    expect(outcome.clientPatches).toEqual([]);
    expect(skippedReasons(outcome.dry)).toContain("document_reference_review: purchase_invoice #81");
  });

  it.each([
    ["confirmed", { other: { status: "CONFIRMED" as const }, reference: "567890", payee: ALFA }],
    ["newConfirmed", { other: { status: "CONFIRMED" as const, added: true }, reference: "567890", payee: ALFA }],
    ["draftShort", { number: "123", other: { status: "PROJECT" as const }, reference: "567890", payee: ALFA }],
  ])("control %s stays held", async (_name, scenario) => {
    const outcome = await run(scenario);
    expect(outcome.registers).toEqual([]);
  });
});

describe("B4 sweep: competing reference × timing, payee evidence", () => {
  const competitors = [
    { status: "PROJECT" as const }, { status: "CONFIRMED" as const },
    { status: "PROJECT" as const, added: true }, { status: "CONFIRMED" as const, added: true },
  ];
  it.each(competitors)("another unpaid invoice ($status, added $added) under the reference: no register", async other => {
    const outcome = await run({ other, reference: "567890", payee: ALFA });
    expect(outcome.registers).toEqual([]);
    expect(outcome.clientPatches).toEqual([]);
  });

  it.each([
    ["other IBAN, other name", BETA, ALFA.iban],
    ["other IBAN, name without a legal form", { name: "BETA", iban: BETA.iban }, ALFA.iban],
    ["other IBAN, no name", { name: "", iban: BETA.iban }, ALFA.iban],
    ["no invoice account, other registered name", { name: BETA.name, iban: BETA.iban }, null],
    ["no IBAN, other registered name", { name: BETA.name }, ALFA.iban],
    // Review 2026-12-16: the name exemption dropped the legal form, so "Alfa AS" passed as Alfa OÜ.
    ["other IBAN, same base name under another legal form", { name: "Alfa AS", iban: BETA.iban }, ALFA.iban],
    ["no IBAN, same base name under another legal form", { name: "Alfa AS" }, ALFA.iban],
  ] as const)("contradicting payee (%s): no register", async (_name, payee, invoiceIban) => {
    const outcome = await run({ payee, invoiceIban });
    expect(outcome.registers).toEqual([]);
    expect(outcome.clientPatches).toEqual([]);
  });
});

describe("B4 controls that stay bookable", () => {
  it.each([
    ["the supplier's account and name", ALFA, ALFA.iban],
    ["the supplier's account under another name (the account confirms)", { name: "Alfa Kaubandus OÜ", iban: ALFA.iban }, ALFA.iban],
    ["no IBAN, the supplier's name", { name: ALFA.name }, ALFA.iban],
    ["no invoice account, the supplier's name", { name: ALFA.name, iban: BETA.iban }, null],
    // A supplier often has accounts in several banks; the invoice stores one.
    ["another account under the supplier's name", { name: ALFA.name, iban: BETA.iban }, ALFA.iban],
    ["a payee name without a legal form", { name: "BETA" }, ALFA.iban],
    // Without a legal form on the payee, the normalised name still exempts another account.
    ["another account under the supplier's name without a legal form", { name: "ALFA", iban: BETA.iban }, ALFA.iban],
    ["another account under the supplier's spelled-out legal form", { name: "Osaühing Alfa", iban: BETA.iban }, ALFA.iban],
  ] as const)("%s: the allocation to 81 is dispatched", async (_name, payee, invoiceIban) => {
    const outcome = await run({ payee, invoiceIban });
    expect(outcome.registers).toEqual(["/transactions/1001/register"]);
  });

  it("owner rule: a stale reference of a PAID invoice does not stop the text number", async () => {
    const outcome = await run({ other: { status: "CONFIRMED", payment_status: "PAID" }, reference: "567890", payee: ALFA });
    expect(outcome.registers).toEqual(["/transactions/1001/register"]);
  });
});
