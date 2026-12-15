import { describe, expect, it } from "vitest";
import { extractReceiptFieldsFromText, hasNonInvoiceHeading } from "../tools/receipt-extraction.js";
import { summarizeInvoiceExtraction } from "../invoice-extraction-fallback.js";
import { buildExtractionConfidenceSignals } from "./extraction-signals.js";
import { applyReverseChargeAutoDetection, reverseChargePhraseOnEstonianSupplier, shouldGateCreation } from "./booking-policy.js";

// Fable review 2026-12-15 E-M1..E-M4: holds only. No extracted number or date changes.
const body = ["Netosumma 100,00", "Käibemaks 24% 24,00", "Kokku 124,00 EUR"];
const read = (...head: string[]) => extractReceiptFieldsFromText(["Näidis Tarnija OÜ", ...head, ...body].join("\n"), "x.pdf");

function gatesInCreateMode(fields: ReturnType<typeof read>): boolean {
  const summary = summarizeInvoiceExtraction(fields, buildExtractionConfidenceSignals(fields, {}));
  return shouldGateCreation(summary, "create").gate;
}

describe("E-M1: a generic-fallback number from a customer / contract / order / PO line", () => {
  it("holds as invoice_number_ambiguous and keeps the number", () => {
    for (const [head, number] of [
      [["Invoice #1001", "Customer No. 44556"], "44556"],
      [["Invoice # 1001", "Customer number: 44556"], "44556"],
      [["Kliendi nr 778899"], "778899"],
      [["ARVE", "Lepingu nr 5566123", "Number: 2026-0042"], "5566123"],
      [["Invoice #1001", "PO Number: 778812"], "778812"],
      [["Tellimuse nr 552310"], "552310"],
      [["Registered number 12345678"], "12345678"],
    ] as const) {
      const fields = read(...head);
      expect(fields.invoice_number, head.join(" / ")).toBe(number);
      expect(fields.invoice_number_ambiguous, head.join(" / ")).toBe(true);
      expect(gatesInCreateMode(fields), head.join(" / ")).toBe(true);
    }
  });

  it("does not hold an invoice-labelled number, or a label in another column", () => {
    expect(read("Arve nr 2026-0042", "Kliendi nr 778899").invoice_number_ambiguous).toBeUndefined();
    const fields = read("Dokument no. 2026-0042    Klient: Ostja OÜ");
    expect(fields.invoice_number).toBe("2026-0042");
    expect(fields.invoice_number_ambiguous).toBeUndefined();
    // "Po" inside a word or lower-case is no PO label.
    expect(read("Pood no. 2026-0042").invoice_number_ambiguous).toBeUndefined();
  });
});

describe("E-M2: non_invoice_heading", () => {
  it("fires on a prepayment / proforma / order-confirmation / reminder heading in the first lines", () => {
    for (const heading of [
      "ETTEMAKSUARVE nr 2026-55",
      "Ettemaksuarve",
      "Proforma arve nr PF-2026-17",
      "TELLIMUSE KINNITUS nr 552310",
      "Order confirmation",
      "Prepayment invoice No. 77",
      "Meeldetuletus",
      "Payment reminder #4411",
      "Ettemaksuarve    Clanwilliam Place",
    ]) {
      expect(hasNonInvoiceHeading(["Näidis OÜ", heading, "Arve saadetakse hiljem."].join("\n")), heading).toBe(true);
    }
    const fields = read("ETTEMAKSUARVE nr 2026-55");
    expect(fields.non_invoice_heading).toBe(true);
    expect(fields.invoice_number).toBe("2026-55");
    expect(gatesInCreateMode(fields)).toBe(true);
  });

  it("does not fire on a body mention, a sentence, or a heading below the first eight lines", () => {
    expect(hasNonInvoiceHeading("Arve nr 1\nPärast ettemaksuarve tasumist väljastame arve.")).toBe(false);
    expect(hasNonInvoiceHeading("Arve nr 1\nReminder about your subscription")).toBe(false);
    expect(hasNonInvoiceHeading(["Arve nr 1", ...Array.from({ length: 8 }, (_, i) => `Rida ${i}`), "Meeldetuletus"].join("\n"))).toBe(false);
    const fields = read("Arve nr 2026-0042", "Ettemaksuarve nr EMSS70002960 tasutud 01.02.2026");
    expect(fields.non_invoice_heading).toBeUndefined();
  });
});

