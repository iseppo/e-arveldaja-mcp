import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SnapshotHttpClient, type Snapshot } from "../scripts/replay/snapshot-client.js";
import { prepareEnvironment, removeWorkDir, startSession, type ReplaySession } from "../scripts/replay/session.js";
import { runEntry } from "../scripts/replay/run.js";
import { acceptancePins, acceptanceProblems, type AcceptancePins } from "../scripts/replay/corpus.js";
import { buildInterAccountPayload } from "./banking/reconciliation/presenter.js";
import type { InterAccountMatchResult } from "./banking/reconciliation/types.js";

// Synthetic only: no real company data.
const CONFIG = { apiKeyId: "replay-key", apiPublicValue: "replay-public", apiPassword: "replay-secret", baseUrl: "https://rmp-api.rik.ee/v1" };
const json = (body: unknown) => ({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
const SNAPSHOT: Snapshot = {
  version: 1,
  captured_at: "2026-12-15T10:00:00.000Z",
  responses: {
    "GET https://rmp-api.rik.ee/v1/invoice_info": json({ invoice_company_name: "Synthetic OÜ", address: "Synthetic street 1" }),
    "GET https://rmp-api.rik.ee/v1/vat_info": json({ tax_refnumber: "12345678", vat_number: null }),
  },
};

describe("replay session end to end", () => {
  const savedEnv = { ...process.env };
  const savedCwd = process.cwd();
  const savedFetch = globalThis.fetch;
  let workDir: string | null = null;
  let inputsDir: string | null = null;
  let session: ReplaySession | null = null;

  afterEach(async () => {
    await session?.close();
    session = null;
    globalThis.fetch = savedFetch;
    process.chdir(savedCwd);
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    if (workDir) removeWorkDir(workDir);
    if (inputsDir) rmSync(inputsDir, { recursive: true, force: true });
    workDir = inputsDir = null;
  });

  it("refuses the write of an execute-capable tool and never reaches the real fetch", async () => {
    const realFetch = vi.fn<typeof fetch>(async () => { throw new Error("real network reached"); });
    globalThis.fetch = realFetch;
    inputsDir = mkdtempSync(join(tmpdir(), "replay-e2e-inputs-"));
    workDir = prepareEnvironment([inputsDir]);
    expect(process.env.EARVELDAJA_LITEPARSE_OCR_ENABLED).toBe("false");
    const client = new SnapshotHttpClient(SNAPSHOT);
    globalThis.fetch = client.fetch;

    session = await startSession(CONFIG);
    const result = await session.call("update_invoice_info", { address: "Changed street 2" });

    expect(result.isError).toBe(true);
    expect(client.refused).toEqual(["PATCH https://rmp-api.rik.ee/v1/invoice_info"]);
    expect(realFetch).not.toHaveBeenCalled();
  });

  it("--write creates replay-out before the first case output (no ENOENT)", async () => {
    const corpus = mkdtempSync(join(tmpdir(), "replay-e2e-corpus-"));
    inputsDir = corpus;
    const entry = join(corpus, "acme", "2026-12-15");
    mkdirSync(entry, { recursive: true });
    const write = (name: string, value: unknown) => writeFileSync(join(entry, name), JSON.stringify(value));
    write("cases.json", { company: "acme", cases: [{ id: "exact-dry", tool: "reconcile_bank_transactions", args: { mode: "dry_run_auto_confirm" } }] });
    write("snapshot.json", SNAPSHOT);
    write("meta.json", {
      captured_at: SNAPSHOT.captured_at, finished_at: SNAPSHOT.captured_at, request_count: 0, snapshot_entries: 2,
      refused_before_sending: [], changed_during_capture: [], case_clocks: {},
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      // The synthetic entry has no capture, so the run fails; it must still get as far as writing.
      await expect(runEntry(entry, { rows: false, write: true, descriptions: false, acceptance: false })).resolves.toBe(1);
    } finally {
      log.mockRestore();
    }
    expect(existsSync(join(entry, "replay-out", "exact-dry.json"))).toBe(true);
    expect(existsSync(join(entry, "replay-out", "descriptions.json"))).toBe(true);
  });

  it("fails the run on another route's answer as the recording, the capture or the replay, and on a declared but missing recorded file (Astra round 3, M4)", async () => {
    const corpus = mkdtempSync(join(tmpdir(), "replay-e2e-route-"));
    inputsDir = corpus;
    const entry = join(corpus, "acme", "2026-12-15");
    mkdirSync(join(entry, "captured"), { recursive: true });
    const write = (name: string, value: unknown) => writeFileSync(join(entry, name), JSON.stringify(value));
    const snapshot: Snapshot = {
      ...SNAPSHOT,
      responses: {
        ...SNAPSHOT.responses,
        "GET https://ariregister.rik.ee/est/api/autocomplete?q=Synthetic%20O%C3%9C": json([]),
        "GET https://rmp-api.rik.ee/v1/transactions?page=1": json({ current_page: 1, total_pages: 1, items: [] }),
      },
    };
    write("snapshot.json", snapshot);
    write("meta.json", {
      captured_at: SNAPSHOT.captured_at, finished_at: SNAPSHOT.captured_at, request_count: 0, snapshot_entries: 4,
      refused_before_sending: [], changed_during_capture: [], case_clocks: {},
    });
    // The real answer of the empty dry_run_auto_confirm case, as a capture would save it.
    const ownWorkDir = prepareEnvironment([corpus]);
    const client = new SnapshotHttpClient(snapshot);
    globalThis.fetch = client.fetch;
    const own = await startSession(CONFIG);
    const answer = await own.call("reconcile_bank_transactions", { mode: "dry_run_auto_confirm" });
    await own.close();
    removeWorkDir(ownWorkDir);
    expect(client.misses).toEqual([]);
    expect(answer.isError).toBe(false);
    write("captured/exact-dry.json", { isError: false, payload: answer.payload });
    const recordedFile = join(corpus, "recorded-exact.json");
    // An inter_account_dry_run wrapper: one 500 EUR pair, transactions 1 and 2, the incoming leg a planned deletion.
    const match = {
      totalUnconfirmed: 2, invoiceInfo: { invoice_company_name: "Synthetic OÜ" },
      dimensionToIban: new Map([[7, "EE001"], [8, "EE002"]]), dimensionToTitle: new Map([[7, "LHV"], [8, "Wise"]]), dimensionToAccountsId: new Map([[7, 1020], [8, 1020]]),
      matchedPairs: [{
        outgoing_transaction_id: 1, incoming_transaction_id: 2, amount: 500, date_out: "2026-12-01", date_in: "2026-12-01", from_account: "LHV", to_account: "Wise",
        from_dimension_id: 7, to_dimension_id: 8, confidence: 100, match_reasons: [], status: "would_confirm", incoming_action: "would_delete_duplicate",
      }],
      matchedOneSided: [], ambiguousPairs: [], skippedAlreadyHandled: [], ambiguousRefless: [], crossCurrencyPairs: [], errors: [],
      confirmActions: [], companyClientsId: null, normalizedArgs: {}, fingerprint: "fp",
    } as unknown as InterAccountMatchResult;
    const interAccountWrapper = {
      recommended_entry_point: "reconcile_bank_transactions", mode: "inter_account_dry_run", delegated_tool: "reconcile_inter_account_transfers",
      delegated_args: { execute: false }, result: buildInterAccountPayload({ mode: "DRY_RUN", match, planHandle: "P" }),
    };
    const exactCase = (recorded: unknown) => write("cases.json", {
      company: "acme", cases: [{ id: "exact-dry", tool: "reconcile_bank_transactions", args: { mode: "dry_run_auto_confirm" }, recorded }],
    });
    const payloadPin: AcceptancePins = { required_companies: ["acme"], cases: { acme: { "exact-dry": { evidence: "payload" } } } };
    const countsPin: AcceptancePins = { required_companies: ["acme"], cases: { acme: { "exact-dry": { evidence: "counts", reason: "synthetic: an inbox summary" } } } };
    const run = (pins: AcceptancePins = payloadPin) => runEntry(entry, { rows: false, write: false, descriptions: false, acceptance: true }, { startSession, pins });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      // The case's own recording passes.
      writeFileSync(recordedFile, JSON.stringify({ isError: false, result: answer.payload }));
      exactCase({ file: recordedFile, source: "synthetic" });
      await expect(run()).resolves.toBe(0);
      // The other route's recording as the recorded file fails.
      writeFileSync(recordedFile, JSON.stringify({ isError: false, result: interAccountWrapper }));
      await expect(run()).resolves.toBe(1);
      expect(log.mock.calls.flat().join("\n")).toMatch(/exact-dry: recorded evidence shape: .*delegated_tool: Invalid input: expected "auto_confirm_exact_matches"/);
      // ... and as the capture.
      writeFileSync(recordedFile, JSON.stringify({ isError: false, result: answer.payload }));
      write("captured/exact-dry.json", { isError: false, payload: interAccountWrapper });
      log.mockClear();
      await expect(run()).resolves.toBe(1);
      expect(log.mock.calls.flat().join("\n")).toMatch(/exact-dry: capture shape: .*delegated_tool: Invalid input: expected "auto_confirm_exact_matches"/);
      write("captured/exact-dry.json", { isError: false, payload: answer.payload });
      // ... and as the replay's own answer (a session that answers with the other route).
      const wrongSession = async (): Promise<ReplaySession> => ({ call: async () => ({ isError: false, payload: interAccountWrapper }), close: async () => undefined });
      log.mockClear();
      await expect(runEntry(entry, { rows: false, write: false, descriptions: false, acceptance: true }, { startSession: wrongSession, pins: payloadPin })).resolves.toBe(1);
      expect(log.mock.calls.flat().join("\n")).toMatch(/exact-dry: replay payload shape: .*delegated_tool: Invalid input: expected "auto_confirm_exact_matches"/);
      // Matching counts and a declared file that is missing.
      exactCase({ counts: { create: 0, skip: 0, hold: 0 }, file: join(corpus, "absent.json"), source: "synthetic" });
      log.mockClear();
      await expect(run()).resolves.toBe(1);
      const output = log.mock.calls.flat().join("\n");
      expect(output).toMatch(/exact-dry: recorded evidence declares both file and counts/);
      expect(output).toMatch(/exact-dry: recorded evidence missing/);
      // Counts only, matching: passes where counts are pinned ...
      exactCase({ counts: { create: 0, skip: 0, hold: 0 }, source: "synthetic" });
      await expect(run(countsPin)).resolves.toBe(0);
      // ... and fails where a payload is pinned (evidence below the pinned level).
      log.mockClear();
      await expect(run(payloadPin)).resolves.toBe(1);
      expect(log.mock.calls.flat().join("\n")).toMatch(/acceptance: exact-dry: evidence counts, pinned payload/);
      // A pinned case missing from cases.json, and an unpinned case, fail.
      exactCase({ file: recordedFile, source: "synthetic" });
      await expect(run()).resolves.toBe(0);
      log.mockClear();
      await expect(run({ required_companies: ["acme"], cases: { acme: { "exact-dry": { evidence: "payload" }, "inter-dry": { evidence: "payload" } } } })).resolves.toBe(1);
      expect(log.mock.calls.flat().join("\n")).toMatch(/acceptance: inter-dry: pinned case missing from cases.json/);
      log.mockClear();
      await expect(run({ required_companies: ["acme"], cases: { acme: { "other-case": { evidence: "payload" } } } })).resolves.toBe(1);
      expect(log.mock.calls.flat().join("\n")).toMatch(/acceptance: exact-dry: case not pinned/);
    } finally {
      log.mockRestore();
    }
  });
});

describe("acceptance pins (scripts/replay/acceptance.json)", () => {
  it("pins both companies with every case at payload or counts-with-reason", () => {
    const pins = acceptancePins();
    expect(pins.required_companies).toEqual(["ai", "oy"]);
    for (const company of pins.required_companies) {
      const cases = Object.entries(pins.cases[company]!);
      expect(cases.length).toBeGreaterThan(0);
      for (const [, pin] of cases) if (pin.evidence === "counts") expect(pin.reason.length).toBeGreaterThan(20);
    }
  });

  it("removing a pinned case, an unpinned case, both sources or counts under a payload pin each fail", () => {
    const pins: AcceptancePins = { required_companies: ["acme"], cases: { acme: { a: { evidence: "payload" }, b: { evidence: "counts", reason: "synthetic inbox summary" } } } };
    const file = { file: "/x/a.json" };
    const counts = { counts: { create: 0, skip: 0, hold: 0 } };
    const at = (id: string, recorded: object) => ({ id, tool: "auto_confirm_exact_matches", args: {}, recorded });
    expect(acceptanceProblems("acme", [at("a", file), at("b", counts)], pins)).toEqual([]);
    expect(acceptanceProblems("acme", [at("a", file)], pins)).toEqual(["b: pinned case missing from cases.json"]);
    expect(acceptanceProblems("acme", [at("a", counts), at("b", counts)], pins)).toEqual(["a: evidence counts, pinned payload (a saved tool answer)"]);
    expect(acceptanceProblems("acme", [at("a", { ...file, ...counts }), at("b", counts)], pins)).toEqual(["a: evidence file+counts, pinned payload (a saved tool answer)"]);
    expect(acceptanceProblems("acme", [at("a", file), at("b", counts), at("c", file)], pins)).toEqual(["c: case not pinned in acceptance.json"]);
    expect(acceptanceProblems("other", [], pins)).toEqual(["company other has no pinned cases in acceptance.json"]);
  });
});
