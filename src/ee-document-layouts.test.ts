import { describe, expect, it } from "vitest";
import { loadDocumentEntries, matchDocument } from "./ee-documents.js";

const localVat = { full: "check_input_vat", limited: "no_deduction", none: "no_deduction" };
const foreignVat = { full: "check_reverse_charge", limited: "check_pkm", none: "check_registration" };
const review = { full: "review", limited: "review", none: "review" };

// Synthetic layouts. Only public supplier identifiers and the printed field labels are retained.
const layouts = [
  {
    id: "lux-express", kind: "travel_ticket", reading: "ticket_basket", vat: localVat,
    text: `Pileti nr 760001
Reisi kokkuvõte: Näidisküla - Proovilinn
Vedaja/Teenuse pakkuja: Lux Express Estonia AS
Ostetud: 12.02.2026  Pileti(te) hind (KM 24%): 12.40 EUR
Ostukorvi nr: 880001  KM (24%): 2.40 EUR
Kokku: 12.40 EUR
Reg. nr. 10092807/EE100148189`,
  },
  {
    id: "elron", kind: "travel_ticket", reading: "ticket_qr", vat: localVat,
    text: `Sõidupilet/Arve A760002
Ostukorvi number: 880002
Tagastuskood: TEST
QR: $$123456789
Ühe korra pilet
Hind kokku 12.40 €
Hind käibemaksuta 10.00 €
Käibemaks 24% 2.40 €
Eesti Liinirongid AS KMKR nr: EE100523940
Reg. nr: 10520953`,
  },
  {
    id: "anthropic", kind: "service_invoice", reading: "tax_footnote", vat: foreignVat,
    text: `Invoice
Invoice number 9TEST-003
Anthropic Ireland, Limited    Bill to
IE VAT IE4276970QH
Reverse charge applies - Customer to account for tax under Article 196 of Directive 2006/112/EC.
Description Qty Unit price Tax Amount
Team plan - Standard 1 €10.00 0% [1] €10.00
Subtotal €10.00
Total €10.00
Amount due €10.00
[1] Tax to be paid on reverse charge basis
9TEST-003 · €10.00 due February 12, 2026`,
  },
  {
    id: "google-cloud", kind: "service_invoice", reading: "repeated_total", vat: foreignVat,
    text: `Google Cloud EMEA Limited
Arve number: G-004
KM-number: IE3668997OH
Üksikasjad Google Workspace
Vahesumma (EUR) 10,00 €
Käibemaks (0%) 0,00 €
Kogusumma (EUR) 10,00 €
Teenuse objektil peab olema tagastatava KMKR konto vastavalt nõukogu direktiivi 2006/112/EÜ artiklile 196
Arve number: G-004
Google Workspace Business Standard 1 10,00 €
Kogusumma (EUR) 10,00 €`,
  },
  {
    id: "apartment-association", kind: "utility_invoice", reading: "mixed_rates", vat: review,
    text: `Näidisküla, Proovi tee 1 korteriühistu    Arve number M005
Kommunaalmaksed perioodi veebruar 2026 eest
Ühik Kogus hind Kokku KM KM % KMga
Käibemaksuta € 5,00
Käibemaksuga 24% € 10,00
Käibemaks € 2,40
Arve summa € 17,40`,
  },
  {
    id: "delfi", kind: "subscription_invoice", reading: "sender_block", vat: localVat,
    text: `Arve
Saatja nimi Delfi Meedia AS
Reg nr 10586863, KMKR
EE100576146
Summa 10,90 €
Arve/Tehingu nr TEST006
Käibemaksuta: 10,00 €
Käibemaks 9%: 0,90 €
Summa kokku 10,90 €`,
  },
  {
    id: "ohtuleht", kind: "subscription_invoice", reading: "gross_column", vat: localVat,
    text: `Hea tellija!
Saatja nimi Õhtuleht Kirjastus AS
Reg nr 10678223
KMKR EE100626559
Arve/Tehingu nr TEST007
Väljaanne Õhtuleht
Brutosumma 10,90 €
Netosumma 10,00 €
Käibemaks 9% 0,90 €`,
  },
  {
    id: "telia", kind: "goods_invoice", reading: "advance_balance", vat: localVat,
    text: `Arve saaja Näidis OÜ
Klient    Arve T008
24 % maksustatav käive 10,00
24 % käibemaks 2,40
Maksumus käibemaksuta 10,00
Arve summa 12,40
Ettemakstud -12,40
Telia Eesti AS
Registrikood 10234957
KMKR number EE100070008`,
  },
  {
    id: "arvutitark", kind: "goods_invoice", reading: "advance_balance", vat: localVat,
    text: `Arve-saateleht nr.: AT009
Kood EAN kood Teenus / Kaup Hind Kogus Ühik Summa
Netosumma: 10,00
Käibemaks (24%): 2,40
Ettemaks: 12,40
Ettemaksu käibemaks (24%) 2,40
Jääb tasuda: 0,00
Arvutitark OÜ
Reg. nr.: 12494674
KMKR: EE101646813`,
  },
  {
    id: "tech-tatami", kind: "service_invoice", reading: "gross_column", vat: localVat,
    text: `Tech Tatami OÜ
Arve nr MA010
Makse saaja: Tech Tatami OÜ
Kirjeldus Kogus Hind Ah % Summa KM Kokku (EUR)
Arve nr MA010 kokku: 10,00 2,40 12,40
Käibemaks 24% 10,00 2,40 12,40
Reg nr: 14566490
KMKR nr: EE102115615`,
  },
  {
    id: "opencode", kind: "service_invoice", reading: "foreign_currency", vat: foreignVat,
    text: `Arve
Arve number OC-011
Anomaly    Arve saaja
United States
Kirjeldus Kogus Ühikuhind Summa
OpenCode Go 1 10,00 $ 10,00 $
Vahesumma 10,00 $
First month 50% off −5,00 $
Kokku 5,00 $
Makstav summa 5,00 $`,
  },
  {
    id: "ollama", kind: "service_invoice", reading: "foreign_currency", vat: foreignVat,
    text: `Invoice
Invoice number OL-012
Ollama Inc.    Bill to
United States
Description Qty Unit price Amount
Extra usage 1 $10.00 $10.00
Subtotal $10.00
Total $10.00
Amount due $10.00 USD`,
  },
  {
    id: "cloudflare", kind: "service_invoice", reading: "foreign_currency", vat: foreignVat,
    text: `Invoice
Invoice number CF-013
VAT/GST Number EE000000000
Company name Näidis OÜ
Cloudflare, Inc. @cloudflare    Bill to
VAT-Code: EESL000D
Description Qty Unit price Amount
Subtotal $10.00
Total $10.00
Amount due $10.00 USD`,
  },
  {
    id: "microsoft", kind: "service_invoice", reading: "reverse_charge", vat: foreignVat,
    text: `Arvelduse kokkuvõte
Microsoft Ireland Operations Limited
Arveldusnumber MS014
KM reg. nr. IE 8256796 U
Kogusumma EUR 10,00
Maks Pöördmaksustamine 0,00
Arvelduse üksikasjad toote kaupa`,
  },
  {
    id: "openai", kind: "service_invoice", reading: "tax_footnote", vat: foreignVat,
    text: `Arve
Arve number OA-015
OpenAI OpCo, LLC    Arve saaja
Kirjeldus Kogus Ühikuhind Maks Summa
ChatGPT Business Subscription 1 10,00 $ 0% [1] 10,00 $
Vahesumma 10,00 $
Kokku 10,00 $
Makstav summa 10,00 $
[1] Pöördmaksustamise alusel makstav maks`,
  },
];

describe("shipped Estonian document layouts", () => {
  const entries = loadDocumentEntries();

  it("has exactly one fixture for each shipped document entry", () => {
    expect(entries.map(entry => entry.id).sort()).toEqual(layouts.map(layout => layout.id).sort());
  });

  it.each(layouts)("recognises $id with its layout caveat and all VAT statuses", ({ text, ...expected }) => {
    expect(matchDocument(entries, { raw_text: text })).toMatchObject(expected);
  });
});
