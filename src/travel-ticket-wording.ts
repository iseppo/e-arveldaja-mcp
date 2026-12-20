/**
 * Travel-ticket wording, one set for every reader: extraction's ticket numbers (`receipt-extraction.ts`), the payer
 * proof's ticket identifiers in documents and bank rows, and ticket detection (`receipts/company-paid-ticket.ts`).
 * A label one of them reads is never missed by another. Best effort: detection rests on this wording, never on a
 * supplier's name.
 */

/**
 * A ticket-number label: "Pileti nr", "Pilet nr", "Sõidupileti nr", "Bussipileti number", "Rongipileti nr",
 * "Ticket No" / "Ticket Nr" / "Ticket number". A regex source; callers add the anchoring and the number group.
 */
export const TICKET_NUMBER_LABEL = String.raw`(?:(?:sõidu|bussi|rongi)?pileti?[ \t]*(?:nr|number)|ticket[ \t]*(?:no|nr|number))`;

/**
 * The separator between a label and its value, one for every reader: an optional dot, then colons, hashes, tabs,
 * spaces, the reading packet's column mark and any dash ("Order No-123456", "Order No: 123456", "Nr\u2011123456").
 */
export const LABEL_VALUE_SEPARATOR = String.raw`\.?[:#\t ¦.\-\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]*`;

const VALUE_DASHES = String.raw`\-\u2010-\u2015\u2212\uFE58\uFE63\uFF0D`;
/**
 * The shape of one complete ticket, basket or order value, one for every reader: letters and digits with any suffix
 * kept across a dash, a slash, an underscore or an internal dot ("123456-001", "123456\u2011001", "123456.001",
 * "123456/001" are one value, never 123456). A regex source.
 */
export const TICKET_VALUE_TOKEN = String.raw`[\p{L}\p{N}]+(?:(?:[${VALUE_DASHES}/_]|\.(?=[\p{L}\p{N}]))[\p{L}\p{N}]+)*`;

/** A basket or order-number label ("Ostukorvi nr", "Basket No", "Tellimuse nr", "Order No"): a bank-link payment names it. */
export const BASKET_OR_ORDER_LABEL =
  String.raw`(?:ostukorvi[ \t]*(?:nr|number)|basket[ \t]*(?:no|nr|number)|tellimus(?:e[ \t]*(?:nr|number))?|order[ \t]*(?:no|nr|number))`;

