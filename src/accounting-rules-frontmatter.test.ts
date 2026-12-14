import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AccountingRulesInvalidError,
  findAutoBookingRule,
  normalizeAutoBookingRuleMatch,
  parseRuleFileContent,
  resetAccountingRulesCache,
  saveAutoBookingRule,
} from "./accounting-rules.js";
import { LEGACY_RULE_FRONTMATTER_FIXTURES } from "./__fixtures__/legacy-rule-frontmatter.js";

const ORIGINAL_RULES_FILE = process.env.EARVELDAJA_RULES_FILE;
const ORIGINAL_RULES_DIR = process.env.EARVELDAJA_RULES_DIR;

afterEach(() => {
  if (ORIGINAL_RULES_FILE === undefined) delete process.env.EARVELDAJA_RULES_FILE;
  else process.env.EARVELDAJA_RULES_FILE = ORIGINAL_RULES_FILE;
  if (ORIGINAL_RULES_DIR === undefined) delete process.env.EARVELDAJA_RULES_DIR;
  else process.env.EARVELDAJA_RULES_DIR = ORIGINAL_RULES_DIR;
  resetAccountingRulesCache();
});

function useBundle(): { root: string; bundleDir: string } {
  const root = mkdtempSync(join(tmpdir(), "earv-frontmatter-"));
  const bundleDir = join(root, "bundle");
  delete process.env.EARVELDAJA_RULES_FILE;
  process.env.EARVELDAJA_RULES_DIR = bundleDir;
  resetAccountingRulesCache();
  return { root, bundleDir };
}

