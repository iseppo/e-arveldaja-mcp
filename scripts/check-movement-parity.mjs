// Run every file that supplies a movement golden, including the shared matrix
// wrappers. Fail if a recording was missing, repeated or silently updated.
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const dir = "src/scenario";
const files = readdirSync(dir);
const read = file => readFileSync(join(dir, file), "utf8");
const manifest = files.filter(file => file.endsWith(".movements.json"))
  .flatMap(file => Object.keys(JSON.parse(read(file))).map(id => [file, id]));
const tests = files.filter(file => file.endsWith(".test.ts") && /new MovementGolden\(|survivingMutants\(/.test(read(file)));
ok(manifest.length && tests.length);

const root = mkdtempSync(join(tmpdir(), "movement-parity-"));
const log = join(root, "checks.ndjson");
try {
  const cli = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));
  execFileSync(process.execPath, [cli, "run", ...tests.map(test => join(dir, test))], {
    stdio: "inherit",
    env: { ...process.env, MOVEMENT_PARITY_LOG: log, SCENARIO_GOLDEN_UPDATE: "0" },
  });
  const checks = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
  // G1 repeats the check directly for the four digit references and two approval edits.
  const direct = manifest.filter(([file, id]) => file.startsWith("g1-") && id.includes("digit reference"))
    .map(([, id]) => ["direct G1", id]);
  strictEqual(direct.length, 6);
  deepStrictEqual(checks.map(check => JSON.stringify(check.source)).sort(),
    [...manifest, ...direct].map(pair => JSON.stringify(pair)).sort());
  const counts = {};
  let total = 0;
  for (const check of checks) {
    strictEqual(check.survivors, 0);
    let compared = 0;
    for (const [kind, count] of Object.entries(check.counts)) {
      counts[kind] = (counts[kind] ?? 0) + count;
      compared += count;
    }
    strictEqual(compared, check.mutants);
    total += compared;
  }
  deepStrictEqual(Object.keys(counts).sort(), [
    "body-field", "client-swap", "drop-hold", "drop-write", "extra-write", "fact-field",
    "fact-removed", "hold-to-skip", "id-substitute", "operation", "other-mirror", "source-swap",
  ]);
  console.log(JSON.stringify({ goldens: manifest.length, checks: checks.length, mutants: total, counts, survivors: 0 }));
} finally {
  rmSync(root, { recursive: true, force: true });
}
