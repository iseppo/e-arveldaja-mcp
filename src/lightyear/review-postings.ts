import type { PlanData, PlanRecord } from "../plan-store.js";
import type { LyPosting } from "./projection-types.js";
import { stripUndefinedDeep } from "../plan-canonicalization.js";

/**
 * The approval view's postings are rendered from the command's postings AFTER
 * validateProjectedPostings ran, so a dimension it auto-filled (and that the
 * fingerprint covers) is shown to the reviewer too.
 */
export function reviewProjectionWithPostings(command: { reviewProjection: PlanRecord; postings: LyPosting[] }): PlanData {
  return stripUndefinedDeep({
    ...command.reviewProjection,
    postings: command.postings.map(p => ({
      accounts_id: p.accounts_id, accounts_dimensions_id: p.accounts_dimensions_id, type: p.type, amount: p.amount,
    })),
  }) as PlanData;
}
