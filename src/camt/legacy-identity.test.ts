import { createHash } from "node:crypto";
import { describe, it, expect } from "vitest";
import { preflightCamt053Xml } from "./parser.js";
import { computeCamtImportProjection } from "./projection.js";
import { buildCamtDescriptionWithMetadata, isTrustedCamtDescriptionMetadata, legacyTruncatedCamtMarkerHint } from "./duplicate-identity.js";
import { buildCamtDescriptionWithMetadataV1 } from "./marker-render-v1.js";
import { computeExactMatchProjection, EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE } from "../banking/reconciliation/duplicate-policy.js";
import type { CamtParseResult, ParsedCamtEntry, Transaction } from "./types.js";
import type { Journal, SaleInvoice } from "../types/api.js";

// Rows stored by the release before CntrValAmt-weighted splitting and the
// AddtlNtryInf description fallback (1007fde) must still be recognised as the
// same bank entries, so upgrading and re-importing a statement books nothing twice.

const DIM = 55;
const wrap = (entries: string) => `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02"><BkToCstmrStmt><Stmt><Id>s</Id>
<Acct><Id><IBAN>EE637700771011212909</IBAN></Id><Ccy>EUR</Ccy></Acct>${entries}</Stmt></BkToCstmrStmt></Document>`;
const leg = (amount: string, currency: string, counterValue = "", name = "Supplier OÜ", ustrd = "") =>
  `<TxDtls><AmtDtls><TxAmt><Amt Ccy="${currency}">${amount}</Amt></TxAmt>${counterValue ? `<CntrValAmt><Amt Ccy="EUR">${counterValue}</Amt></CntrValAmt>` : ""}</AmtDtls>` +
  `<RltdPties><Cdtr><Nm>${name}</Nm></Cdtr></RltdPties>${ustrd ? `<RmtInf><Ustrd>${ustrd}</Ustrd></RmtInf>` : ""}</TxDtls>`;
const ntry = (amount: string, ref: string, inner: string, addtl = "") =>
  `<Ntry><Amt Ccy="EUR">${amount}</Amt><CdtDbtInd>DBIT</CdtDbtInd><BookgDt><Dt>2026-02-04</Dt></BookgDt>` +
  `${ref ? `<AcctSvcrRef>${ref}</AcctSvcrRef>` : ""}${inner ? `<NtryDtls>${inner}</NtryDtls>` : ""}${addtl ? `<AddtlNtryInf>${addtl}</AddtlNtryInf>` : ""}</Ntry>`;

async function project(xml: string | CamtParseResult, ledger: Transaction[], journals: Journal[] = []) {
  const preflight = typeof xml === "string" ? preflightCamt053Xml(xml) : { ok: true as const, value: xml };
  if (!preflight.ok) throw new Error(`preflight rejected: ${JSON.stringify(preflight.rejected_fields)}`);
  return computeCamtImportProjection({
    loaded: preflight.value,
    accountsDimensionsId: DIM,
    dateFrom: undefined,
    dateTo: undefined,
    ledgerTransactions: ledger,
    journalCoverage: { journals, accountId: 1020, bankAccounts: [], accountDimensions: [], interAccountResolver: () => ({ resolveInterAccount: () => ({ status: "none" }), hasOtherLabelledInterAccount: () => false }) },
    resolveClient: async () => ({}) as never,
    reportProgress: async () => {},
  });
}

/** A row exactly as the 1007fde projection would have written it for a leg. */
function oldStoredRow(id: number, leg: { amount: number; name?: string; description?: string; ref: string }): Transaction {
  const entry: ParsedCamtEntry = {
    date: "2026-02-04", amount: leg.amount, currency: "EUR", direction: "DBIT",
    counterparty_name: leg.name, description: leg.description, bank_reference: leg.ref,
    duplicate: false, duplicate_transaction_ids: [],
  };
  return {
    id, status: "PROJECT", accounts_dimensions_id: DIM, type: "C", amount: leg.amount, cl_currencies_id: "EUR",
    date: "2026-02-04", description: buildCamtDescriptionWithMetadata(leg.description, entry),
    bank_account_name: leg.name, bank_account_no: undefined, ref_number: undefined, bank_ref_number: leg.ref,
  } as Transaction;
}

const toLedger = (projection: Awaited<ReturnType<typeof project>>): Transaction[] =>
  projection.descriptors.map((descriptor, index) =>
    ({ id: 2000 + index, status: "PROJECT", ...descriptor.payload }) as Transaction);

