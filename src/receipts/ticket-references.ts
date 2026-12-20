import { BASKET_OR_ORDER_LABEL, LABEL_VALUE_SEPARATOR, TICKET_NUMBER_LABEL, TICKET_VALUE_TOKEN } from "../travel-ticket-wording.js";

// Look ahead for the value so a heading before the next label cannot consume that label.
const LABELLED = new RegExp(
  String.raw`(?<![\p{L}\p{N}])(${TICKET_NUMBER_LABEL}|${BASKET_OR_ORDER_LABEL}|pileti?|ticket)${LABEL_VALUE_SEPARATOR}(?=(${TICKET_VALUE_TOKEN}))`,
  "giu",
);
const TOKEN = new RegExp(TICKET_VALUE_TOKEN, "gu");

// Compare what the document says. A short number, a suffix or a changed role matters
// even when the value would be a weak search term in isolation.
function labelledReferences(text: string) {
  const values: { role: string; value: string }[] = [];
  for (const [, label, value] of text.matchAll(LABELLED)) {
    if (!label || !value || !/\p{N}/u.test(value)) continue;
    const role = /^(?:ostukorv|basket)/iu.test(label) ? "basket"
      : /^(?:tellimus|order)/iu.test(label) ? "order" : "ticket";
    values.push({ role, value });
  }
  return values;
}

/** Search terms only. The ledger may contain several trips with the same basket. */
export function labelledTicketIdentifiers(text: string | null | undefined): string[] {
  return labelledReferences((text ?? "").normalize("NFC")).map(reference => reference.value);
}

/** Private guided plan data. Keep the printed spelling and compare whole tokens, including comma suffixes. */
export function printedTicketReferences(text: string | undefined, invoiceNumber?: string): string[] {
  const source = (text ?? "").normalize("NFC");
  const references = labelledReferences(source).map(({ role, value }) => `${role}:${value}`);
  const number = invoiceNumber?.trim().normalize("NFC").toUpperCase();
  if (number) {
    for (const [token] of source.matchAll(TOKEN)) {
      if (token.toUpperCase() === number) {
        references.push(`number:${token}`);
        break;
      }
    }
  }
  return references.sort();
}
