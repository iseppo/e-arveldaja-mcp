import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";
import { describe, expect, it } from "vitest";
import { moduleFiles } from "../../scripts/architecture-ast.js";
import { assertBoundaryReached, BOUNDARY_REGISTRY, newWindowState, WINDOW_EXPORTS, type BoundaryProbe } from "../__fixtures__/boundary-mutation.js";
import { EVIDENCE_POLICIES } from "../ledger-evidence/windows.js";

// Evidence-checks plan S8 (static part): every policy of the window table is
// registered (moved both ways through assertBoundaryReached in the named
// file) or exempt with a reason and a proof test; and no production module
// reads a window except at call time, so the harness's getter overrides reach
// every site.

const SRC = fileURLToPath(new URL("../", import.meta.url));
const sourceOf = (file: string) => readFileSync(join(SRC, file), "utf8");
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Every production module under src/ (the build's file list) except the window table itself. */
const productionFiles = () => moduleFiles(SRC, ".ts").filter(file => file !== "ledger-evidence/windows.ts");

const WINDOW_NAMES = new Set([...WINDOW_EXPORTS.values()].flat());

/**
 * Module-level reads of a window export in `source`: a top-level statement
 * (a const, an enum, an object or class field initializer, …) that names an
 * export outside a function body. Such a copy is taken once at import, so an
 * override cannot move it. A function body runs at call time and is fine.
 */
function moduleLevelWindowReads(fileName: string, source: string): string[] {
  const program = parse(source, { sourceType: "module", plugins: ["typescript"] }).program;
  const found: string[] = [];
  const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod", "ClassPrivateMethod"]);
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) { for (const child of value) visit(child); return; }
    if (!value || typeof value !== "object" || typeof (value as { type?: unknown }).type !== "string") return;
    const node = value as { type: string; name?: string; loc?: { start: { line: number } } } & Record<string, unknown>;
    // A function body runs at call time; an import or a re-export specifier is a live binding.
    if (FUNCTIONS.has(node.type) || node.type === "ImportDeclaration" || node.type === "ExportSpecifier") return;
    if (node.type === "Identifier" && WINDOW_NAMES.has(node.name!)) found.push(`${fileName}:${node.loc!.start.line} ${node.name}`);
    for (const [key, child] of Object.entries(node)) {
      if (key !== "loc" && key !== "leadingComments" && key !== "trailingComments" && key !== "innerComments") visit(child);
    }
  };
  visit(program.body);
  return found;
}

