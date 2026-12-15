import { describe, expect, it } from "vitest";
import { camtMovementIdentity } from "./duplicate-identity.js";
import { camtNormalizedArgs } from "./executor.js";
import { applyTransferLegAcknowledgements, CAMT_JOURNAL_TRANSFER_LEG_REVIEW, CAMT_TRANSFER_LEG_ACKNOWLEDGED } from "./projection.js";
import type { CamtSkippedRow, ParsedCamtEntry } from "./types.js";

function entry(o: Partial<ParsedCamtEntry> = {}): ParsedCamtEntry {
  return { date: "2026-01-26", amount: 500, direction: "CRDT", currency: "EUR", bank_reference: "REF1", duplicate: false, duplicate_transaction_ids: [], ...o };
}

function hold(e: ParsedCamtEntry, journalId: number): CamtSkippedRow {
  return {
    date: e.date, amount: e.amount, duplicate_transaction_ids: [], journal_ids: [journalId],
    reason: "An existing journal may already book this movement; needs review",
    review_code: CAMT_JOURNAL_TRANSFER_LEG_REVIEW, review_note: "held", movement_identity: camtMovementIdentity(e),
  };
}

describe("applyTransferLegAcknowledgements", () => {
  it("skips the one held entry whose acknowledgement names its journal", () => {
    const e = entry();
    const skipped = [hold(e, 701)];
    const unused = applyTransferLegAcknowledgements(skipped, [e], [{ movement_identity: camtMovementIdentity(e), journal_id: 701 }]);
    expect(unused).toEqual([]);
    expect(skipped[0]).toMatchObject({ skip_code: CAMT_TRANSFER_LEG_ACKNOWLEDGED, journal_ids: [701] });
    expect(skipped[0]!.review_code).toBeUndefined();
  });

  it("refuses a movement identity that occurs twice in the statement", () => {
    const e = entry();
    const skipped = [hold(e, 701)];
    applyTransferLegAcknowledgements(skipped, [e, entry()], [{ movement_identity: camtMovementIdentity(e), journal_id: 701 }]);
    expect(skipped[0]!.review_code).toBe(CAMT_JOURNAL_TRANSFER_LEG_REVIEW);
    expect(skipped[0]!.transfer_leg_acknowledgement?.refused).toBe("transfer_leg_ack_nonunique_movement");
  });

  it("refuses an identity listed twice, and two acknowledgements naming one journal", () => {
    const e = entry();
    const ack = { movement_identity: camtMovementIdentity(e), journal_id: 701 };
    const twice = [hold(e, 701)];
    applyTransferLegAcknowledgements(twice, [e], [ack, { ...ack }]);
    expect(twice[0]!.transfer_leg_acknowledgement?.refused).toBe("transfer_leg_ack_journal_already_claimed");
    const other = entry({ bank_reference: "REF2", date: "2026-01-20" });
    const shared = [hold(e, 701)];
    const unused = applyTransferLegAcknowledgements(shared, [e, other], [ack, { movement_identity: camtMovementIdentity(other), journal_id: 701 }]);
    expect(shared[0]!.transfer_leg_acknowledgement?.refused).toBe("transfer_leg_ack_journal_already_claimed");
    expect(unused).toEqual([{ movement_identity: camtMovementIdentity(other), journal_id: 701, refused: "transfer_leg_ack_not_held" }]);
  });

  it("never applies to another review code", () => {
    const e = entry();
    const row = { ...hold(e, 701), review_code: "camt_journal_conflict" };
    const skipped = [row];
    const unused = applyTransferLegAcknowledgements(skipped, [e], [{ movement_identity: camtMovementIdentity(e), journal_id: 701 }]);
    expect(skipped[0]!.review_code).toBe("camt_journal_conflict");
    expect(unused).toHaveLength(1);
  });

  it("is bound into the plan arguments in canonical order, and absent when empty", () => {
    expect(camtNormalizedArgs(7, undefined, undefined, "none", undefined, [])).toEqual({ accounts_dimensions_id: 7 });
    const a = { movement_identity: "b".repeat(64), journal_id: 2 };
    const b = { movement_identity: "a".repeat(64), journal_id: 1 };
    expect(camtNormalizedArgs(7, undefined, undefined, "none", undefined, [a, b])).toEqual({
      accounts_dimensions_id: 7, acknowledged_transfer_legs: [b, a],
    });
  });
});
