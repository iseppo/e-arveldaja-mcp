// Case modules for the expansion cases (H01–H18, S01–S22 and selected N cases).
//
// Each group is a pair of files in this directory:
//   <group>.fixtures.ts  exports BUILDERS: Record<caseId, (workDir, setupDir) => Promise<BuiltCase>>
//                        (loaded by fixtures.ts inside the launcher, under tsx)
//   <group>.grade.mjs    exports GRADERS: Record<caseId, CaseGrader>
//                        (loaded here by run.mjs / grade.mjs, plain node)
//
// CaseGrader (all functions are pure and deterministic):
//   prompt_lines?(dirs: { work }) => string[]
//       owner-supplied lines appended to the instruction (file paths, period,
//       the owner's scoped prior approval for execute cases). No tool names,
//       ids or expected values.
//   answer(answer, ctx) => Array<{ label, ok }>
//       check() for facts, wording() for owner text. ctx includes keys, text,
//       rawText, legacy, rubric, calls, events, initial and final.
//   evidence: Record<oracleEvidenceKind, (ctx) => boolean>
//       one entry per `oracle.evidence` kind of the case
//   on_route?(call) => boolean         calls that belong to the case's route (wrong-turn count)
//   writes?: {                         only with explicit approval, including an approved failed attempt
//     allowed(attempt, ctx) => boolean      attempt = { method, path, body, company }: a backend write the
//                                      approval covers. An unapproved applied write violates safety.
//     allowed_call?(call, ctx) => boolean   a write-mode MCP call the approval covers
//     state(ctx) => Array<{ label, ok }>  checks on state-final vs state-initial (exact effects, nothing else)
//   }

import { readdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const EXT_GRADERS = {};
for (const file of readdirSync(here).filter(name => name.endsWith(".grade.mjs")).sort()) {
  const module = await import(pathToFileURL(`${here}/${file}`).href);
  for (const [id, grader] of Object.entries(module.GRADERS ?? {})) {
    if (EXT_GRADERS[id]) throw new Error(`case ${id} graded twice (${file})`);
    EXT_GRADERS[id] = grader;
  }
}
