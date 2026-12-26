import { describe, expect, it } from "vitest";
import { legacyNumber } from "./numbers.js";

describe("numbers written by released versions", () => {
  it.each(["OR-9SLK3PQ7RT", "OR-32576KQ1AB", "OR-A7E2M4X9QD", "IN-72Q8N5TTVA", "CN-1234567890", "DD-8F9ABCDEF1", "RW-QN5TTTTTT1"])("recognises %s with and without the prefix", reference => {
    expect(legacyNumber(reference)).toBe(true);
    expect(legacyNumber(`LY:${reference}`)).toBe(true);
  });
  it.each(["LY-2026-02", "LY-12-2025", "LY:2025-12", "LY:INT-02", "LY:ACCRUAL", "LY:IN-1234567", "K-982"])("leaves the owner's own number %s to the ordinary checks", number => {
    expect(legacyNumber(number)).toBe(false);
  });
});
