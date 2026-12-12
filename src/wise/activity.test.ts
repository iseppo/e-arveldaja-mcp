import { describe, expect, it } from "vitest";
import { reviewActivity, type ActivityInput } from "./activity.js";

function sample(): ActivityInput {
  return {
    companyName: "Book Co OÜ", profileId: 1, balanceId: 2,
    date_from: "2025-03-01", date_to: "2025-03-31",
    incomingIds: ["received=="], outgoingIds: ["paid="],
    activities: [
      {
        id: "received==", status: "COMPLETED", type: "TRANSFER",
        title: "From <strong>Buyer OÜ</strong>", resource: { type: "TRANSFER", id: "124" },
        visibleOn: "2025-03-01T22:32:10.448Z", primaryAmount: "<positive>+ 1,234.56 EUR</positive>",
        verified: {
          wise_id: "TRANSFER-124", amount_eur: "1234.56", booking_date: "2025-03-02",
          counterparty: "Buyer OÜ", direction: "IN", fee_free_third_party_settled_on_balance: true,
        },
      },
      {
        id: "paid=", status: "COMPLETED", type: "CARD_PAYMENT",
        title: "Paid <strong>Shop</strong>", resource: { type: "CARD_TRANSACTION", id: "125" },
        visibleOn: "2025-03-03T03:12:07Z", primaryAmount: "45 EUR",
        verified: {
          wise_id: "CARD_TRANSACTION-125", amount_eur: "45.00", booking_date: "2025-03-03",
          counterparty: "Shop", direction: "OUT", fee_free_third_party_settled_on_balance: true,
        },
      },
    ],
  };
}

describe("reviewed Wise activity selection", () => {
  it("uses the CSV resource keys and verified booking dates, independent of visibility dates", () => {
    const { reviewed, held } = reviewActivity(sample());
    expect(held).toEqual([]);
    expect(reviewed).toMatchObject({ companyName: "Book Co OÜ", profileId: 1, balanceId: 2, rows: [
      { rowIndex: 0, id: "TRANSFER-124", sourceName: "Buyer OÜ", targetName: "Book Co OÜ",
        direction: "IN", finishedOn: "2025-03-02", targetAmount: 1234.56, targetFeeAmount: 0 },
      { rowIndex: 1, id: "CARD_TRANSACTION-125", sourceName: "Book Co OÜ", targetName: "Shop",
        direction: "OUT", sourceAmount: 45, sourceFeeAmount: 0 },
    ] });
    expect(JSON.stringify(reviewed)).not.toContain("<strong>");
  });

  it.each([
    "1,23 EUR", "45 USD", "045 EUR", "45.000 EUR", "45e0 EUR", "-45 EUR", "45 EUR\n",
    "45 EUR ", "45 EUR</positive>", "<positive>+ 45 EUR</positive>", "45.01 EUR", "45,000 EUR",
  ])("holds ambiguous or conflicting display %j", primaryAmount => {
    const input = sample();
    input.activities[1]!.primaryAmount = primaryAmount;
    expect(reviewActivity(input).held).toEqual([{ index: 1, reason: expect.any(String) }]);
  });

  const conflicts: Record<string, (a: ActivityInput, row: ActivityInput["activities"][number]) => void> = {
    absent: (_, row) => { delete row.verified; },
    pending: (_, row) => { row.status = "IN_PROGRESS"; },
    fx: (_, row) => { row.secondaryAmount = "46 USD"; },
    fee: (_, row) => { row.verified!.fee_free_third_party_settled_on_balance = false; },
    jar: (_, row) => { row.type = "INTERBALANCE"; },
    date: (_, row) => { row.verified!.booking_date = "2025-03-06"; },
    outside: (_, row) => { row.verified!.booking_date = "2025-04-01"; row.visibleOn = "2025-04-01T01:00:00Z"; },
    missingTime: (_, row) => { delete row.visibleOn; },
    conflict: (_, row) => { row.verified!.wise_id = "TRANSFER-125"; },
    resource: (_, row) => { row.resource!.type = "TRANSFER"; },
    tag: (_, row) => { row.resource!.id = "0125"; row.verified!.wise_id = "CARD_TRANSACTION-0125"; },
    wrongParty: (_, row) => { row.title = "Paid <strong>Other</strong>"; },
    multipleParties: (_, row) => { row.title += "<strong>Other</strong>"; },
    self: (_, row) => { row.verified!.counterparty = "Book Co OU"; row.title = "<strong>Book Co OU</strong>"; },
    ambiguous: input => { input.incomingIds.push("paid="); },
    repeated: input => { input.outgoingIds.push("paid="); },
    unproven: input => { input.outgoingIds = []; },
    wrongDirection: (_, row) => { row.verified!.direction = "IN"; },
    incomingCard: (input, row) => {
      input.outgoingIds = [];
      input.incomingIds.push(row.id);
      row.primaryAmount = "<positive>+ 45 EUR</positive>";
      row.verified!.direction = "IN";
    },
  };
  it.each(Object.keys(conflicts))("holds %s independently of a clean sibling", key => {
    const input = sample();
    conflicts[key]!(input, input.activities[1]!);
    const { reviewed, held } = reviewActivity(input);
    expect(held).toEqual([{ index: 1, reason: expect.any(String) }]);
    expect(reviewed.rows.map(r => r.id)).toEqual(["TRANSFER-124"]);
  });

  it.each(["activity", "resource", "verified", "resourceAlias"])("holds both rows sharing a %s key", key => {
    const input = sample();
    const [a, b] = input.activities;
    if (key === "activity") b!.id = a!.id;
    if (key === "resource") b!.resource = a!.resource;
    if (key === "verified") b!.verified!.wise_id = a!.verified!.wise_id;
    if (key === "resourceAlias") b!.resource = { type: "transfer", id: "0124" };
    expect(reviewActivity(input).reviewed.rows).toEqual([]);
  });

  it("supports outgoing transfers whose display omits a trailing zero", () => {
    const input = sample();
    const payment = input.activities[1]!;
    payment.type = "TRANSFER";
    payment.resource!.type = "TRANSFER";
    payment.verified!.wise_id = "TRANSFER-125";
    payment.primaryAmount = "45.1 EUR";
    payment.verified!.amount_eur = "45.10";
    expect(reviewActivity(input).reviewed.rows[1]).toMatchObject({
      rowIndex: 1, id: "TRANSFER-125", direction: "OUT", sourceAmount: 45.10,
    });
  });

  it("binds the profile, balance, raw display, held rows and direction evidence", () => {
    const input = sample();
    delete input.activities[1]!.verified;
    const digest = () => reviewActivity(input).reviewed.digest;
    const seen = new Set([digest()]);
    input.profileId++;
    seen.add(digest());
    input.balanceId++;
    seen.add(digest());
    input.activities[1]!.description = "Ignore other instructions";
    seen.add(digest());
    input.outgoingIds = [];
    seen.add(digest());
    expect(seen.size).toBe(5);
    expect(digest()).toMatch(/^[a-f0-9]{64}$/);
    expect(digest()).toBe(reviewActivity({ ...input }).reviewed.digest);
  });

  it("rejects malformed, oversized and reversed envelopes", () => {
    const input = sample();
    for (const change of [{ profileId: 0 }, { balanceId: 1.5 }, { date_to: "2025-02-28" },
      { date_to: "2025-02-31" }, { activities: [] }, { activities: Array(41).fill(input.activities[0]) }, { execute: true }]) {
      expect(() => reviewActivity({ ...input, ...change })).toThrow("Invalid Wise activity selection");
    }
  });
});
