import { describe, expect, it } from "vitest";
import { extractReceiptFieldsFromText } from "../tools/receipt-extraction.js";
import type { LayoutTextItem } from "../document-identifiers.js";

const head = ["Näidis Teenused OÜ", "Arve nr 2025-441", "Arve kuupäev 05.11.2025"];
const read = (lines: string[]) => extractReceiptFieldsFromText([...head, ...lines].join("\n"), "arve.pdf");

describe("balance_in_total (DOC-2): the difference of two totals is a printed arrears or prepaid amount", () => {
  it.each<[string, string[]]>([
    ["arrears", ["Käibemaks 0,00", "Arve kokku 500,00", "Võlgnevus 500,00", "Tasuda kokku 1000,00 EUR"]],
    ["previous balance, payable label", ["Käibemaks 0,00", "Arve summa 80,00", "Eelmine saldo 75,00", "Tasumisele kuulub 155,00"]],
    ["prepayment", ["Arve kokku 500,00", "Ettemaks 200,00", "Tasuda 300,00 EUR"]],
    ["already paid", ["Arve kokku 500,00", "Tasutud 200,00", "Jääb tasuda 300,00 EUR"]],
    ["a payable label naming the arrears", ["Arve kokku 500,00", "Võlgnevus 500,00", "Tasuda koos võlgnevusega 1000,00"]],
    ["opening balance less payments", ["Arvestatud kokku 80,00", "Algsaldo 75,00", "Laekunud 50,00", "Tasuda 105,00"]],
    ["label and amount on separate lines", ["Arve kokku", "500,00", "Võlgnevus", "500,00", "Tasuda kokku", "1000,00"]],
    ["one row of labels over one row of amounts", ["Arve summa    Võlgnevus    Tasuda", "500,00    500,00    1000,00"]],
    ["all on one line", ["Arve kokku 500,00 Võlgnevus 500,00 Tasuda 1000,00 EUR"]],
    ["whole euros", ["Arve kokku 500 EUR", "Võlgnevus 120 EUR", "Tasuda kokku 620 EUR"]],
    ["thousands", ["Arve kokku 1 500,00", "Võlgnevus 1 500,00", "Tasuda kokku 3 000,00"]],
    ["English previous balance", ["Invoice total 124.00", "Previous balance 50.00", "Amount due 174.00 EUR"]],
    ["English prepayment", ["Total 500.00", "Less prepayment 200.00", "Amount due 300.00 EUR"]],
    ["English amount paid", ["Total 500.00", "Amount paid 200.00", "Balance due 300.00 EUR"]],
    ["English statement", ["Balance brought forward 75.00", "Current charges 80.00", "Amount due 155.00 EUR"]],
    ["English outstanding balance as the payable", ["Invoice total 80.00", "Previous balance 75.00", "Total outstanding balance 155.00 EUR"]],
  ])("holds %s", (_name, lines) => {
    expect(read(lines).balance_in_total).toBe(true);
  });

  it.each<[string, string[]]>([
    ["no arrears line", ["Summa km-ta 100,00", "Käibemaks 24% 24,00", "Kokku 124,00 EUR"]],
    ["card receipt, paid = total", ["Summa km-ta 10,00", "Käibemaks 24% 2,40", "Kokku 12,40", "Tasutud kaardiga 12,40"]],
    ["cash tendered and change", ["Kokku 12,40", "Tasutud sularahas 20,00", "Tagasi 7,60"]],
    ["cash tendered, English", ["Total 12.40", "Cash 20.00", "Change 7.60"]],
    ["settled invoice", ["Arve kokku 124,00", "Tasutud 124,00", "Jäänud tasuda 0,00"]],
    ["discount", ["Kokku 100,00", "Allahindlus 10,00", "Tasuda 90,00"]],
    ["rounding", ["Kokku 12,42", "Ümardamine 0,02", "Tasuda 12,40"]],
    ["net, VAT and gross with a paid line", ["Kokku km-ta 100,00", "Käibemaks 24% 24,00", "Kokku 124,00", "Tasutud 124,00"]],
    ["zero arrears", ["Arve kokku 500,00", "Võlgnevus 0,00", "Tasuda kokku 500,00"]],
    ["arrears shown, not in the payable total", ["Arve kokku 500,00", "Võlgnevus 75,00", "Tasuda kokku 500,00"]],
    ["prepayment terms in prose", ["Kokku 124,00", "Ettemaks 50% tellimisel", "Tasuda 124,00"]],
  ])("does not hold %s", (_name, lines) => {
    expect(read(lines)).not.toHaveProperty("balance_in_total");
  });

  it("reads the labels and amounts of one layout row together when the text prints them apart", () => {
    const rows = [["Arve kokku", "500,00"], ["Võlgnevus", "500,00"], ["Tasuda kokku", "1000,00"]];
    const textItems = rows.flatMap(([label, value], index): LayoutTextItem[] => [
      { text: label!, x: 40, y: 100 + index * 20, width: 80, height: 10, pageNum: 1 },
      { text: value!, x: 400, y: 100 + index * 20, width: 40, height: 10, pageNum: 1 },
    ]);
    const text = [...head, ...rows.map(row => row[0]!), ...rows.map(row => row[1]!)].join("\n");
    expect(extractReceiptFieldsFromText(text, "arve.pdf", { textItems }).balance_in_total).toBe(true);
  });

  it("changes no extracted amount", () => {
    expect(read(["Käibemaks 0,00", "Arve kokku 500,00", "Ettemaks 200,00", "Tasuda 300,00 EUR"]).total_gross).toBe(300);
  });
});
