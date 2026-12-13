# Lightyear module ownership for steps 6a–6c

The pre-move inventory below tracks top-level references inside `tools/lightyear-investments.ts`, including types. “tool” denotes the remaining registration, plan lifecycle, execution, recovery and presentation code. Names in the final column are module basenames. The CSV parser uses the general `src/csv.ts` reader.

| New Lightyear module | Internal callers | Dependencies including types |
|---|---|---|
| `csv` | tool, fx, distribution-extraction, trade-extraction, statement-cash, conversion-reservations, trade-projection, distribution-planner, statement-events, trade-valuation, pool-barrier, trade-planner | strict-date, csv, sandbox-markers |
| `fx` | tool, distribution-extraction, trade-extraction, conversion-reservations, trade-projection, distribution-projection, distribution-planner, statement-events, trade-valuation, pool-barrier, trade-planner | ecb-rates, usd-pool, money, csv |
| `distribution-extraction` | tool, conversion-reservations, journal-matching, distribution-projection, distribution-planner, statement-events, trade-valuation, pool-barrier | csv, fx, ecb-rates, mcp-json, money, conversion-reservations, usd-pool, trade-extraction |
| `trade-extraction` | tool, distribution-extraction, trade-projection, statement-events, trade-valuation, pool-barrier, trade-planner | fx, ecb-rates, money, pool-statement, mcp-json, csv, conversion-reservations |
| `statement-cash` | tool | csv, money, usd-pool |
| `conversion-reservations` | distribution-extraction, trade-extraction, trade-projection, trade-valuation | csv, strict-date, fx, money, distribution-extraction |
| `journal-matching` | tool, distribution-projection, distribution-planner, trade-planner | api, distribution-extraction, account-validation, crud-tools, http-client, bank-posting-duplicate-guard |
| `trade-projection` | tool, trade-review, pool-barrier, trade-planner | csv, trade-extraction, money, fx, projection-types, plan-store, pool-barrier, usd-pool, trade-valuation, strict-date, plan-canonicalization, conversion-reservations |
| `projection-types` | tool, trade-projection, review-postings, distribution-projection, distribution-planner, statement-events | usd-pool |
| `trade-review` | tool | trade-projection, plan-store, plan-canonicalization, lightyear-plan, review-postings |
| `review-postings` | trade-review, distribution-review | plan-store, projection-types, plan-canonicalization |
| `distribution-projection` | tool, distribution-review, distribution-planner | projection-types, plan-store, distribution-extraction, journal-matching, fx, ecb-rates, plan-canonicalization |
| `distribution-review` | tool | distribution-projection, plan-store, plan-canonicalization, lightyear-plan, review-postings |
| `pool-records` | tool, distribution-planner, trade-valuation | crud-tools, usd-pool |
| `distribution-planner` | tool | crud-tools, usd-pool, csv, distribution-extraction, projection-types, fx, pool-records, pool-order, statement-events, pool-statement, api, distribution-projection, booking-guard, journal-matching |
| `statement-events` | tool, distribution-planner, trade-valuation, pool-barrier, trade-planner | csv, pool-statement, projection-types, trade-extraction, distribution-extraction, usd-pool, fx |
| `trade-valuation` | tool, trade-projection, trade-planner | csv, usd-pool, fx, trade-extraction, distribution-extraction, statement-events, conversion-reservations, crud-tools, ecb-rates, pool-records, pool-order, pool-statement |
| `pool-barrier` | tool, trade-projection, trade-planner | fx, csv, usd-pool, strict-date, pool-order, trade-extraction, statement-events, distribution-extraction, trade-projection, pool-statement, api |
| `trade-planner` | tool | crud-tools, usd-pool, csv, ecb-rates, trade-projection, trade-extraction, booking-guard, trade-valuation, journal-matching, fx, pool-barrier, statement-events |

## Callers outside the original module

- `lightyear/rebuild.ts` reads CSV rows, funding tickers, distribution extraction and both application planners directly. It shares the pending pool event type. Its read-only HTTP client, simulated ledger and pool store stay local.
- `tools/accounting-inbox.ts` needs the header lists and size cap. The pool harness uses the statement timestamp and real registration. Pool trades tests call the gains parser.
- The investment tests exercise FX pairs and messages, trade fees, readiness, extraction, reservation diagnostics, statement dates, legacy distribution limits and proceeds tolerance. Funded trades tests call extraction and reservations. Pool roles tests call statement classification. Opening replay tests call the opening and cash adapters.
- `server/register-domain-tools.ts`, file input metadata, tool exposure, accounting inbox and Lightyear tool tests continue using registration or payload types. Pending duplicates and draft confirmation stay with the tool. No module mock, dynamic import or spy on the old registrar targets a moved member. The plan canonicalization contract checks the registrar as a direct consumer.
- Pool ordering is also used by the pool, statement checks, rebuild, harness, data transfer tests and Lightyear suites. Only the result type flows back from the pool to the statement checks.

## Boundaries

Trade and distribution planners receive their API, store, chart or account choices, rows and lock state from their callers. Trade valuation receives frozen rates at execution. The distribution extractor replays its supplied frozen outcomes. Projection receives resolved dependencies and produces ordered commands. Review modules bind the original commands, postings and normalized arguments. The tool retains file snapshots, plan domains, locks, mutation handling and recovery. No change to stored fields, keys or plan bytes is intended.
