import { describe, expect, it } from "vitest";
import { isRateDayFor } from "./target-days.js";

describe("isRateDayFor", () => {
  it.each([
    ["2026-03-11", "2026-03-11", true],
    ["2026-03-10", "2026-03-11", false],
    ["2026-03-12", "2026-03-11", false],
    ["2026-03-13", "2026-03-15", true],
    ["2026-03-12", "2026-03-15", false],
    // Good Friday to Easter Monday in different years.
    ["2024-03-28", "2024-04-01", true],
    ["2025-04-17", "2025-04-21", true],
    ["2027-03-25", "2027-03-29", true],
    ["2027-03-25", "2027-03-30", false],
    // Christmas 2025: Thursday and Friday closed, then a weekend. New Year's Eve is a publication day.
    ["2025-12-24", "2025-12-28", true],
    ["2025-12-31", "2026-01-01", true],
    ["2025-12-30", "2025-12-31", false],
    ["2026-04-30", "2026-05-01", true],
  ])("rate of %s for %s: %s", (rateDate, date, expected) => {
    expect(isRateDayFor(rateDate, date)).toBe(expected);
  });
});
