import { describe, expect, it } from "vitest";
import type { Journal } from "../types/api.js";
import type { LightyearDistribution } from "./distribution-extraction.js";
import { findDistributionOwnRefMismatches, findOwnRefDateMismatches, indexJournalsByDay } from "./journal-matching.js";

// L1 (live 2026-12-15): a row with an empty Reference was matched with an
// unrelated journal whose document number is empty too.
describe("findOwnRefDateMismatches: a blank reference names no journal", () => {
  const unnumbered = (id: number, document_number: string | null): Journal =>
    ({ id, document_number, effective_date: "2026-11-13", is_deleted: false, registered: true, postings: [] }) as Journal;
  const index = indexJournalsByDay([unnumbered(501, null), unnumbered(502, ""), unnumbered(503, "  ")]);

  it("an empty or blank trade reference gets no date-mismatch candidate", () => {
    const rows = [{ reference: "", date: "2026-11-12" }, { reference: "   ", date: "2026-11-14" }];
    expect(findOwnRefDateMismatches(index, rows, row => row.date, () => true, new Set())).toEqual(new Map());
  });

  it("an empty distribution reference gets no date-mismatch candidate", () => {
    const row = { row_index: 0, reference: "", date: "2026-11-12" } as LightyearDistribution;
    const existing = { refs: new Set<string>(), journalIds: new Set<number>(), idsByRef: new Map(), journalCountByRefDate: new Map() };
    expect(findDistributionOwnRefMismatches(index, [row], existing as never, new Set())).toEqual(new Map());
  });

  it("a real reference a day off is still found", () => {
    const own = indexJournalsByDay([unnumbered(504, "OR-ABC123")]);
    expect(findOwnRefDateMismatches(own, [{ reference: "OR-ABC123", date: "2026-11-12" }], row => row.reference, () => true, new Set()))
      .toEqual(new Map([["OR-ABC123", [504]]]));
  });
});
