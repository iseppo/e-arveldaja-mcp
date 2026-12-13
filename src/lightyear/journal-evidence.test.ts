import { describe, expect, it } from "vitest";
import type { Journal } from "../types/api.js";
import { canonicalPoolPostings, checkJournalDetail, listedJournalConflicts, type JournalExpectation } from "./journal-evidence.js";

const draft: Journal = {
  id: 12, effective_date: "2026-04-01", document_number: "LY:OR-1", registered: false,
  postings: [
    { type: "C", accounts_id: 1120, accounts_dimensions_id: 1, amount: 25 },
    { type: "D", accounts_id: 1100, amount: 25 },
  ],
};
const expected: JournalExpectation = {
  journal_id: 12, document_number: "LY:OR-1", effective_date: "2026-04-01",
  postings: canonicalPoolPostings(draft.postings), registration: "draft", broker: null,
};

describe("Lightyear journal evidence", () => {
  it("allows an abbreviated listing but requires complete detail and original approval", () => {
    const listed = { ...draft, effective_date: "", postings: [] };
    expect(listedJournalConflicts(listed, expected)).toBe(false);
    expect(checkJournalDetail(listed, expected)).toBe("mismatch");
    expect(checkJournalDetail({ ...draft, postings: [] }, expected)).toBe("postings");
    expect(checkJournalDetail(draft, { ...expected, effective_date: undefined })).toBe("mismatch");
    expect(checkJournalDetail(draft, { ...expected, postings: undefined })).toBe("postings");
    expect(checkJournalDetail(draft, { ...expected, journal_id: null })).toBe("mismatch");
  });

  it("requires explicit draft evidence for immediate recovery and registration for FX replay", () => {
    const unknown = { ...draft, registered: undefined };
    const registered = { ...draft, registered: true };
    expect(listedJournalConflicts(unknown, expected)).toBe(false);
    expect(listedJournalConflicts(registered, expected)).toBe(true);
    expect(checkJournalDetail(unknown, expected)).toBe("mismatch");
    expect(checkJournalDetail(registered, expected)).toBe("mismatch");
    expect(checkJournalDetail(draft, expected)).toBe("ok");
    expect(checkJournalDetail(registered, { ...expected, registration: "either" })).toBe("ok");
    expect(checkJournalDetail(draft, { ...expected, registration: "registered" })).toBe("unregistered");
    expect(checkJournalDetail(registered, { ...expected, registration: "registered" })).toBe("ok");
  });

  it("checks the broker dimension and the full posting multiset independently", () => {
    const broker = { key: { broker_account: 1120, broker_dimension_id: 1 }, netCents: -2500 };
    const pool = { ...expected, broker, postings: [...expected.postings!].reverse() };
    expect(checkJournalDetail(draft, pool)).toBe("ok");
    expect(checkJournalDetail(draft, { ...pool, broker: { ...broker, netCents: -2499 } })).toBe("mismatch");
    const changed = structuredClone(draft);
    changed.postings[1]!.accounts_id = 1101;
    expect(checkJournalDetail(changed, pool)).toBe("postings");
    expect(listedJournalConflicts(changed, pool)).toBe(true);
  });
});
