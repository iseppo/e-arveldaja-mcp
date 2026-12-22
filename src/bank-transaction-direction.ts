import { normalizeCamtDescriptionLineBreaks } from "./camt/marker-identity.js";
import { signedDirectionMarker } from "./ledger-markers/description-codec.js";

export type BankTransactionDirection = "incoming" | "outgoing" | "unknown";

/**
 * The direction carried by a signed importer marker (Wise `[source_direction=…]`
 * or a signed CAMT metadata line), or `undefined` when the row has none. Unlike
 * `bankTransactionDirection`, this never falls back to the stored `type`, so a
 * caller can tell a statement-proven direction from a legacy `D`/`C` guess.
 */
export function signedBankTransactionDirection(transaction: {
  description?: string | null;
}): "incoming" | "outgoing" | undefined {
  // An entity-encoded line break (&#10; / &#xA;, stored verbatim by the API)
  // counts as a real one, as in every CAMT marker reader.
  const description = normalizeCamtDescriptionLineBreaks(transaction.description ?? "");
  const sourceDirection = signedDirectionMarker(description);
  if (sourceDirection === "CRDT" || sourceDirection === "IN") return "incoming";
  if (sourceDirection === "DBIT" || sourceDirection === "OUT") return "outgoing";
  return undefined;
}

/**
 * The stored `type` says the opposite of the signed marker (e.g. an incoming row MCP 0.22.0 stored as "C").
 * Registration books the bank side from the type, so confirming such a row would book it backwards.
 */
export function storedTypeContradictsMarker(transaction: { description?: string | null; type?: string | null }): boolean {
  const signed = signedBankTransactionDirection(transaction);
  return signed === "incoming" ? transaction.type === "C" : signed === "outgoing" && transaction.type === "D";
}

/**
 * Direction of a bank transaction as far as it can be proven: the signed
 * importer marker, else "unknown". The stored `type` is NOT a fallback: the
 * live API returns it correctly since 2026-12-17, but MCP 0.22.0 stored some
 * incoming rows as "C", so a stored "C" is not proof. Callers must treat "unknown" as "could be either".
 */
export function bankTransactionDirection(transaction: {
  description?: string | null;
}): BankTransactionDirection {
  return signedBankTransactionDirection(transaction) ?? "unknown";
}

/**
 * Bank-account posting side for a transaction matched to an invoice: the
 * signed direction when there is one, else the invoice kind (a sale invoice is
 * settled by money in, a purchase invoice by money out).
 */
export function bankPostingSideForInvoiceMatch(
  transaction: { description?: string | null },
  invoiceType: "sale_invoice" | "purchase_invoice",
): "D" | "C" {
  const direction = bankTransactionDirection(transaction);
  if (direction === "incoming") return "D";
  if (direction === "outgoing") return "C";
  return invoiceType === "sale_invoice" ? "D" : "C";
}
