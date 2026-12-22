import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ACCEPTED_EXITLESS_HOLDS, type HoldProfile, type HoldSpec } from "./hold-spec.js";
import {
  CAMT_ACK_REFUSAL_SPECS,
  CAMT_JOURNAL_REVIEW_SPECS,
  CAMT_REVIEW_FLAG_SPECS,
  CAMT_SKIP_SPECS,
  type CamtSkipCode,
} from "./camt/hold-registry.js";
import { EXACT_MATCH_RESULT_SPECS, EXACT_MATCH_REVIEW_SPECS, EXACT_MATCH_SKIP_SPECS, INTER_ACCOUNT_REVIEW_SPECS } from "./banking/reconciliation/hold-registry.js";
import { INVOICE_CLIENT_MISSING_NEXT_ACTION, THIRD_PARTY_PAYER_NEXT_ACTION } from "./banking/reconciliation/duplicate-policy.js";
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
  exact_match_review: EXACT_MATCH_REVIEW_SPECS,
  exact_match_skip: EXACT_MATCH_SKIP_SPECS,
  exact_match_result: EXACT_MATCH_RESULT_SPECS,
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

/**
 * An existing test showing the exit's argument clearing the code: the file must
 * name the code, the argument (or the action it drives) and the cleared outcome.
 */
const ACK_EVIDENCE: Record<string, { file: string; mentions: readonly string[] }> = {
  camt_journal_transfer_leg_review: {
    file: "scenario/transfer-leg-acknowledgement.test.ts",
    mentions: ["acknowledged_transfer_legs", "camt_transfer_leg_acknowledged"],
  },
  camt_journal_posting_review: {
    file: "camt/review-acknowledgement.test.ts",
    mentions: ["prepare_action", "execute_review_action", "camt_review_acknowledged"],
  },
  camt_journal_identity_stale: {
    file: "camt/review-acknowledgement.test.ts",
    mentions: ["camt_journal_identity_stale: acknowledging the stale identity journal clears the review", "buildCamtReviewAcknowledgementExecuteResponse", "camt_review_acknowledged"],
  },
  wise_transfer_journal_ambiguous: {
    file: "wise/projection.test.ts",
    mentions: ["acknowledged_journal_holds", "acknowledgedHolds"],
  },
  mirror_proposal: {
    file: "tools/bank-reconciliation.test.ts",
    mentions: ["delete_proposed_mirrors", "mirror_deleted"],
  },
};
const readSrc = (path: string) => readFileSync(new URL(`./${path}`, import.meta.url), "utf8");

/** CAMT / LHV codes a projection row can carry, read from the source (presenter warnings and execute refusals excluded). */
function emittedCamtCodes(): Set<string> {
  const files = ["camt", "lhv"].flatMap(dir => readdirSync(new URL(`./${dir}/`, import.meta.url))
    .filter(name => name.endsWith(".ts") && !name.endsWith(".test.ts") && name !== "presenter.ts")
    .map(name => readSrc(`${dir}/${name}`)));
  const constants = new Map<string, string>();
  for (const text of files) {
    for (const match of text.matchAll(/\bconst ([A-Z][A-Z0-9_]*) = "([a-z_]+)"/g)) constants.set(match[1]!, match[2]!);
  }
  const value = "(?:\"([a-z_]+)\"|([A-Z][A-Z0-9_]*)\\b)";
  const patterns = [
    new RegExp(`\\bskip_code:\\s*${value}`, "g"),
    new RegExp(`\\breview_code:\\s*${value}`, "g"),
    new RegExp(`\\bhold:\\s*\\{\\s*code:\\s*${value}`, "g"),
    new RegExp(`kind:\\s*"review",\\s*code:\\s*${value}`, "g"),
    new RegExp(`\\breview\\(${value}`, "g"),
    new RegExp(`\\brefused\\s*[:=]\\s*${value}`, "g"),
  ];
  const codes = new Set<string>();
  for (const text of files) {
    for (const pattern of patterns) {
      for (const match of text.matchAll(pattern)) {
        const code = match[1] ?? constants.get(match[2]!);
        if (code === undefined) throw new Error(`Unresolved code constant ${match[2]} in ${match[0]}`);
        codes.add(code);
      }
    }
  }
  return codes;
}

/**
 * Review codes the exact-match pass can give a row, read from its source: `<code>: …` skip-reason prefixes
 * (the policy modules and the executor's own skips), review reasons duplicate-policy.ts returns, and the
 * result-row statuses the presenter emits other than a confirmation.
 */
