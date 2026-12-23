import { describe, expect, it } from "vitest";
import { pastInputVat, withoutUndeductedVatFields } from "./input-vat-history.js";
import type { PurchaseInvoiceItem } from "./types/api.js";

const row = (fields: Partial<PurchaseInvoiceItem>): PurchaseInvoiceItem =>
  ({ custom_title: "x", amount: 1, purchase_accounts_id: 5410, total_net_price: 100, ...fields }) as PurchaseInvoiceItem;

describe("pastInputVat (DOC-1): what an earlier row says about deducting VAT", () => {
  const deducted = row({ vat_rate_dropdown: "24", vat_accounts_id: 1510, cl_vat_articles_id: 1 });
  const onCost = row({ vat_rate_dropdown: "24", vat_accounts_id: 5410, cl_vat_articles_id: 11 });
  it.each([
    ["VAT deducted", deducted, [deducted], undefined],
    ["no VAT fields at all (older row)", row({}), undefined, undefined],
    ["a 0 % supply", row({ vat_rate_dropdown: "0" }), undefined, undefined],
    ["reverse charge", row({ vat_rate_dropdown: "-", reversed_vat_id: 1 }), undefined, undefined],
    ["rate '-'", row({ vat_rate_dropdown: "-" }), undefined, "not_deducted_unclear"],
    ["rate '-' with the default VAT account and article", row({ vat_rate_dropdown: "-", vat_accounts_id: 1510, cl_vat_articles_id: 1 }), undefined, "not_deducted_unclear"],
    ["VAT account = cost account, article 1", row({ vat_rate_dropdown: "24", vat_accounts_id: 5410, cl_vat_articles_id: 1 }), undefined, "not_deducted_unclear"],
    ["the full non-deductible form", row({ vat_rate_dropdown: "24", vat_accounts_id: 5410, cl_vat_articles_id: 11 }), undefined, "vat_on_cost_account"],
    ["the untaxed line of a bill that deducted VAT on another line", row({ vat_rate_dropdown: "-", total_net_price: 17.7 }), [row({ vat_rate_dropdown: "-", total_net_price: 17.7 }), deducted], undefined],
    ["a bill booked in halves, undeducted half first", row({ vat_rate_dropdown: "-", total_net_price: 124 }), [row({ vat_rate_dropdown: "-", total_net_price: 124 }), deducted], "partly_deducted"],
    ["halves, the undeducted half's VAT on the cost account, second", deducted, [deducted, onCost], "partly_deducted"],
    ["halves, the undeducted half's VAT on the cost account, first", onCost, [onCost, deducted], "partly_deducted"],
    ["halves with an untaxed line beside them", deducted, [row({ vat_rate_dropdown: "-", total_net_price: 5 }), deducted, onCost], "partly_deducted"],
    ["different costs, one deducted and one not: the matched line decides", onCost, [{ ...onCost, total_net_price: 30 }, deducted], "vat_on_cost_account"],
    ["the untaxed line of a bill whose other line has its VAT on the cost account", row({ vat_rate_dropdown: "-", total_net_price: 10 }), [row({ vat_rate_dropdown: "-", total_net_price: 10 }), onCost], "vat_on_cost_account"],
    ["a bill booked in halves, deducted half first", deducted, [deducted, row({ vat_rate_dropdown: "-", total_net_price: 124 })], "partly_deducted"],
  ])("%s", (_name, item, items, expected) => {
    expect(pastInputVat(item, items ?? [item])).toBe(expected);
  });

  it("withoutUndeductedVatFields drops only the undeducted fields and leaves a deducted row alone", () => {
    expect(withoutUndeductedVatFields(row({ vat_rate_dropdown: "-", cl_vat_articles_id: 11 }))).toEqual(row({}));
    expect(withoutUndeductedVatFields(row({ vat_rate_dropdown: "24", vat_accounts_id: 5410, vat_accounts_dimensions_id: 7, cl_vat_articles_id: 11 }))).toEqual(row({}));
    expect(withoutUndeductedVatFields(row({ vat_rate_dropdown: "-", vat_accounts_id: 1510, cl_vat_articles_id: 1 }))).toEqual(row({ vat_accounts_id: 1510, cl_vat_articles_id: 1 }));
    expect(withoutUndeductedVatFields(deducted)).toBe(deducted);
  });
});