describe("CAMT re-import against rows stored by the previous release", () => {
  const direct = (amount: string, name: string) =>
    `<TxDtls><Amt Ccy="EUR">${amount}</Amt><RltdPties><Cdtr><Pty><Nm>${name}</Nm></Pty></Cdtr></RltdPties></TxDtls>`;
  const batch = (details: string) => wrap(ntry("300.00", "REF", details)).replace(".001.02", ".001.08");
  const directLegs = direct("100.00", "One") + direct("200.00", "Two");

  it("holds the complete batch on either historical countervalue-weighted leg", async () => {
    const xml = wrap(ntry("299.00", "",
      '<TxDtls><Refs><AcctSvcrRef>A</AcctSvcrRef></Refs><Amt Ccy="EUR">99</Amt><AmtDtls><InstdAmt><Amt Ccy="EUR">100</Amt></InstdAmt></AmtDtls></TxDtls>' +
      '<TxDtls><Refs><AcctSvcrRef>B</AcctSvcrRef></Refs><Amt Ccy="EUR">200</Amt><AmtDtls><TxAmt><Amt Ccy="USD">220</Amt></TxAmt><CntrValAmt><Amt Ccy="EUR">200</Amt></CntrValAmt></AmtDtls></TxDtls>')).replace(".001.02", ".001.08");
    // Frozen from cc63388d, which allocated EUR 299 in the ratio 100:200.
    const rows = [oldStoredRow(1, { amount: 99.67, ref: "A" }), oldStoredRow(2, { amount: 199.33, ref: "B" })]
      .map(row => ({ ...row, bank_ref_number: undefined }));
    expect((await project(xml, [])).descriptors.map(d => d.entry.amount)).toEqual([99, 200]);
    for (const ledger of [rows, rows.slice(0, 1), rows.slice(1)]) {
      const replay = await project(xml, ledger);
      expect(replay.descriptors).toHaveLength(0);
      expect(replay.skipped.every(row => row.review_note)).toBe(true);
    }
  });

  it("uses the signed direction even when a credit reads back as C", async () => {
    const credit = wrap(ntry("300", "REF", "")).replace("DBIT", "CRDT");
    const rows = toLedger(await project(credit, [])).map(row => ({ ...row, type: "C" as const }));
    const heldDebit = wrap(ntry("300", "REF", '<TxDtls><Amt Ccy="EUR">301</Amt></TxDtls>'));
    expect((await project(heldDebit, rows)).skipped[0]?.skip_code).toBe("camt_unsplit_entry");
    expect((await project(heldDebit.replace("DBIT", "CRDT"), rows)).skipped[0]?.allocation_unverified).toBe(true);
  });

  it("holds the whole batch when legacy legs lack bank references", async () => {
    const xml = wrap(ntry("300", "", directLegs));
    const old = oldStoredRow(1, { amount: 150, name: "One", ref: "" });
    const partial = await project(xml, [old]);
    expect(partial.descriptors).toHaveLength(0);
    expect(partial.skipped.every(row => row.review_note)).toBe(true);
    const fresh = await project(xml, []);
    expect(fresh.descriptors.map(d => d.payload.amount)).toEqual([100, 200]);
    const rerun = await project(xml, toLedger(fresh));
    expect(rerun.descriptors).toHaveLength(0);
    expect(rerun.skipped.map(row => row.duplicate_transaction_ids)).toEqual([[2000], [2001]]);
    expect(rerun.skipped.every(row => row.review_note?.includes("Do not rebook"))).toBe(true);
    const unrelated = await project(xml, [oldStoredRow(1, { amount: 100, name: "Other", ref: "" })]);
    expect(unrelated.descriptors).toHaveLength(0);
    expect(unrelated.skipped.every(row => row.review_note)).toBe(true);
  });

  it("does not mistake an exactly matched sibling for a previous import of a ref-less leg", async () => {
    const details = direct("100", "One").replace("<TxDtls>", "<TxDtls><Refs><AcctSvcrRef>A</AcctSvcrRef></Refs>") + direct("100", "Two");
    const xml = wrap(ntry("200", "", details));
    const rows = toLedger(await project(xml, []));
    const partial = await project(xml, rows.slice(0, 1));
    expect(partial.descriptors.map(d => d.payload.bank_account_name)).toEqual(["Two"]);
    expect(partial.skipped[0]?.review_note).toBeUndefined();
  });

  it("recognises full old allocation coverage while keeping the unverified split visible", async () => {
    const xml = wrap(ntry("185", "R1", leg("100", "USD") + leg("100", "USD")));
    const rows = [1, 2].map(id => oldStoredRow(id, { amount: 92.5, name: "Supplier OÜ", ref: "R1" }));
    const rerun = await project(xml, rows);
    expect(rerun.descriptors).toHaveLength(0);
    expect(rerun.skipped).toMatchObject([{ duplicate_transaction_ids: [1, 2], reason: expect.stringContaining("allocation unverified") }]);
    expect(rerun.skipped[0]?.skip_code).toBeUndefined();
    const aggregate = await project(xml, [oldStoredRow(1, { amount: 185, name: "Supplier OÜ", ref: "R1" })]);
    expect(aggregate.skipped[0]?.reason).toContain("allocation unverified");
    const mixed = wrap(ntry("190", "R2", leg("100", "EUR") + leg("100", "USD")));
    expect((await project(mixed, [oldStoredRow(1, { amount: 190, name: "Supplier OÜ", ref: "R2" })]))
      .skipped[0]?.allocation_unverified).toBe(true);
    // The known EUR leg is 100, so an old 95/95 pair is incorrect.
    const mixedSplit = [1, 2].map(id => oldStoredRow(id, { amount: 95, name: "Supplier OÜ", ref: "R2" }));
    expect((await project(mixed, mixedSplit)).skipped[0]?.skip_code).toBe("camt_unsplit_entry");
    const conflict = await project(xml.replace("<TxDtls>", "<TxDtls><CdtDbtInd>CRDT</CdtDbtInd>"), rows);
    expect(conflict.skipped[0]?.skip_code).toBe("camt_unsplit_entry");
    const foreign = { ...rows[1]!, bank_account_name: "Different", description: "" };
    expect((await project(xml, [rows[0]!, foreign])).skipped[0]?.review_note).toBeTruthy();
    expect((await project(xml, rows.map(row => ({ ...row, status: "CONFIRMED" })))).skipped[0]?.review_note).toBeTruthy();
  });

  it("recognises the exact stored booked amount on a contradictory single-detail entry, without authorising a second booking", async () => {
    const xml = wrap(ntry("985", "X1", leg("1000", "EUR")));
    const existing = oldStoredRow(77, { amount: 985, name: "Supplier OÜ", ref: "X1" });
    const result = await project(xml, [existing]);
    expect(result.descriptors).toHaveLength(0);
    expect(result.skipped[0]).toMatchObject({ duplicate_transaction_ids: [77], allocation_unverified: true });
    expect(result.skipped[0]?.reason).toContain("Do not rebook");
    for (const rows of [[{ ...existing, status: "CONFIRMED" }], [existing, { ...existing, id: 78 }]]) {
      const held = await project(xml, rows as Transaction[]);
      expect(held.skipped[0]?.skip_code).toBe("camt_unsplit_entry");
      expect(held.skipped[0]?.review_note).toContain("77");
      expect(held.descriptors).toHaveLength(0);
    }
  });

  it("uses a reconciled direct amount over a different instructed amount", async () => {
    const details = direct("99", "One").replace("<TxDtls>", '<TxDtls><AmtDtls><InstdAmt><Amt Ccy="EUR">100</Amt></InstdAmt></AmtDtls>') +
      direct("200", "Two");
    const result = await project(wrap(ntry("299", "REF", details)), []);
    expect(result.descriptors.map(d => d.payload.amount)).toEqual([99, 200]);
    expect(result.parsed.entries[0]?.original_amount).toBe(100);
  });

  it("preserves a direct foreign original on a single converted entry", async () => {
    const details = direct("330", "One").replace('Ccy="EUR"', 'Ccy="USD"');
    const result = await project(batch(details), []);
    expect(result.descriptors[0]?.entry).toMatchObject({ amount: 300, original_amount: 330, original_currency: "USD" });
    const conflict = details.replace("<TxDtls>", '<TxDtls><AmtDtls><CntrValAmt><Amt Ccy="EUR">299</Amt></CntrValAmt></AmtDtls>');
    expect((await project(batch(conflict), [])).descriptors).toHaveLength(0);
  });

  it("preserves a foreign original on a single converted entry", async () => {
    const result = await project(batch(leg("330", "USD")), []);
    expect(result.descriptors.map(d => d.payload.amount)).toEqual([300]);
  });

  it("recognises an old mixed-currency aggregate even when v08 leg references differ", async () => {
    const details = leg("100", "EUR").replace("<TxDtls>", '<TxDtls><Refs><AcctSvcrRef>A</AcctSvcrRef></Refs><Amt Ccy="EUR">100</Amt>') +
      leg("220", "USD").replace("<TxDtls>", '<TxDtls><Refs><AcctSvcrRef>B</AcctSvcrRef></Refs><Amt Ccy="EUR">200</Amt>');
    const xml = batch(details);
    expect((await project(xml, [])).descriptors.map(d => d.payload.amount)).toEqual([100, 200]);
    expect((await project(xml, [oldStoredRow(1, { amount: 300, ref: "REF", name: "Supplier OÜ" })])).descriptors).toHaveLength(0);
  });

  it("uses the v08 booked amounts, preserving both equal-split legacy identities and current identities", async () => {
    const xml = batch(directLegs);
    const fresh = await project(xml, []);
    expect(fresh.descriptors.map(d => d.payload.amount)).toEqual([100, 200]);
    const correct = await project(xml, toLedger(fresh));
    expect(correct.descriptors).toHaveLength(0);
    expect(correct.skipped.every(row => !row.review_note)).toBe(true);
    const old = ["One", "Two"].map((name, i) => oldStoredRow(1 + i, { amount: 150, name, ref: "REF" }));
    for (const status of ["PROJECT", "CONFIRMED"] as const) {
      const historical = await project(xml, old.map(row => ({ ...row, status })));
      expect(historical.descriptors).toHaveLength(0);
      expect(historical.skipped).toMatchObject([100, 200].map((amount, index) => ({
        amount, duplicate_transaction_ids: [index + 1], skip_code: "camt_legacy_amount_mismatch",
        review_note: expect.stringContaining(`150.00 EUR instead of ${amount}.00 EUR`),
      })));
    }
    const partial = await project(xml, old.slice(0, 1));
    expect(partial.descriptors).toHaveLength(0);
    expect(partial.skipped.some(row => row.review_note?.includes("only in part"))).toBe(true);
  });

  it.each([
    ["no amounts", "<TxDtls/><TxDtls/>"],
    ["single direct mismatch", direct("100", "One")],
    ["single direction mismatch", "<TxDtls><CdtDbtInd>CRDT</CdtDbtInd></TxDtls>"],
    ["single TxAmt mismatch", leg("100", "EUR")],
    ["partial", direct("100", "One") + "<TxDtls/>"],
    ["discrepancy", leg("100", "EUR") + leg("199.99", "EUR")],
    ["opposite direction", directLegs.replace("<TxDtls>", "<TxDtls><CdtDbtInd>CRDT</CdtDbtInd>")],
    ["fractional cent", direct("100.001", "One") + direct("199.999", "Two")],
    ["conflicting evidence", directLegs.replace("<TxDtls>", '<TxDtls><AmtDtls><TxAmt><Amt Ccy="EUR">125</Amt></TxAmt></AmtDtls>')],
    ["unconverted foreign amounts", leg("100", "USD") + leg("200", "USD")],
  ])("holds the entry instead of allocating arbitrary amounts for %s", async (_, details) => {
    const fresh = await project(batch(details), []);
    expect(fresh.descriptors).toHaveLength(0);
    expect(fresh.skipped).toMatchObject([{ amount: 300, skip_code: "camt_unsplit_entry" }]);
  });

  const cases: Array<[string, string, Transaction[]]> = [
    ["same foreign currency legs converted at different rates", wrap(ntry("185.00", "R1", leg("100.00", "USD", "90.00") + leg("100.00", "USD", "95.00"))),
      [oldStoredRow(1, { amount: 92.5, name: "Supplier OÜ", ref: "R1" }), oldStoredRow(2, { amount: 92.5, name: "Supplier OÜ", ref: "R1" })]],
    ["countervalue rounding differs from the proportional split", wrap(ntry("91.70", "R1b", leg("33.33", "USD", "30.57") + leg("66.67", "USD", "61.13"))),
      [oldStoredRow(1, { amount: 30.56, name: "Supplier OÜ", ref: "R1b" }), oldStoredRow(2, { amount: 61.14, name: "Supplier OÜ", ref: "R1b" })]],
    ["mixed currency legs with a countervalue", wrap(ntry("190.00", "R2c", leg("100.00", "EUR") + leg("100.00", "USD", "90.00"))),
      [oldStoredRow(1, { amount: 95, name: "Supplier OÜ", ref: "R2c" }), oldStoredRow(2, { amount: 95, name: "Supplier OÜ", ref: "R2c" })]],
    ["mixed currency legs without a countervalue (kept unsplit)", wrap(ntry("190.00", "R2", leg("100.00", "EUR") + leg("100.00", "USD")) + ntry("5.00", "R2b", leg("5.00", "EUR"))),
      [oldStoredRow(1, { amount: 95, name: "Supplier OÜ", ref: "R2" }), oldStoredRow(2, { amount: 95, name: "Supplier OÜ", ref: "R2" }), oldStoredRow(3, { amount: 5, name: "Supplier OÜ", ref: "R2b" })]],
    ["detail-less charge sharing its bank reference with a payment", wrap(
      ntry("100.00", "R4", leg("100.00", "EUR", "", "Payee AS", "Arve 1")) + ntry("1.50", "R4", "", "Teenustasu")),
      [oldStoredRow(1, { amount: 100, name: "Payee AS", description: "Arve 1", ref: "R4" }), oldStoredRow(2, { amount: 1.5, ref: "R4" })]],
    // A leg's current key equal to another leg's legacy alias key must not
    // demand two stored rows on a new-version ledger.
    ["detail-less charges with and without AddtlNtryInf sharing a bank reference", wrap(ntry("1.50", "R8", "", "Teenustasu") + ntry("1.50", "R8", "")),
      [oldStoredRow(1, { amount: 1.5, ref: "R8" }), oldStoredRow(2, { amount: 1.5, ref: "R8" })]],
    ["three same-currency legs whose middle countervalue equals the proportional split", wrap(ntry("277.50", "R9", leg("100.00", "USD", "92.00") + leg("100.00", "USD", "92.50") + leg("100.00", "USD", "93.00"))),
      [1, 2, 3].map(id => oldStoredRow(id, { amount: 92.5, name: "Supplier OÜ", ref: "R9" }))],
  ];

  it.each(cases)("%s: creates nothing", async (_name, xml, oldLedger) => {
    const rerun = await project(xml, oldLedger);
    expect(rerun.descriptors).toHaveLength(0);
    expect(rerun.skipped).toHaveLength(rerun.parsed.entries.length);
  });

  it.each(cases)("%s: fresh import and its rerun are unchanged", async (_name, xml) => {
    const fresh = await project(xml, []);
    expect(fresh.descriptors.length).toBeGreaterThan(0);
    const rerun = await project(xml, toLedger(fresh));
    expect(rerun.descriptors).toHaveLength(0);
  });

  it("holds a mixed-currency entry without countervalues while importing an unrelated payment", async () => {
    const xml = wrap(ntry("190.00", "R2", leg("100.00", "EUR") + leg("100.00", "USD")) + ntry("5.00", "R2b", leg("5.00", "EUR")));
    const fresh = await project(xml, []);
    expect(fresh.descriptors.map(d => d.payload.amount)).toEqual([5]);
    expect(fresh.skipped[0]).toMatchObject({ amount: 190, skip_code: "camt_unsplit_entry" });
  });

  it("keeps the new split amounts and books only the leg a partial new-version ledger lacks", async () => {
    const xml = wrap(ntry("185.00", "R1", leg("100.00", "USD", "90.00") + leg("100.00", "USD", "95.00")));
    const fresh = await project(xml, []);
    expect(fresh.descriptors.map(d => d.payload.amount)).toEqual([90, 95]);
    const partial = await project(xml, toLedger(fresh).slice(0, 1));
    expect(partial.descriptors.map(d => d.payload.amount)).toEqual([95]);
  });

  it("books the second detail-less charge the old release dropped as an in-batch duplicate", async () => {
    // 1007fde gave both charges an empty description, so the second collapsed
    // into the first and only one row was stored. Exactly that one is matched.
    const xml = wrap(ntry("1.50", "R5", "", "Teenustasu A") + ntry("1.50", "R5", "", "Teenustasu B"));
    const rerun = await project(xml, [oldStoredRow(1, { amount: 1.5, ref: "R5" })]);
    expect(rerun.descriptors).toHaveLength(1);
    expect(rerun.skipped).toHaveLength(1);
  });

  it("does not let one old row satisfy both a charge's current key and another charge's alias key", async () => {
    // Old release stored only one empty-description row for these two charges;
    // the charge whose alias key needs a second row is booked.
    const xml = wrap(ntry("1.50", "R8", "", "Teenustasu") + ntry("1.50", "R8", ""));
    const rerun = await project(xml, [oldStoredRow(1, { amount: 1.5, ref: "R8" })]);
    expect(rerun.descriptors).toHaveLength(1);
    expect(rerun.skipped).toHaveLength(1);
  });

  describe("an entry the previous release imported only in part", () => {
    const partialNote = /previous release imported only in part/;

    it("sends an unsplit mixed-currency entry to review when only some old leg rows exist", async () => {
      const xml = wrap(ntry("190.00", "R2", leg("100.00", "EUR") + leg("100.00", "USD")));
      const rerun = await project(xml, [oldStoredRow(1, { amount: 95, name: "Supplier OÜ", ref: "R2" })]);
      expect(rerun.descriptors).toHaveLength(0);
      expect(rerun.skipped).toHaveLength(1);
      expect(rerun.skipped[0]!.review_note).toMatch(partialNote);
      expect(rerun.skipped[0]!.duplicate_transaction_ids).toEqual([1]);
    });

    it("sends the remaining legs of a re-split entry to review instead of booking the new allocation", async () => {
      const xml = wrap(ntry("185.00", "R1", leg("100.00", "USD", "90.00") + leg("100.00", "USD", "95.00")));
      const rerun = await project(xml, [oldStoredRow(1, { amount: 92.5, name: "Supplier OÜ", ref: "R1" })]);
      expect(rerun.descriptors).toHaveLength(0);
      expect(rerun.skipped.map(row => [row.amount, row.review_note !== undefined])).toEqual([[90, true], [95, true]]);
      expect(rerun.skipped[1]!.review_note).toMatch(partialNote);
    });

    it("leaves other entries of the statement to import normally", async () => {
      const xml = wrap(ntry("185.00", "R1", leg("100.00", "USD", "90.00") + leg("100.00", "USD", "95.00")) + ntry("5.00", "R3", leg("5.00", "EUR")));
      const rerun = await project(xml, [oldStoredRow(1, { amount: 92.5, name: "Supplier OÜ", ref: "R1" })]);
      expect(rerun.descriptors.map(d => d.payload.amount)).toEqual([5]);
    });
  });
});

