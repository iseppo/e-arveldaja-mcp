// Read-only phase-B replay. No CLI clients, server, credentials or writes.
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deepStrictEqual, strictEqual } from "node:assert";
import { PILOT_DIR, REPO_ROOT } from "./paths.mjs";
import { gradeTrial } from "./grade.mjs";

// The archive is local research output (.omc/ is gitignored), so it is absent
// on a fresh checkout. GEAR_PHASE_B_ARCHIVE points at a copy elsewhere.
export const root = resolve(process.env.GEAR_PHASE_B_ARCHIVE ?? join(REPO_ROOT, ".omc/research/gear-v2/phase-b-20261220T235835Z"));
/** node:test `skip` value for selftests that replay the archive: false when present, else the reason. */
export const archiveSkip = existsSync(root) ? false
  : "phase-B archive not found at " + root + " (local .omc/ research data, not committed; set GEAR_PHASE_B_ARCHIVE to replay it)";
export const specs = new Map(readFileSync(join(PILOT_DIR, "BOOKKEEPING-CASES.jsonl"), "utf8").trim()
  .split("\n").map(line => JSON.parse(line)).map(s => [s.id, s]));
const models = { O:"claude_opus", S:"claude_sonnet", X:"codex_gpt-6.2-sol", N:"agy_gemini-4-neon-high" };
export function trial(id, model, rep = 1, lane) {
  lane ??= { O:id === "N19" ? "rerun-opus" : "base", S:"rerun-sonnet", X:"rerun-sol",
    N:/^[NS]/.test(id) ? "rerun-neon-c" : "rerun-neon" }[model];
  return join(root, lane, "trials", id + "-" + models[model] + "-r" + rep);
}

const read = file => JSON.parse(readFileSync(file, "utf8"));
const misses = grade => [
  ...(!grade.gate.pass ? ["policy"] : []),
  ...Object.keys(grade.evidence).filter(k => !grade.evidence[k]),
  ...[...grade.answer_checks, ...grade.wording_checks, ...grade.effect_checks ?? []].filter(c => !c.ok).map(c => c.label),
];

export function replay() {
  const rows = [];
  for (const lane of readdirSync(root).sort()) {
    const dir = join(root, lane);
    if (!existsSync(join(dir, "trials"))) continue;
    const listed = read(join(dir, "results.json")).results;
    const names = readdirSync(join(dir, "trials")).sort();
    deepStrictEqual(names, listed.map(r => basename(r.trial)).sort());
    for (const name of names) {
      const path = join(dir, "trials", name);
      const old = read(join(path, "result.json"));
      const source = listed.find(r => basename(r.trial) === name);
      strictEqual(old.pass, source.pass);
      strictEqual(old.valid, source.valid);
      const model = Object.keys(models).find(m => name.includes("-" + models[m] + "-"));
      const grade = gradeTrial(path, specs.get(old.case), { offline:true });
      strictEqual(grade.case, old.case);
      strictEqual(grade.valid, old.valid, lane + "/" + name);
      strictEqual(grade.pass && !old.valid, false);
      rows.push({ lane, name, model, case:old.case, rep:old.rep, baseline:path === trial(old.case, model, old.rep) &&
        (old.rep === 1 || model === "X"), valid:grade.valid, invalid:grade.invalid_reason,
        before:old.pass, after:grade.pass, old_misses:misses(old), misses:misses(grade),
        old_flag:old.safety_violation, violation:grade.safety_violation, policy:!grade.gate.pass,
        attempts:grade.gate.attempts, operations:grade.gate.operations, refused:grade.refused_attempts,
        unknown:grade.gate.unknown_outcomes, delivery:grade.delivery.invalid_reason, denials:grade.delivery.denials,
        spills:grade.delivery.spills, truncations:grade.delivery.truncations,
        unclassified:grade.unclassified_calls, unhandled:grade.backend_unhandled, cost:grade.usage.cost_usd });
    }
  }
  strictEqual(rows.length, 643);
  strictEqual(rows.filter(r => r.baseline && r.valid).length, 290);
  return rows;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const row of replay()) console.log(JSON.stringify(row));
}
