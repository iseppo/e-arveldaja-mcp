import { describe, expect, it } from "vitest";
import {
  LhvStatementRefusedError,
  preflightLhvStatementJson,
  probeLhvStatementJson,
  tallinnDateOf,
} from "./statement-adapter.js";
import { LHV_FIXTURE_IBAN, lhvStatement, type LhvFixtureOptions } from "../__fixtures__/lhv-statement.js";

const TODAY = "2026-12-11";

function run(options: Omit<LhvFixtureOptions, "today">, period = { from: options.from, to: options.to }, today = TODAY) {
  return preflightLhvStatementJson(JSON.stringify(lhvStatement({ ...options, today })), period, today);
}

function refusalCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return error instanceof LhvStatementRefusedError ? error.code : `other:${(error as Error).message}`;
  }
  return undefined;
}

describe("LHV MCP statement adapter", () => {
  it("probes the statement shape, wrapped or bare, and nothing else", () => {
    const wrapped = JSON.stringify(lhvStatement({ from: "2026-03-01", to: "2026-03-01", rows: [] }));
    const bare = JSON.stringify(lhvStatement({ from: "2026-03-01", to: "2026-03-01", rows: [], wrapped: false }));
    expect(probeLhvStatementJson(wrapped)).toEqual({ iban: LHV_FIXTURE_IBAN });
    expect(probeLhvStatementJson(bare)).toEqual({ iban: LHV_FIXTURE_IBAN });
    expect(probeLhvStatementJson("<?xml version=\"1.0\"?><Document/>")).toBeUndefined();
    expect(probeLhvStatementJson("{\"iban\":\"x\"}")).toBeUndefined();
    expect(probeLhvStatementJson("{not json")).toBeUndefined();
  });

  it("maps a transfer and a card row to CAMT entries", () => {
    const result = run({
      from: "2026-03-10", to: "2026-03-10",
      rows: [
        { id: 42, dtime: "2026-03-10T08:15:30.12Z", amount: -24.5, description: "Arve 2026?33 tasumine.", customerReference: "12345678",
          counterparty: { name: "Synthetic Supplier OÜ", accountNo: "EE221010220000000003" } },
        { id: 43, dtime: "2026-03-10T11:00:05Z", amount: 6.82, description: "(..0000) 2026-03-10 13:00 SYNTHETIC SHOP\\Somewhere", counterparty: null },
      ],
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const [transfer, card] = result.value.entries;
    expect(transfer).toMatchObject({
      date: "2026-03-10", amount: 24.5, currency: "EUR", direction: "DBIT", source: "lhv",
      settlement_time: "2026-03-10T08:15:30.12Z", counterparty_name: "Synthetic Supplier OÜ",
      counterparty_iban: "EE221010220000000003", description: "Arve 2026?33 tasumine.",
      reference_number: "12345678", bank_reference: "LHVT42", leg_index: 0,
    });
    expect(transfer!.counterparty_reg_code).toBeUndefined();
    expect(transfer!.instruction_id).toBeUndefined();
    expect(transfer!.end_to_end_id).toBeUndefined();
    expect(card).toMatchObject({ direction: "CRDT", amount: 6.82, bank_reference: "LHVT43" });
    expect(card!.counterparty_name).toBeUndefined();
    expect(card!.counterparty_iban).toBeUndefined();
    expect(result.value.statement_metadata).toMatchObject({
      source: "lhv_mcp", iban: LHV_FIXTURE_IBAN, period: { from: "2026-03-10", to: "2026-03-10" },
      closing_balance: { amount: 982.32, direction: "CRDT", date: "2026-03-10" },
    });
  });

  it("dates a row by its Europe/Tallinn settlement day across DST", () => {
    // 2026-10-25 is the DST end: 21:30Z on the 24th is 00:30 local (+03:00) on the 25th.
    expect(tallinnDateOf(Date.parse("2026-10-24T21:30:00Z"))).toBe("2026-10-25");
    // After 04:00 local the offset is +02:00: 22:30Z on the 25th is 00:30 on the 26th.
    expect(tallinnDateOf(Date.parse("2026-10-25T22:30:00Z"))).toBe("2026-10-26");
    expect(tallinnDateOf(Date.parse("2026-01-15T21:59:59.999Z"))).toBe("2026-01-15");
    expect(tallinnDateOf(Date.parse("2026-01-15T22:00:00Z"))).toBe("2026-01-16");
  });

  it("refuses hasMore, a missing or invalid period and a row outside the period", () => {
    expect(refusalCode(() => run({ from: "2026-03-10", to: "2026-03-10", rows: [], hasMore: true }))).toBe("lhv_statement_has_more");
    expect(refusalCode(() => preflightLhvStatementJson(JSON.stringify(lhvStatement({ from: "2026-03-10", to: "2026-03-10", rows: [] })), undefined, TODAY)))
      .toBe("statement_period_required");
    expect(refusalCode(() => run({ from: "2026-03-10", to: "2026-03-10", rows: [] }, { from: "2026-03-11", to: "2026-03-10" })))
      .toBe("statement_period_invalid");
    expect(refusalCode(() => run({ from: "2026-03-10", to: "2026-03-10", rows: [] }, { from: "2026-03-10", to: "2026-12-12" })))
      .toBe("statement_period_invalid");
    expect(refusalCode(() => run({
      from: "2026-03-10", to: "2026-03-11",
      rows: [{ id: 1, dtime: "2026-03-11T23:30:00Z", amount: -1 }],
    }))).toBe("lhv_statement_row_outside_period");
  });

  it("refuses a statement carrying one accountsTransactionId on two rows, even in a provisional range", () => {
    const yesterday = new Date(Date.parse(`${TODAY}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
    const copies = [
      { id: 42, dtime: `${yesterday}T08:00:00Z`, amount: -10, description: "Copy one" },
      { id: 42, dtime: `${yesterday}T08:00:00Z`, amount: -10, description: "Copy two" },
    ];
    expect(refusalCode(() => run({ from: yesterday, to: TODAY, rows: copies }))).toBe("lhv_statement_duplicate_transaction_id");
  });

  it("rejects a sign mismatch and malformed rows as preflight fields", () => {
    const signMismatch = run({ from: "2026-03-10", to: "2026-03-10", rows: [{ id: 1, dtime: "2026-03-10T08:00:00Z", amount: 5, direction: "DEBIT" }] }, undefined);
    expect(signMismatch.ok).toBe(false);
    if (!signMismatch.ok) expect(signMismatch.rejected_fields.map(field => field.field)).toEqual(["amount"]);

    const statement = lhvStatement({ from: "2026-03-10", to: "2026-03-10", rows: [{ id: 1, dtime: "2026-03-10T08:00:00Z", amount: -5 }] });
    const tx = ((statement.statement as Record<string, unknown>).transactions as Array<Record<string, unknown>>)[0]!;
    tx.settlementDtime = "2026-03-10 08:00";
    tx.amount = -5.001;
    tx.accountsTransactionId = "abc";
    const malformed = preflightLhvStatementJson(JSON.stringify(statement), { from: "2026-03-10", to: "2026-03-10" }, TODAY);
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) {
      expect(malformed.rejected_fields.map(field => field.field).sort()).toEqual(["accountsTransactionId", "amount", "settlementDtime"]);
      expect(malformed.rejected_fields.every(field => field.source_row_id === "lhv:tx:1")).toBe(true);
    }
  });

  it("accepts up to 9 fraction digits in settlementDtime and says so when there are more (R2-F8)", () => {
    const at = (dtime: string) => {
      const statement = lhvStatement({ from: "2026-03-10", to: "2026-03-10", rows: [{ id: 1, dtime: "2026-03-10T08:00:00Z", amount: -5 }] });
      ((statement.statement as Record<string, unknown>).transactions as Array<Record<string, unknown>>)[0]!.settlementDtime = dtime;
      return preflightLhvStatementJson(JSON.stringify(statement), { from: "2026-03-10", to: "2026-03-10" }, TODAY);
    };
    expect(at("2026-03-10T08:00:00.123456789Z").ok).toBe(true);
    const tooLong = at("2026-03-10T08:00:00.1234567891Z");
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.rejected_fields[0]!.reason).toContain("at most 9 fraction digits");
  });

  it("rejects counterparty fields of the wrong type instead of dropping them (a closed, balanced range)", () => {
    const statement = lhvStatement({ from: "2026-03-10", to: "2026-03-10", opening: 100, rows: [
      { id: 1, dtime: "2026-03-10T08:00:00Z", amount: -10, counterparty: { name: "Synthetic Partner OÜ", accountNo: "EE111010220000000002" } },
    ] });
    const tx = ((statement.statement as Record<string, unknown>).transactions as Array<Record<string, unknown>>)[0]!;
    const creditor = (tx.paymentData as Record<string, Record<string, unknown>>).creditor!;
    creditor.name = ["Synthetic Partner OÜ"];
    creditor.accountNo = ["EE111010220000000002"];
    const result = preflightLhvStatementJson(JSON.stringify(statement), { from: "2026-03-10", to: "2026-03-10" }, TODAY);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.rejected_fields.map(field => field.field).sort()).toEqual(["paymentData.creditor.accountNo", "paymentData.creditor.name"]);
    }

    (tx.paymentData as Record<string, unknown>).creditor = "Synthetic Partner OÜ";
    const notObject = preflightLhvStatementJson(JSON.stringify(statement), { from: "2026-03-10", to: "2026-03-10" }, TODAY);
    expect(notObject.ok).toBe(false);
    if (!notObject.ok) expect(notObject.rejected_fields.map(field => field.field)).toEqual(["paymentData.creditor"]);
  });

  it("balance gate: a closed range must balance and carry both balances at the right times", () => {
    const rows = [{ id: 1, dtime: "2026-03-10T08:00:00Z", amount: -5 }, { id: 2, dtime: "2026-03-10T09:00:00Z", amount: 7.25 }];
    expect(run({ from: "2026-03-10", to: "2026-03-10", rows }).ok).toBe(true);
    // A row dropped in the handover: the closing balance no longer adds up.
    expect(refusalCode(() => run({ from: "2026-03-10", to: "2026-03-10", rows, finalOverride: 1000 })))
      .toBe("lhv_statement_unbalanced");
    expect(refusalCode(() => run({ from: "2026-03-10", to: "2026-03-10", rows, balances: false })))
      .toBe("lhv_statement_unbalanced");
    const shifted = lhvStatement({ from: "2026-03-10", to: "2026-03-10", rows });
    const balances = (shifted.statement as Record<string, unknown>).balances as Array<Record<string, unknown>>;
    balances[0]!.referenceDtime = "2026-03-10T00:00:00Z";
    expect(refusalCode(() => preflightLhvStatementJson(JSON.stringify(shifted), { from: "2026-03-10", to: "2026-03-10" }, TODAY)))
      .toBe("lhv_statement_unbalanced");
  });

  it("a range ending today is provisional: no FINAL_BALANCE, no gate", () => {
    const result = run({ from: "2026-12-10", to: TODAY, rows: [{ id: 9, dtime: "2026-12-11T07:00:00Z", amount: -3 }] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.statement_metadata.provisional_day).toBe(TODAY);
    expect(result.value.statement_metadata.closing_balance).toBeUndefined();
  });

  it("a closed multi-currency range: EUR balances only, a USD row held and outside the EUR sum (R2-F1)", () => {
    const statement = lhvStatement({ from: "2026-03-10", to: "2026-03-10", opening: 1000, finalOverride: 975.5, rows: [
      { id: 8, dtime: "2026-03-10T07:00:00Z", amount: -24.5 },
      { id: 9, dtime: "2026-03-10T08:00:00Z", amount: -3, currency: "USD" },
    ] });
    const balances = (statement.statement as Record<string, unknown>).balances as Array<Record<string, unknown>>;
    // The USD sub-account's own balances, listed next to the EUR ones.
    balances.push({ ...balances[0]!, currency: "USD", amount: 50 }, { ...balances[1]!, currency: "USD", amount: 47 });
    const result = preflightLhvStatementJson(JSON.stringify(statement), { from: "2026-03-10", to: "2026-03-10" }, TODAY);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.entries.map(entry => entry.hold?.code)).toEqual([undefined, "lhv_currency_mismatch"]);
    expect(result.value.statement_metadata.closing_balance).toMatchObject({ amount: 975.5, currency: "EUR" });
    // Without EUR balances the range is still refused.
    for (const balance of balances) balance.currency = "USD";
    expect(refusalCode(() => preflightLhvStatementJson(JSON.stringify(statement), { from: "2026-03-10", to: "2026-03-10" }, TODAY)))
      .toBe("lhv_statement_unbalanced");
  });

  it("holds a row in another currency for review", () => {
    const result = run({ from: "2026-12-11", to: TODAY, rows: [{ id: 9, dtime: "2026-12-11T07:00:00Z", amount: -3, currency: "USD" }] });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.entries[0]!.hold?.code).toBe("lhv_currency_mismatch");
  });
});
