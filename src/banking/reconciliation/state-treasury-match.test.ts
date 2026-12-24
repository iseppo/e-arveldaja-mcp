import { describe, expect, it } from "vitest";
import { computeExactMatchProjection } from "./duplicate-policy.js";
import { exactMatchFingerprint } from "./projection.js";
import type { PurchaseInvoice, SaleInvoice, Transaction } from "../../types/api.js";
import { withSignedCamtMarker } from "../../__fixtures__/camt-marker.js";
import { STATE_TREASURY_IBANS, STATE_TREASURY_REGISTRY_CODE, stateTreasuryClientIds } from "../state-treasury.js";

// All names, numbers and references are made up; only the treasury's own published identifiers are real.
const TREASURY = 700;
const BODY = 801;
const OTHER_BODY = 802;
const RKID = "RKID:12345678901234567890";
const IBAN = STATE_TREASURY_IBANS[0]!;
const IDS = new Set([TREASURY]);

function row(overrides: Partial<Transaction> = {}, direction: "CRDT" | "DBIT" = "CRDT"): Transaction {
  return withSignedCamtMarker({
    id: 1, status: "PROJECT", is_deleted: false, type: "D", amount: 610, date: "2026-03-10",
    accounts_dimensions_id: 9, cl_currencies_id: "EUR", clients_id: TREASURY,
    bank_account_name: "RAHANDUSMINISTEERIUM", bank_account_no: null, ref_number: null,
    description: `${RKID} NÄIDISMIN 2026 15 02.03.2026`,
    ...overrides,
  } as unknown as Transaction & { date: string }, direction) as Transaction;
}
const outgoing = (overrides: Partial<Transaction> = {}) => row({ description: "Arve nr. 90400222", ref_number: "2800000001", ...overrides }, "DBIT");

function sale(overrides: Partial<SaleInvoice> = {}): SaleInvoice {
  return {
    id: 501, number: "2026_15", clients_id: BODY, client_name: "Näidisamet", gross_price: 610, base_gross_price: 610,
    payment_status: "NOT_PAID", status: "CONFIRMED", cl_currencies_id: "EUR", sale_invoice_type: "INVOICE", create_date: "2026-03-02", ...overrides,
  } as SaleInvoice;
}
function purchase(overrides: Partial<PurchaseInvoice> = {}): PurchaseInvoice {
  return {
    id: 601, number: "90400222", clients_id: BODY, client_name: "Näidisamet", gross_price: 610, base_gross_price: 610,
    payment_status: "NOT_PAID", status: "CONFIRMED", cl_currencies_id: "EUR", bank_account_no: "EE471000001020145685", create_date: "2026-03-02", ...overrides,
  } as PurchaseInvoice;
}
function project(txs: Transaction[], sales: SaleInvoice[], purchases: PurchaseInvoice[] = [], opts: { threshold?: number; ids?: ReadonlySet<number> } = {}) {
  const open = <T extends { payment_status?: string | null; status?: string }>(rows: T[]) => rows.filter(inv => inv.payment_status !== "PAID" && inv.status === "CONFIRMED");
  return computeExactMatchProjection(txs, open(sales), open(purchases), opts.threshold ?? 90, purchases, sales, undefined, opts.ids ?? IDS);
}
function expectHeld(projection: ReturnType<typeof project>, reason: RegExp) {
  expect(projection.confirms).toEqual([]);
  expect(projection.skipped).toEqual([expect.objectContaining({ transaction_id: 1, reason: expect.stringMatching(/^state_treasury_review: /) })]);
  expect(projection.skipped[0]!.reason).toMatch(reason);
}

describe("state treasury identity", () => {
  it("is established by the registry code of a live client only", () => {
    expect([...stateTreasuryClientIds([
      { id: 1, code: STATE_TREASURY_REGISTRY_CODE }, { id: 2, code: "10000000" }, { id: 3, code: null },
      { id: 4, code: STATE_TREASURY_REGISTRY_CODE, is_deleted: true }, { id: 5, code: ` ${STATE_TREASURY_REGISTRY_CODE} ` },
    ])]).toEqual([1, 5]);
  });
});

