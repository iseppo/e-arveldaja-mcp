import { describe, expect, it, vi } from "vitest";
import { recheckRunJournals, type RunJournalReads } from "./journal-recheck.js";
import type { Journal } from "../types/api.js";

const row = (id: number, effective_date: string, extra: Partial<Journal> = {}) =>
  ({ id, effective_date, registered: true, is_deleted: false, operation_type: "ENTRY", ...extra }) as Journal;

describe("recheckRunJournals", () => {
  it("reads the ledger whole once, then only the days around each later write", async () => {
    const ledger = [row(1, "2026-01-10"), row(2, "2026-06-01")];
    const listAllWithPostings = vi.fn(async (range?: { start_date: string; end_date: string }) =>
      ledger.filter(j => !range || (j.effective_date >= range.start_date && j.effective_date <= range.end_date)));
    const reader = { listAll: listAllWithPostings, listAllWithPostings };
    const run: RunJournalReads = { whole: {} };
    expect(await recheckRunJournals(reader, run, ["2026-01-10"], new Set())).toHaveLength(2);
    expect(listAllWithPostings).toHaveBeenLastCalledWith();
    // Someone books an entry near the second pair: it is seen, next to the whole first read.
    ledger.push(row(3, "2026-06-03"));
    const second = await recheckRunJournals(reader, run, ["2026-06-02", "2026-06-01"], new Set());
    expect(second.map(j => j.id)).toEqual([1, 2, 3]);
    const range = listAllWithPostings.mock.lastCall![0]!;
    expect(range.start_date < "2026-06-01" && range.end_date > "2026-06-02").toBe(true);
    expect(run.disagree).toBeUndefined();
  });

  it("flags a journal that changed state during the run, except the run's own", async () => {
    let registered = false;
    const listAllWithPostings = async () => [row(5, "2026-06-01", { registered, operation_type: "TRANSACTION", operations_id: 70 })];
    const reader = { listAll: listAllWithPostings, listAllWithPostings };
    for (const own of [new Set<number>(), new Set([70])]) {
      registered = false;
      const run: RunJournalReads = { whole: {} };
      await recheckRunJournals(reader, run, ["2026-06-01"], own);
      registered = true;
      await recheckRunJournals(reader, run, ["2026-06-01"], own);
      expect(run.disagree).toBe(own.size ? undefined : true);
    }
  });

  it("never falls back to the earlier read when the fresh one fails", async () => {
    const listAllWithPostings = vi.fn().mockResolvedValueOnce([row(1, "2026-06-01")]).mockRejectedValueOnce(new Error("offline"));
    const reader = { listAll: listAllWithPostings, listAllWithPostings };
    const run: RunJournalReads = { whole: {} };
    await recheckRunJournals(reader, run, ["2026-06-01"], new Set());
    await expect(recheckRunJournals(reader, run, ["2026-06-01"], new Set())).rejects.toThrow("offline");
  });
});