function emittedExactMatchCodes(): { skips: Set<string>; reviews: Set<string>; resultStatuses: Set<string> } {
  const files = ["banking/reconciliation/duplicate-policy.ts", "banking/reconciliation/document-reference.ts", "banking/reconciliation/executor.ts"].map(readSrc);
  const constants = new Map<string, string>();
  // The conflict code is declared beside the refusal that shares it.
  for (const text of [...files, readSrc("banking/transaction-material-snapshot.ts")]) {
    for (const match of text.matchAll(/\bconst ([A-Z][A-Z0-9_]*) = "([a-z_]+)"/g)) constants.set(match[1]!, match[2]!);
  }
  const skips = new Set<string>();
  const reviews = new Set<string>();
  for (const text of files) {
    for (const match of text.matchAll(/`(?:([a-z]+(?:_[a-z]+)+)|\$\{([A-Z][A-Z0-9_]*)\}): /g)) {
      const code = match[1] ?? constants.get(match[2]!);
      if (code === undefined) throw new Error(`Unresolved code constant ${match[2]} in ${match[0]}`);
      skips.add(code);
    }
  }
  // thirdPartyPayerReviewReason's returns (document-reference.ts returns payment states, not review codes).
  for (const match of files[0]!.matchAll(/\breturn "([a-z]+(?:_[a-z]+)+)";/g)) reviews.add(match[1]!);
  // Every `status: "…"` literal or union in the presenter, less the confirmation statuses and the
  // operation summary's own status (createOperationSummary), is a row the pass holds instead of confirming.
  const notHeld = new Set(["would_confirm", "confirmed", "not_confirmed", "needs_review"]);
  const resultStatuses = new Set<string>();
  for (const match of readSrc("banking/reconciliation/presenter.ts").matchAll(/\bstatus\??:\s*("[a-z_]+"(?:\s*\|\s*"[a-z_]+")*)/g)) {
    for (const literal of match[1]!.matchAll(/"([a-z_]+)"/g)) if (!notHeld.has(literal[1]!)) resultStatuses.add(literal[1]!);
  }
  return { skips, reviews, resultStatuses };
}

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

  it("registers every code the CAMT and LHV sources emit on a row, so none routes to not_held unseen", () => {
    const emitted = emittedCamtCodes();
    const registered = new Set(ALL_SPECS.filter(spec => spec.domain === "camt").map(spec => spec.code));
    expect(emitted.size).toBeGreaterThanOrEqual(25);
    expect([...emitted].filter(code => !registered.has(code))).toEqual([]);
  });

  it("registers every exact-match review, skip and blocked result status the reconciliation source emits", () => {
    const { skips, reviews, resultStatuses } = emittedExactMatchCodes();
    expect(sorted(reviews)).toEqual(sorted(Object.keys(EXACT_MATCH_REVIEW_SPECS)));
    expect(skips.size).toBeGreaterThanOrEqual(8);
    expect(skips.has("transaction_not_pending")).toBe(true);
    expect([...skips].filter(code => !Object.hasOwn(EXACT_MATCH_SKIP_SPECS, code))).toEqual([]);
    expect(sorted(Object.keys(EXACT_MATCH_SKIP_SPECS).filter(code => !skips.has(code)))).toEqual([]);
    expect(sorted(resultStatuses)).toEqual(sorted(Object.keys(EXACT_MATCH_RESULT_SPECS)));
  });

  it("gives the blocked duplicate an explicit journal-verification exit and keeps the nonpending skip informational", () => {
    const blocked = EXACT_MATCH_RESULT_SPECS.blocked_duplicate_suspect;
    expect(blocked.effect).toBe("review");
    expect(blocked.exit).toMatchObject({ kind: "ledger_correction", tools: ["confirm_transaction"] });
    expect(blocked.exit.kind === "ledger_correction" && blocked.exit.what).toMatch(/conflicting_journal_ids.*without block_on_duplicate/s);
    // confirm_transaction is where the opt-in block_on_duplicate lives: the exit leaves it off.
    expect(SURFACE.get("standard")!.get("confirm_transaction")).toContain("block_on_duplicate");
    expect(EXACT_MATCH_SKIP_SPECS.transaction_not_pending).toMatchObject({ effect: "advisory", exit: { kind: "not_a_hold" } });
  });

  it("routes the exact-match reviews to their exits: the shown next action names every exit tool and argument", () => {
    const shown: Record<keyof typeof EXACT_MATCH_REVIEW_SPECS, string> = {
      third_party_payer: THIRD_PARTY_PAYER_NEXT_ACTION,
      invoice_client_missing: INVOICE_CLIENT_MISSING_NEXT_ACTION,
    };
    for (const [code, text] of Object.entries(shown) as Array<[keyof typeof shown, string]>) {
      const spec: HoldSpec = EXACT_MATCH_REVIEW_SPECS[code];
      for (const tool of exitTools(spec)) expect(text, `${code}: ${tool}`).toContain(tool);
      const argument = exitArgument(spec);
      if (argument !== undefined) expect(text, `${code}: ${argument}`).toContain(argument);
    }
    expect(EXACT_MATCH_REVIEW_SPECS.third_party_payer.exit).toEqual({
      kind: "owner_acknowledgement", tools: ["confirm_transaction"], argument: "reassign_client_to_invoice", profiles: ["standard", "full"],
    });
  });

  it("backs owner_acknowledgement exits with a test that shows the argument clearing the code", () => {
    const ackSpecs = ALL_SPECS.filter(spec => spec.exit.kind === "owner_acknowledgement");
    for (const code of Object.keys(ACK_EVIDENCE)) expect(ackSpecs.some(spec => spec.code === code), code).toBe(true);
    for (const [code, evidence] of Object.entries(ACK_EVIDENCE)) {
      const text = readSrc(evidence.file);
      for (const mention of [code, ...evidence.mentions]) expect(text.includes(mention), `${evidence.file}: ${mention}`).toBe(true);
    }
    const unproven = ackSpecs.filter(spec => !Object.hasOwn(ACK_EVIDENCE, spec.code))
      .map(spec => `${spec.domain} ${spec.code}: ${exitTools(spec).join("/")} ${exitArgument(spec)}`);
    console.log(`owner_acknowledgement exits without a test showing the argument clears the code (${unproven.length}):\n${unproven.join("\n")}`);
  });

  it("lists the holds without an exit, or whose exit tool a profile that shows them lacks (owner deliverable)", () => {
    const exitless = ALL_SPECS.filter(spec => spec.exit.kind === "none")
      .map(spec => `${spec.domain} ${spec.code}: ${spec.exit.kind === "none" ? spec.exit.reason : ""}`);
    const missing = ALL_SPECS.flatMap(spec => {
      if (!("profiles" in spec.exit)) return [];
      const absent = emittingProfiles(spec).filter(profile => !exitProfiles(spec).includes(profile));
      return absent.length ? [`${spec.domain} ${spec.code}: ${spec.exit.kind} via ${exitTools(spec).join("/")} missing on ${absent.join(", ")}`] : [];
    });
    // The accepted exceptions are an explicit list that can only shrink.
    const MILESTONE_1_EXITLESS = [
      "cross_source_ambiguous", "cross_source_possible_duplicate", "camt_booking_date_mismatch", "camt_split_entry_day",
      "camt_settlement_time_unreadable", "camt_journal_conflict", "camt_partial_legacy_import",
      "transfer_leg_ack_nonunique_movement", "transfer_leg_ack_journal_already_claimed", "transfer_leg_ack_multiple_journals",
      "camt_ack_nonunique_movement", "camt_ack_multiple_candidates", "camt_ack_journal_already_claimed",
    ];
    const accepted = Object.keys(ACCEPTED_EXITLESS_HOLDS);
    expect(sorted(ALL_SPECS.filter(spec => spec.exit.kind === "none").map(spec => spec.code))).toEqual(sorted(accepted));
    expect(accepted.filter(code => !MILESTONE_1_EXITLESS.includes(code))).toEqual([]);
    for (const code of accepted) expect(ACCEPTED_EXITLESS_HOLDS[code]!.decision.length, code).toBeGreaterThan(0);
    console.log(`Hold codes with exit "none" (${exitless.length}):\n${exitless.join("\n")}\n\n` +
      `Hold codes whose exit tool is missing on a profile that shows them (${missing.length}):\n${missing.join("\n")}`);
    // An exit-less advisory is a contradiction: advisories need no exit (not_a_hold).
    expect(ALL_SPECS.filter(spec => spec.exit.kind === "none" && spec.effect === "advisory")).toEqual([]);
  });
});