describe("S8 boundary registry", () => {
  it("names exactly the policies of the window table", () => {
    expect(Object.keys(BOUNDARY_REGISTRY).sort()).toEqual(Object.keys(EVIDENCE_POLICIES).sort());
  });

  it.each(Object.entries(BOUNDARY_REGISTRY))("%s is moved both ways in its file, or exempt with a proof test", (policy, coverage) => {
    if ("harness" in coverage) {
      expect(WINDOW_EXPORTS.get(policy)?.length ?? 0, `${policy} has no named window export to move`).toBeGreaterThan(0);
      const source = sourceOf(coverage.harness);
      expect(source).toMatch(/assertBoundaryReached/);
      // A module probe names the policy in its call; the sweep moves every policy the registry assigns to it.
      const named = new RegExp(`(?:reached|assertBoundaryReached\\(EVIDENCE_POLICIES, windows,)\\s*\\(?\\s*"${escape(policy)}"`).test(source);
      const swept = /it\.each\(HARNESSED\)/.test(source) && source.includes(`harness === "${coverage.harness}"`);
      expect(named || swept, `${coverage.harness} does not move ${policy}`).toBe(true);
      if (coverage.floor !== undefined) {
        // A floor skips the narrow move: only for a value of 0, with a reason and a proof test that −1 decides as 0.
        expect(EVIDENCE_POLICIES[policy as keyof typeof EVIDENCE_POLICIES].value, `${policy} records a floor but is not 0`).toBe(0);
        expect(coverage.floor.reason.length, policy).toBeGreaterThan(40);
        expect(sourceOf(coverage.floor.proof.file), `${coverage.floor.proof.file} has no test "${coverage.floor.proof.test}"`)
          .toContain(`it("${coverage.floor.proof.test}"`);
      }
    } else {
      expect(coverage.exempt.length, policy).toBeGreaterThan(40);
      expect(sourceOf(coverage.proof.file), `${coverage.proof.file} has no test "${coverage.proof.test}"`)
        .toContain(`it("${coverage.proof.test}"`);
    }
  });

  /** Module-level copies that only quote the window in prose (no decision reads them), with the reason. Exact: a new one fails. */
  const TEXT_ONLY: Record<string, string> = {
    "camt/projection.ts:374 TRANSFER_LEG_ACK_FILTER_WINDOW_DAYS":
      "the refusal text of transfer_leg_ack_date_filter_neighbour quotes the window; the decision (filterNeighbour) reads it at call time, and the S8 probe moves it there. Reported: the text would not follow a moved value.",
  };

  it("no production module copies a window export into a module-level value (except the listed prose)", () => {
    const files = productionFiles();
    expect(files.length).toBeGreaterThan(200);
    expect(files).toContain("camt/journal-coverage.ts");
    expect(files.flatMap(file => moduleLevelWindowReads(file, sourceOf(file)))).toEqual(Object.keys(TEXT_ONLY));
  });

  it("no production module reads the window table except through its named exports", () => {
    expect(productionFiles().filter(file => /\bEVIDENCE_POLICIES\b/.test(sourceOf(file)))).toEqual([]);
  });

  // Astra EV MINOR (S8 can count an exception as success): the harness itself,
  // mutation-checked. A probe whose moved run throws, or answers a decision of
  // another kind, must fail the check, not count as a changed decision; a policy
  // at 0 without a registered floor must fail, not skip its narrow move.
  describe("the harness rejects what is not a decision", () => {
    const policy = "purchase_invoice_same_amount_gross" as const;
    const exportName = WINDOW_EXPORTS.get(policy)![0]!;
    /** A probe deciding `unmoved` at the table's value and `moved(value)` otherwise, reading the policy's export. */
    const probe = (moved: (value: number) => unknown, unmoved: unknown = true): { state: ReturnType<typeof newWindowState>; probes: BoundaryProbe[] } => {
      const state = newWindowState();
      return { state, probes: [{ id: "synthetic", run: () => {
        state.reads.add(exportName);
        const value = state.overrides.get(exportName);
        return value === undefined ? unmoved : moved(value);
      } }] };
    };

    it("a real decision change passes both ways (control)", async () => {
      const { state, probes } = probe(() => false);
      await expect(assertBoundaryReached(EVIDENCE_POLICIES, state, policy, probes)).resolves.toMatchObject({ policy });
    });

    it("a moved run that throws fails the check", async () => {
      const { state, probes } = probe(() => { throw new Error("tolerance mutant"); });
      await expect(assertBoundaryReached(EVIDENCE_POLICIES, state, policy, probes)).rejects.toThrow(/the moved run threw: Error: tolerance mutant/);
    });

    it("a moved run answering another kind of decision fails the check", async () => {
      const { state, probes } = probe(() => "threw something");
      await expect(assertBoundaryReached(EVIDENCE_POLICIES, state, policy, probes)).rejects.toThrow(/answered a string, not a boolean decision/);
      const shaped = probe(() => ({ error: "x" }), { hit: 1 });
      await expect(assertBoundaryReached(EVIDENCE_POLICIES, shaped.state, policy, shaped.probes)).rejects.toThrow(/answered a object\{error\}/);
    });

    it("a policy at 0 without a registered floor fails instead of skipping its narrow move", async () => {
      const unfloored = "camt_lane_b" as const;
      const name = WINDOW_EXPORTS.get(unfloored)![0]!;
      const state = newWindowState();
      const atZero = { ...EVIDENCE_POLICIES, [unfloored]: { ...EVIDENCE_POLICIES[unfloored], value: 0 } };
      const probes: BoundaryProbe[] = [{ id: "synthetic", run: () => { state.reads.add(name); return state.overrides.has(name) ? "moved" : "unmoved"; } }];
      await expect(assertBoundaryReached(atZero, state, unfloored, probes)).rejects.toThrow(/below zero, and the registry records no floor/);
    });
  });

  it("the copy check flags a module-level copy and passes a call-time read", () => {
    const flagged = moduleLevelWindowReads("synthetic.ts", [
      `import { CAMT_LANE_B_WINDOW_DAYS, DUPLICATE_SCAN_WINDOW_DAYS } from "./ledger-evidence/windows.js";`,
      `const MARGIN = CAMT_LANE_B_WINDOW_DAYS * 86_400_000;`,
      `export const OPTIONS = { windowDays: DUPLICATE_SCAN_WINDOW_DAYS };`,
      `class Scan { static days = DUPLICATE_SCAN_WINDOW_DAYS; }`,
      `export function near(a: number, b: number) { return Math.abs(a - b) <= CAMT_LANE_B_WINDOW_DAYS; }`,
      `export const within = (a: number) => a <= DUPLICATE_SCAN_WINDOW_DAYS;`,
    ].join("\n"));
    expect(flagged).toEqual([
      "synthetic.ts:2 CAMT_LANE_B_WINDOW_DAYS",
      "synthetic.ts:3 DUPLICATE_SCAN_WINDOW_DAYS",
      "synthetic.ts:4 DUPLICATE_SCAN_WINDOW_DAYS",
    ]);
  });
});
