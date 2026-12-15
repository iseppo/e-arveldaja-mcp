import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { HoldProfile, HoldSpec } from "./hold-spec.js";
import {
  CAMT_ACK_REFUSAL_SPECS,
  CAMT_JOURNAL_REVIEW_SPECS,
  CAMT_REVIEW_FLAG_SPECS,
  CAMT_SKIP_SPECS,
  type CamtSkipCode,
} from "./camt/hold-registry.js";
import { INTER_ACCOUNT_REVIEW_SPECS } from "./banking/reconciliation/hold-registry.js";
import { WISE_HOLD_SPECS } from "./wise/hold-registry.js";
import { CAMT_DAY_REVIEW_CODES } from "./camt/day-reconciliation.js";
import { CAMT_HELD_NEW_ROW_CODES, CAMT_HOLD_SKIP_CODES } from "./camt/projection.js";
import { ACKNOWLEDGEABLE_CAMT_REVIEW_CODES } from "./camt/review-acknowledgement.js";
import { camtHoldWarningText } from "./camt/presenter.js";
import { camtInboxRoute } from "./tools/accounting-inbox-autopilot-service.js";
import { TOOL_CATALOG } from "./tool-catalog.js";

// C1 contract over every hold registry (refactor plan §1.4, §3.3).

const REGISTRIES: Record<string, Record<string, HoldSpec>> = {
  camt_skip: CAMT_SKIP_SPECS,
  camt_journal_review: CAMT_JOURNAL_REVIEW_SPECS,
  camt_review_flag: CAMT_REVIEW_FLAG_SPECS,
  camt_ack_refusal: CAMT_ACK_REFUSAL_SPECS,
  inter_account: INTER_ACCOUNT_REVIEW_SPECS,
  wise: WISE_HOLD_SPECS,
};
const ALL_SPECS = Object.values(REGISTRIES).flatMap(registry => Object.values(registry));
const PROFILES: readonly HoldProfile[] = ["guided", "guided-sales", "standard", "full"];

interface SurfaceTool { name: string; inputSchema?: { properties?: Record<string, unknown> } }
const SURFACE = new Map(PROFILES.map(profile => {
  const snapshot = JSON.parse(readFileSync(new URL(`../testdata/tool-surface/${profile}.json`, import.meta.url), "utf8")) as { tools: SurfaceTool[] };
  return [profile, new Map(snapshot.tools.map(tool => [tool.name, Object.keys(tool.inputSchema?.properties ?? {})]))] as const;
}));
const CATALOG = new Set(TOOL_CATALOG.map(entry => entry.name));
const CAMT_SKIP_CODES = Object.keys(CAMT_SKIP_SPECS) as CamtSkipCode[];

const visible = (profile: HoldProfile, tool: string) => SURFACE.get(profile)!.has(tool);
const exitTools = (spec: HoldSpec) => "tools" in spec.exit ? spec.exit.tools : [];
const exitArgument = (spec: HoldSpec) => spec.exit.kind === "owner_acknowledgement" ? spec.exit.argument : undefined;
/** Profiles where a listed exit tool is registered (and declares the argument). */
function exitProfiles(spec: HoldSpec): HoldProfile[] {
  const argument = exitArgument(spec);
  return PROFILES.filter(profile => exitTools(spec).some(tool =>
    visible(profile, tool) && (argument === undefined || SURFACE.get(profile)!.get(tool)!.includes(argument))));
}
const emittingProfiles = (spec: HoldSpec) => PROFILES.filter(profile => spec.emitted_by.some(tool => visible(profile, tool)));
const sorted = (values: Iterable<string>) => [...values].sort();

describe("hold registries (C1)", () => {
  it("keys each spec by its own code, once across all registries", () => {
    for (const registry of Object.values(REGISTRIES)) {
      for (const [key, spec] of Object.entries(registry)) expect(spec.code).toBe(key);
    }
    expect(new Set(ALL_SPECS.map(spec => spec.code)).size).toBe(ALL_SPECS.length);
  });

  it("names only catalog tools, and records exactly the profiles that expose each exit", () => {
    for (const spec of ALL_SPECS) {
      for (const tool of [...spec.emitted_by, ...exitTools(spec)]) expect(CATALOG.has(tool), `${spec.code}: ${tool}`).toBe(true);
      if ("profiles" in spec.exit) expect(sorted(spec.exit.profiles), spec.code).toEqual(sorted(exitProfiles(spec)));
      if (spec.exit.kind === "none") {
        expect(spec.exit.reason.length, spec.code).toBeGreaterThan(0);
        expect(spec.exit.suggested_exit.length, spec.code).toBeGreaterThan(0);
      }
    }
  });

  it("covers every CAMT code list, and the presenter and inbox routes agree with them", () => {
    const listed = new Set([...CAMT_HOLD_SKIP_CODES, ...CAMT_DAY_REVIEW_CODES, ...CAMT_HELD_NEW_ROW_CODES]);
    for (const code of listed) expect(Object.hasOwn(CAMT_SKIP_SPECS, code), code).toBe(true);
    expect(sorted(CAMT_SKIP_CODES.filter(code => camtInboxRoute(code) === "day_review"))).toEqual(sorted(CAMT_DAY_REVIEW_CODES));
    expect(sorted(CAMT_SKIP_CODES.filter(code => camtInboxRoute(code) !== "not_held"))).toEqual(sorted(CAMT_HOLD_SKIP_CODES));
    expect(sorted(CAMT_SKIP_CODES.filter(code => camtHoldWarningText(code) !== undefined || code === "camt_client_code_ambiguous")))
      .toEqual(sorted(CAMT_HOLD_SKIP_CODES));
    for (const code of ACKNOWLEDGEABLE_CAMT_REVIEW_CODES) {
      expect(CAMT_JOURNAL_REVIEW_SPECS[code].exit).toMatchObject({ kind: "owner_acknowledgement", tools: ["continue_accounting_workflow"] });
    }
    expect(CAMT_JOURNAL_REVIEW_SPECS.camt_journal_transfer_leg_review.exit).toMatchObject({ argument: "acknowledged_transfer_legs" });
    expect(WISE_HOLD_SPECS.wise_transfer_journal_ambiguous.exit).toMatchObject({ argument: "acknowledged_journal_holds" });
  });

  it("lists the holds without an exit, or whose exit tool a profile that shows them lacks (owner deliverable)", () => {
    const exitless = ALL_SPECS.filter(spec => spec.exit.kind === "none")
      .map(spec => `${spec.domain} ${spec.code}: ${spec.exit.kind === "none" ? spec.exit.reason : ""}`);
    const missing = ALL_SPECS.flatMap(spec => {
      if (!("profiles" in spec.exit)) return [];
      const absent = emittingProfiles(spec).filter(profile => !exitProfiles(spec).includes(profile));
      return absent.length ? [`${spec.domain} ${spec.code}: ${spec.exit.kind} via ${exitTools(spec).join("/")} missing on ${absent.join(", ")}`] : [];
    });
    console.log(`Hold codes with exit "none" (${exitless.length}):\n${exitless.join("\n")}\n\n` +
      `Hold codes whose exit tool is missing on a profile that shows them (${missing.length}):\n${missing.join("\n")}`);
    // An exit-less advisory is a contradiction: advisories need no exit (not_a_hold).
    expect(ALL_SPECS.filter(spec => spec.exit.kind === "none" && spec.effect === "advisory")).toEqual([]);
  });
});