describe("E-M3: invoice_date_ambiguous", () => {
  it("holds a labelled slash date with both parts ≤ 12 and keeps the day-first reading", () => {
    const fields = read("Arve nr 2026-0042", "Invoice date: 03/11/2026");
    expect(fields.invoice_date).toBe("2026-11-03");
    expect(fields.invoice_date_ambiguous).toBe(true);
    expect(gatesInCreateMode(fields)).toBe(true);
  });

  it("is cleared only when another slash date proves day-first order", () => {
    const proven = read("Arve nr 2026-0042", "Invoice date: 03/11/2026", "Due date: 17/11/2026");
    expect(proven.invoice_date).toBe("2026-11-03");
    expect(proven.invoice_date_ambiguous).toBeUndefined();
    // A month-first proof disagrees with the day-first reading: held.
    const contradicted = read("Arve nr 2026-0042", "Invoice date: 03/11/2026", "Due date: 03/25/2026");
    expect(contradicted.invoice_date).toBe("2026-11-03");
    expect(contradicted.invoice_date_ambiguous).toBe(true);
  });

  it("does not fire on equal parts, a part above 12, or dotted dates", () => {
    expect(read("Arve nr 1", "Invoice date: 05/05/2026").invoice_date_ambiguous).toBeUndefined();
    expect(read("Arve nr 1", "Invoice date: 13/11/2026").invoice_date_ambiguous).toBeUndefined();
    expect(read("Arve nr 1", "Arve kuupäev: 03.11.2026").invoice_date_ambiguous).toBeUndefined();
  });

  it("also marks an unlabelled first slash date", () => {
    const fields = read("Arve nr 1", "03/11/2026");
    expect(fields.invoice_date_unlabelled).toBe(true);
    expect(fields.invoice_date_ambiguous).toBe(true);
  });
});

describe("E-M4: reverse-charge phrase on an Estonian supplier record", () => {
  type ApplyArgs = Parameters<typeof applyReverseChargeAutoDetection>;
  const booking = (): ApplyArgs[0] => ({
    source: "supplier_history",
    item: { cl_purchase_articles_id: 1, purchase_accounts_id: 4900, custom_title: "Metall", amount: 1 },
  } as ApplyArgs[0]);
  const phrase = { raw_text: "Käibemaks 0,00 KMS § 41¹ pöördmaksustamine, käibemaksu tasub ostja" } as ApplyArgs[1];
  const resolution = (client: Record<string, unknown>) => ({ found: true, created: false, client } as unknown as ApplyArgs[2]);

  it("flags phrase_match when the matched client is EST or has an EE VAT number", () => {
    for (const client of [{ id: 5, cl_code_country: "EST" }, { id: 5, cl_code_country: null, invoice_vat_no: "EE100931558" }]) {
      const suggestion = booking();
      const notes: string[] = [];
      applyReverseChargeAutoDetection(suggestion, phrase, resolution(client), true, notes);
      expect(suggestion.reverse_charge_reason).toBe("phrase_match");
      expect(reverseChargePhraseOnEstonianSupplier(suggestion, resolution(client))).toBe(true);
      expect(notes.join(" ")).toContain("KMD row 7");
    }
    const summary = summarizeInvoiceExtraction(
      { supplier_name: "Metall OÜ", invoice_number: "1", invoice_date: "2026-11-03", total_gross: 1000, currency: "EUR", raw_text: "x" },
      { domestic_reverse_charge_phrase_unverified: true },
    );
    expect(summary.confidence).toBe("medium");
    expect(shouldGateCreation(summary, "create").gate).toBe(true);
  });

  it("does not flag a foreign supplier record even when the document prints an EE VAT number", () => {
    const client = { id: 5, cl_code_country: "IRL", invoice_vat_no: "IE3668997OH" };
    const suggestion = booking();
    applyReverseChargeAutoDetection(suggestion, { ...phrase, supplier_vat_no: "EE100000010" } as ApplyArgs[1], resolution(client), true, []);
    expect(suggestion.reverse_charge_reason).toBe("phrase_match");
    expect(reverseChargePhraseOnEstonianSupplier(suggestion, resolution(client))).toBe(false);
    // A preview client (no matched record) is not flagged.
    expect(reverseChargePhraseOnEstonianSupplier(suggestion, { found: false, created: false, preview_client: { cl_code_country: "EST" } } as unknown as ApplyArgs[2])).toBe(false);
  });
});