// A travel-ticket heading needs nothing else: Sõidupilet, Bussipilet, Rongipilet (any case form).
const TICKET_HEADING_RE = /(?<![\p{L}])(?:sõidu|bussi|rongi)pilet(?:i|id|it|ite)?(?![\p{L}])/iu;
// Trip lines that need nothing else: the trip summary and the passenger's name.
const TRIP_SUMMARY_RE = /(?<![\p{L}])(?:reisi[ \t]+kokkuvõte|reisija[ \t]+nimi)(?![\p{L}])/iu;
// An Estonian ticket-number label (Pileti nr, Pilet nr, Sõidu/Bussi/Rongipileti nr) needs the payer review on its own,
// whatever the document is classified as or called, unless the document is clearly a service invoice (below).
const ESTONIAN_TICKET_LABEL_RE = /(?<![\p{L}])(?:sõidu|bussi|rongi)?pileti?[ \t]*(?:nr|number)(?![\p{L}])/iu;
// A clear service invoice: an invoice heading and a line billing a maintenance or support service by the hour
// ("Tööjaama hooldus 1 h"). Its "Pileti nr" is a support case's number.
const INVOICE_HEADING_RE = /(?<![\p{L}])(?:arve|invoice)(?![\p{L}])/iu;
const SERVICE_WORD_RE = /(?<![\p{L}])\p{L}*(?:hooldus|kasutajatugi|kasutajatoe|tugiteenus|teenindus|remont|maintenance|support|helpdesk|servicing)\p{L}*(?![\p{L}])/iu;
const HOURS_RE = /(?<![\p{L}\p{N}])\d+(?:[.,]\d+)?[ \t]*(?:h|t|tund|tundi|tunnid|hour|hours|hr|hrs)\.?(?![\p{L}\p{N}])/iu;
// An explicit IT-support phrase on its own: "IT tugi", "IT kasutajatugi", "IT support", "Kasutajatoe kuutasu",
// "Tugiteenus", "Helpdesk" (Astra round 5 R5-M1). "IT" is matched in capitals only ("it" is an English word).
const IT_SUPPORT_RE = /(?<![\p{L}])IT[ \t-]*(?:tugi|toe|tugiteenus|kasutajatugi|kasutajatoe|support|helpdesk)(?![\p{L}])/u;
const SUPPORT_SERVICE_RE = /(?<![\p{L}])(?:kasutajatugi|kasutajatoe|tugiteenus|tugiteenuse|helpdesk)(?![\p{L}])/iu;
// The ticket word or the English label ("Pilet", "Ticket No"): also a support case, so it needs travel context.
const TICKET_WORD_RE = /(?<![\p{L}])(?:pilet|pileti|piletid|ticket|tickets)(?![\p{L}])/iu;
// Travel context: a departure, arrival, trip or passenger line, a seat with its number, a basket, or from/to lines that
// name places (not companies) together with a time or a route.
const TRIP_WORD_RE = /(?<![\p{L}])(?:väljumine|väljub|saabumine|saabub|reis|reisi|reisija|marsruut|departure|arrival|journey|passenger)(?![\p{L}])/iu;
const SEAT_RE = /(?<![\p{L}])(?:istekoht|iste|koht|seat)(?:[ \t]*(?:nr|no))?\.?[ \t]*[:#]?[ \t]*\d{1,3}[A-Z]?(?![\p{L}\p{N}])/iu;
const FROM_LINE_RE = /^[ \t]*(?:from|kust|lähtekoht)[ \t]*:[ \t]*(.*)$/imu;
const TO_LINE_RE = /^[ \t]*(?:to|kuhu|sihtkoht)[ \t]*:[ \t]*(.*)$/imu;
const BASKET_RE = new RegExp(String.raw`(?<![\p{L}])(?:ostukorvi[ \t]*(?:nr|number)|basket[ \t]*(?:no|nr|number))`, "iu");
// A company's legal form at either end of a from/to value ("ACME OÜ", "AS Näidis", "Example Ltd"): a billing party.
const COMPANY_FORM = String.raw`(?:OÜ|AS|MTÜ|SA|Ltd|Limited|LLC|Inc|Corp|GmbH|AG|Oy|AB|SIA|UAB|BV|SRL|SAS)`;
const COMPANY_NAME_RE = new RegExp(String.raw`(?:^|[\s,])${COMPANY_FORM}\.?$|^${COMPANY_FORM}\s`, "iu");
const TIME_RE = /(?<![\d:])\d{1,2}:\d{2}(?![\d:])/u;
// Two place names joined by a dash: "Riga - Tallinn", "Tallinn–Tartu".
const ROUTE_RE = /(?<![\p{L}])\p{Lu}\p{Ll}+[ \t]*[–—-][ \t]*\p{Lu}\p{Ll}+(?![\p{L}])/u;

/** From/to lines that name places, never billing parties, alongside a time or a route. */
function hasFromToTrip(text: string): boolean {
  const from = FROM_LINE_RE.exec(text)?.[1]?.trim();
  const to = TO_LINE_RE.exec(text)?.[1]?.trim();
  if (!from || !to || COMPANY_NAME_RE.test(from) || COMPANY_NAME_RE.test(to)) return false;
  return TIME_RE.test(text) || ROUTE_RE.test(text);
}

/** The text carries travel context: a departure, arrival, trip or passenger line, a seat number, a basket, or a from/to trip. */
export function hasTravelContext(text: string): boolean {
  const normalized = text.normalize("NFC");
  return TRIP_WORD_RE.test(normalized) || SEAT_RE.test(normalized) || BASKET_RE.test(normalized) || hasFromToTrip(normalized);
}

/**
 * A clear service invoice: an invoice heading and either a line billing a maintenance or support service by the hour,
 * or an explicit IT-support phrase. Only reached without travel evidence, so a trip keeps the ticket gated.
 */
function serviceInvoiceReason(text: string): "hourly_service_invoice" | "it_support_invoice" | undefined {
  if (!INVOICE_HEADING_RE.test(text)) return undefined;
  if (text.split(/\r?\n/).some(line => SERVICE_WORD_RE.test(line) && HOURS_RE.test(line))) return "hourly_service_invoice";
  return IT_SUPPORT_RE.test(text) || SUPPORT_SERVICE_RE.test(text) ? "it_support_invoice" : undefined;
}

/** The one reading of a document's ticket wording: a travel ticket, a ticket label to review, or an ordinary document. */
export type TravelTicketWordingOutcome = "travel" | "ambiguous" | "ordinary";
export type TravelTicketWordingReason =
  | "ticket_heading" | "trip_summary" | "ticket_with_trip"
  | "ticket_label_without_trip"
  | "hourly_service_invoice" | "it_support_invoice" | "no_ticket_wording";
export interface TravelTicketWording {
  readonly outcome: TravelTicketWordingOutcome;
  readonly reason: TravelTicketWordingReason;
}

/**
 * Travel headings and trip evidence come first: a Sõidupilet/Bussipilet/Rongipilet heading, a trip summary or
 * passenger line, or the ticket word or a ticket-number label (Pilet, Pileti nr, Ticket No) with travel context.
 * Without a trip, an Estonian ticket-number label still needs the payer review ("ambiguous"), except on an invoice
 * billing a maintenance or support service by the hour or naming IT support, whose "Pileti nr" is a support case. "Pilet" or an English
 * "Ticket No" without a trip is ordinary (a support ticket).
 */
export function assessTravelTicketWording(text: string): TravelTicketWording {
  const normalized = text.normalize("NFC");
  if (TICKET_HEADING_RE.test(normalized)) return { outcome: "travel", reason: "ticket_heading" };
  if (TRIP_SUMMARY_RE.test(normalized)) return { outcome: "travel", reason: "trip_summary" };
  const estonianLabel = ESTONIAN_TICKET_LABEL_RE.test(normalized);
  if ((estonianLabel || TICKET_WORD_RE.test(normalized)) && hasTravelContext(normalized)) return { outcome: "travel", reason: "ticket_with_trip" };
  if (estonianLabel) {
    const service = serviceInvoiceReason(normalized);
    return service ? { outcome: "ordinary", reason: service } : { outcome: "ambiguous", reason: "ticket_label_without_trip" };
  }
  return { outcome: "ordinary", reason: "no_ticket_wording" };
}

/** The wording needs the travel-ticket payer review: a travel ticket or an Estonian ticket label without a trip. */
export function hasTravelTicketWording(text: string): boolean {
  return assessTravelTicketWording(text).outcome !== "ordinary";
}
