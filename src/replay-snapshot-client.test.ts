import { describe, expect, it, vi } from "vitest";
import {
  GetOnlyRecordingFetch,
  installFixedClock,
  NonGetRefusedError,
  SnapshotHttpClient,
  SnapshotMissError,
  snapshotKey,
  UnauthorizedStopError,
  type FetchLike,
  type Snapshot,
} from "../scripts/replay/snapshot-client.js";
import { diffDecisions, normalizeDecisions } from "../scripts/replay/decisions.js";
import { ROUTES } from "../scripts/replay/routes.js";
import { snapshotDescriptions } from "../scripts/replay/corpus.js";

// The bank replay corpus (scripts/replay) runs real dry runs against recorded
// GET answers. Its transport must never send a write: SYNTHETIC data only.

const BASE = "https://rmp-api.rik.ee/v1";
const WRITE_METHODS = ["POST", "PUT", "PATCH", "DELETE"] as const;

function snapshot(): Snapshot {
  return {
    version: 1,
    captured_at: "2026-12-15T19:30:00.000Z",
    responses: {
      [snapshotKey(`${BASE}/transactions?page=1`)]: {
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ current_page: 1, total_pages: 1, items: [{ id: 7, description: "Synthetic row [source_direction=OUT]" }] }),
      },
      [snapshotKey(`${BASE}/transactions/8`)]: { status: 200, contentType: "application/json", body: JSON.stringify({ id: 8, description: "Second" }) },
    },
  };
}

describe("SnapshotHttpClient", () => {
  it.each(WRITE_METHODS)("refuses %s with a throw, also for a URL the snapshot holds", async method => {
    const client = new SnapshotHttpClient(snapshot());
    await expect(client.fetch(`${BASE}/transactions?page=1`, { method, body: "[]" })).rejects.toBeInstanceOf(NonGetRefusedError);
    await expect(client.fetch(new Request(`${BASE}/transactions/8/register`, { method, body: "[]" }))).rejects.toBeInstanceOf(NonGetRefusedError);
    expect(client.refused).toHaveLength(2);
    expect(client.served.size).toBe(0);
  });

  it("serves a recorded GET and throws on a GET the snapshot lacks", async () => {
    const client = new SnapshotHttpClient(snapshot());
    const response = await client.fetch(`${BASE}/transactions?page=1`, { method: "GET" });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ items: [{ id: 7 }] });
    await expect(client.fetch(`${BASE}/journals?page=1`)).rejects.toBeInstanceOf(SnapshotMissError);
    expect(client.misses).toEqual([`${BASE}/journals?page=1`]);
  });

  it("lists stored descriptions once per transaction id", () => {
    expect(snapshotDescriptions(snapshot())).toEqual([
      { id: 7, description: "Synthetic row [source_direction=OUT]" },
      { id: 8, description: "Second" },
    ]);
  });
});

describe("GetOnlyRecordingFetch", () => {
  it.each(WRITE_METHODS)("refuses %s before the real fetch is called", async method => {
    const real = vi.fn<FetchLike>();
    const recorder = new GetOnlyRecordingFetch(real);
    await expect(recorder.fetch(`${BASE}/transactions`, { method, body: "{}" })).rejects.toBeInstanceOf(NonGetRefusedError);
    expect(real).not.toHaveBeenCalled();
  });

  it("records GET answers and stops after a 401 without sending more", async () => {
    const real = vi.fn<FetchLike>()
      .mockResolvedValueOnce(new Response("{\"id\":1}", { status: 200, headers: { "content-type": "application/json" } }))
      .mockResolvedValueOnce(new Response("", { status: 401 }));
    const recorder = new GetOnlyRecordingFetch(real);
    await recorder.fetch(`${BASE}/vat_info`, { method: "GET" });
    expect(recorder.responses[snapshotKey(`${BASE}/vat_info`)]).toMatchObject({ status: 200, body: "{\"id\":1}" });
    await expect(recorder.fetch(`${BASE}/accounts`)).rejects.toBeInstanceOf(UnauthorizedStopError);
    await expect(recorder.fetch(`${BASE}/clients`)).rejects.toBeInstanceOf(UnauthorizedStopError);
    expect(real).toHaveBeenCalledTimes(2);
    expect(real.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
  });

  it("latches a 401 even when reading its body fails, and refuses the next GET", async () => {
    const unauthorized = new Response("", { status: 401 });
    Object.defineProperty(unauthorized, "text", { value: () => Promise.reject(new Error("body read failed")) });
    const real = vi.fn<FetchLike>().mockResolvedValueOnce(unauthorized);
    const recorder = new GetOnlyRecordingFetch(real);
    await expect(recorder.fetch(`${BASE}/accounts`)).rejects.toBeInstanceOf(UnauthorizedStopError);
    expect(recorder.stopped).toBe(true);
    await expect(recorder.fetch(`${BASE}/clients`)).rejects.toBeInstanceOf(UnauthorizedStopError);
    expect(real).toHaveBeenCalledTimes(1);
  });
});

describe("installFixedClock", () => {
  it("starts the clock at the capture time and restores the real Date", () => {
    const restore = installFixedClock("2026-12-15T19:30:00.000Z");
    try {
      expect(Date.now() - Date.parse("2026-12-15T19:30:00.000Z")).toBeLessThan(5_000);
      expect(new Date().toISOString().slice(0, 10)).toBe("2026-12-15");
      expect(new Date("2026-01-02T00:00:00Z").toISOString()).toBe("2026-01-02T00:00:00.000Z");
    } finally {
      restore();
    }
    expect(Math.abs(Date.now() - new Date().getTime())).toBeLessThan(1_000);
  });
});

describe("normalizeDecisions", () => {
  it("reads CAMT creates, skips and holds and diffs two runs row by row", () => {
    const payload = {
      delegated_tool: "import_camt053",
      result: {
        summary: { created_count: 1, skipped_count: 1, held_new_row_count: 1, journal_review_count: 0, possible_duplicate_count: 0 },
        execution: {
          results: [{ date: "2026-11-02", amount: 5, bank_reference: "SYN2" }],
          skipped: [{ date: "2026-11-01", amount: 20, bank_reference: "SYN1", reason: "Existing transaction matched by bank reference" }],
          needs_review: [{ code: "camt_held_row", skip_code: "cross_source_ambiguous", date: "2026-11-03", amount: 7, bank_reference: "SYN3" }],
        },
        plan_handle: "per-process",
      },
    };
    const before = normalizeDecisions(ROUTES["process_camt053/dry_run"], false, payload);
    expect(before).toMatchObject({
      counts: { create: 1, skip: 1, hold: 1 },
      creates: ["2026-11-02 5 SYN2 stored=\"\""],
      skips: ["2026-11-01 20 SYN1 :: duplicate dup=[] :: Existing transaction matched by bank reference"],
      holds: [{ row: "2026-11-03 7 SYN3", code: "camt_held_row:cross_source_ambiguous" }],
    });
    const after = normalizeDecisions(ROUTES["process_camt053/dry_run"], false, {
      ...payload,
      result: { ...payload.result, plan_handle: "another", execution: { ...payload.result.execution, needs_review: [] } },
    });
    expect(diffDecisions(before, before)).toEqual([]);
    expect(diffDecisions(before, after)).toContain("- hold 2026-11-03 7 SYN3 [camt_held_row:cross_source_ambiguous]");
  });
});
