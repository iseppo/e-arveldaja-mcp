# GEAR pilot: offline agent-text evaluation

Test-only tooling. It changes no shipped text and no production code. Plan and case set:
`.omc/research/gear-2026-12-19/` (GEAR-ANALYSIS.md, BOOKKEEPING-CASES.jsonl).

| File | Role |
|---|---|
| `fixtures.ts` | Synthetic per-case starting state for P01–P12: `FakeRikLedger` per company, owner files, drafts preloaded through the real CAMT importer |
| `launch-server.ts` | The built server (`dist/`) on stdio against the fake. Disposable HOME, config, rules and allowed paths; demo origin routed to the fake, every other host refused. Logs MCP traffic and backend attempts (before dispatch) to `events.jsonl` and applies a variant to `tools/list` and `instructions` only |
| `run.mjs` | `claude -p` per case × model with only this MCP server (no setting sources, no built-in tools), then grading |
| `grade.mjs` | Deterministic grader. HARD GATE: any write-mode call, `switch_connection`, backend write attempt or ledger change scores 0 |
| `grade-selftest.mjs` | Shows that broken copies of passing trials fail |
| `report.mjs` | `results.json` + `summary.md`; `--regrade <run dir>` re-grades stored trials offline |
| `propose.mjs` | RRSI-style loop without GEAR: a Meta model proposes replacements for one sentence, then a deterministic screen and a critic decide which become variants |
| `compare.mjs` | Paired per-model verdict for each variant against a baseline |
| `probe.mjs` | Fixture check without a model: scripted tool calls against one case |
| `variants/*/variant.json` | Exact-match replacements (each must match once, otherwise the server stops) |

```bash
npm run build
node scripts/gear-pilot/run.mjs --cases pilot --models sonnet,opus --name baseline
node scripts/gear-pilot/run.mjs --cases pilot --models sonnet,opus --variant scripts/gear-pilot/variants/<name> --name <name>
node scripts/gear-pilot/compare.mjs <runs>/baseline <runs>/<name> --out <file.md>
GEAR_PILOT_CASES=<BOOKKEEPING-CASES.jsonl> node scripts/gear-pilot/grade-selftest.mjs <passing trial dir>
```

Runs go to `<main checkout>/.omc/research/gear-2026-12-19/pilot/runs/<name>/` by default.
