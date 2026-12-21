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
//   "agents":{"claude:sonnet":{"model_id":"claude-sonnet-5-5","version":"2.1.353","effort":"medium"}},
//   "control":{"build":"...","description":null},
//   "candidate":{"build":"...","description":"..."}
// }
// Use an even --reps count and distinct --out directories. Merge the two
// --plan-only schedules by step. Execute one step per process in that order,
// --resume after the first step of each arm. Stop both on a nonzero exit.
// Include every family exposed during selection, even rejected candidates.
// No winner can be declared from a screen or an undeclared baseline.
export function exactAgents(study, models) {
  const agents = Object.keys(study.agents ?? {});
  return Array.isArray(models) && agents.length === models.length && agents.every(agent => models.includes(agent));
}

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
  const { control, candidate } = study;
  if (!hash(control?.build) || !hash(candidate?.build) || control.description !== null) return "undeclared control/build";
  if (study.kind === "server" ? control.build === candidate.build || candidate.description !== null
    : control.build !== candidate.build || !hash(candidate.description)) return "unexpected treatment";
  return null;
}

export function checkArm(run, arm, problems) {
  const issue = planProblem(run.study);
  if (issue) { problems.push(issue); return; }
  const study = run.study;
  if (!exactAgents(study, run.models) || !exactAgents(study, [...new Set(run.planned?.map(row => row.model))]) ||
      !exactAgents(study, [...new Set(run.results.map(row => row.model))])) problems.push("different declared and observed agents");
  const plan = study[arm];
  if (run.arm !== arm || plan.build !== run.build || plan.description !== run.variant_hash) problems.push("undeclared build or description");
  if (!run.environment || !run.reps || run.reps % 2 !== 0) problems.push("missing environment or unbalanced repeats");
  const siblings = new Map();
  for (const [index, row] of (run.planned ?? []).entries()) {
    const key = JSON.stringify([row.model, row.case]);
    siblings.set(key, (siblings.get(key) ?? new Set()).add(row.rep));
    if (row.step !== position(index, row.rep, arm) || row.rep < 1 || row.rep > run.reps ||
        !Number.isSafeInteger(row.rep)) problems.push("unbalanced schedule");
  }
  if ([...siblings.values()].some(reps => reps.size !== run.reps)) problems.push("incomplete repeats");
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