// Rows exactly as the API reads them back: bank_ref_number and bank_account_no
// null, type "C", CONFIRMED, a reassigned client. The marker's sig was taken over
// the FULL description before the stored text was cut to the 150-char cap, so the
// marker fails its checksum; the surviving fields must corroborate it instead.
describe("CAMT re-import against API-read-back rows whose marker sig fails (F3)", () => {
  const MAX = 150;
  const crdt = (o: { amount: string; date: string; ref: string; name: string; iban: string; ustrd: string; strd?: string; dir?: "CRDT" | "DBIT" }) =>
    `<Ntry><Amt Ccy="EUR">${o.amount}</Amt><CdtDbtInd>${o.dir ?? "CRDT"}</CdtDbtInd><BookgDt><Dt>${o.date}</Dt></BookgDt><AcctSvcrRef>${o.ref}</AcctSvcrRef>` +
    `<NtryDtls><TxDtls><RltdPties>${(o.dir ?? "CRDT") === "CRDT"
      ? `<Dbtr><Nm>${o.name}</Nm></Dbtr><DbtrAcct><Id><IBAN>${o.iban}</IBAN></Id></DbtrAcct>`
      : `<Cdtr><Nm>${o.name}</Nm></Cdtr><CdtrAcct><Id><IBAN>${o.iban}</IBAN></Id></CdtrAcct>`}</RltdPties>` +
    `<RmtInf><Ustrd>${o.ustrd}</Ustrd>${o.strd ? `<Strd><CdtrRefInf><Ref>${o.strd}</Ref></CdtrRefInf></Strd>` : ""}</RmtInf></TxDtls></NtryDtls></Ntry>`;
  const E682 = {
    amount: "682.00", date: "2026-09-24", ref: "TRUNC-REF-0001", name: "Payer Ministry", iban: "EE471000001020145685",
    ustrd: "RKID:20260924000400000001 EXAMPLE FOUNDATION FOR INNOVATION SA 2026 14 09.09.2026", strd: "57700816",
  };
  const parse = (xml: string) => {
    const preflight = preflightCamt053Xml(xml);
    if (!preflight.ok) throw new Error("preflight rejected");
    return preflight.value.entries;
  };
  /** Independent re-statement of the marker signature (not imported from the module). */
  const norm = (value?: string) => value?.trim().replace(/\s+/g, " ").toLowerCase() ?? "";
  const sig = (e: ParsedCamtEntry, type: string, withDirection: boolean) => {
    const parts: string[] = [
      "sha256:" + createHash("sha256").update(e.bank_reference!).digest("hex"), e.date, type, e.currency,
      e.amount.toFixed(2), norm(e.reference_number), norm(e.counterparty_iban), norm(e.counterparty_name), norm(e.description),
    ];
    if (withDirection) parts.push(e.direction);
    return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 16);
  };
  /** What a renderer writes: text cut to the budget the marker leaves, then trimEnd. */
  const render = (text: string, marker: string) => {
    const budget = MAX - marker.length - 1;
    return `${text.length > budget ? text.slice(0, budget).trimEnd() : text}\n${marker}`;
  };
  const apiRow = (id: number, e: ParsedCamtEntry, description: string, over: Partial<Transaction> = {}): Transaction => ({
    id, status: "CONFIRMED", accounts_dimensions_id: DIM, type: "C", amount: e.amount, cl_currencies_id: "EUR", date: e.date,
    description, bank_account_name: e.counterparty_name, bank_account_no: null, ref_number: e.reference_number ?? null,
    bank_ref_number: null, clients_id: 4242, ...over,
  }) as Transaction;
  const currentRow = (id: number, e: ParsedCamtEntry, over: Partial<Transaction> = {}) =>
    apiRow(id, e, buildCamtDescriptionWithMetadata(e.description, e)!, over);
  /** What a release before #64 wrote: the marker first, the text cut to fill the cap. */
  const v1Row = (id: number, e: ParsedCamtEntry, over: Partial<Transaction> = {}) =>
    apiRow(id, e, buildCamtDescriptionWithMetadataV1(e.description, e)!, over);
  const legacyMarker = (e: ParsedCamtEntry, signature = sig(e, e.direction === "CRDT" ? "D" : "C", false)) =>
    `[e-arveldaja-mcp:camt br=${e.bank_reference} iban=${e.counterparty_iban} sig=${signature}]`;
  const projectEntries = (xml: string, ledger: Transaction[]) => project(xml, ledger);
  /** Each CONFIRMED row with its registration journal booking it on DIM in the statement's direction, as the live API keeps it. */
  const projectBooked = (xml: string, ledger: Transaction[]) => {
    const cash = parse(xml)[0]!.direction === "CRDT" ? "D" : "C";
    const journals = ledger.filter(row => row.status === "CONFIRMED").map((row, index) => ({
      id: 7000 + index, effective_date: row.date, registered: true, is_deleted: false, operation_type: "TRANSACTION",
      operations_id: row.id, document_number: null,
      postings: [
        { accounts_id: 1020, accounts_dimensions_id: DIM, type: cash, amount: row.amount, base_amount: row.amount, cl_currencies_id: "EUR", is_deleted: false },
        { accounts_id: 2310, accounts_dimensions_id: null, type: cash === "D" ? "C" : "D", amount: row.amount, base_amount: row.amount, cl_currencies_id: "EUR", is_deleted: false },
      ],
    }) as Journal);
    return project(xml, ledger, journals);
  };
  const skippedAsDuplicate = (p: Awaited<ReturnType<typeof project>>) =>
    p.skipped.filter(row => row.reason === "Existing transaction matched by bank reference" && row.review_note === undefined);

  it("signs a truncated row over the stored text, so its marker verifies", () => {
    const [entry] = parse(wrap(crdt(E682)));
    const row = v1Row(9001, entry!);
    expect(row.description!.length).toBe(MAX);
    const [text, marker] = row.description!.split("\n") as [string, string];
    expect(text.length).toBeLessThan(entry!.description!.length);
    expect(marker).toContain(`sig=${sig({ ...entry!, description: text }, "C", true)}]`);
    expect(isTrustedCamtDescriptionMetadata(row)).toBe(true);
  });

  it("skips the truncated 682 row this release writes (sig over the stored text)", async () => {
    const xml = wrap(crdt(E682));
    const [entry] = parse(xml);
    const row = currentRow(9001, entry!);
    const rerun = await projectBooked(xml, [row]);
    expect(rerun.descriptors).toHaveLength(0);
    expect(skippedAsDuplicate(rerun).map(r => r.duplicate_transaction_ids)).toEqual([[9001]]);
  });

  it("skips a truncated row this release wrote when read-back drops the payer name (marker no longer verifies)", async () => {
    const xml = wrap(crdt({ ...E682, ref: "NEWSIG-REF-2" }));
    const [entry] = parse(xml);
    const row = currentRow(9017, entry!, { bank_account_name: null });
    expect(isTrustedCamtDescriptionMetadata(row)).toBe(false);
    const rerun = await projectBooked(xml, [row]);
    expect(rerun.descriptors).toHaveLength(0);
    expect(skippedAsDuplicate(rerun).map(r => r.duplicate_transaction_ids)).toEqual([[9017]]);
  });

  it("skips a truncated row an earlier release wrote (dir= marker, sig over the untruncated text)", async () => {
    const xml = wrap(crdt({ ...E682, ref: "OLDSIG-REF-1" }));
    const [entry] = parse(xml);
    const marker = `[e-arveldaja-mcp:camt br=${entry!.bank_reference} iban=${entry!.counterparty_iban} dir=CRDT sig=${sig(entry!, "C", true)}]`;
    const row = apiRow(9016, entry!, render(entry!.description!, marker));
    expect(row.description!.length).toBeLessThanOrEqual(MAX);
    expect(row.description).not.toBe(currentRow(0, entry!).description);
    expect(isTrustedCamtDescriptionMetadata(row)).toBe(false);
    const rerun = await projectBooked(xml, [row]);
    expect(rerun.descriptors).toHaveLength(0);
    expect(skippedAsDuplicate(rerun).map(r => r.duplicate_transaction_ids)).toEqual([[9016]]);
  });

  // Astra B1: a stored text ending in an upper-case marker-shaped line before
  // the real marker. A case-exact reader must still find the second line, so
  // the re-import keeps the stored row (no second draft, no new review).
  const overlapText = (as: number) => "A".repeat(as) + "\n[E-ARVELDAJA-MCP:CAMT and more text";
  const overlapXml = (inner: string) => wrap(ntry("12", "AB", inner));

  it("B1: skips a current-renderer row whose text ends in an upper-case marker line, with the payer name dropped", async () => {
    const xml = overlapXml(leg("12", "EUR", "", "Shop", overlapText(73)));
    const [entry] = parse(xml);
    const row = currentRow(1001, entry!, { status: "PROJECT", bank_account_name: null, clients_id: null });
    expect(row.description).toContain("[E-ARVELDAJA-MCP:CAMT\n[e-arveldaja-mcp:camt br=AB");
    const rerun = await project(xml, [row]);
    expect(rerun.descriptors).toHaveLength(0);
    expect(skippedAsDuplicate(rerun).map(r => r.duplicate_transaction_ids)).toEqual([[1001]]);
  });

  const legacyOverlapRow = (entry: ParsedCamtEntry, over: Partial<Transaction>) => apiRow(44, entry,
    `${entry.description!.slice(0, 91)}\n[e-arveldaja-mcp:camt br=AB dir=DBIT sig=${sig(entry, "C", true)}]`, over);

  it("B1: skips a legacy full-text-signature draft whose text ends in an upper-case marker line", async () => {
    const xml = overlapXml(`<TxDtls><RmtInf><Ustrd>${overlapText(69)}</Ustrd></RmtInf></TxDtls>`);
    const [entry] = parse(xml);
    const row = legacyOverlapRow(entry!, { status: "PROJECT", clients_id: null });
    expect(row.description).toContain("[E-ARVELDAJA-MCP:CAMT\n[e-arveldaja-mcp:camt br=AB");
    const rerun = await project(xml, [row]);
    expect(rerun.descriptors).toHaveLength(0);
    expect(skippedAsDuplicate(rerun).map(r => r.duplicate_transaction_ids)).toEqual([[44]]);
  });

  it("B1: skips the same legacy row once confirmed with its registration journal (no posting review)", async () => {
    const xml = overlapXml(`<TxDtls><RmtInf><Ustrd>${overlapText(69)}</Ustrd></RmtInf></TxDtls>`);
    const [entry] = parse(xml);
    const rerun = await projectBooked(xml, [legacyOverlapRow(entry!, {})]);
    expect(rerun.descriptors).toHaveLength(0);
    expect(skippedAsDuplicate(rerun).map(r => r.duplicate_transaction_ids)).toEqual([[44]]);
  });

  // Reconcile has no statement entry, so the legacy full-text sig cannot be
  // recomputed (the cut tail is gone). The row stays unproven; the review only
  // explains why.
  describe("at reconcile time (no statement entry)", () => {
    const legacyTruncatedRow = (id: number, ref: string, over: Partial<Transaction> = {}) => {
      const [entry] = parse(wrap(crdt({ ...E682, ref })));
      const marker = `[e-arveldaja-mcp:camt br=${entry!.bank_reference} iban=${entry!.counterparty_iban} dir=CRDT sig=${sig(entry!, "C", true)}]`;
      return { entry: entry!, row: apiRow(id, entry!, render(entry!.description!, marker), over) };
    };
    const openSale = (entry: ParsedCamtEntry) => ({
      id: 8801, number: "ARV-8801", clients_id: 5150, client_name: "Example Foundation",
      gross_price: entry.amount, base_gross_price: entry.amount, bank_ref_number: entry.reference_number,
      payment_status: "", status: "CONFIRMED", cl_currencies_id: "EUR",
    }) as unknown as SaleInvoice;

    it("names a legacy truncated marker in the review, never trusts it", () => {
      const { row } = legacyTruncatedRow(9020, "RECON-REF-1");
      expect(isTrustedCamtDescriptionMetadata(row)).toBe(false);
      expect(legacyTruncatedCamtMarkerHint(row)).toMatch(/^legacy_truncated_camt_marker: /);
    });

    it("also hints for a dir-less legacy truncated row", () => {
      const [entry] = parse(wrap(crdt({ ...E682, ref: "RECON-REF-2", amount: "16.00" })));
      const row = apiRow(9021, entry!, render(entry!.description!, legacyMarker(entry!)), { type: "D" });
      expect(isTrustedCamtDescriptionMetadata(row)).toBe(false);
      expect(legacyTruncatedCamtMarkerHint(row)).toBeDefined();
    });

    it("gives no hint for a verifying row or a short row with a bad sig", () => {
      const [entry] = parse(wrap(crdt({ ...E682, ref: "RECON-REF-3" })));
      expect(legacyTruncatedCamtMarkerHint(currentRow(9022, entry!))).toBeUndefined();
      const [short] = parse(wrap(crdt({ amount: "15.00", date: "2026-06-12", ref: "RECON-REF-4", name: "Small Payer", iban: "EE382200221020145685", ustrd: "Arve 15" })));
      const tampered = apiRow(9023, short!, `${short!.description}\n[e-arveldaja-mcp:camt br=${short!.bank_reference} dir=DBIT sig=0123456789abcdef]`);
      expect(isTrustedCamtDescriptionMetadata(tampered)).toBe(false);
      expect(legacyTruncatedCamtMarkerHint(tampered)).toBeUndefined();
    });

    it("does not auto-confirm a legacy truncated row by reference, and says why", () => {
      const { entry, row } = legacyTruncatedRow(9024, "RECON-REF-5", { status: "PROJECT", clients_id: undefined, type: "D" });
      const projection = computeExactMatchProjection([row], [openSale(entry)], [], EXACT_CONFIRM_DEFAULT_MIN_CONFIDENCE);
      expect(projection.confirms).toEqual([]);
      expect(projection.skipped).toEqual([{
        transaction_id: 9024,
        reason: expect.stringMatching(/^direction_unproven: CAMT marker checksum does not verify; .*legacy_truncated_camt_marker: .*Re-importing the statement recognises the row but does not re-sign it/),
      }]);
    });
  });

  it("skips a legacy dir-less untruncated row signed with type D", async () => {
    const xml = wrap(crdt({ amount: "15.00", date: "2026-06-12", ref: "LEG-REF-1", name: "Small Payer", iban: "EE382200221020145685", ustrd: "Arve 15" }));
    const [entry] = parse(xml);
    const rerun = await projectBooked(xml, [apiRow(9002, entry!, `${entry!.description}\n${legacyMarker(entry!)}`)]);
    expect(rerun.descriptors).toHaveLength(0);
    expect(skippedAsDuplicate(rerun)).toHaveLength(1);
  });

  it("skips a legacy dir-less row truncated at the cap", async () => {
    const xml = wrap(crdt({ ...E682, ref: "LEG-REF-2", amount: "16.00" }));
    const [entry] = parse(xml);
    const description = render(entry!.description!, legacyMarker(entry!));
    expect(description.length).toBeLessThanOrEqual(MAX);
    const rerun = await projectBooked(xml, [apiRow(9003, entry!, description)]);
    expect(rerun.descriptors).toHaveLength(0);
    expect(skippedAsDuplicate(rerun)).toHaveLength(1);
  });

  it("skips a row whose cut landed on whitespace (trimEnd leaves it under 150)", async () => {
    // This marker leaves a 57-char budget; characters 56-57 are spaces, so the renderer stores 55.
    const xml = wrap(crdt({ ...E682, ref: "TRIM-REF-1", ustrd: `RKID:${"1".repeat(50)}  SA 2026 14 09.09.2026` }));
    const [entry] = parse(xml);
    const row = v1Row(9013, entry!);
    expect(row.description!.length).toBeLessThan(MAX);
    const rerun = await projectBooked(xml, [row]);
    expect(rerun.descriptors).toHaveLength(0);
  });

  it("skips a legacy row whose stored text is longer than today's truncation (IKEA shape)", async () => {
    const xml = wrap(crdt({ amount: "170.90", date: "2026-05-22", ref: "1E569879CB55F111BB420A0159F9DEBB", name: "RUNIKON RETAIL OÜ", iban: "EE582200221083078634", ustrd: "IKEA.COM/EE/EE, st683943, 961358341328", dir: "DBIT" }));
    const [entry] = parse(xml);
    const description = `${entry!.description}\n${legacyMarker(entry!)}`;
    // The V1 marker is longer (dir=), so the V1 renderer would cut the text.
    expect(buildCamtDescriptionWithMetadataV1(entry!.description, entry!)!.split("\n")[0]!.length).toBeLessThan(entry!.description!.length);
    const rerun = await projectBooked(xml, [apiRow(9004, entry!, description)]);
    expect(rerun.descriptors).toHaveLength(0);
    expect(skippedAsDuplicate(rerun)).toHaveLength(1);
  });

  describe("does not skip without corroboration", () => {
    const xml = wrap(crdt({ ...E682, ref: "NEW-REF-682" }));
    const entry = () => parse(xml)[0]!;
    const expectNotSkipped = async (ledger: Transaction[]) => {
      const rerun = await projectEntries(xml, ledger);
      expect(rerun.descriptors).toHaveLength(1);
      expect(skippedAsDuplicate(rerun)).toHaveLength(0);
      return rerun;
    };

    it("a copied marker on another payer's row", async () => {
      await expectNotSkipped([currentRow(9005, entry(), { bank_account_name: "Other payer OU", ref_number: "12345678" })]);
    });

    it("a different stored payer alone", async () => {
      await expectNotSkipped([currentRow(9011, entry(), { bank_account_name: "Other payer OU" })]);
    });

    it("a different stored reference number alone", async () => {
      await expectNotSkipped([currentRow(9012, entry(), { ref_number: "12345678" })]);
    });

    it("a copied marker with an edited description", async () => {
      const description = currentRow(0, entry()).description!.replace("EXAMPLE", "EXAMPLX");
      const rerun = await expectNotSkipped([apiRow(9006, entry(), description)]);
      expect(rerun.descriptors[0]!.possibleDuplicateMatches.map(m => m.id)).toEqual([9006]);
    });

    it("stored text shorter than the description without being the renderer's cut", async () => {
      const marker = currentRow(0, entry()).description!.split("\n").pop()!;
      await expectNotSkipped([apiRow(9007, entry(), `${entry().description!.slice(0, 20)}\n${marker}`)]);
    });

    it("stored text one character short of the renderer's cut", async () => {
      const [text, marker] = currentRow(0, entry()).description!.split("\n") as [string, string];
      await expectNotSkipped([apiRow(9014, entry(), `${text.slice(0, -1)}\n${marker}`)]);
    });

    it("a direct bank_ref_number contradicting the marker", async () => {
      await expectNotSkipped([currentRow(9008, entry(), { bank_ref_number: "OTHER-REF" })]);
    });

    it("a direct bank_account_no contradicting the entry IBAN", async () => {
      await expectNotSkipped([currentRow(9015, entry(), { bank_account_no: "EE000000000000000000" })]);
    });

    it("a different stored amount", async () => {
      await expectNotSkipped([currentRow(9009, entry(), { amount: 681 })]);
    });

    it("a marker carrying another entry's sig", async () => {
      const other = parse(wrap(crdt({ ...E682, ref: "NEW-REF-682", amount: "683.00" })))[0]!;
      const otherMarker = currentRow(0, other).description!.split("\n").pop()!;
      const [text] = currentRow(0, entry()).description!.split("\n") as [string];
      await expectNotSkipped([apiRow(9010, entry(), `${text}\n${otherMarker}`)]);
    });
  });

  it("does not use the signature path for legs sharing a repeated reference", async () => {
    const xml = wrap(ntry("100.00", "SPLIT-REF", leg("50.00", "EUR", "", "Supplier OÜ", "A".repeat(140)) + leg("50.00", "EUR", "", "Supplier OÜ", "B".repeat(140))));
    const entries = parse(xml);
    const ledger = entries.map((e, i) => currentRow(9020 + i, e, { type: "C" }));
    const rerun = await projectEntries(xml, ledger);
    expect(rerun.descriptors).toHaveLength(0);
    expect(skippedAsDuplicate(rerun)).toHaveLength(0);
  });

  it("routes a whole split entry to partial-legacy review when an untrusted marker row carries its reference", async () => {
    const xml = wrap(ntry("185.00", "R1", leg("100.00", "USD", "90.00") + leg("100.00", "USD", "95.00")));
    const entries = parse(xml);
    const old = { ...entries[0]!, amount: 92.5, description: "Supplier invoice 1 ".repeat(8) };
    const stored = apiRow(9030, old, render(old.description, `[e-arveldaja-mcp:camt br=R1 dir=DBIT sig=${"0".repeat(16)}]`));
    const rerun = await projectEntries(xml, [stored]);
    expect(rerun.descriptors).toHaveLength(0);
    expect(rerun.skipped.map(row => row.amount)).toEqual([90, 95]);
    expect(rerun.skipped.every(row => /previous release imported only in part/.test(row.review_note ?? ""))).toBe(true);
  });
});