describe("a state treasury payment naming one invoice", () => {
  it("confirms an incoming payment under the invoice's client", () => {
    const projection = project([row()], [sale()]);
    expect(projection.skipped).toEqual([]);
    expect(projection.thirdPartyPayerReviews).toEqual([]);
    expect(projection.confirms).toEqual([expect.objectContaining({
      transactionId: 1, invoiceId: 501, autoConfirmRule: "state_treasury_invoice_number", matchedDocumentReference: "2026_15",
      clientsId: TREASURY, invoiceClientsId: BODY, clientResolution: "reassign", needsClientUpdate: false,
      clientReassignment: { from: TREASURY, to: BODY, payerName: "RAHANDUSMINISTEERIUM", invoiceClientName: "Näidisamet" },
    })]);
  });

  it.each([
    ["with a label", `${RKID} NÄIDISKANTSEL ARVE 2026 15 02.03.2026`],
    ["with its own separator", `${RKID} NÄIDISMIN 2026_15 02.03.2026`],
    ["when the import kept only the word RKID", "RKID NÄIDISMIN 2026 15 02.03.2026"],
    ["with a label and no RKID", "NÄIDISMIN ARVE 2026 15 02.03.2026"],
    ["with words after the date", `${RKID} NÄIDISMIN 2026 15 02.03.2026 koolitus`],
    ["with a plain label", "Arve number: 2026_15, 02.03.2026"],
  ])("reads the number %s", (_name, description) => {
    expect(project([row({ description })], [sale()]).confirms).toHaveLength(1);
  });

  it("reads 1024/2 as the longer number while 1024 is open for the same amount", () => {
    const both = [sale({ number: "1024" }), sale({ id: 502, number: "1024/2" })];
    expect(project([row({ description: `${RKID} NÄIDISMIN ARVE 1024 2 02.03.2026` })], both).confirms).toEqual([expect.objectContaining({ invoiceId: 502 })]);
  });

  it.each([["with a date", "Arve nr. 90400222, 02.03.2026"], ["by a bare document number", "90400222"]])("confirms an outgoing payment %s", (_name, description) => {
    expect(project([outgoing({ description })], [], [purchase()]).confirms).toHaveLength(1);
  });

  it("confirms an outgoing payment whatever account and reference the invoice carries", () => {
    const projection = project([outgoing()], [], [purchase()]);
    expect(projection.skipped).toEqual([]);
    expect(projection.confirms).toEqual([expect.objectContaining({
      invoiceType: "purchase_invoice", invoiceId: 601, autoConfirmRule: "state_treasury_invoice_number", clientResolution: "reassign",
    })]);
  });

  it("is established by a treasury IBAN of a verified marker when the row has no client", () => {
    // The importer stores the IBAN in the marker; the row itself has none.
    const stored = { ...row({ clients_id: null, bank_account_no: IBAN } as Partial<Transaction>), bank_account_no: null } as Transaction;
    const projection = project([stored], [sale()], [], { ids: new Set() });
    expect(projection.confirms).toEqual([expect.objectContaining({
      clientResolution: "reassign", needsClientUpdate: false, autoConfirmRule: "state_treasury_invoice_number",
      clientReassignment: expect.objectContaining({ from: null, to: BODY }),
    })]);
    // The same IBAN in a marker that does not verify proves nothing.
    const broken = { ...stored, amount: 611 } as Transaction;
    expect(project([broken], [sale({ gross_price: 611, base_gross_price: 611 })], [], { ids: new Set() }).confirms).toEqual([]);
  });

  it("is not established by the bank name alone", () => {
    const projection = project([row({ clients_id: null })], [sale()], [], { ids: new Set() });
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([]);
  });

  it("leaves a row whose client is neither the treasury nor the invoice's client to review", () => {
    const projection = project([row({ clients_id: 999, bank_account_no: IBAN, description: "Arve nr 2026_15" })], [sale()]);
    expect(projection.confirms).toEqual([]);
  });

  it("does not use the named body: neither a differing one blocks nor a matching one proves", () => {
    expect(project([row({ description: `${RKID} HOOPIS MUU MINISTEERIUM 2026 15 02.03.2026` })], [sale()]).confirms).toHaveLength(1);
    expectHeld(project([row({ description: `${RKID} NÄIDISAMET 02.03.2026` })], [sale()]), /names no invoice/);
  });

  it("does not apply above the default threshold", () => {
    expect(project([row()], [sale()], [], { threshold: 95 }).confirms).toEqual([]);
  });

  it("keeps an ordinary third-party payer in review", () => {
    const projection = project([row({ clients_id: 999, ref_number: "77", description: "Arve nr 2026_15" })], [sale({ bank_ref_number: "77" })]);
    expect(projection.confirms).toEqual([]);
    expect(projection.thirdPartyPayerReviews).toHaveLength(1);
  });

  it("binds both clients in the plan fingerprint", () => {
    const projection = project([row()], [sale()]);
    expect(exactMatchFingerprint(projection, 90)).toContain(`"reassign_client":{"from":${TREASURY},"to":${BODY}}`);
  });
});

