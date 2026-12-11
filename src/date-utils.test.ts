import { describe, expect, it } from "vitest";
import { daysPastDue, getMonthLastDay, toUtcDay } from "./date-utils.js";

describe("toUtcDay", () => {
  it("maps a date or ISO prefix to its UTC-midnight epoch millis", () => {
    expect(toUtcDay("2026-03-29")).toBe(Date.UTC(2026, 2, 29));
    expect(toUtcDay("2026-03-29T23:59:59+03:00")).toBe(Date.UTC(2026, 2, 29));
    expect(toUtcDay("2026-03-30") - toUtcDay("2026-03-29")).toBe(86_400_000);
  });

  it("is lenient: missing parts default to 1, garbage yields NaN", () => {
    expect(toUtcDay("2026")).toBe(Date.UTC(2026, 0, 1));
    expect(toUtcDay("2026-02-30")).toBe(Date.UTC(2026, 2, 2));
    expect(toUtcDay("not-a-date")).toBeNaN();
  });

  it("keeps years 0000-0099 (Date.UTC would remap them to 1900-1999)", () => {
    const day = (s: string) => new Date(toUtcDay(s)).toISOString().slice(0, 10);
    expect(day("0000-02-29")).toBe("0000-02-29");
    expect(day("0099-12-31")).toBe("0099-12-31");
    expect(toUtcDay("0001-01-02") - toUtcDay("0001-01-01")).toBe(86_400_000);
  });
});

describe("getMonthLastDay", () => {
  it("returns the day count of the month, leap-year aware", () => {
    expect(getMonthLastDay("2026-01")).toBe(31);
    expect(getMonthLastDay("2026-04")).toBe(30);
    expect(getMonthLastDay("2026-02")).toBe(28);
    expect(getMonthLastDay("2024-02")).toBe(29);
    expect(getMonthLastDay("2000-02")).toBe(29);
    expect(getMonthLastDay("1900-02")).toBe(28);
  });

  it("does not remap years 0000-0099 to 1900-1999", () => {
    expect(getMonthLastDay("0000-02")).toBe(29);
    expect(getMonthLastDay("0048-02")).toBe(29);
    expect(getMonthLastDay("0050-02")).toBe(28);
  });
});

describe("daysPastDue", () => {
  it("counts whole days from due date to as-of date, signed", () => {
    expect(daysPastDue("2026-01-31", "2026-03-01")).toBe(29);
    expect(daysPastDue("2026-03-01", "2026-03-01")).toBe(0);
    expect(daysPastDue("2026-03-10", "2026-03-01")).toBe(-9);
    expect(daysPastDue("2024-02-28", "2024-03-01")).toBe(2);
  });

  it("yields NaN for input that is not a bare date", () => {
    expect(daysPastDue("2026-03-01T00:00:00Z", "2026-03-02")).toBeNaN();
    expect(daysPastDue("2026-03-01", "garbage")).toBeNaN();
  });
});
