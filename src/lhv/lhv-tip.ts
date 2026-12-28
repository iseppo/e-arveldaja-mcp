import type { ApiContext } from "../tools/crud/shared.js";

// Plan §7: a one-time pointer to the LHV MCP for a company that banks with
// LHV. Fixed first-party text (nothing bank-supplied is interpolated), added
// only at final presentation of read/preview outputs, never on execute or
// confirm, so it is never part of a plan fingerprint. Once per process per
// connection, and not at all once this process imported an MCP statement for
// that connection.

export interface LhvMcpTip {
  id: "lhv_mcp_available";
  message: string;
  message_et: string;
}

const TIP: LhvMcpTip = Object.freeze({
  id: "lhv_mcp_available",
  message:
    "To read this LHV statement without a file, connect LHV’s official MCP server separately to the same assistant you use for e-arveldaja. " +
    "Follow https://lhv.ai/#setup and grant permission to read statements (statements:read). " +
    "Fetch through yesterday in Tallinn. You can mix CAMT and MCP imports. Review ambiguous rows and any closing balance difference.",
  message_et:
    "LHV väljavõtte saab kätte ilma failita. Lisa LHV ametlik MCP-server eraldi samale abilisele, millega kasutad e-arveldajat. " +
    "Järgi juhendit https://lhv.ai/et-EE/#setup ja luba väljavõtteid lugeda (statements:read). " +
    "Küsi väljavõtet kuni eilseni Tallinna aja järgi. Võid kasutada nii CAMT-faile kui ka MCP-d. Kontrolli ebaselgeid ridu ja lõppsaldo erinevust.",
}) as LhvMcpTip;

/** An Estonian IBAN of LHV (bank code 77). */
export function isLhvIban(iban: string | null | undefined): boolean {
  return /^EE\d{2}77/.test((iban ?? "").replace(/\s+/g, "").toUpperCase());
}

/** The LHV BIC (tip-only evidence, never identity). */
export function isLhvBic(bic: string | null | undefined): boolean {
  return /^LHVBEE22/.test((bic ?? "").trim().toUpperCase());
}

const shown = new Set<string>();
const usedMcp = new Set<string>();

function connectionKey(api: ApiContext): string {
  return String(api.journals.connectionFingerprint ?? "");
}

/** Called after an LHV MCP statement is read: no tip for this connection any more. */
export function recordLhvMcpStatementUse(api: ApiContext): void {
  usedMcp.add(connectionKey(api));
}

/**
 * The tip, once: when the connection has an LHV bank account (or `bic` is
 * LHV's) and neither the tip nor an MCP import was seen in this process.
 * A failed bank-account read gives no tip; it never fails the host tool.
 */
export async function takeLhvMcpTip(
  api: ApiContext,
  evidence: { readonly ibans?: readonly (string | null | undefined)[]; readonly bic?: string | null } = {},
): Promise<LhvMcpTip[] | undefined> {
  const key = connectionKey(api);
  if (shown.has(key) || usedMcp.has(key)) return undefined;
  let lhv = isLhvBic(evidence.bic) || (evidence.ibans ?? []).some(isLhvIban);
  if (!lhv) {
    try {
      const accounts = await api.readonly.getBankAccounts();
      lhv = accounts.some(account => isLhvIban(account.iban_code) || isLhvIban(account.account_no));
    } catch {
      return undefined;
    }
  }
  if (!lhv || shown.has(key) || usedMcp.has(key)) return undefined;
  shown.add(key);
  return [{ ...TIP }];
}

/** Tests only. */
export function resetLhvMcpTipForTests(): void {
  shown.clear();
  usedMcp.clear();
}
