import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { afterEach, describe, expect, it } from "vitest";
import {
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
