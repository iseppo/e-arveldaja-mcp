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
  "window-boundary-probes.test.ts":
    "S8 module-level boundary probes: each probe returns one function's decision (a code, ids, a boolean) with a window moved; its ScenarioRun only imports a statement to make a draft and never books",
  "window-boundary-registry.test.ts": "S8 static checks of the boundary registry and of module-level window copies; runs no tool",
  "threshold-inventory.test.ts": "S8 static scan of production thresholds against the boundary registry and inventory; runs no tool",
  "constant-boundary-probes.test.ts":
    "S8 constant boundaries (Lightyear ±60 s, EUR 0.10 tolerance): each probe returns one function's decision from a statement or a balance check; it runs no import or reconcile tool and books nothing",
};

const dir = new URL("./", import.meta.url);
const files = readdirSync(dir).filter(name => name.endsWith(".test.ts"));

describe("every scenario file states per-movement outcomes", () => {
  it.each(files.filter(name => !Object.hasOwn(EXEMPT, name)))("%s compares a stated per-movement outcome", name => {
    const source = readFileSync(new URL(name, dir), "utf8");
    expect(source, `${name} has no MovementGolden`).toMatch(/new MovementGolden\(new URL\("\.\/[\w.-]+\.movements\.json", import\.meta\.url\)\)/);
    expect(source, `${name} never flushes its golden`).toMatch(/afterAll\(\(\) => golden\.flush\(\)\)/);
    expect(source, `${name} never compares the outcome`).toMatch(/\.finish\(|\.checkMovements\(/);
  });

  it("every exemption names an existing file and a reason", () => {
    for (const [name, reason] of Object.entries(EXEMPT)) {
      expect(files, name).toContain(name);
      expect(reason.length, name).toBeGreaterThan(10);
    }
  });
});
