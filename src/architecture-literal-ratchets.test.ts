import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { moduleFiles } from "../scripts/architecture-ast.js";
import {
  COUNT_RULES,
  R1_CATEGORIES,
  ratchetSites,
  ratchetSnapshot,
  ratchetViolations,
  readSource,
  registeredHoldCodes,
  type CountRule,
  type RatchetBaseline,
  type RatchetSnapshot,
} from "../scripts/check-literal-ratchets.js";

// Literal ratchets R1–R8 (PLAN §4). `npm run check:architecture` runs the same
// comparison; this test also proves every rule catches a seeded violation.

const baseline = (JSON.parse(readFileSync(new URL("../scripts/architecture-baseline.json", import.meta.url), "utf8")) as {
  ratchets: RatchetBaseline;
}).ratchets;
const NO_CODES = new Set(["camt_registered_code"]);

function countOf(file: string, source: string, rule: CountRule): number {
  return ratchetSites(file, source, NO_CODES).counts[rule];
}

describe("literal ratchets (R1–R8)", () => {
  it("the source tree matches the baseline exactly", async () => {
    const snapshot = ratchetSnapshot(moduleFiles("src", ".ts"), readSource, await registeredHoldCodes());
    expect(ratchetViolations(snapshot, baseline)).toEqual([]);
  });

  it("the baseline holds no rule whose target is zero (R2 windows, R8 network)", () => {
    expect(baseline.counts.R2).toEqual({});
    expect(baseline.counts.R8).toEqual({});
  });

  it.each([
    ["const re = /\\[source_direction=(IN|OUT)\\]$/;"],
    ["const tag = `WISE:${id}`;"],
    ["if (d.startsWith(\"WISE:\")) f();"],
    ["const re = /^\\s*WISE:(\\S+)/i;"],
    ["const m = \"x [wise_reviewed]\";"],
    ["const m = '[e-arveldaja-mcp:camt br=1]';"],
    ["const re = /^wise:(\\S+)/;"],
    ["const re = /^(WISE):(\\S+)/;"],
    ["const re = /^ *WISE:/;"],
    ["const re = /\\bWISE:/i;"],
    ["if (d.toLowerCase().startsWith(\"wise:\")) f();"],
  ])("R1 catches a marker literal outside the codec: %s", (source) => {
    expect(ratchetSites("wise/new-reader.ts", source, NO_CODES).R1).toEqual([source]);
    expect(ratchetSites("ledger-markers/description-codec.ts", source, NO_CODES).R1).toEqual([]);
    expect(ratchetSites("camt/marker-identity.ts", source, NO_CODES).R1).toEqual([]);
  });

  it("R1 = 0 description readers: every pinned literal is filed under a non-reader category", () => {
    const categories = Object.values(baseline.R1).flatMap(byCategory => Object.keys(byCategory));
    expect(new Set(categories)).toEqual(new Set(Object.keys(R1_CATEGORIES)));
    expect(Object.keys(R1_CATEGORIES)).not.toContain("reader");
    const filed = (category: string) => Object.values(baseline.R1).flatMap(byCategory => byCategory[category] ?? []).length;
    expect(Object.fromEntries(Object.keys(R1_CATEGORIES).map(category => [category, filed(category)])))
      .toEqual({ writer: 4, "equality-key": 20, message: 4, "source-row-label": 3 });
  });

  it("R1 refuses a baseline line filed under a reader or unknown category", () => {
    const base: RatchetBaseline = { R1: { "wise/a.ts": { reader: ["x"], writer: ["y"] } }, R5: {}, counts: Object.fromEntries(COUNT_RULES.map(rule => [rule, {}])) as RatchetBaseline["counts"] };
    const actual: RatchetSnapshot = { R1: { "wise/a.ts": ["x", "y"] }, R5: {}, counts: base.counts };
    expect(ratchetViolations(actual, base)).toEqual([
      "R1 markers: wise/a.ts files \"x\" under \"reader\", which is not an R1 category; move the reader into src/ledger-markers",
    ]);
  });

  it("R1 ignores prose with WISE: past the start and import paths", () => {
    expect(ratchetSites("wise/x.ts", "const s = \"no WISE: tag here\"; import { a } from \"./wise.js\";", NO_CODES).R1).toEqual([]);
  });

  it.each([
    ["R2", "camt/x.ts", "const CAMT_EXTRA_WINDOW_DAYS = 3;", "ledger-evidence/windows.ts"],
    ["R3", "camt/x.ts", "const hold = { code: \"camt_new_free_code\" };", "tools/x.ts"],
    ["R4", "tools/x.ts", "store.issue(plan); store.consume(handle);", "plan-store.ts"],
    ["R6", "tools/x.ts", "const note = \"KMS § 30\";", "estonian-tax-rules.ts"],
    ["R7", "tools/x.ts", "const t = new Date(); const n = Date.now(); const d = new Date(x).toISOString().slice(0, 10);", undefined],
    ["R8", "tools/x.ts", "await fetch(url); await globalThis.fetch(url);", "http-client.ts"],
    ["R8", "tools/x.ts", "await window.fetch(url);", "http-client.ts"],
    ["R8", "tools/x.ts", "await global.fetch(url);", "http-client.ts"],
    ["R8", "tools/x.ts", "await self.fetch(url);", "http-client.ts"],
    ["R8", "tools/x.ts", "import { request } from \"node:https\";", "http-client.ts"],
    ["R8", "tools/x.ts", "import http from \"node:http\";", "http-client.ts"],
    ["R8", "tools/x.ts", "import https from \"https\";", "http-client.ts"],
    ["R8", "tools/x.ts", "import * as http from \"http\";", "http-client.ts"],
    ["R8", "tools/x.ts", "import { fetch as f } from \"undici\";", "http-client.ts"],
    ["R8", "tools/x.ts", "const m = await import(\"undici\");", "http-client.ts"],
  ] as const)("%s catches a seeded site and exempts its owner", (rule, file, source, owner) => {
    expect(countOf(file, source, rule)).toBeGreaterThan(0);
    if (owner) expect(countOf(owner, source, rule)).toBe(0);
  });

  it("R3 skips registered codes and non-code values", () => {
    expect(countOf("camt/x.ts", "const a = { code: \"camt_registered_code\", reason_code: \"Plain\" };", "R3")).toBe(0);
    expect(countOf("camt/x.ts", "const a = { skip_code: k ? \"camt_registered_code\" : \"camt_registered_code\" as const };", "R3")).toBe(0);
  });

  it("R3 reads skip_code, conditionals, fallbacks and TS assertions (Astra M6)", () => {
    expect(countOf("camt/x.ts", "const a = { skip_code: \"camt_new_free_code\" };", "R3")).toBe(1);
    expect(countOf("camt/x.ts", "const a = { skip_code: k === \"split\" ? \"new_split_hold\" : \"camt_registered_code\" };", "R3")).toBe(1);
    expect(countOf("lightyear/x.ts", "const a = { code: \"new_review_code\" as const };", "R3")).toBe(1);
    expect(countOf("wise/x.ts", "const a = { code: (\"new_review_code\" satisfies string)!, hold_code: c ?? \"new_hold_code\" };", "R3")).toBe(2);
    expect(countOf("wise/x.ts", "const a = { code: <const>\"new_review_code\" };", "R3")).toBe(1);
  });

  it("R5 pins each purchase-invoice creation call by its enclosing function and whole call, and exempts the owners", () => {
    const source = "api.createAndSetTotals(data);\nasync function book() { await createWithFollowUpAudit(api, data); }";
    expect(ratchetSites("tools/x.ts", source, NO_CODES).R5).toEqual(["(module): api.createAndSetTotals(data)", "book: createWithFollowUpAudit(api, data)"]);
    expect(ratchetSites("api/purchase-invoices.api.ts", source, NO_CODES).R5).toEqual(["book: createWithFollowUpAudit(api, data)"]);
  });

  it("R5 catches a call moved to another function and a changed later argument with the same first line", () => {
    const pinned = ratchetSites("tools/x.ts", "class Ops {\n  async create() {\n    return createWithFollowUpAudit(api,\n      \"tool\", data, vat);\n  }\n}", NO_CODES).R5;
    expect(pinned).toEqual(["Ops.create: createWithFollowUpAudit(api, \"tool\", data, vat)"]);
    const moved = ratchetSites("tools/x.ts", "class Ops {\n  async other() {\n    return createWithFollowUpAudit(api,\n      \"tool\", data, vat);\n  }\n}", NO_CODES).R5;
    const changed = ratchetSites("tools/x.ts", "class Ops {\n  async create() {\n    return createWithFollowUpAudit(api,\n      \"tool\", data, gross);\n  }\n}", NO_CODES).R5;
    const arrow = ratchetSites("tools/x.ts", "const make = () => createWithFollowUpAudit(api, data);", NO_CODES).R5;
    expect(moved).toEqual(["Ops.other: createWithFollowUpAudit(api, \"tool\", data, vat)"]);
    expect(changed).toEqual(["Ops.create: createWithFollowUpAudit(api, \"tool\", data, gross)"]);
    expect(arrow).toEqual(["make: createWithFollowUpAudit(api, data)"]);
  });

  it("R7 counts exactly the ambient-time forms", () => {
    expect(countOf("tools/x.ts", "const t = new Date(); const n = Date.now(); const d = new Date(x).toISOString().slice(0, 10);", "R7")).toBe(3);
    expect(countOf("tools/x.ts", "a.toISOString().substring(0, 10); b.toISOString().substr(0, 10); a.toISOString().split(\"T\");", "R7")).toBe(3);
    expect(countOf("tools/x.ts", "const n = globalThis.Date.now();", "R7")).toBe(1);
    expect(countOf("tools/x.ts", "const t = new Date(x); const n = clock.now();", "R7")).toBe(0);
  });

  it("the comparison refuses a new site, a new file and a stale baseline, in both directions", () => {
    const empty = (): RatchetSnapshot => ({ R1: {}, R5: {}, counts: Object.fromEntries(COUNT_RULES.map(rule => [rule, {}])) as RatchetSnapshot["counts"] });
    const baseSnapshot = empty();
    baseSnapshot.R1["wise/a.ts"] = ["x"];
    const base: RatchetBaseline = { ...baseSnapshot, R1: { "wise/a.ts": { writer: ["x"] } } };
    base.counts.R7["tools/a.ts"] = 2;
    const more = empty();
    more.R1["wise/a.ts"] = ["x", "y"];
    more.R5["tools/a.ts"] = ["createWithFollowUpAudit(api, data);"];
    more.counts.R7["tools/a.ts"] = 3;
    more.counts.R6["tools/b.ts"] = 1;
    expect(ratchetViolations(more, base)).toEqual([
      "R1 markers: new marker literal outside src/ledger-markers in wise/a.ts: y",
      "R5 purchase-invoice creation: new call in tools/a.ts: createWithFollowUpAudit(api, data);",
      "R6: tools/b.ts has 1 sites, baseline 0",
      "R7: tools/a.ts has 3 sites, baseline 2",
    ]);
    const fewer = empty();
    fewer.counts.R7["tools/a.ts"] = 1;
    expect(ratchetViolations(fewer, base)).toEqual([
      "R1 markers: wise/a.ts no longer has \"x\"; remove it from the baseline",
      "R7: tools/a.ts fell to 1 (baseline 2); lower the baseline",
    ]);
    expect(ratchetViolations(baseSnapshot, base)).toEqual([]);
  });
});