describe("a state treasury payment kept in review", () => {
  it.each([
    ["the amount differs", [row({ amount: 600 })], [sale()], /600\.00 EUR.*610\.00 EUR/],
    ["the text names no number", [row({ description: `${RKID} NÄIDISMIN` })], [sale()], /cut short|no complete/],
    ["the number is cut", [row({ description: `${RKID} NÄIDISMIN 2026 1` })], [sale({ number: "2026_1" })], /cut short/],
    ["the date is cut", [row({ description: `${RKID} NÄIDISMIN 2026 15 02.03.20` })], [sale()], /cut short/],
    ["the text is a refund", [row({ description: `${RKID} TAGASTAMINE 2026 15 02.03.2026` })], [sale()], /refund/],
    ["the text is a state fee", [row({ description: "Riigilõiv, arve 2026_15" })], [sale()], /state fee/],
    ["the invoice is partly paid", [row()], [sale({ payment_status: "PARTIALLY_PAID" })], /partially paid/],
    ["the invoice is paid", [row()], [sale({ payment_status: "PAID" })], /already paid/],
    ["the invoice is a draft", [row()], [sale({ status: "PROJECT" })], /not confirmed/],
    ["the invoice is a credit note", [row()], [sale({ sale_invoice_type: "CREDIT-INVOICE" })], /credit note/],
    ["the invoice is not in EUR", [row()], [sale({ cl_currencies_id: "USD" })], /EUR/],
    ["two numbers are listed", [row({ description: `${RKID} NÄIDISMIN 2026 15 ja 2026 16 02.03.2026` })], [sale(), sale({ id: 502, number: "2026_16" })], /names no invoice|several/],
    ["two labelled numbers are listed", [row({ description: "Arve 2026_15, 2026_16" })], [sale(), sale({ id: 502, number: "2026_16" })], /several/],
    ["an unknown second number is listed", [row({ description: "Arve 2026_15, 2026_99" })], [sale()], /several/],
    ["two clients carry the number", [row()], [sale(), sale({ id: 502, clients_id: OTHER_BODY })], /sale_invoice #501.*sale_invoice #502/],
    ["the bank reference identifies another unpaid invoice", [row({ ref_number: "77" })], [sale(), sale({ id: 502, number: "2026_16", bank_ref_number: "77", gross_price: 5 })], /reference.*#502/],
  ] as const)("when %s", (_name, txs, sales, reason) => {
    expectHeld(project([...txs], [...sales]), reason);
  });

  // Review 2026-12-24, 1: the whole number, never the part of it that happens to be another invoice.
  it.each([
    ["a second number part follows", "Arve 1024 2, 02.03.2026"],
    ["a second number part follows without a date", "Arve 1024 2"],
    ["a contract number follows", "Arve nr 1024 2 02.03.2026 leping 7"],
    ["the number goes on after a dash", "Arve 1024-A 02.03.2026"],
    ["the number starts before it", "Arve KO-1024 02.03.2026"],
    ["the date is cut", "NÄIDISAMET ARVE 1024 2 02.03."],
    ["the date is cut in the year", "NÄIDISAMET ARVE 1024 02.03.20"],
    ["the text is a list", "Arve 1024, 1025, 02.03.2026"],
  ])("when %s", (_name, description) => {
    expectHeld(project([row({ description })], [sale({ number: "1024" })]), /./);
    expectHeld(project([outgoing({ description })], [], [purchase({ number: "1024" })]), /./);
  });

  it("when a longer invoice number also fits, open or not", () => {
    for (const other of [{ number: "MA-15" }, { number: "MA15", payment_status: "PAID" }, { number: "MA 15", status: "PROJECT" }] as Array<Partial<SaleInvoice>>) {
      expectHeld(project([row({ description: `${RKID} MA 15 02.03.2026` })], [sale({ number: "15" }), sale({ id: 502, ...other })]), /fits several invoices/);
    }
    expect(project([row({ description: "Arve 2026 15 02.03.2026" })], [sale({ number: "2026" }), sale({ id: 502 })]).confirms).toEqual([expect.objectContaining({ invoiceId: 502 })]);
    expectHeld(project([row({ description: "Arve 2026 15 02.03.2026" })], [sale({ number: "202615" })]), /written differently/);
  });

  // Review 2026-12-24, 2: a receipt needs the treasury's own text form or a label, and the invoice's own date.
  it("when an incoming text gives no date, another date, or neither RKID nor a label", () => {
    expectHeld(project([row({ description: "Arve number: 2026_15" })], [sale()]), /no complete invoice date.*02\.03\.2026/);
    expectHeld(project([row({ description: `${RKID} NÄIDISMIN 2026 15 02.03.2024` })], [sale()]), /02\.03\.2024.*02\.03\.2026/);
    expectHeld(project([row({ description: `${RKID} NÄIDISMIN 2026 15 02.03.2026 05.03.2026` })], [sale()]), /05\.03\.2026/);
    expectHeld(project([row({ description: "Ruumi rent saal 2 02.03.2026" })], [sale({ number: "2" })]), /neither/);
    expectHeld(project([row()], [sale({ create_date: undefined })]), /no date/);
  });

  it("when an outgoing text gives another date than the invoice", () => {
    expectHeld(project([outgoing({ description: "Arve nr. 90400222, 02.03.2024" })], [], [purchase()]), /02\.03\.2024.*02\.03\.2026/);
  });

  // Review 2026-12-24, 5: every supplier has an invoice 15.
  it("when a short number is carried by an invoice with another account and another reference", () => {
    const short = (tx: Partial<Transaction> = {}, inv: Partial<PurchaseInvoice> = {}) =>
      project([outgoing({ description: "Arve 15", ...tx })], [], [purchase({ number: "15", bank_ref_number: "77", ...inv })]);
    expectHeld(short(), /short.*bank account.*reference/);
    expect(short({}, { bank_account_no: IBAN }).confirms).toHaveLength(1);
    expect(short({}, { bank_account_no: null }).confirms).toHaveLength(1);
    expect(short({}, { bank_ref_number: "28 0000 0001" }).confirms).toHaveLength(1);
    expect(short({ ref_number: null }).confirms).toHaveLength(1);
    expect(short({ description: "Arve 90015" }, { number: "90015" }).confirms).toEqual([]);
    expect(short({ description: "Arve 900015" }, { number: "900015" }).confirms).toHaveLength(1);
  });

  // Review 2026-12-24, 3.
  it("when the text names only an order number from the invoice's notes", () => {
    const ordered = purchase({ number: "MA-2026-0088", notes: "Ostukorvi/tellimuse nr: 4500012345" });
    for (const description of ["MA-2026-0099 tellimus 4500012345", "4500012345"]) {
      const projection = project([outgoing({ description })], [], [ordered]);
      expect(projection.confirms).toEqual([]);
      // Offered for review like any other payer's payment.
      expect(projection.thirdPartyPayerReviews).toEqual([expect.objectContaining({ transaction_id: 1, invoice_id: 601 })]);
    }
  });

  it("never reads a short number inside the RKID digits, the date or a longer number", () => {
    for (const number of ["15", "5", "02", "2026", "03", "1234567890"]) {
      expect(project([row()], [sale({ number })]).confirms, number).toEqual([]);
    }
  });

  it("holds both payments naming one invoice, whatever their order", () => {
    for (const ids of [[1, 2], [2, 1]]) {
      const projection = project(ids.map(id => outgoing({ id })), [], [purchase()]);
      expect(projection.confirms).toEqual([]);
      expect(projection.skipped.map(skip => skip.reason)).toEqual([expect.stringMatching(/transactions 1, 2/), expect.stringMatching(/transactions 1, 2/)]);
    }
  });

  it("holds an outgoing payment without a verified direction", () => {
    const unmarked = { ...outgoing(), description: "Arve nr. 90400222" } as Transaction;
    expectHeld(project([unmarked], [], [purchase()]), /direction/);
  });

  it("holds an outgoing number carried by two suppliers", () => {
    const projection = project([outgoing()], [], [purchase(), purchase({ id: 602, clients_id: OTHER_BODY, payment_status: "PAID" })]);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toHaveLength(1);
  });

  it("asks for the invoice's client first when it has none", () => {
    const projection = project([row()], [sale({ clients_id: undefined })]);
    expect(projection.confirms).toEqual([]);
    expect(projection.thirdPartyPayerReviews).toEqual([expect.objectContaining({ reason: "invoice_client_missing" })]);
  });

  it("still matches the ministry's own invoice", () => {
    const own = sale({ clients_id: TREASURY, client_name: "Rahandusministeerium", bank_ref_number: "77" });
    expect(project([row()], [own]).confirms).toEqual([expect.objectContaining({ clientResolution: "unchanged", needsClientUpdate: false })]);
    // A word that would hold another body's payment changes nothing here: client, reference and amount agree.
    const words = row({ ref_number: "77", description: "Riigilõivu koolitus" });
    expect(project([words], [own]).confirms).toEqual([expect.objectContaining({ invoiceId: 501, confidence: 95 })]);
  });

  // A row without a client is matched by the document-number rule too: there as well only the whole number counts.
  it.each([
    ["the number is written together and goes on", "Arve KO900222 7", { number: "KO-900222" }],
    ["the number is written apart and goes on", "900 222 7", { number: "900222" }],
    ["the text is cut", "RKID NÄIDISMIN 900222 7", { number: "900222" }],
    ["an order number goes on", "Tellimus 4500012345 7", { number: "MA-88", notes: "Ostukorvi/tellimuse nr: 4500012345" }],
    ["an order number stands beside another number", "MA-2026-0099 tellimus 4500012345", { number: "MA-88", notes: "Ostukorvi/tellimuse nr: 4500012345" }],
  ])("does not confirm a row without a client by a part of a number: %s", (_name, description, invoice) => {
    const tx = outgoing({ clients_id: null, bank_account_no: IBAN, ref_number: null, description });
    expectHeld(project([tx], [], [purchase({ bank_account_no: null, ...invoice })]), /./);
  });

  it("does not confirm the ministry's own invoice when the text may name another body's longer number", () => {
    const own = purchase({ number: "1024", clients_id: TREASURY, client_name: "Rahandusministeerium" });
    const pay = outgoing({ description: "Arve 1024 2", ref_number: null });
    expect(project([pay], [], [own]).confirms).toEqual([expect.objectContaining({ invoiceId: 601 })]);
    const projection = project([pay], [], [own, purchase({ id: 602, number: "1024/2", gross_price: 99 })]);
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toEqual([expect.objectContaining({ reason: expect.stringMatching(/#601 .*#602/) })]);
  });

  it.each([90, 95])("holds the ministry's own referenced invoice for another body's longer number at confidence %s", threshold => {
    const own = purchase({ number: "1024", clients_id: TREASURY, client_name: "Rahandusministeerium", bank_ref_number: "2800000001" });
    const pay = outgoing({ description: "Arve 1024 2" });
    const projection = project([pay], [], [own, purchase({ id: 602, number: "1024/2", bank_account_no: null, gross_price: 99 })], { threshold });
    expect(projection.confirms).toEqual([]);
    expect(projection.skipped).toHaveLength(1);
  });

  it.each([["with a matched invoice beside it", true], ["without one", false]])("proposes no split that another body's longer number may contradict, %s", (_name, beside) => {
    const own = (id: number, number: string, gross_price: number) => purchase({ id, number, gross_price, base_gross_price: gross_price, clients_id: TREASURY, client_name: "Rahandusministeerium" });
    const pay = outgoing({ description: "Arve 1024 2; Arve 1025", ref_number: null, amount: 100 });
    const invoices = [own(601, "1024", 60), own(603, "1025", 40), ...(beside ? [own(604, "999", 100)] : [])];
    const reasons = (purchases: PurchaseInvoice[]) => {
      const projection = project([pay], [], purchases);
      expect(projection.confirms).toEqual([]);
      return projection.skipped.map(row => row.reason).join(" ");
    };
    if (beside) expect(reasons(invoices)).toContain("add up exactly");
    expect(reasons([...invoices, purchase({ id: 602, number: "1024/2", gross_price: 60 })])).not.toContain("add up exactly");
    if (beside) expect(reasons([...invoices, purchase({ id: 602, number: "1024/2", gross_price: 60 })])).toContain("#602 (nr 1024/2)");
  });

  it("confirms a row without a client by a whole order number", () => {
    const tx = outgoing({ clients_id: null, bank_account_no: IBAN, ref_number: null, description: "Tellimus 4500012345" });
    expect(project([tx], [], [purchase({ bank_account_no: null, number: "MA-88", notes: "Ostukorvi/tellimuse nr: 4500012345" })]).confirms)
      .toEqual([expect.objectContaining({ invoiceId: 601, autoConfirmRule: "document_reference_exact" })]);
  });

  it("does not confirm a row without a client by an order number when the end of the text may be lost", () => {
    const text = (length: number) => "Tellimus 4500012345 02.03.2026 eest ".padEnd(length, "x");
    const pay = (length: number) => project(
      [outgoing({ clients_id: null, bank_account_no: IBAN, ref_number: null, description: text(length) })],
      [], [purchase({ bank_account_no: null, number: "MA-88", notes: "Ostukorvi/tellimuse nr: 4500012345" })],
    );
    expect(pay(40).confirms).toEqual([expect.objectContaining({ invoiceId: 601, autoConfirmRule: "document_reference_exact" })]);
    expectHeld(pay(150), /bank statement/);
  });

  it("does not confirm a held treasury row by another rule", () => {
    // No client yet, so the reference match alone would set the invoice's client and confirm.
    const refund = row({ clients_id: null, bank_account_no: IBAN, ref_number: "77", description: "Tagastamine" });
    expectHeld(project([refund], [sale({ bank_ref_number: "77" })]), /refund/);
    // Without a contradiction the reference rule works as before.
    const plain = row({ clients_id: null, bank_account_no: IBAN, ref_number: "77", description: "Makse" });
    expect(project([plain], [sale({ bank_ref_number: "77" })]).confirms).toEqual([expect.objectContaining({ autoConfirmRule: "ref_number_exact" })]);
  });
});

describe("a state treasury text whose name the import shortened", () => {
  const shortened = (description: string) => row({ description });
  const both = [sale({ number: "1024" }), sale({ id: 502, number: "1024/2" })];

  it("is complete evidence: the whole number and the date follow the mark", () => {
    expect(project([shortened("RKID NÄID.. 2026 15 02.03.2026")], [sale()]).confirms).toEqual([expect.objectContaining({ invoiceId: 501 })]);
    expect(project([shortened("RKID .. 1024 2 02.03.2026")], both).confirms).toEqual([expect.objectContaining({ invoiceId: 502 })]);
    expect(project([shortened("RKID NÄIDIS- JA.. 1024 02.03.2026")], both).confirms).toEqual([expect.objectContaining({ invoiceId: 501 })]);
  });

  it.each([
    ["no RKID", "NÄID.. 1024 02.03.2026"], ["the mark inside the number", "RKID NÄIDISMIN 10.. 1024 02.03.2026"],
    ["the mark after the number", "RKID NÄIDISMIN 1024.. 02.03.2026"], ["another mark", "RKID NÄID... 1024 02.03.2026"], ["an ellipsis", "RKID NÄID\u2026 1024 02.03.2026"],
    ["no space after the mark", "RKID NÄID..1024 02.03.2026"], ["text after the date", "RKID NÄID.. 1024 02.03.2026 lisa"], ["a word before the number", "RKID NÄID.. osa 1024 02.03.2026"],
    ["no complete date", "RKID NÄID.. 1024 02.03.20"], ["two marks", "RKID NÄID.. .. 1024 02.03.2026"],
  ])("holds any other form: %s", (_name, description) => {
    expectHeld(project([shortened(description)], [sale({ number: "1024" })]), /./);
  });

  it("holds a number whose first letters may have gone with the name", () => {
    const [plain, lettered] = [sale({ number: "15" }), sale({ id: 502, number: "MA-15" })];
    const text = shortened("RKID MA.. 15 02.03.2026");
    expect(project([text], [plain]).confirms).toEqual([expect.objectContaining({ invoiceId: 501 })]);
    expectHeld(project([text], [plain, lettered]), /fits several invoices/);
    expectHeld(project([text], [lettered]), /written differently/);
    // The other payment may mean the same invoice.
    const whole = shortened("RKID NÄIDISMIN MA-15 02.03.2026");
    expect(project([whole], [lettered]).confirms).toEqual([expect.objectContaining({ invoiceId: 502 })]);
    expect(project([whole, { ...text, id: 2 }], [lettered]).confirms).toEqual([]);
  });
});
