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
// The ticket word or a ticket-number label. "Pileti nr" or "Ticket No" alone can be a support ticket, so it counts
// only with travel context.
const TICKET_WORD_RE = /(?<![\p{L}])(?:pilet|pileti|piletid|ticket|tickets)(?![\p{L}])/iu;
// Travel context: a departure, arrival, trip or passenger line, a seat with its number, from/to lines, or a basket.
const TRIP_WORD_RE = /(?<![\p{L}])(?:väljumine|väljub|saabumine|saabub|reis|reisi|reisija|marsruut|departure|arrival|journey|passenger)(?![\p{L}])/iu;
const SEAT_RE = /(?<![\p{L}])(?:istekoht|iste|koht|seat)(?:[ \t]*(?:nr|no))?\.?[ \t]*[:#]?[ \t]*\d{1,3}[A-Z]?(?![\p{L}\p{N}])/iu;
const FROM_LINE_RE = /^[ \t]*(?:from|kust|lähtekoht)[ \t]*:/imu;
const TO_LINE_RE = /^[ \t]*(?:to|kuhu|sihtkoht)[ \t]*:/imu;
const BASKET_RE = new RegExp(String.raw`(?<![\p{L}])(?:ostukorvi[ \t]*(?:nr|number)|basket[ \t]*(?:no|nr|number))`, "iu");

/** The text carries travel context: a departure, arrival, trip or passenger line, a seat number, from/to lines or a basket. */
export function hasTravelContext(text: string): boolean {
  const normalized = text.normalize("NFC");
  return TRIP_WORD_RE.test(normalized) || SEAT_RE.test(normalized) || BASKET_RE.test(normalized) ||
    (FROM_LINE_RE.test(normalized) && TO_LINE_RE.test(normalized));
}

/**
 * The wording of a travel ticket: a ticket heading (Sõidupilet, Bussipilet, Rongipilet), a trip summary or passenger
 * line, or the ticket word or a ticket-number label (Pilet, Pileti nr, Pilet nr, Ticket No) with travel context.
 */
export function hasTravelTicketWording(text: string): boolean {
  const normalized = text.normalize("NFC");
  return TICKET_HEADING_RE.test(normalized) || TRIP_SUMMARY_RE.test(normalized) ||
    (TICKET_WORD_RE.test(normalized) && hasTravelContext(normalized));
}
