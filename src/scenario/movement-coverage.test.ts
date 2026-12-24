import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Evidence-checks plan S6: every bank scenario test states its expected
// per-movement outcome before the run (a MovementGolden, compared by
// ScenarioRun.checkMovements), so no scenario asserts only balances or counts.
// (A ScenarioRun whose finish() has neither a golden nor declarations fails
// with "no per-movement outcome stated".) An exempt file names why its
// assertion is not about booking outcomes.

const EXEMPT: Record<string, string> = {
  "untrusted-text-canary.test.ts":
    "asserts that every external text field stays inside an UNTRUSTED_OCR sandbox in every tool output; it makes no booking claim (its import paths are the ones the other scenario files state per movement)",
  "movement-coverage.test.ts": "the check itself, a static scan",
  "analyze-reconcile-agreement.test.ts":
    "states, per waiting row, the decision that the reconcile dry run and analyze_unconfirmed_transactions must share; both tools only read (it asserts no ledger mutation), so nothing is booked",
  "window-boundary-probes.test.ts":
    "S8 module-level boundary probes: each probe returns one function's decision (a code, ids, a boolean) with a window moved; its ScenarioRun only imports a statement to make a draft and never books",
  "window-boundary-registry.test.ts": "S8 static checks of the boundary registry and of module-level window copies; runs no tool",
  "threshold-inventory.test.ts": "S8 static scan of production thresholds against the boundary registry and inventory; runs no tool",
  "constant-boundary-probes.test.ts":
    "S8 constant boundaries (Lightyear ±60 s, EUR 0.10 tolerance): each probe returns one function's decision from a statement or a balance check; it runs no import or reconcile tool and books nothing",
  "threshold-probes-money.test.ts":
    "EV3 constant boundaries (FX, ECB, one-cent, VAT, receipt-ledger EUR tolerances): each probe returns one function's or projection's decision at adjacent cents; it books nothing",
  "threshold-probes-matching.test.ts":
    "EV3 constant boundaries (history counts, identity prefix, reference digits, token joins): each probe returns one matching decision; it books nothing",
  "threshold-probes-receipt-amounts.test.ts":
    "EV3 constant boundaries (EUR 0.02 receipt trio, EUR 50,000 fallback cap): each probe returns one extraction or adjudication decision from text; it books nothing",
  "threshold-probes-confidence.test.ts":
    "EV3 constant boundaries (receipt match confidences 70/90): each probe returns whether one receipt is linked, against a vi.fn API with a mocked scorer; the one movement is the probe input, not a statement run",
  "threshold-probes-reconciliation.test.ts":
    "EV3 constant boundaries (suggest/exact/split/one-sided confidences): each probe returns one projection's or one planned row's confirm decision, against a vi.fn API with a mocked scorer; no statement is imported",
  "threshold-probes-references.test.ts":
    "EV3 I2/I3 constant boundaries (bank reference cap, EMTA freshness): each probe returns one function's decision (an instruction id, a cross-source outcome, a VAT status); the executor-level €500 tie is stated per movement in tools/bank-reconciliation.test.ts",
};

// Files whose scenario runs (the `.finish(` / `.checkMovements(` calls) live in a shared module of __fixtures__
// rather than in the file itself; the file still states its golden and flushes it.
const RUNS_IN: Record<string, string> = {
  "bank-transfer-pair-lhv-a-to-wise.test.ts": "bank-transfer-scenarios.ts",
  "bank-transfer-pair-wise-to-lhv-a.test.ts": "bank-transfer-scenarios.ts",
  "bank-transfer-pair-lhv-a-to-lhv-b.test.ts": "bank-transfer-scenarios.ts",
  "bank-transfer-pair-lhv-b-to-lhv-a.test.ts": "bank-transfer-scenarios.ts",
  "window-gap-sweep.test.ts": "window-gap-sweep-probes.ts",
  "window-gap-sweep-pair-wise.test.ts": "window-gap-sweep-probes.ts",
  "window-gap-sweep-pair-lhv.test.ts": "window-gap-sweep-probes.ts",
  "window-gap-sweep-journal.test.ts": "window-gap-sweep-probes.ts",
  "window-gap-sweep-other.test.ts": "window-gap-sweep-probes.ts",
};

const dir = new URL("./", import.meta.url);
const files = readdirSync(dir).filter(name => name.endsWith(".test.ts"));

describe("every scenario file states per-movement outcomes", () => {
  it.each(files.filter(name => !Object.hasOwn(EXEMPT, name)))("%s compares a stated per-movement outcome", name => {
    const source = readFileSync(new URL(name, dir), "utf8");
    expect(source, `${name} has no MovementGolden`).toMatch(/new MovementGolden\(new URL\("\.\/[\w.-]+\.movements\.json", import\.meta\.url\)\)/);
    expect(source, `${name} never flushes its golden`).toMatch(/afterAll\(\(\) => golden\.flush\(\)\)/);
    const runs = Object.hasOwn(RUNS_IN, name) ? readFileSync(new URL(`../__fixtures__/${RUNS_IN[name]}`, dir), "utf8") : source;
    expect(runs, `${name} never compares the outcome`).toMatch(/\.finish\(|\.checkMovements\(/);
  });

  it("every file whose runs live in a fixture module names an existing file and module", () => {
    for (const name of Object.keys(RUNS_IN)) expect(files, name).toContain(name);
    for (const module of new Set(Object.values(RUNS_IN))) expect(() => readFileSync(new URL(`../__fixtures__/${module}`, dir)), module).not.toThrow();
  });

  it("every exemption names an existing file and a reason", () => {
    for (const [name, reason] of Object.entries(EXEMPT)) {
      expect(files, name).toContain(name);
      expect(reason.length, name).toBeGreaterThan(10);
    }
  });
});
