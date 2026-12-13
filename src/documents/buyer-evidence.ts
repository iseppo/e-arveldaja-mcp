import type { parseDocument } from "../document-parser.js";
import type { LayoutTextItem } from "../document-identifiers.js";
import { WRONG_COMPANY_SIGNALS } from "../invoice-extraction-fallback.js";
import { extractReceiptFieldsFromText } from "../tools/receipt-extraction.js";
import type { OwnCompanyIdentifiers } from "../tools/own-company-identity.js";
import { buyerEvidenceUnreadable } from "../tools/document-text-hazards.js";

export function textItemsWithPageNums(pages: NonNullable<Awaited<ReturnType<typeof parseDocument>>["result"]>["pages"] | undefined): LayoutTextItem[] {
  return pages?.flatMap(page =>
    (page.textItems ?? []).map(item => ({
      ...item,
      pageNum: page.pageNum,
    }))
  ) ?? [];
}

export function parsedBuyerMismatch(parsed: Awaited<ReturnType<typeof parseDocument>>, fileName: string, own?: OwnCompanyIdentifiers) {
  if (buyerEvidenceUnreadable(parsed)) return "buyer_ownership_unverified";
  const extracted = extractReceiptFieldsFromText(parsed.text, fileName, {
    textItems: textItemsWithPageNums(parsed.result?.pages),
    ...own,
  });
  return WRONG_COMPANY_SIGNALS.find(signal => extracted[signal] === true);
}
