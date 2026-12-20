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

/** A basket or order-number label ("Ostukorvi nr", "Basket No", "Tellimuse nr", "Order No"): a bank-link payment names it. */
export const BASKET_OR_ORDER_LABEL =
  String.raw`(?:ostukorvi[ \t]*(?:nr|number)|basket[ \t]*(?:no|nr|number)|tellimus(?:e[ \t]*(?:nr|number))?|order[ \t]*(?:no|nr|number))`;

// A travel-ticket heading needs nothing else: Sõidupilet, Bussipilet, Rongipilet (any case form).
const TICKET_HEADING_RE = /(?<![\p{L}])(?:sõidu|bussi|rongi)pilet(?:i|id|it|ite)?(?![\p{L}])/iu;
// Trip lines that need nothing else: the trip summary and the passenger's name.
const TRIP_SUMMARY_RE = /(?<![\p{L}])(?:reisi[ \t]+kokkuvõte|reisija[ \t]+nimi)(?![\p{L}])/iu;
// An Estonian ticket-number label (Pileti nr, Pilet nr, Sõidu/Bussi/Rongipileti nr) is a ticket on its own, whatever
// the document is classified as or called.
const ESTONIAN_TICKET_LABEL_RE = /(?<![\p{L}])(?:sõidu|bussi|rongi)?pileti?[ \t]*(?:nr|number)(?![\p{L}])/iu;
// The one narrow exception: an IT support or helpdesk invoice naming its support case "Pileti nr", with no travel
// context at all. Anything else with an Estonian ticket label is held (a false hold is acceptable, a silent create not).
const SUPPORT_SERVICE_RE = /(?<![\p{L}])(?:kasutajat(?:ugi|oe)\p{L}*|it[- ]?t(?:ugi|oe)\p{L}*|helpdesk\p{L}*|tugiteenus\p{L}*|pöördumi\p{L}*)/iu;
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
 * The wording of a travel ticket: a ticket heading (Sõidupilet, Bussipilet, Rongipilet), a trip summary or passenger
 * line, an Estonian ticket-number label (Pileti nr, Pilet nr; not on an IT support invoice without travel context), or
 * the ticket word or the English label (Pilet, Ticket No) with travel context.
 */
export function hasTravelTicketWording(text: string): boolean {
  const normalized = text.normalize("NFC");
  if (TICKET_HEADING_RE.test(normalized) || TRIP_SUMMARY_RE.test(normalized)) return true;
  const travelContext = hasTravelContext(normalized);
  if (ESTONIAN_TICKET_LABEL_RE.test(normalized) && (travelContext || !SUPPORT_SERVICE_RE.test(normalized))) return true;
  return TICKET_WORD_RE.test(normalized) && travelContext;
}