describe("rule concept frontmatter", () => {
  it("reads every file the previous writer produced exactly as before", () => {
    expect(LEGACY_RULE_FRONTMATTER_FIXTURES.length).toBeGreaterThan(10);
    for (const fixture of LEGACY_RULE_FRONTMATTER_FIXTURES) {
      expect({ name: fixture.name, frontmatter: parseRuleFileContent(fixture.content).frontmatter })
        .toEqual({ name: fixture.name, frontmatter: fixture.frontmatter });
    }
  });

  it("never promotes an indented (nested) key to a top-level booking field", () => {
    const { root, bundleDir } = useBundle();
    mkdirSync(join(bundleDir, "auto-booking"), { recursive: true });
    writeFileSync(join(bundleDir, "auto-booking", "acme.md"), `---
type: SupplierBookingRule
match: acme
category: saas_subscriptions
purchase_article_id: 501
extra:
  purchase_account_id: 1510
  liability_account_id: 2310
notes: |
  reversed_vat_id: 7
---
`, "utf-8");

    expect(parseRuleFileContent(readFileSync(join(bundleDir, "auto-booking", "acme.md"), "utf8")).frontmatter)
      .not.toHaveProperty("purchase_account_id");
    const rule = findAutoBookingRule("acme ltd", "saas_subscriptions");
    expect(rule).toMatchObject({ match: "acme", purchase_article_id: 501 });
    expect(rule?.purchase_account_id).toBeUndefined();
    expect(rule?.liability_account_id).toBeUndefined();
    expect(rule?.reversed_vat_id).toBeUndefined();

    rmSync(root, { recursive: true, force: true });
  });

  it("writes backslashes as standard YAML and reads them back literally", () => {
    const { root } = useBundle();
    const reason = "C:\\new\\path: it's \"quoted\" \\";
    const result = saveAutoBookingRule({
      match: "back\\slash: supplier",
      category: "saas_subscriptions",
      purchase_article_id: 5,
      reason,
    });

    const text = readFileSync(result.path, "utf8");
    // Single-quoted YAML keeps backslashes literal; `'` doubles.
    expect(text).toContain("match: 'back\\slash: supplier'");
    expect(text).toContain(`reason: 'C:\\new\\path: it''s "quoted" \\'`);
    // No double-quoted scalar carries a backslash (YAML would read it as an escape).
    for (const line of text.split("\n")) {
      if (/^[a-z_]+: "/.test(line)) expect(line).not.toContain("\\");
    }

    resetAccountingRulesCache();
    // The loaded rule (not only the raw frontmatter) carries the literal text.
    expect(findAutoBookingRule(normalizeAutoBookingRuleMatch("back\\slash: supplier"), "saas_subscriptions"))
      .toMatchObject({ match: "back\\slash: supplier", reason });
    expect(parseRuleFileContent(text).frontmatter).toMatchObject({ match: "back\\slash: supplier", reason });

    rmSync(root, { recursive: true, force: true });
  });

  it("keeps the previous double-quoted output for values without a backslash", () => {
    const { root } = useBundle();
    const result = saveAutoBookingRule({
      match: "quote \"inside\": x",
      category: "saas_subscriptions",
      purchase_article_id: 5,
      reason: "it's: apostrophe",
    });
    const text = readFileSync(result.path, "utf8");
    expect(text).toContain('match: "quote \\"inside\\": x"');
    expect(text).toContain(`reason: "it's: apostrophe"`);
    rmSync(root, { recursive: true, force: true });
  });
});

describe("malformed rule files are invalid, not absent", () => {
  const VALID_ACME = `---
type: SupplierBookingRule
match: acme
category: saas_subscriptions
purchase_article_id: 100
---
`;

  function bundleWith(files: Record<string, string>): { root: string } {
    const { root, bundleDir } = useBundle();
    mkdirSync(join(bundleDir, "auto-booking"), { recursive: true });
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(bundleDir, "auto-booking", name), content, "utf-8");
    }
    return { root };
  }

  function lookupError(counterparty: string): unknown {
    try {
      findAutoBookingRule(counterparty, "saas_subscriptions");
      return undefined;
    } catch (error) {
      return error;
    }
  }

  it.each([
    ["an unclosed quote", "match: acmewidgets\nreason: \"never closed\npurchase_article_id: 501\n"],
    ["a malformed single-quoted value", "match: acmewidgets\nreason: 'it's'\npurchase_article_id: 501\n"],
    ["a booking field with nested content", "match: acmewidgets\npurchase_account_id:\n  value: 1510\npurchase_article_id: 501\n"],
    ["a booking field with list content", "match: acmewidgets\npurchase_account_id:\n- 1510\npurchase_article_id: 501\n"],
    ["a non-integer booking id", "match: acmewidgets\npurchase_account_id: 15x10\npurchase_article_id: 501\n"],
    ["a rule with no booking field", "match: acmewidgets\nreason: nothing to book\n"],
  ])("a specific rule with %s never lets the generic rule apply", (_label, fields) => {
    const { root } = bundleWith({
      "acme.md": VALID_ACME,
      "acmewidgets.md": `---\ntype: SupplierBookingRule\ncategory: saas_subscriptions\n${fields}---\n`,
    });
    const error = lookupError("acmewidgets ltd");
    expect(error).toBeInstanceOf(AccountingRulesInvalidError);
    expect((error as AccountingRulesInvalidError).code).toBe("accounting_rules_invalid");
    expect((error as Error).message).toContain("acmewidgets.md");
    // A counterparty the broken rule cannot match keeps the valid rule.
    expect(findAutoBookingRule("acme corp", "saas_subscriptions")).toMatchObject({ purchase_article_id: 100 });
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ["a duplicate key", "---\nmatch: acmewidgets\nmatch: other\npurchase_article_id: 501\n---\n"],
    ["a case-colliding key", "---\nmatch: acmewidgets\nMatch: acme\npurchase_article_id: 501\n---\n"],
    ["no closing fence", "---\nmatch: acmewidgets\npurchase_article_id: 501\n"],
  ])("a rule file with %s blocks every lookup (its match is unknown)", (_label, content) => {
    const { root } = bundleWith({ "acme.md": VALID_ACME, "acmewidgets.md": content });
    expect(lookupError("acmewidgets ltd")).toBeInstanceOf(AccountingRulesInvalidError);
    expect(lookupError("acme corp")).toBeInstanceOf(AccountingRulesInvalidError);
    expect(lookupError("unrelated supplier")).toBeInstanceOf(AccountingRulesInvalidError);
    expect((lookupError("unrelated supplier") as Error).message).toContain("holds every counterparty, not only its own");
    rmSync(root, { recursive: true, force: true });
  });

  it("a plain note without a frontmatter fence (README.md) is ignored with a warning", () => {
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const { root } = bundleWith({ "acme.md": VALID_ACME, "README.md": "# Notes\n\nThese rules are for acme.\n" });
      expect(findAutoBookingRule("acme corp", "saas_subscriptions")).toMatchObject({ purchase_article_id: 100 });
      expect(stderr.mock.calls.map(call => String(call[0])).join("")).toContain("auto-booking/README.md");
      rmSync(root, { recursive: true, force: true });
    } finally { stderr.mockRestore(); }
  });

  it("an unfenced file that declares itself a rule still blocks", () => {
    const { root } = bundleWith({ "acme.md": VALID_ACME, "acmewidgets.md": "type: SupplierBookingRule\nmatch: acmewidgets\npurchase_article_id: 501\n" });
    expect(lookupError("acme corp")).toBeInstanceOf(AccountingRulesInvalidError);
    rmSync(root, { recursive: true, force: true });
  });

  it("an unknown nested structure is ignored, not an error", () => {
    const { root } = bundleWith({
      "acme.md": `---\ntype: SupplierBookingRule\nmatch: acme\ncategory: saas_subscriptions\npurchase_article_id: 100\nextra:\n  note: hi\ntags:\n- a\n---\n`,
    });
    expect(findAutoBookingRule("acme corp", "saas_subscriptions")).toMatchObject({ purchase_article_id: 100 });
    rmSync(root, { recursive: true, force: true });
  });

  it("recovers once the broken file is fixed", () => {
    const { root } = bundleWith({ "acme.md": VALID_ACME, "acmewidgets.md": "---\nmatch: acmewidgets\nmatch: x\n---\n" });
    expect(lookupError("acme corp")).toBeInstanceOf(AccountingRulesInvalidError);
    writeFileSync(join(process.env.EARVELDAJA_RULES_DIR!, "auto-booking", "acmewidgets.md"),
      "---\ntype: SupplierBookingRule\nmatch: acmewidgets\ncategory: saas_subscriptions\npurchase_article_id: 501\n---\n", "utf-8");
    resetAccountingRulesCache();
    expect(findAutoBookingRule("acmewidgets ltd", "saas_subscriptions")).toMatchObject({ purchase_article_id: 501 });
    rmSync(root, { recursive: true, force: true });
  });

  it("every file the previous writer produced is still valid", () => {
    const { root } = bundleWith(Object.fromEntries(LEGACY_RULE_FRONTMATTER_FIXTURES.map(f => [f.name, f.content])));
    expect(lookupError("m00 plain supplier ou")).toBeUndefined();
    rmSync(root, { recursive: true, force: true });
  });
});
