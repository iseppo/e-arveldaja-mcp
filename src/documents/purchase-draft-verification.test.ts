import { describe, expect, it } from "vitest";
import { draftFingerprint, draftReadbackMismatches } from "./purchase-draft-verification.js";
import { draftFingerprint as readingFingerprint, draftReadbackMismatches as readingMismatches } from "./reading-operations.js";

describe("shared purchase draft evidence", () => {
  const model: any = { clients_id: 42, number: "A-1", create_date: "2026-03-15", cl_currencies_id: "EUR", items: [{ custom_title: "Teenus", purchase_accounts_id: 5000, total_net_price: 100, vat_rate_dropdown: "24" }] };
  const draft: any = { ...model, id: 7, status: "PROJECT", net_price: 100, vat_price: 24, gross_price: 124,
    base_net_price: 100, base_vat_price: 24, base_gross_price: 124,
    items: [{ ...model.items[0], amount: 1, cl_fringe_benefits_id: 1, vat_amount: 24, vat_rate: 24, base_total_net_price: 100 }] };

  it("reading compatibility exports use exactly the shared evidence functions", () => {
    expect(readingFingerprint).toBe(draftFingerprint);
    expect(readingMismatches).toBe(draftReadbackMismatches);
    expect(draftReadbackMismatches(draft, model, { vatPrice: 24, grossPrice: 124 }, true)).toEqual([]);
  });

  it.each(["client_name", "cash_accounts_id", "cash_accounts_dimensions_id", "ref_number", "notes", "unknown_posting_field"])("new %s is material at registration", field => {
    expect(draftFingerprint({ ...draft, [field]: "changed" })).not.toBe(draftFingerprint(draft));
  });

  it("omitted expected money and unknown readback fields fail closed", () => {
    const incomplete = structuredClone(draft); delete incomplete.base_gross_price;
    expect(draftReadbackMismatches(incomplete, model, { vatPrice: 24, grossPrice: 124 }, true)).toContain("base_gross_price");
    expect(draftReadbackMismatches({ ...draft, unknown_posting_field: 1 }, model, { vatPrice: 24, grossPrice: 124 }, true)).toContain("unknown_posting_field");
  });

  it("document text remains exact while numeric readbacks allow numeric strings", () => {
    expect(draftReadbackMismatches({ ...draft, gross_price: "124.00" } as any, model, { vatPrice: 24, grossPrice: 124 }, true)).toEqual([]);
    expect(draftReadbackMismatches({ ...draft, number: "01" }, { ...model, number: "1" }, { vatPrice: 24, grossPrice: 124 }, true)).toContain("number");
  });

  it("holds an inferred unit with a large extension gap before issuing a confirmation handle", () => {
    const intended = { ...model, items: [{ ...model.items[0], amount: 300 }] };
    const observed = { ...draft, items: [{ ...draft.items[0], amount: 300, unit_net_price: 0.33 }] };
    expect(draftReadbackMismatches(observed, intended, {}, true)).toContain("items");
  });

  it("preserves unit-price precision even when the line total is unchanged", () => {
    const intended = { ...model, items: [{ ...model.items[0], amount: 200, unit_net_price: 0.5 }] };
    const observed = (unit: string) => ({ ...draft, items: [{ ...draft.items[0], amount: 200, unit_net_price: unit }] });
    expect(draftReadbackMismatches(observed("0.5000"), intended, {}, true)).toEqual([]);
    expect(draftReadbackMismatches(observed("0.504"), intended, {}, true)).toContain("items[0].unit_net_price");
  });

  it("accepts a server-derived line net or unit price tie at either rounding (RIK's own tie rounding is unobserved), and nothing wider", () => {
    // A foreign line's EUR base (2.01 USD / 1.2 = 1.675) is the exact 1.68 only; the float 1.67 is a mismatch.
    const usdModel = { ...model, cl_currencies_id: "USD", currency_rate: 1.2, items: [{ ...model.items[0], total_net_price: 2.01 }] };
    const usdDraft = { ...draft, ...usdModel, net_price: 2.01, vat_price: 0.48, gross_price: 2.49, base_net_price: 1.68, base_vat_price: 0.4, base_gross_price: 2.08,
      items: [{ ...draft.items[0], total_net_price: 2.01, vat_amount: 0.48, base_total_net_price: 1.68 }] };
    const usdTotals = { vatPrice: 0.48, grossPrice: 2.49 };
    const withBase = (value: number) => ({ ...usdDraft, items: [{ ...usdDraft.items[0], base_total_net_price: value }] });
    expect(draftReadbackMismatches(withBase(1.68), usdModel, usdTotals, true)).toEqual([]);
    expect(draftReadbackMismatches(withBase(1.67), usdModel, usdTotals, true)).toEqual(["items[0].base_total_net_price"]);
    // Net from unit price × quantity 0.15 × 1.5 = 0.225: exact 0.23, binary float 0.22 (no VAT row).
    const unitModel = { ...model, items: [{ custom_title: "Teenus", purchase_accounts_id: 5000, unit_net_price: 0.15, amount: 1.5, vat_rate_dropdown: "0" }] };
    const unitDraft = (net: number) => ({ ...unitModel, id: 9, status: "PROJECT", net_price: net, vat_price: 0, gross_price: net, base_net_price: net, base_vat_price: 0, base_gross_price: net,
      items: [{ ...unitModel.items[0], cl_fringe_benefits_id: 1, total_net_price: net, vat_amount: 0, vat_rate: 0, base_total_net_price: net }] });
    expect(draftReadbackMismatches(unitDraft(0.23), unitModel, { vatPrice: 0, grossPrice: 0.23 }, true)).toEqual([]);
    expect(draftReadbackMismatches(unitDraft(0.22), unitModel, { vatPrice: 0, grossPrice: 0.22 }, true)).toEqual([]);
    const approved = { vatPrice: 0, grossPrice: 0.23 };
    for (const inconsistent of [
      { ...unitDraft(0.23), net_price: 0.22 },
      { ...unitDraft(0.23), base_net_price: 0.22 },
      { ...unitDraft(0.23), items: unitDraft(0.22).items },
      { ...unitDraft(0.23), items: [{ ...unitDraft(0.23).items[0], base_total_net_price: 0.22 }] },
    ]) expect(draftReadbackMismatches(inconsistent, unitModel, approved, true)).not.toEqual([]);
    expect(draftReadbackMismatches({ ...unitDraft(0.23), gross_price: 0.21, base_gross_price: 0.21 },
      unitModel, { vatPrice: 0, grossPrice: 0.21 }, true)).toContain("net_price");
    expect(draftReadbackMismatches(unitDraft(0.21), unitModel, { vatPrice: 0, grossPrice: 0.21 }, true)).toEqual(expect.arrayContaining(["net_price", "items[0].total_net_price"]));
    // An unsent unit price read back as net / quantity 2.01 / 1.2 = 1.675.
    const qtyModel = { ...model, items: [{ ...model.items[0], total_net_price: 2.01, amount: 1.2, vat_rate_dropdown: "0" }] };
    const qtyDraft = (unit: number) => ({ ...qtyModel, id: 10, status: "PROJECT", net_price: 2.01, vat_price: 0, gross_price: 2.01, base_net_price: 2.01, base_vat_price: 0, base_gross_price: 2.01,
      items: [{ ...qtyModel.items[0], cl_fringe_benefits_id: 1, unit_net_price: unit, vat_amount: 0, vat_rate: 0, base_total_net_price: 2.01 }] });
    for (const unit of [1.68, 1.67]) expect(draftReadbackMismatches(qtyDraft(unit), qtyModel, { vatPrice: 0, grossPrice: 2.01 }, true)).toEqual([]);
    expect(draftReadbackMismatches(qtyDraft(1.66), qtyModel, { vatPrice: 0, grossPrice: 2.01 }, true)).toEqual(["items[0].unit_net_price"]);
  });

  it("accepts the API clearing the VAT account and article on a 0% row, and nothing wider", () => {
    const zeroModel = { ...model, items: [{ custom_title: "Workspace", purchase_accounts_id: 5140, total_net_price: 13.6, vat_rate_dropdown: "0", reversed_vat_id: 1, vat_accounts_id: 1510, cl_vat_articles_id: 1 }] };
    const zeroDraft = { ...zeroModel, id: 8, status: "PROJECT", net_price: 13.6, vat_price: 0, gross_price: 13.6, base_net_price: 13.6, base_vat_price: 0, base_gross_price: 13.6,
      items: [{ ...zeroModel.items[0], amount: 1, cl_fringe_benefits_id: 1, vat_amount: 0, vat_rate: 0, base_total_net_price: 13.6, vat_accounts_id: null, cl_vat_articles_id: null }] };
    const totals = { vatPrice: 0, grossPrice: 13.6 };
    expect(draftReadbackMismatches(zeroDraft, zeroModel, totals, true)).toEqual([]);
    // Only both cleared together, only at 0%, only for a VAT-registered company.
    expect(draftReadbackMismatches({ ...zeroDraft, items: [{ ...zeroDraft.items[0], cl_vat_articles_id: 2 }] }, zeroModel, totals, true)).toContain("items[0].cl_vat_articles_id");
    expect(draftReadbackMismatches({ ...zeroDraft, items: [{ ...zeroDraft.items[0], vat_accounts_id: 1520 }] }, zeroModel, totals, true)).toContain("items[0].vat_accounts_id");
    const at24 = { ...model, items: [{ ...model.items[0], vat_accounts_id: 1510, cl_vat_articles_id: 1 }] };
    const at24Draft = { ...draft, items: [{ ...draft.items[0], vat_accounts_id: null, cl_vat_articles_id: null }] };
    expect(draftReadbackMismatches(at24Draft, at24, { vatPrice: 24, grossPrice: 124 }, true)).toEqual(expect.arrayContaining(["items[0].vat_accounts_id", "items[0].cl_vat_articles_id"]));
  });

  describe("a row without VAT (\"-\") in a VAT-registered company", () => {
    type Row = Record<string, unknown> & { total_net_price: number };
    const sent = (net: number, extra: object = {}): Row => ({ custom_title: "Row", purchase_accounts_id: 5000, purchase_accounts_dimensions_id: 9, total_net_price: net,
      vat_rate_dropdown: "-", vat_accounts_id: 1510, cl_vat_articles_id: 1, ...extra });
    const noVat = { vat_rate: null, vat_amount: null, vat_accounts_id: null, vat_accounts_dimensions_id: null, cl_vat_articles_id: null,
      reversed_vat_id: null, project_no_vat_gross_price: null };
    const read = (row: Row, extra: object = noVat): Row => ({ ...row, amount: 1, cl_fringe_benefits_id: 1, unit_net_price: null, base_total_net_price: row.total_net_price, ...extra });
    const taxed = (net: number) => sent(net, { vat_rate_dropdown: "24" });
    const mismatches = (rows: Row[], readRows: Row[], vat: number, isVatRegistered = true) => {
      const net = Math.round(rows.reduce((sum, row) => sum + row.total_net_price, 0) * 100) / 100;
      const gross = Math.round((net + vat) * 100) / 100;
      const intended = { ...model, items: rows };
      return draftReadbackMismatches({ ...intended, id: 8, status: "PROJECT", net_price: net, vat_price: vat, gross_price: gross,
        base_net_price: net, base_vat_price: vat, base_gross_price: gross, items: readRows }, intended, { vatPrice: vat, grossPrice: gross }, isVatRegistered);
    };

    it("accepts the live shape with every VAT field empty: alone, beside a taxed row, and as a discount", () => {
      const plain = sent(10, { vat_accounts_id: undefined, cl_vat_articles_id: undefined });
      expect(mismatches([sent(10)], [read(sent(10))], 0)).toEqual([]);
      expect(mismatches([plain], [read(plain)], 0)).toEqual([]);
      const t100 = read(taxed(100), { vat_rate: 24, vat_amount: 24 });
      expect(mismatches([taxed(100), sent(10)], [t100, read(sent(10))], 24)).toEqual([]);
      expect(mismatches([sent(10), taxed(100)], [read(sent(10)), t100], 24)).toEqual([]);
      expect(mismatches([taxed(119.92), sent(-104)], [read(taxed(119.92), { vat_rate: 24, vat_amount: 28.78 }), read(sent(-104))], 28.78)).toEqual([]);
    });

    it.each([
      ["a kept VAT account", { vat_accounts_id: 1510 }, "cl_vat_articles_id"],
      ["another VAT account", { vat_accounts_id: 1520 }, "vat_accounts_id"],
      ["a VAT account dimension", { vat_accounts_dimensions_id: 3 }, "vat_accounts_dimensions_id"],
      ["a kept VAT article", { cl_vat_articles_id: 1 }, "vat_accounts_id"],
      ["a reverse charge", { reversed_vat_id: 1 }, "reversed_vat_id"],
      ["a VAT rate", { vat_rate: 24 }, "vat_rate"],
      ["a VAT amount", { vat_amount: 2.4 }, "vat_amount"],
      ["a zero VAT amount", { vat_amount: 0 }, "vat_accounts_id"],
      ["a gross override", { project_no_vat_gross_price: 10 }, "vat_accounts_id"],
      ["an omitted field", { vat_amount: undefined }, "vat_amount"],
      ["another rate", { vat_rate_dropdown: "0" }, "vat_rate_dropdown"],
      ["another net", { total_net_price: 11 }, "total_net_price"],
      ["another cost account", { purchase_accounts_id: 5001 }, "purchase_accounts_id"],
      ["another dimension", { purchase_accounts_dimensions_id: 10 }, "purchase_accounts_dimensions_id"],
    ] as [string, object, string][])("refuses %s", (_label, change, field) => {
      expect(mismatches([sent(10)], [read(sent(10), { ...noVat, ...change })], 0)).toContain(`items[0].${field}`);
    });

    it("refuses the empty shape on a taxed row, with non-zero VAT, and for a company without VAT registration", () => {
      const withVat = { ...sent(100), vat_amount: 24 };
      expect(mismatches([withVat], [read(sent(100))], 0)).not.toEqual([]);
      expect(mismatches([taxed(100)], [read(taxed(100))], 24)).toEqual(expect.arrayContaining(["items[0].vat_amount", "items[0].vat_accounts_id"]));
      expect(mismatches([sent(100)], [read(sent(100))], 24)).not.toEqual([]);
      expect(mismatches([sent(10, { vat_rate: 24 })], [read(sent(10))], 0)).toContain("items[0].vat_rate");
      const unregistered = sent(10, { vat_accounts_id: undefined, cl_vat_articles_id: 1 });
      expect(mismatches([unregistered], [read(unregistered)], 0, false)).not.toEqual([]);
    });
  });

  it("accepts the API ignoring the last row's VAT residue on a VAT-registered invoice, and nothing wider", () => {
    // Live 2026-10-28 (Tele2): net 483.07 at 24% is 115.94; the invoice prints VAT 115.93.
    const residueModel = { ...model, items: [{ ...model.items[0], total_net_price: 483.07 }] };
    const totals = { vatPrice: 115.93, grossPrice: 599 };
    const header = { net_price: 483.07, vat_price: 115.93, gross_price: 599, base_net_price: 483.07, base_vat_price: 115.93, base_gross_price: 599 };
    const row = { ...draft.items[0], total_net_price: 483.07, base_total_net_price: 483.07 };
    const ignored = { ...draft, ...header, items: [{ ...row, vat_amount: 115.94, project_no_vat_gross_price: null }] };
    const absorbed = { ...draft, ...header, items: [{ ...row, vat_amount: 115.93, project_no_vat_gross_price: 599 }] };
    expect(draftReadbackMismatches(absorbed, residueModel, totals, true)).toEqual([]);
    expect(draftReadbackMismatches(ignored, residueModel, totals, true)).toEqual([]);
    // The invoice VAT must still be the approved one, and the row VAT exactly net × rate.
    expect(draftReadbackMismatches({ ...ignored, vat_price: 115.94 }, residueModel, totals, true)).toContain("vat_price");
    expect(draftReadbackMismatches({ ...ignored, items: [{ ...ignored.items[0], vat_amount: 115.95 }] }, residueModel, totals, true)).toContain("items[0].vat_amount");
    // Without a residue there is nothing to ignore.
    expect(draftReadbackMismatches({ ...draft, items: [{ ...draft.items[0], vat_amount: 24.01 }] }, model, { vatPrice: 24, grossPrice: 124 }, true)).toContain("items[0].vat_amount");
    // A reverse-charge row's self-assessed VAT is no residue: explicit 0 / 100 sends no override, and the row reads
    // back its own VAT (net × rate, no override); any other row VAT is still a mismatch.
    const reverseModel = { ...model, items: [{ ...model.items[0], reversed_vat_id: 1, total_net_price: 100 }] };
    const reverseDraft = { ...draft, vat_price: 0, gross_price: 100, base_vat_price: 0, base_gross_price: 100, items: [{ ...draft.items[0], reversed_vat_id: 1, vat_amount: 24, project_no_vat_gross_price: null }] };
    expect(draftReadbackMismatches(reverseDraft, reverseModel, { vatPrice: 0, grossPrice: 100 }, true)).toEqual([]);
    expect(draftReadbackMismatches({ ...reverseDraft, items: [{ ...reverseDraft.items[0], vat_amount: 0, project_no_vat_gross_price: 100 }] }, reverseModel, { vatPrice: 0, grossPrice: 100 }, true))
      .toContain("items[0].vat_amount");
    // Mixed ordinary 100 + reverse-charge 50 at explicit VAT 24 / gross 174: both rows read back their own VAT.
    const mixedModel = { ...model, items: [{ ...model.items[0], total_net_price: 100 }, { ...model.items[0], reversed_vat_id: 1, total_net_price: 50 }] };
    const mixedDraft = { ...draft, net_price: 150, vat_price: 24, gross_price: 174, base_net_price: 150, base_vat_price: 24, base_gross_price: 174, items: [
      { ...draft.items[0], total_net_price: 100, base_total_net_price: 100, vat_amount: 24, project_no_vat_gross_price: null },
      { ...draft.items[0], reversed_vat_id: 1, total_net_price: 50, base_total_net_price: 50, vat_amount: 12, project_no_vat_gross_price: null },
    ] };
    expect(draftReadbackMismatches(mixedDraft, mixedModel, { vatPrice: 24, grossPrice: 174 }, true)).toEqual([]);
    // Only a VAT-registered company: the same readback shape on a non-VAT company is a mismatch.
    expect(draftReadbackMismatches(ignored, residueModel, totals, false)).not.toEqual([]);
    // Only the last row: a first row reading the same shape is still compared normally.
    const twoModel = { ...residueModel, items: [{ ...model.items[0], total_net_price: 100 }, { ...model.items[0], total_net_price: 483.07 }] };
    const twoTotals = { vatPrice: 139.93, grossPrice: 723 };
    const twoHeader = { net_price: 583.07, vat_price: 139.93, gross_price: 723, base_net_price: 583.07, base_vat_price: 139.93, base_gross_price: 723 };
    const first = { ...draft.items[0], total_net_price: 100, base_total_net_price: 100, vat_amount: 24, project_no_vat_gross_price: null };
    const twoDraft = { ...draft, ...twoHeader, items: [first, { ...row, vat_amount: 115.94, project_no_vat_gross_price: null }] };
    expect(draftReadbackMismatches(twoDraft, twoModel, twoTotals, true)).toEqual([]);
    expect(draftReadbackMismatches({ ...twoDraft, items: [{ ...first, vat_amount: 24.01 }, twoDraft.items[1]] }, twoModel, twoTotals, true)).toEqual(["items[0].vat_amount"]);
  });
});