// Before 7490e3d a camt.053.001.08 party wrapped in <Pty> parsed with no name or
// registry code, and its marker was signed over that empty name. Re-importing the
// same movement now (v08 with the name, or the bank's v02 export) must book nothing.
describe("CAMT re-import against rows a pre-<Pty> release imported from camt.053.001.08", () => {
  const orgId = "<Id><OrgId><Othr><Id>14999999</Id><SchmeNm><Cd>COID</Cd></SchmeNm></Othr></OrgId></Id>";
  const party = (v08: boolean, name: string) => v08
    ? `<Cdtr><Pty><Nm>${name}</Nm>${orgId}</Pty></Cdtr>`
    : `<Cdtr><Nm>${name}</Nm>${orgId}</Cdtr>`;
  const movement = (v08: boolean, o: { ref?: string; amount?: string; iban?: string; name?: string } = {}) =>
    `<Ntry><Amt Ccy="EUR">${o.amount ?? "25.00"}</Amt><CdtDbtInd>DBIT</CdtDbtInd><BookgDt><Dt>2026-03-10</Dt></BookgDt>` +
    `<AcctSvcrRef>${o.ref ?? "PTY-REF-0001"}</AcctSvcrRef><NtryDtls><TxDtls><RltdPties>${party(v08, o.name ?? "OÜ Meening")}` +
    `<CdtrAcct><Id><IBAN>${o.iban ?? "EE927700771006313596"}</IBAN></Id></CdtrAcct></RltdPties></TxDtls></NtryDtls></Ntry>`;
  const statement = (v08: boolean, entries: string) => `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.${v08 ? "08" : "02"}"><BkToCstmrStmt><Stmt><Id>s</Id>
<Acct><Id><IBAN>EE637700771011212909</IBAN></Id><Ccy>EUR</Ccy></Acct>${entries}</Stmt></BkToCstmrStmt></Document>`;
  const loaded = (xml: string) => {
    const preflight = preflightCamt053Xml(xml);
    if (!preflight.ok) throw new Error("preflight rejected");
    return preflight.value;
  };
  /** What the pre-7490e3d parser returned for a v08 file: the <Pty> party unread. */
  const preFixV08 = (xml: string): CamtParseResult => {
    const value = loaded(xml);
    return { ...value, entries: value.entries.map(e => ({ ...e, counterparty_name: undefined, counterparty_reg_code: undefined })) };
  };
  /** Created rows as GET /transactions returns them: type C, no bank reference or IBAN. */
  const readBack = (projection: Awaited<ReturnType<typeof project>>): Transaction[] =>
    projection.descriptors.map((descriptor, index) => ({
      ...descriptor.payload, id: 3000 + index, status: "PROJECT", type: "C",
      bank_ref_number: null, bank_account_no: null, bank_account_name: descriptor.payload.bank_account_name ?? null,
    }) as Transaction);
  const oldLedger = async () => {
    const old = await project(preFixV08(statement(true, movement(true))), []);
    expect(old.descriptors).toHaveLength(1);
    const ledger = readBack(old);
    expect(ledger[0]!.bank_account_name).toBeNull();
    expect(isTrustedCamtDescriptionMetadata(ledger[0]!)).toBe(true);
    return ledger;
  };

  it("the current parser reads the name the old one lost", () => {
    expect(loaded(statement(true, movement(true))).entries[0]).toMatchObject({ counterparty_name: "OÜ Meening", counterparty_reg_code: "14999999" });
    expect(preFixV08(statement(true, movement(true))).entries[0]!.counterparty_name).toBeUndefined();
  });

  it.each([["camt.053.001.08", true], ["camt.053.001.02", false]] as const)("re-importing as %s creates nothing", async (_format, v08) => {
    const ledger = await oldLedger();
    const rerun = await project(statement(v08, movement(v08)), ledger);
    expect(rerun.descriptors).toHaveLength(0);
    expect(rerun.skipped.map(row => [row.duplicate_transaction_ids, row.review_note])).toEqual([[[3000], undefined]]);
  });

  it("counts repeated movements against the nameless row exactly as against a named one", async () => {
    const xml = statement(true, movement(true) + movement(true));
    const outcome = (p: Awaited<ReturnType<typeof project>>) =>
      [p.descriptors.length, p.skipped.map(row => [row.reason, row.duplicate_transaction_ids, row.review_note])];
    const named = readBack(await project(statement(true, movement(true)), []));
    expect(outcome(await project(xml, await oldLedger()))).toEqual(outcome(await project(xml, named)));
  });

  it.each([
    ["another bank reference", { ref: "PTY-REF-0002" }],
    ["another amount", { amount: "25.01" }],
    ["another creditor IBAN", { iban: "EE382200221020145685" }],
  ])("still books a different movement (%s)", async (_name, change) => {
    const ledger = await oldLedger();
    const rerun = await project(statement(true, movement(true, change)), ledger);
    expect(rerun.descriptors).toHaveLength(1);
    expect(rerun.skipped).toHaveLength(0);
  });

  it("does not take a row stored under another creditor name as the same movement", async () => {
    const other = readBack(await project(statement(false, movement(false, { name: "Other Creditor AS" })), []));
    const rerun = await project(statement(true, movement(true)), other);
    expect(rerun.skipped.filter(row => row.review_note === undefined && row.duplicate_transaction_ids.length > 0)).toHaveLength(0);
  });

  const batchLeg = (name?: string) => `<TxDtls><AmtDtls><TxAmt><Amt Ccy="EUR">25.00</Amt></TxAmt></AmtDtls>` +
    (name ? `<RltdPties><Cdtr><Nm>${name}</Nm></Cdtr></RltdPties>` : "") + `</TxDtls>`;
  /** One <Ntry>, bank reference BATCH1, two €25 legs, no IBAN or remittance. */
  const batch = (first?: string, second?: string) => statement(false,
    `<Ntry><Amt Ccy="EUR">50.00</Amt><CdtDbtInd>DBIT</CdtDbtInd><BookgDt><Dt>2026-03-10</Dt></BookgDt>` +
    `<AcctSvcrRef>BATCH1</AcctSvcrRef><NtryDtls>${batchLeg(first)}${batchLeg(second)}</NtryDtls></Ntry>`);

  it.each([
    ["two named legs (Alpha Store, Beta Store)", "Beta Store"],
    ["a named leg and a genuinely nameless leg", undefined],
  ] as const)("holds every claimant when %s compete for one nameless old row", async (_name, second) => {
    const xml = batch("Alpha Store", second);
    expect(loaded(xml).entries.map(e => e.counterparty_name)).toEqual(["Alpha Store", second]);
    // Only the second leg is in the ledger, stored nameless by the pre-<Pty> release.
    const old = await project(preFixV08(xml), []);
    expect(old.descriptors).toHaveLength(2);
    const ledger = readBack(old).slice(1, 2);
    expect(ledger[0]!.bank_account_name).toBeNull();
    const rerun = await project(xml, ledger);
    expect(rerun.descriptors).toHaveLength(0);
    expect(rerun.skipped).toHaveLength(2);
    expect(rerun.skipped.filter(row => row.duplicate_transaction_ids.length > 0)).toHaveLength(0);
    expect(rerun.skipped.every(row => row.skip_code === "camt_lossy_identity_ambiguous")).toBe(true);
  });
});
