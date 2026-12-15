import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "@babel/parser";
import type { Node } from "@babel/types";
import { memberName, walk } from "./architecture-ast.js";

// Literal ratchets R1–R8 (refactor plan .omc/research/root-cause-2026-12-15/PLAN.md §4).
// Each rule finds its sites in one production source file. The baseline
// (`ratchets` in architecture-baseline.json) may only go down: a new site, or a
// file that is not in the baseline, fails; so does a file whose count fell
// below its baseline (lower the baseline in the same commit). R1 is pinned by
// the exact trimmed line text of each site, R5 by its enclosing function and
// whole call expression, the other rules by a count per file.
//
// R1 target (PLAN §6 criterion 3, "0 marker literals outside the codec"): no
// description READER is left outside src/ledger-markers and camt/marker-*.ts.
// Every literal the baseline still pins is classified under one of the
// R1_CATEGORIES below, none of which reads a description; a baseline entry
// under any other category fails, and a new literal fails until it is moved
// into the codec or, if it is not a reader, classified in the baseline.
// Out of scope here, because tests cover them: R2's literal windows
// (src/ledger-evidence/windows.test.ts) and the hold registries' own contract
// (src/hold-spec.contract.test.ts).

export type CountRule = "R2" | "R3" | "R4" | "R6" | "R7" | "R8";
export type PinnedRule = "R1" | "R5";
export interface RatchetSnapshot {
  /** file → trimmed source line of every marker literal (one entry per literal). */
  R1: Record<string, string[]>;
  /** file → `<enclosing function>: <whole call, whitespace collapsed>` of every purchase-invoice creation call (one entry per call). */
  R5: Record<string, string[]>;
  counts: Record<CountRule, Record<string, number>>;
}
/**
 * The only kinds of marker literal allowed outside the codec. None of them
 * reads a description: a reader has no category and must move into
 * src/ledger-markers (the camt/marker-identity.ts readers that cannot move,
 * because the codec imports that module, are inside the R1 owners).
 */
export const R1_CATEGORIES = {
  writer: "builds a marker or tag that is stored (description, document number); moves to codec render helpers in B3",
  "equality-key": "builds a WISE:[FEE:]<id> key only compared with a tag a codec view read",
  message: "user-facing text that names the markers",
  "source-row-label": "a `wise:` source-row ID in preflight output, not a marker",
} as const;
export type R1Category = keyof typeof R1_CATEGORIES;
/** The baseline: as the snapshot, but R1 lines are filed by category (file → category → lines). */
export interface RatchetBaseline extends Omit<RatchetSnapshot, "R1"> {
  R1: Record<string, Record<string, string[]>>;
}
export const COUNT_RULES: readonly CountRule[] = ["R2", "R3", "R4", "R6", "R7", "R8"];
const PINNED_RULES: ReadonlyArray<{ rule: PinnedRule; label: string; what: string }> = [
  { rule: "R1", label: "R1 markers", what: "new marker literal outside src/ledger-markers" },
  { rule: "R5", label: "R5 purchase-invoice creation", what: "new call" },
];

