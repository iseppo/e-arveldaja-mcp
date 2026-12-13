import type { ApiContext } from "../tools/crud/shared.js";

/**
 * Load the active company's own identity (`invoice_company_name`), which feeds
 * the name-based self-match guard for `ownCompanyRegistryCode` (#22). Two
 * failure modes are deliberately treated DIFFERENTLY (M09):
 *
 *  - **Endpoint absent** (`getInvoiceInfo` is not a function): a known static
 *    configuration — older API clients / test stubs never had it, and VAT-based
 *    self-match still protects booking. Stay best-effort: `available` with no
 *    name, preserving the pre-M09 behaviour.
 *  - **Endpoint present but the call throws** (e.g. a transient 5xx): retried
 *    once with a fresh (uncached) read; still failing is `retryable_error`.
 *    The accounting-inbox receipt dry run fails closed on it. `receipt_batch`
 *    runs only when the #22 guard keeps full strength without the name: our
 *    registry code still derives from our VAT (existing suppliers match, new
 *    suppliers are held per item); otherwise every receipt is held per item
 *    (`own_company_identity_unavailable`, see `runBatch`).
 */
export async function loadOwnCompanyIdentity(
  api: ApiContext,
): Promise<{ status: "available"; invoiceCompanyName?: string } | { status: "retryable_error"; reason: string }> {
  const fn = api.readonly.getInvoiceInfo;
  if (typeof fn !== "function") return { status: "available" };
  let info: Awaited<ReturnType<typeof fn>>;
  try {
    info = await fn.call(api.readonly);
  } catch {
    try {
      info = await fn.call(api.readonly, { fresh: true });
    } catch (error) {
      return { status: "retryable_error", reason: error instanceof Error ? error.message : String(error) };
    }
  }
  return { status: "available", invoiceCompanyName: info.invoice_company_name?.trim() || undefined };
}
