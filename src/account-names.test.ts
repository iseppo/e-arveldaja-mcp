import { describe, expect, it } from "vitest";
import { accountLabel, englishName, rowEnglishName } from "./account-names.js";

const both = { name_est: "Müügitulu", name_eng: "Sales revenue" };
const withoutEnglish = [
  ["missing", { name_est: "Müügitulu" }],
  ["null", { name_est: "Müügitulu", name_eng: null }],
  ["blank", { name_est: "Müügitulu", name_eng: "  " }],
  ["the same", { name_est: "Müügitulu", name_eng: "Müügitulu " }],
] as const;

describe("englishName", () => {
  it("adds the English name under the given key", () => {
    expect({ name: both.name_est, ...englishName(both) }).toEqual({ name: "Müügitulu", name_eng: "Sales revenue" });
    expect(englishName(both, "account_name_eng")).toEqual({ account_name_eng: "Sales revenue" });
  });

  it.each(withoutEnglish)("adds nothing when it is %s", (_case, account) => {
    expect(englishName(account)).toEqual({});
  });

  it("adds nothing without an account", () => {
    expect(englishName(undefined)).toEqual({});
  });
});

describe("rowEnglishName", () => {
  it("gives the English name", () => {
    expect(rowEnglishName(both)).toEqual({ name_eng: "Sales revenue" });
  });

  it.each(withoutEnglish)("repeats the Estonian name when the English one is %s", (_case, account) => {
    expect(rowEnglishName(account, "account_name_eng")).toEqual({ account_name_eng: "Müügitulu" });
  });
});

describe("accountLabel", () => {
  it("puts the English name first", () => {
    expect(accountLabel(both)).toBe("Sales revenue / Müügitulu");
  });

  it.each(withoutEnglish)("gives the one name when the English one is %s", (_case, account) => {
    expect(accountLabel(account)).toBe("Müügitulu");
  });

  it("gives the English name when there is no Estonian one", () => {
    expect(accountLabel({ name_est: "", name_eng: "Sales revenue" })).toBe("Sales revenue");
  });
});
