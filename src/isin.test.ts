import { describe, expect, it } from "vitest";
import { isValidIsin } from "./isin.js";

describe("isValidIsin", () => {
  it.each(["US0378331005", "US0000000010", "IE0000000079"])("accepts %s", value => expect(isValidIsin(value)).toBe(true));
  it.each(["", "US037833100", "US0378331006", "US0378330105", "us0378331005", "0378331005US", "US03783310050"])("refuses %j", value => expect(isValidIsin(value)).toBe(false));
});
