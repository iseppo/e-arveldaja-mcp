import { describe, expect, it, vi } from "vitest";
import { PAYROLL_LINK_DEADLINE_MS, PAYROLL_LINK_READ_LIMIT, payrollLinkFields } from "./payroll-link-status.js";
import { ConnectionSwitchInterruptedError } from "../connection-safety.js";
import type { Transaction } from "../types/api.js";

const row = (id: number, over: Record<string, unknown> = {}) =>
  ({ id, status: "CONFIRMED", description: "Töötasu 11.2026", amount: 100, date: "2026-12-09", ...over }) as unknown as Transaction;
const link = (relation_id: unknown, over: Record<string, unknown> = {}) => ({ accounts_id: 2610, relation_table: "salary_payments", relation_id, is_deleted: false, ...over });

const reader = (get: (id: number) => Promise<Transaction>, invalidateItemCache = vi.fn()) => () => ({ get, invalidateItemCache });
const unclear = (id: number) => ({ transaction_id: id, status: "unknown", reason: "unclear" });

describe("payrollLinkFields", () => {
  it("opens only confirmed, not incoming salary rows and says what each is linked to", async () => {
    const details: Record<number, Transaction> = {
      1: row(1, { items: [link(414489)] }),
      2: row(2, { items: [{ accounts_id: 1360, relation_table: "accounts", relation_id: 1360 }] }),
      3: row(3, { items: [link(7, { is_deleted: true }), { accounts_id: 2610, relation_table: "accounts" }] }),
    };
    const get = vi.fn(async (id: number) => details[id]!);
    const fields = await payrollLinkFields([
      row(1), row(2), row(3),
      row(4, { status: "PROJECT" }), row(5, { description: "Arve 12" }), row(6, { is_deleted: true }),
      row(7, { description: "WISE:TRANSFER-1 Töötasu [source_direction=IN]" }), row(8, { description: "Kaup", bank_account_name: "Palk OÜ" }),
    ], reader(get));
    expect(get.mock.calls.map(([id]) => id)).toEqual([1, 2, 3]);
    expect(fields.payroll_links).toEqual([
      { transaction_id: 1, status: "linked", salary_payments_ids: [414489] },
      { transaction_id: 2, status: "not_linked", allocated_accounts: [1360] },
      { transaction_id: 3, status: "not_linked", allocated_accounts: [2610] },
    ]);
    expect(fields.payroll_links_note).toContain("was not checked");
  });

  it("adds nothing and reads nothing when the page has no such row", async () => {
    const get = vi.fn();
    expect(await payrollLinkFields([row(1, { description: "Arve 12" })], reader(get))).toEqual({});
    expect(get).not.toHaveBeenCalled();
  });

  it.each([
    ["no items field", {}], ["empty items", { items: [] }], ["only deleted items", { items: [link(7, { is_deleted: true })] }],
    ["a link without a payout id", { items: [link(null)] }],
    ["an unknown allocation table", { items: [{ accounts_id: 2610, relation_table: "something_new" }] }], ["an allocation without a table", { items: [{ accounts_id: 2610 }] }], ["no longer confirmed", { status: "PROJECT", items: [link(7)] }],
  ])("a detail with %s is unknown, never not_linked", async (_name, detail) => {
    expect((await payrollLinkFields([row(1)], reader(async () => row(1, detail)))).payroll_links).toEqual([unclear(1)]);
  });

  it("a failed read stops further reads; read rows keep their status, the rest are unknown", async () => {
    const get = vi.fn(async (id: number) => { if (id === 2) throw new Error("HTTP 401"); return row(id, { items: [link(id)] }); });
    const { payroll_links } = await payrollLinkFields(Array.from({ length: 8 }, (_, i) => row(i + 1)), reader(get));
    expect(get).toHaveBeenCalledTimes(5);
    expect(payroll_links!.map(entry => entry.status)).toEqual(["linked", "unknown", "linked", "linked", "linked", "unknown", "unknown", "unknown"]);
    expect(payroll_links![1]).toEqual({ transaction_id: 2, status: "unknown", reason: "read_failed" });
  });

  it("rows past the read limit are unknown", async () => {
    const get = vi.fn(async (id: number) => row(id, { items: [link(id)] }));
    const { payroll_links } = await payrollLinkFields(Array.from({ length: PAYROLL_LINK_READ_LIMIT + 2 }, (_, i) => row(i + 1)), reader(get));
    expect(get).toHaveBeenCalledTimes(PAYROLL_LINK_READ_LIMIT);
    expect(payroll_links!.slice(-2)).toEqual([21, 22].map(id => ({ transaction_id: id, status: "unknown", reason: "limit" })));
  });

  it("a company switch during the reads is not swallowed", async () => {
    const error = new ConnectionSwitchInterruptedError("list_transactions", true, 0);
    await expect(payrollLinkFields([row(1), row(2)], reader(async (id) => { throw id === 1 ? new Error("HTTP 500") : error; }))).rejects.toBe(error);
  });

  it("a split row names the accounts of its other part", async () => {
    const detail = row(1, { items: [link(9), { accounts_id: 1360, relation_table: "accounts" }] });
    expect((await payrollLinkFields([row(1)], reader(async () => detail))).payroll_links)
      .toEqual([{ transaction_id: 1, status: "linked", salary_payments_ids: [9], allocated_accounts: [1360] }]);
  });

  it("reads past the detail cache", async () => {
    const invalidate = vi.fn();
    await payrollLinkFields([row(1)], reader(async () => row(1, { items: [link(9)] }), invalidate));
    expect(invalidate.mock.calls).toEqual([[1]]);
  });

  it("a hanging read does not hold the list: finished rows keep their status", async () => {
    vi.useFakeTimers();
    try {
      const get = vi.fn((id: number) => id === 2 ? new Promise<Transaction>(() => {}) : Promise.resolve(row(id, { items: [link(id)] })));
      const pending = payrollLinkFields(Array.from({ length: 7 }, (_, i) => row(i + 1)), reader(get));
      await vi.advanceTimersByTimeAsync(PAYROLL_LINK_DEADLINE_MS);
      expect((await pending).payroll_links!.map(entry => entry.status)).toEqual(["linked", "unknown", "linked", "linked", "linked", "unknown", "unknown"]);
      expect(get).toHaveBeenCalledTimes(5);
    } finally { vi.useRealTimers(); }
  });

  it("a company switch while a read hangs is not swallowed by the deadline", async () => {
    vi.useFakeTimers();
    try {
      const error = new ConnectionSwitchInterruptedError("list_transactions", true, 0);
      let switched = false;
      const hanging = reader(() => new Promise<Transaction>(() => {}));
      const outcome = expect(payrollLinkFields([row(1)], () => { if (switched) throw error; return hanging(); })).rejects.toBe(error);
      switched = true;
      await vi.advanceTimersByTimeAsync(PAYROLL_LINK_DEADLINE_MS);
      await outcome;
    } finally { vi.useRealTimers(); }
  });
});
