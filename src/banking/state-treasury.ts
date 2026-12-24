import type { Client, Transaction } from "../types/api.js";
import { storedBankAccountNo } from "../camt/duplicate-identity.js";
import { normalizeIban } from "../resolution/bank-account-resolution.js";

/**
 * The Estonian state treasury: Rahandusministeerium (registry code 70000272) makes and receives the bank
 * payments of other state bodies, so the bank names the ministry while the invoice belongs to another body.
 */
export const STATE_TREASURY_REGISTRY_CODE = "70000272";

/**
 * Accounts of Rahandusministeerium. The EE57… and EE06… accounts are the ones EMTA publishes for the ministry
 * (emta.ee, bank account list); the EE93…, EE77… and EE57… accounts are the ones the treasury uses on bank
 * statements (seen 2026). An account missing here only means that a payment is left for review.
 */
export const STATE_TREASURY_IBANS: readonly string[] = [
  "EE932200221023778606",
  "EE777700771003813400",
  "EE571010220229377229",
  "EE062200221059223099",
];

/** The ids of the live clients that carry the treasury's registry code. */
export function stateTreasuryClientIds(clients: ReadonlyArray<{ id?: number; code?: string | null; is_deleted?: Client["is_deleted"] | null }>): ReadonlySet<number> {
  return new Set(clients.flatMap(client =>
    client.id !== undefined && !client.is_deleted && client.code?.trim() === STATE_TREASURY_REGISTRY_CODE ? [client.id] : []));
}

/**
 * The bank row's counterparty is proven to be the state treasury: by its client's registry code, or, while the row
 * has no client, by a treasury IBAN stored on the row or in a CAMT marker whose checksum verifies. The bank name
 * alone never proves it (anyone can be named so, and several clients can carry the name). A row with another client
 * is not a treasury row either: whoever set that client knew something the account does not say.
 */
export function isStateTreasuryPayment(
  tx: Transaction,
  treasuryClientIds: ReadonlySet<number>,
): boolean {
  if (tx.clients_id != null) return treasuryClientIds.has(tx.clients_id);
  const iban = normalizeIban(storedBankAccountNo(tx));
  return iban !== undefined && STATE_TREASURY_IBANS.includes(iban);
}

/** The row's name or account points to the treasury. This proves nothing: it only says that the client list must be read. */
export function mayBeStateTreasuryPayment(tx: Transaction): boolean {
  return STATE_TREASURY_IBANS.includes(normalizeIban(storedBankAccountNo(tx)) ?? "") || /rahandusminist/iu.test(tx.bank_account_name ?? "");
}
