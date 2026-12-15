import type { HoldRegistry } from "../hold-spec.js";
import type { WiseTransferReview } from "./types.js";

// Wise review codes (refactor C1: the transfer-leg window hold only; the other
// Wise codes follow in C2).

export type WiseTransferLegWindowCode = Extract<WiseTransferReview["code"], "wise_transfer_journal_ambiguous">;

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
} as const satisfies HoldRegistry<WiseTransferLegWindowCode>;