/** R1: marker literals belong in the description codec and the CAMT marker modules. */
const R1_OWNERS = (file: string) => file.startsWith("ledger-markers/") || /^camt\/marker-[^/]+\.ts$/.test(file);
const R1_TEXT = /source_direction=|wise_reviewed|e-arveldaja-mcp:camt/i;
/** A regex naming the Wise tag, any case, with a group, anchor or class before it (`/^(WISE):/`, `/^ *WISE:/`, `/\\bWISE:/`). */
const R1_REGEX_WISE = /WISE\)?:/i;
/** R2: window constants live in the window table (fx/ecb-rates.ts: input validity, not identity). */
const R2_NAME = /^[A-Z0-9_]*(?:_WINDOW_DAYS|_GAP_DAYS|_DATE_GAP\w*|_PREPAYMENT_DAYS)$/;
const R2_OWNERS = new Set(["ledger-evidence/windows.ts", "fx/ecb-rates.ts"]);
/** R3: free hold-code literals in the bank and document domains. */
const R3_DIRS = /^(?:camt|wise|banking|receipts|documents|lightyear)\//;
const R3_KEYS = new Set(["code", "review_code", "hold_code", "reason_code", "skip_code"]);
const R3_CODE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/;
/** R4: plan-store issue/consume calls. */
const R4_OWNERS = new Set(["plan-projection.ts", "plan-store.ts", "equity-exception-plan.ts", "purchase-invoice-confirm-plan.ts"]);
/** R5: purchase-invoice creation primitives. */
const R5_CREATE_OWNERS = new Set(["api/purchase-invoices.api.ts", "documents/purchase-creation-audit.ts"]);
/** R6: statute citations belong in the tax-rules module. */
const R6_OWNERS = (file: string) => /^estonian-tax-rules[\w-]*\.ts$/.test(file);
const R6_CITATION = /§\s*\d/;
/** R8: network calls through the global fetch. */
const R8_OWNERS = new Set(["http-client.ts", "emta-kmkr.ts", "fx/ecb-rates.ts", "tools/supplier-resolution.ts"]);
const R8_GLOBALS = new Set(["globalThis", "window", "global", "self"]);
const R8_MODULES = new Set(["node:https", "node:http", "https", "http", "undici"]);
const R7_ISO_CUTS = new Set(["slice", "split", "substring", "substr"]);

/** The string literals a value can evaluate to, through TS assertions, parentheses, `?:` and `??`/`||`. */
function valueLiterals(node: Node): string[] {
  switch (node.type) {
    case "StringLiteral": return [node.value];
    case "TSAsExpression": case "TSSatisfiesExpression": case "TSNonNullExpression": case "TSTypeAssertion": case "ParenthesizedExpression":
      return valueLiterals(node.expression);
    case "ConditionalExpression": return [...valueLiterals(node.consequent), ...valueLiterals(node.alternate)];
    case "LogicalExpression": return [...valueLiterals(node.left), ...valueLiterals(node.right)];
    default: return [];
  }
}

function literalTexts(node: Node): string[] {
  if (node.type === "StringLiteral") return [node.value];
  if (node.type === "TemplateLiteral") return [node.quasis.map(quasi => quasi.value.cooked ?? quasi.value.raw).join("${}")];
  return [];
}

