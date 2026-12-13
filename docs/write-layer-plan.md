# RIK write layer

## Decision and scope

The initial search found 63 high-level calls in 23 files for seven verbs. This is a lower bound and includes calls already guarded by plans. The binding count is the actual RIK transport inventory. Route every production RIK POST, PATCH, DELETE and document PUT through one module. Include products, clients, journals, sales including delivery, purchases, transactions, reference data and all callers including Wise, LHV, CAMT, Lightyear, receipts and CRUD. Local file stores, audit sinks, unrelated HTTP services and read-only rebuild are separate.

Keep the public API, MCP responses, approval and audit owners stable. Existing plan execution coordinates batches, BookingGuard owns journal uniqueness and domain modules verify material before and after mutations. Moving those into one dispatcher would couple unrelated rules and risk authorizing a different operation. A generic retry, fresh GET, global mutex or compensating delete cannot establish the safety of every write.

## Implementation sequence

1. Characterize existing wire calls and fault contracts. Add an independent production-source architecture test to reject transport bypasses. Capture baseline before migrating.
2. Introduce a typed, one-attempt request descriptor and synchronous dispatch to the existing HTTP methods in src/api/rik-write.ts. Centralize definitive rejection versus uncertain result, preserve thrown identities, invalidate declared cache families once on success or ambiguity and preserve validated extra prefixes. Keep the existing transport retry policy. Avoid a new await between final check and request.
3. Migrate base resources, specialized resources, reference data and transaction register. The latter keeps its fresh status observation, guarded client restoration, phase evidence and linked caches. No raw mutation callbacks remain in resources. Keep HTTP client fakes usable.
4. Enforce the route in CI with a source check covering method calls and method extraction, including aliases. Keep narrowly scoped transport and read-only exceptions. Test the rule against intentional bypasses. Exercise the shared contract with a matrix of verbs and failures, one dispatch, exact paths, no retry and cache effects. Check representative tool workflows with stale, concurrent and partial outcomes.
5. Run test typing, build, architecture, full unit and isolated integration tests. Compare surface and responses. Do not touch live books. Record remaining limitations. Reject migration on weaker domain evidence, wrong wire calls, changed error identity or lost audit evidence. Roll back by reverting only the migration, leaving earlier fixes intact.

## Acceptance

Each RIK write uses the common path. All existing mutation and recovery tests remain applicable. Common infrastructure owns only technical invariants. Domain guards still decide whether a write is allowed. A concurrent external writer remains possible without server-side conditions.

## Revisions after GPT-6.3 Astra high review

- Baseline is 25 dispatch sites in eight resource files. Five are inherited, twelve are ordinary actions, seven maintain reference data and one registers transactions. Inventory at the transport boundary avoids wrapping dozens of already guarded callers.
- Derive method, endpoint, operation, business key and cache families from resource and action. Preserve invoice-info PATCH without an ID, document delete versus entity delete, delivery as update and the unknown-resource test fallback. Only six trusted base-cache prefixes may supplement the declared invalidations. Keep both cache objects and generation fencing.
- A rejected transaction registration invalidates the transaction cache too. An ambiguous registration needs a fresh observation and a second eviction after that observation even when it fails. Return the original failure to the domain for rollback or observation. The once-only invalidation rule applies to ordinary requests.
- Restrict the read interface and forward only supported GET options. Protect dispatch with an architecture check, including method references and destructuring. TypeScript 7 in this repo lacks createProgram, so combine compiler-enforced read-only views with the existing Babel source scanner. This is a regression guard, not a sandbox.
- Prove immediate invocation and late-read cache fencing. One dispatcher call can involve more than one network attempt under the existing 429 and idempotent PUT policies. The HTTP queue still admits external edits.
- Keep independent mutation verification in resource and business code. Do not duplicate plan execution, reassign audit ownership or claim every CRUD operation now has a preview. The common path cannot by itself prove business correctness.

## Implementation and verification, 2026-12-13

The eight resource adapters now dispatch through src/api/rik-write.ts. They retain a read-only facade over the transport. Production code in these eight files plus the writer, HTTP client and outcome classifier fell from 3,665 to 3,601 lines against the local pre-migration snapshot with the preceding accounting fixes. This excludes tests and CI tooling.

The source rule identified all 25 previous dispatch sites. The independent wire tests cover each with success, rejection, timeout and server failure. A cache refill between rejection and the observation reproduced stale payment status. The final implementation drops that key immediately before the observation. Malformed thrown values and unreadable status or message properties also have regression tests.

The full run passed 11,802 unit tests and 26 integration tests. One Darwin-only test and three live tests were skipped. Build, test typing, architecture, metadata and packed runtime checks passed. All six measured MCP profiles and 14 response fixture sizes matched their baselines. No production accounting records were touched.
