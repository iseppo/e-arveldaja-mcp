import { describe, expect, it } from "vitest";
import type { Journal } from "../types/api.js";
import { MAX_UNAMBIGUOUS_MONEY_CENTS } from "./fx.js";
import { balancedEuroPostings, canonicalPoolPostings, checkJournalDetail, listedJournalConflicts, type JournalExpectation } from "./journal-evidence.js";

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
  it("balances exact cents despite binary multiplication noise and refuses unsafe evidence", () => {
    const pair = (amount: number) => draft.postings.map(p => ({ ...p, amount }));
    const max = MAX_UNAMBIGUOUS_MONEY_CENTS / 100;
    expect(balancedEuroPostings(pair(0.29))).toBe(true);
    expect(balancedEuroPostings(pair(max))).toBe(true);
    for (const amount of [-1, 0.001, 1.005, 0.1 + 0.2, max + 0.01, NaN, Infinity])
      expect(balancedEuroPostings([...pair(25), ...pair(amount)])).toBe(false);
    expect(balancedEuroPostings(Array.from({ length: 10 }, () => pair(max)).flat())).toBe(false);
    expect(balancedEuroPostings([draft.postings[0]!, { ...draft.postings[1]!, amount: 24.99 }])).toBe(false);
  });

  it("rejects foreign currency evidence even when the EUR base matches the approval", () => {
    const postings = draft.postings.map(p => ({ ...p, base_amount: p.amount }));
    expect(checkJournalDetail({ ...draft, postings }, expected)).toBe("ok");
    expect(checkJournalDetail({ ...draft, postings, cl_currencies_id: "USD" }, expected)).toBe("postings");
    const foreign = postings.map(p => ({ ...p, cl_currencies_id: "USD" }));
    expect(checkJournalDetail({ ...draft, postings: foreign }, expected)).toBe("postings");
  });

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
