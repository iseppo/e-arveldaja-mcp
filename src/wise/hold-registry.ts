import type { HoldRegistry } from "../hold-spec.js";
import type { WiseTransferReview } from "./types.js";

// Wise review codes (refactor C1: the transfer-leg window hold, and the
// uncertain-write hold of Astra high B3; the other Wise codes follow in C2).

export type WiseRegisteredHoldCode = Extract<WiseTransferReview["code"], "wise_transfer_journal_ambiguous" | "wise_write_outcome_pending">;

export const WISE_HOLD_SPECS = {
  wise_transfer_journal_ambiguous: {
    code: "wise_transfer_journal_ambiguous",
    domain: "wise",
    effect: "review",
    exit: {
      kind: "owner_acknowledgement",
      tools: ["import_wise_transactions", "process_bank_input"],
      argument: "acknowledged_journal_holds",
      profiles: ["guided", "guided-sales", "standard", "full"],
    },
    emitted_by: ["import_wise_transactions", "process_bank_input", "accounting_inbox"],
  },
  // Astra high B3: an uncertain Wise write in this process, not yet listed.
  wise_write_outcome_pending: {
    code: "wise_write_outcome_pending",
    domain: "wise",
    effect: "blocks_write",
    exit: {
      kind: "clears_when",
      evidence: "The earlier write's outcome is known: its transaction (or, without a returned id, a row of this Wise ID) is listed, or a live read shows it deleted, VOID or gone (a server restart also clears it).",
    },
    emitted_by: ["import_wise_transactions", "process_bank_input", "accounting_inbox"],
  },
} as const satisfies HoldRegistry<WiseRegisteredHoldCode>;