function isGlobalFetch(callee: Node): boolean {
  if (callee.type === "Identifier") return callee.name === "fetch";
  return (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression") &&
    callee.object.type === "Identifier" && R8_GLOBALS.has(callee.object.name) && memberName(callee) === "fetch";
}

const FUNCTION_NODES = new Set(["ArrowFunctionExpression", "FunctionExpression"]);

/** The name a node gives the code inside it (function, method, class, or a variable/property holding a function). */
function scopeName(node: Node): string | undefined {
  switch (node.type) {
    case "FunctionDeclaration": case "ClassDeclaration": return node.id?.name;
    case "ClassMethod": case "ObjectMethod": case "ClassPrivateMethod": case "TSDeclareMethod":
      return node.key.type === "Identifier" ? node.key.name : node.key.type === "PrivateName" ? `#${node.key.id.name}` : literalTexts(node.key)[0];
    case "VariableDeclarator": return node.id.type === "Identifier" && node.init && FUNCTION_NODES.has(node.init.type) ? node.id.name : undefined;
    case "ObjectProperty": case "ClassProperty":
      return node.key.type === "Identifier" && FUNCTION_NODES.has(node.value?.type ?? "") ? node.key.name : undefined;
    default: return undefined;
  }
}

/** `walk`, also passing the dotted names of the scopes around each node (`Class.method.inner`). */
function walkScoped(value: unknown, scope: string, visit: (node: Node, scope: string) => void): void {
  if (Array.isArray(value)) {
    for (const child of value) walkScoped(child, scope, visit);
  } else if (value && typeof value === "object" && "type" in value && typeof value.type === "string") {
    const node = value as Node;
    visit(node, scope);
    const name = scopeName(node);
    const inner = name === undefined ? scope : scope === "" ? name : `${scope}.${name}`;
    for (const child of Object.values(value)) walkScoped(child, inner, visit);
  }
}

/** Every ratchet site of one production file (`file` relative to src/). */
export function ratchetSites(file: string, source: string, holdCodes: ReadonlySet<string>): { R1: string[]; R5: string[]; counts: Record<CountRule, number> } {
  const { program } = parse(source, { sourceType: "module", sourceFilename: file, plugins: ["typescript"], createImportExpressions: true });
  const lines = source.split("\n");
  const R1: string[] = [];
  const R5: string[] = [];
  const counts: Record<CountRule, number> = { R2: 0, R3: 0, R4: 0, R6: 0, R7: 0, R8: 0 };
  const moduleSources = new Set<Node>();
  walk(program, node => {
    if ((node.type === "ImportDeclaration" || node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") && node.source) {
      moduleSources.add(node.source);
      if (node.source.type === "StringLiteral" && R8_MODULES.has(node.source.value) && !R8_OWNERS.has(file)) counts.R8++;
    }
    if (node.type === "ImportExpression" && node.source.type === "StringLiteral" && R8_MODULES.has(node.source.value) && !R8_OWNERS.has(file)) counts.R8++;
  });
  walk(program, node => {
    if (moduleSources.has(node)) return;
    const texts = literalTexts(node);
    if (!R1_OWNERS(file)) {
      const r1 = node.type === "RegExpLiteral"
        ? R1_TEXT.test(node.pattern) || R1_REGEX_WISE.test(node.pattern)
        : texts.some(text => R1_TEXT.test(text) || /^wise:/i.test(text));
      if (r1) R1.push(lines[node.loc!.start.line - 1]!.trim());
    }
    if (!R6_OWNERS(file) && texts.some(text => R6_CITATION.test(text))) counts.R6++;
    if (node.type === "VariableDeclarator" && node.id.type === "Identifier" && R2_NAME.test(node.id.name) && !R2_OWNERS.has(file)) counts.R2++;
    if (node.type === "ObjectProperty" && R3_DIRS.test(file) && !node.computed &&
        (node.key.type === "Identifier" ? R3_KEYS.has(node.key.name) : node.key.type === "StringLiteral" && R3_KEYS.has(node.key.value))) {
      for (const code of valueLiterals(node.value)) if (R3_CODE.test(code) && !holdCodes.has(code)) counts.R3++;
    }
    if (node.type === "NewExpression" && node.callee.type === "Identifier" && node.callee.name === "Date" && node.arguments.length === 0) counts.R7++;
    if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") return;
    const callee = node.callee;
    const name = callee.type === "Identifier" ? callee.name : memberName(callee);
    if ((name === "issue" || name === "consume") && callee.type !== "Identifier" && !R4_OWNERS.has(file)) counts.R4++;
    if (name === "now" && (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression") && node.arguments.length === 0 &&
        ((callee.object.type === "Identifier" && callee.object.name === "Date") ||
          ((callee.object.type === "MemberExpression" || callee.object.type === "OptionalMemberExpression") &&
            callee.object.object.type === "Identifier" && callee.object.object.name === "globalThis" && memberName(callee.object) === "Date"))) counts.R7++;
    if (name !== undefined && R7_ISO_CUTS.has(name) && (callee.type === "MemberExpression" || callee.type === "OptionalMemberExpression") &&
        (callee.object.type === "CallExpression" || callee.object.type === "OptionalCallExpression") &&
        memberName(callee.object.callee) === "toISOString") counts.R7++;
    if (isGlobalFetch(callee) && !R8_OWNERS.has(file)) counts.R8++;
  });
  walkScoped(program, "", (node, scope) => {
    if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") return;
    const name = node.callee.type === "Identifier" ? node.callee.name : memberName(node.callee);
    if ((name === "createAndSetTotals" && !R5_CREATE_OWNERS.has(file)) || name === "createWithFollowUpAudit") {
      R5.push(`${scope || "(module)"}: ${source.slice(node.start!, node.end!).replace(/\s+/g, " ")}`);
    }
  });
  return { R1, R5, counts };
}

export function ratchetSnapshot(files: readonly string[], read: (file: string) => string, holdCodes: ReadonlySet<string>): RatchetSnapshot {
  const snapshot: RatchetSnapshot = { R1: {}, R5: {}, counts: { R2: {}, R3: {}, R4: {}, R6: {}, R7: {}, R8: {} } };
  for (const file of files) {
    const sites = ratchetSites(file, read(file), holdCodes);
    if (sites.R1.length) snapshot.R1[file] = sites.R1;
    if (sites.R5.length) snapshot.R5[file] = sites.R5;
    for (const rule of COUNT_RULES) if (sites.counts[rule]) snapshot.counts[rule][file] = sites.counts[rule];
  }
  return snapshot;
}

/** The pinned R1 lines of a classified baseline, and an error for every line filed under no R1 category. */
export function classifiedR1Lines(r1: RatchetBaseline["R1"]): { lines: Record<string, string[]>; errors: string[] } {
  const lines: Record<string, string[]> = {};
  const errors: string[] = [];
  for (const [file, byCategory] of Object.entries(r1)) {
    for (const [category, entries] of Object.entries(byCategory)) {
      if (!Object.hasOwn(R1_CATEGORIES, category)) {
        for (const line of entries) errors.push(`R1 markers: ${file} files "${line}" under "${category}", which is not an R1 category; move the reader into src/ledger-markers`);
      }
      (lines[file] ??= []).push(...entries);
    }
  }
  return { lines, errors };
}

/** Differences from the baseline; empty when every count and pinned line is unchanged. */
export function ratchetViolations(actual: RatchetSnapshot, baseline: RatchetBaseline): string[] {
  const r1 = classifiedR1Lines(baseline.R1 ?? {});
  const errors: string[] = [...r1.errors];
  const pinned: Pick<RatchetSnapshot, PinnedRule> = { R1: r1.lines, R5: baseline.R5 };
  for (const { rule, label, what } of PINNED_RULES) {
    const base = pinned[rule] ?? {};
    for (const file of new Set([...Object.keys(actual[rule]), ...Object.keys(base)])) {
      const remaining = [...(base[file] ?? [])];
      for (const line of actual[rule][file] ?? []) {
        const index = remaining.indexOf(line);
        if (index >= 0) remaining.splice(index, 1);
        else errors.push(`${label}: ${what} in ${file}: ${line}`);
      }
      for (const line of remaining) errors.push(`${label}: ${file} no longer has "${line}"; remove it from the baseline`);
    }
  }
  for (const rule of COUNT_RULES) {
    const now = actual.counts[rule];
    const base = baseline.counts[rule] ?? {};
    for (const file of new Set([...Object.keys(now), ...Object.keys(base)])) {
      const count = now[file] ?? 0;
      const allowed = base[file] ?? 0;
      if (count > allowed) errors.push(`${rule}: ${file} has ${count} sites, baseline ${allowed}`);
      else if (count < allowed) errors.push(`${rule}: ${file} fell to ${count} (baseline ${allowed}); lower the baseline`);
    }
  }
  return errors;
}

/** Codes of every C1 hold registry (R3 counts only codes outside them). */
export async function registeredHoldCodes(): Promise<Set<string>> {
  const camt = await import("../src/camt/hold-registry.js");
  const inter = await import("../src/banking/reconciliation/hold-registry.js");
  const wise = await import("../src/wise/hold-registry.js");
  return new Set([
    camt.CAMT_SKIP_SPECS, camt.CAMT_JOURNAL_REVIEW_SPECS, camt.CAMT_REVIEW_FLAG_SPECS, camt.CAMT_ACK_REFUSAL_SPECS,
    inter.INTER_ACCOUNT_REVIEW_SPECS, inter.EXACT_MATCH_REVIEW_SPECS, inter.EXACT_MATCH_SKIP_SPECS, inter.EXACT_MATCH_RESULT_SPECS, wise.WISE_HOLD_SPECS,
  ].flatMap(registry => Object.keys(registry)));
}

export function readSource(file: string): string {
  return readFileSync(join("src", file), "utf8");
}
