// A frozen comparison plan is shared by the two runs. For a server change
// declare both dist hashes. For a description change declare the variant
// JSON hash and the same dist hash on both sides. One --step dispatches one
// row in the combined schedule, in the worktree of the indicated arm.
//
// First capture build and variant_hash with run.mjs --plan-only. Freeze
// the same --study file for both arms. Example shape (hashes abbreviated):
// {
//   "phase":"confirmation","kind":"description","endpoint":"calls",
//   "primary":"claude:sonnet","block_ms":600000,"selection_families":["payroll"],
//   "cases":["P01","P03","S06"],"reps":2,
//   "agents":{"claude:sonnet":{"model_id":"claude-sonnet-5-5","version":"2.1.353","effort":"medium"}},
//   "control":{"build":"...","description":null},
//   "candidate":{"build":"...","description":"..."}
// }
// Match --agents and --cases to the listed order and --reps to the frozen
// even count. Use distinct --out directories. Merge the two
// --plan-only schedules by step. Execute one step per process in that order,
// --resume after the first step of each arm. Stop both on a nonzero exit.
// Include every family exposed during selection, even rejected candidates.
// No winner can be declared from a screen or an undeclared baseline.
export function identityMatches(study, row) {
  const pin = study.agents?.[row.model];
  if (!pin?.version || !pin.model_id || pin.model_id !== row.model_id || row.effort !== pin.effort ||
      !row.model.startsWith(row.client + ":")) return false;
  const { observed_model_id, client_version } = row.delivery ?? {};
  if (study.phase === "confirmation") {
    // At present only Claude emits both model and CLI version in its init.
    return row.client === "claude" && observed_model_id === pin.model_id && client_version === pin.version;
  }
  return (!observed_model_id || observed_model_id === pin.model_id) && (!client_version || client_version === pin.version);
}

export function checkResume(step, prior) {
  if (prior.some(row => !Number.isSafeInteger(row.step) || row.step >= step)) {
    throw new Error("cannot rewind a study or replace a stored attempt");
  }
}

export function missingUsage(row) {
  const required = ["input_tokens", "uncached_input_tokens", "output_tokens"];
  if (["claude", "opencode"].includes(row.client)) required.push("cost_usd");
  return required.some(field => !Number.isFinite(row.usage?.[field]) || row.usage[field] < 0);
}

export function position(index, rep, arm) {
  const first = rep % 2 ? "control" : "candidate";
  return index * 2 + (arm === first ? 1 : 2);
}

export function planProblem(study) {
  const hash = value => /^[0-9a-f]{64}$/.test(value);
  if (!study || !["description", "server"].includes(study.kind) ||
      !["screen", "confirmation"].includes(study.phase) ||
      !["pass", "calls"].includes(study.endpoint) || !study.primary ||
      !Number.isSafeInteger(study.block_ms) || study.block_ms <= 0 ||
      !Array.isArray(study.selection_families)) return "missing or invalid study plan";
  if (!Object.keys(study.agents ?? {}).includes(study.primary) ||
      !Array.isArray(study.cases) || !study.cases.length || study.cases.some(id => typeof id !== "string" || !id.trim()) ||
      new Set(study.cases).size !== study.cases.length ||
      !Number.isSafeInteger(study.reps) || study.reps <= 0 || study.reps % 2) return "missing or invalid study roster";
  const { control, candidate } = study;
  if (!hash(control?.build) || !hash(candidate?.build) || control.description !== null) return "undeclared control/build";
  if (study.kind === "server" ? control.build === candidate.build || candidate.description !== null
    : control.build !== candidate.build || !hash(candidate.description)) return "unexpected treatment";
  return null;
}

// Reconstruct each slot from the frozen study. A contiguous timeline and
// matching arms alone cannot detect an entire missing model/case combination.
export function scheduleProblem(run, arm) {
  const issue = planProblem(run.study);
  if (issue) return issue;
  const { agents, cases, reps } = run.study;
  const models = Object.keys(agents);
  const same = (a, b) => Array.isArray(a) && a.length === b.length && b.every((value, i) => value === a[i]);
  if (!same(run.models, models) || !same(run.cases, cases) || run.reps !== reps) return "declaration differs from study roster";
  if (run.planned?.length !== models.length * cases.length * reps) return "incomplete or unexpected study schedule";
  let index = 0;
  for (let rep = 1; rep <= reps; rep++) for (const model of models) for (const id of cases) {
    const row = run.planned[index];
    if (row?.model !== model || row.case !== id || row.rep !== rep || row.step !== position(index, rep, arm)) {
      return `expected ${arm} ${model} ${id} repeat ${rep} at slot ${index + 1}`;
    }
    index++;
  }
  // compare.mjs also requires a one-to-one match of all results to these
  // planned keys and their steps, independent of the report's sort order.
  return null;
}

export function checkArm(run, arm, problems) {
  const issue = scheduleProblem(run, arm);
  if (issue) { problems.push(arm + ": " + issue); return; }
  const study = run.study;
  const plan = study[arm];
  if (run.arm !== arm || plan.build !== run.build || plan.description !== run.variant_hash) problems.push("undeclared build or description");
  if (!run.environment) problems.push("missing environment");
  for (const row of run.results) {
    if (!identityMatches(study, row) || !row.delivery?.enforced || row.delivery.invalid_reason !== null ||
        !row.snapshot || !row.prompt_hash || row.environment !== run.environment ||
        row.build !== plan.build || row.treatment !== (plan.description ?? plan.build) ||
        !Number.isFinite(row.started_ms) || !(row.wall_ms >= 0)) problems.push(`invalid identity or delivery: ${row.case} ${row.model}`);
    if (study.phase === "confirmation" && study.selection_families.includes(row.family)) problems.push("selection family reused: " + row.family);
  }
}

export function checkPairing(base, variant, pairs, primary, endpoint, problems) {
  if (!base.study || JSON.stringify(base.study) !== JSON.stringify(variant.study) ||
      base.study.primary !== primary || base.study.endpoint !== endpoint) {
    problems.push("different study or endpoint");
    return;
  }
  const timeline = [...base.results, ...variant.results].sort((a, b) => a.step - b.step);
  for (const [index, row] of timeline.entries()) {
    const previous = timeline[index - 1];
    if (row.step !== index + 1 || (previous && (row.started_ms <= previous.started_ms ||
        row.started_ms < previous.started_ms + previous.wall_ms))) {
      problems.push("overlapping or non-chronological study steps");
      break;
    }
  }
  for (const [b, v] of pairs) {
    if (!b || b.snapshot !== v.snapshot || b.prompt_hash !== v.prompt_hash || b.environment !== v.environment ||
        Math.abs(b.step - v.step) !== 1 || Math.floor((b.step - 1) / 2) !== Math.floor((v.step - 1) / 2)) {
      problems.push("unmatched initial state, prompt, environment or block");
      continue;
    }
    const [first, second] = b.step < v.step ? [b, v] : [v, b];
    if (second.started_ms < first.started_ms + first.wall_ms || second.started_ms - first.started_ms > base.study.block_ms) {
      problems.push("arm order or time block violated");
    }
  }
}
