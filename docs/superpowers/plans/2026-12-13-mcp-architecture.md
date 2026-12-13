# e-arveldaja MCP refactoring plan

**Implementation sequence after three Fable critiques and the Astra review · 13 December 2026**
Baseline `f851231d` plus the audit fix. All paths refer to the repository root or, for TypeScript modules, to `src/`. Line numbers locate the baseline. Use the symbol names as code moves.

## Implementation handoff

The implementation covers steps 0–7, including the originally deferred receipt, Lightyear and CAMT work. The audit correction, Wise fixtures and first milestone are in `3153660e`, `80f81844` and `4fb80555`. The sequence below records the original design and acceptance criteria.

- Receipt candidate discovery stays in the parser with adjudication separate. Document workflows share invoice predictions and the identical cash-suspicion predicate. Distinct evidence policies remain independent.
- Wise decisions are separate from presentation. Fee holds and frozen FX replay use named operations within the projection. See [Lightyear module ownership](2026-12-13-lightyear-ownership.md) for the investment split.
- The graph check found 331 modules, 1,709 edges, no cycles and no reachable registrars from nine checked roots. Six tool snapshots matched byte for byte. All 14 response fixture sizes were unchanged. A comparison against `4fb80555` matched 720 receipt, 132 CAMT and 144 Lightyear cases.
- Node 22 release checks passed with 11,357 unit tests, one macOS-only skip and 26 synthetic integration tests. Packed smoke checks also passed on Node 18 and 24. Three separately enabled live integration tests passed. Additional read-only checks covered invoice lookup, duplicate evidence, bank classification and profile consistency. No eligible EUR draft was available for a live correction preview. Write and recovery paths used synthetic data. No live Wise or Lightyear imports were performed.
- Review workflow prompts at each checkpoint as described in [ARCHITECTURE.md](../../../ARCHITECTURE.md#workflow-prompt-pipeline). Preserve explicit approvals, explain relevant rules and keep the question to the user focused on the missing evidence or decision.

### First milestone history

The first milestone covered 1a–1c, 4a–4b, 2a–2d, 5a and 7b.

At that checkpoint the graph had 297 modules and 1,557 edges. CAMT and Lightyear still had cycles, and both document operations reached PDF registration.

A source comparison with `f851231d` found 35 moved functions with identical text, including 30 from the receipt registrar, three from document audit and two from CAMT. The six checked-in MCP profiles were unchanged. This establishes the intended stopping point for milestone review.

### First milestone verification

- On Node 22.24.0, `release:check` passed metadata validation, clean compilation, architecture checks, test type checking, 11,309 unit tests, 26 synthetic integration tests and the packed-server smoke test. One unit and three integration tests were skipped. Live accounting was disabled.
- All six tool-profile snapshots matched byte for byte. All 14 response fixture sizes were unchanged. The unit suite also checked the stored response data.
- The Wise test suite retained its test names and reduced its explicit `any` count from 29 to 21. A follow-up check preserved the original reset behavior of seven spies. The 253 focused tests and exact type baseline of 1,687 passed on the final fixture.
- Local OCR preparation verified both downloaded files on cold and warm runs. Deliberately corrupted cached models were rejected. GitHub-hosted CI, Node 18 and 24 jobs and publication remain unverified in this workspace.

Keep one TypeScript server distributed over stdio. One server per process remains the operating assumption because connection callbacks and some caches have process lifetime. Before supporting two embedded servers, give each instance its own state and test alternating two companies at index zero. There is no current requirement to do that. Keep the existing plan engine, approval rules, connection generations, bank transaction entry point, locks and storage formats. No new framework, packages, services or broad folder rename.

## Original sequence and review budgets

| Order | Work | Prerequisite | Decision to proceed |
|---|---|---|---|
| 0 | Audit correction | None | Ready for separate review and commit |
| 1a, 1b, 1c | Call-site check, graph check, registration boundaries | Existing tests, clean build | Require reliable measurements before enforcing new boundaries |
| 4a, 4b | Shared plan serialization | Parent golden tests, graph baseline before redirects | Do this once before rewriting the same import lines in receipts and Wise |
| 2a–2d | Receipt dependencies and duplicate evidence | 1b–1c and 4b | **First milestone ends here.** No cycle through receipt registration and no registrar reachable from either receipt operation |
| 3a | Invoice predictions | First milestone and comparison tests | Proceed if two paths can share the same inputs without changing classification |
| 3b–3c | PDF dependencies and purchase evidence | 3a | Proceed pair by pair only for identical evidence semantics |
| 5b–5c | Wise production changes | 4b, 5a and characterization | Prioritize over 3b–3c only if bank work is imminent |
| 2e, 6, 7c | Receipt extraction, Lightyear, CAMT | Related feature work | Keep deferred until each area changes |
| 7a | Profile consolidation | Separate exposure tests | Schedule independently of the receipt work |
| 5a, 7b | Wise fixtures and shared OCR preparation | Independent | Verify before the first release during this milestone |

### Implementation checkpoints

1. Capture the static graph and serialization bytes at the baseline. Develop the guard tests, serializer fixtures and shared OCR preparation independently. Use the same graph command in CI, release checks and package builds.
2. Redirect serialization consumers, then move receipt identity, shared booking rules and classification. Keep each resolver pair in one change. Compare imports and run the affected tests at every boundary.
3. Extract duplicate evidence. Run the existing confirmation suite and prove refusal still stops writes. Ratchet the dependency list down to the remaining CAMT and Lightyear cycles and the two document paths to PDF registration.
4. Check the packed server, public tool snapshots and response fixtures. Stop for an independent review of the milestone. Keep Wise fixture preparation (5a) independent of any production Wise changes. Start 3a or 5b only after the relevant comparison tests pass.

The step identifiers are stable across the review drafts. Allow **9–12 small PRs** for the first milestone after the audit fix, depending on how much code must move with each group. One integrator owns overlapping imports. Avoid parallel edits to the same registrars, plan helpers or package scripts.

- **Small** means one owner or contract, usually up to four production files and one mock boundary. **Medium** means one cohesive decision and its consumers, usually up to eight production files and two mock boundaries. Tests and documentation accompany the change.
- Split larger changes at independently testable boundaries. Mechanical import redirects can span more files when no behavior changes. For an output representation change, migrate all readers together or keep the existing public adapter until all are ready. Never leave an intermediate commit that exposes raw text or changes approvals.
- Review each slice independently. Record parent revision, existing behavior, checks, differences and remaining exceptions. If a business decision needs to change, open a separate fix with a failing regression. Do not mix it into extraction work.

### Why receipts first

In the 300 commits ending at the baseline, 62 touched receipt extraction, PDF booking, receipt batch, document operations, document reading or receipt invoice booking. Of those, 29 touched at least two of the six. The seven-module runtime cycle crosses four of those responsibilities. File length alone would favor splitting Lightyear first, although it changed in only 11 commits.

## 0 · Audit correction — implemented

`server/create-server.ts` now resolves the current configuration through the invocation snapshot for both accounting rules and default audit reads. Checking the generation detects a switch away and back. Explicitly named log selection and interrupted mutation logging against the original company remain separate.

Both synthetic switch tests failed before the change. `server/connection-audit-scope.test.ts` now verifies A→B and A→B→A during a paused lookup, no entries in the interruption response, fresh reads and explicit log selection. The M23 configuration test in `accounting-rules.test.ts` checks both callers and the fallback outside an invocation. The original standalone reproduction also passed after the change. The release gate with live integration disabled passed 11,277 unit tests and 26 integration tests with four skips. Preserve these tests through later steps.

## 1 · Checks that make incremental moves safe

**1a · Small. Count bank transaction creation calls.** In `architecture-boundaries.test.ts`, add an AST check beside the current file-level regex. Use the installed `@babel/parser` and traversal examples in `internal-mcp-delegation.contract.test.ts`. Require exactly one direct call to `transactions.create`, owned by `bank-transaction-create.ts` (currently line 114). Count two calls in one file as two. Test optional and computed literal access, comments, strings and type-only references. Fail on parse errors and skipped production files. Alias analysis is outside this check. Remove the regex only after comparing real results and proving the extra canaries work. Leave the separate pure-module check intact.

**1b · Medium. Measure static runtime cycles.** Add a script under `scripts/` after the existing clean build in CI and immediately after build in `release:check`. The current build already cleans and compiles. Keep ordinary unit tests independent of `dist`. Walk emitted local static imports and re-exports, map to TypeScript paths, collapse duplicate edges and exclude bare packages, dynamic imports, fixtures, tests and erased types. Report missing emitted modules, unresolved local targets and orphaned JS. Check a tiny synthetic graph for re-export cycles, splits, indirect cycles and self-loops. Include a compiled type-only fixture.

Reproduce **285 production modules, 1,535 distinct edges, three cyclic groups** to calibrate the baseline. Check in the exact allowed internal edges and member sets. Reject new cycles, self-loops, added internal edges and growth of existing groups. Delete retired exceptions in the PR that removes them.

| Group | Members |
|---|---|
| Receipts | tools/receipt-inbox, tools/receipt-inbox-booking, tools/crud-tools, tools/crud/clients, tools/own-company-identity, receipts/batch-operations, receipts/classification-operations |
| CAMT | camt/duplicate-identity, camt/marker-render-v1 |
| Lightyear | lightyear/usd-pool, lightyear/pool-statement |

**1c · Small. Check dependency direction.** Define registrar modules by ownership and actual registration calls. A source import of the SDK can disappear during compilation. For reachability, extend the emitted static graph with local literal `import()` edges at every hop. Keep the static strongly connected components in 1b unchanged. Flag unresolved local targets and computed imports with their source locations. Require explicit resolution or evidence that a reachable hop is external before declaring a root clear. Identify registrars by full repository path. Distinguish `limited-vat.ts` from `tools/limited-vat.ts` and include root registrars such as `cache-control.ts` and `workflow-page.ts`. Keep the check active through Wise changes because receipt booking reaches Wise projection via `bank-posting-duplicate-guard.ts`.

Pin the current reachable registrar set from batch and classification, then documents/operations and reading-operations. Print a shortest path for each violation. Test one-way paths through a re-export and a lazy import, plus an unresolved hop. Remove exceptions as paths disappear.

## 4 · Move plan serialization before the receipt imports change

**4a · Small, tests only.** Add golden-string tests against the original helpers before moving them. Use literal expected values for the edge cases below.  Assert bytes for sorted nested objects, numeric keys, omitted properties, undefined array elements, null and non-finite numbers. Characterize the current conversion to zero. Any decision to reject input earlier belongs in a separate change.

**4b · Small plus mechanical redirects.** After they pass on the parent, move canonicalPlanJson and stripUndefinedDeep unchanged from tools/camt-plan.ts to plan-canonicalization.ts with only a type import from plan-store. Redirect helper imports, including reconciliation, sales, credentials, classification and Lightyear. Preserve CAMT-specific builders, IDs and runners.

Count the 23 production runtime consumers of `tools/camt-plan.ts` by source module. camt/presenter keeps its domain import, camt/executor splits the imports. The 21 other consumers are credential-plans, purchase-invoice-draft-fingerprint, documents/{operations,purchase-draft-verification,reading-operations}, receipts/{batch-operations,classification-operations}, sales/{create-recovery,invoice-operations}, wise/{executor,projection} and tools/{accounting-data-transfer,accounting-inbox,annual-report,bank-reconciliation-plan,camt-review-acknowledgement-action,currency-rounding,estonian-tax,lightyear-plan,limited-vat,recurring-invoices}. Assert no helper imports remain from CAMT and do not consolidate plan-tools.ts canonicalJson.

Remove the re-exports in `tools/bank-reconciliation-plan.ts:9`, `tools/lightyear-plan.ts:9` and `wise/projection.ts:339`. The first two only forward helpers. `wise/projection` still uses `stripUndefinedDeep`. Redirect `banking/reconciliation/{executor,presenter,projection}`, `tools/lightyear-investments` and the canonical helper used by `wise/executor`, which already imports the other helper. Expect **24 distinct direct production consumers** after the move (22 direct helper importers − 2 forwarding modules + 4 additional users). Check with the AST that only the new module exports those two names and every consumer resolves directly to it.

Keep Wise `approvalDigest` and `exactStateMatches` independent. They treat undefined object values as null where the plan serializer omits properties. Compare digest inputs byte for byte and require zero writes after reviewed-plan drift.

## 2 · Receipt operations

These are proposed destinations. The baseline has 12 production import statements referencing `tools/receipt-inbox.js`, including two in document reading and one type-only presenter import. There are ten distinct runtime consumers including the server.

| Slice and destination | Existing symbols | Consumers to migrate |
|---|---|---|
| 2a · company-registry-code.ts | deriveOwnCompanyRegistryCode, using normalization and types only | company-identity, tools/own-company-identity, tools/accounting-data-transfer, receipts/batch-operations |
| 2a · receipts/own-company-read.ts | loadOwnCompanyIdentity, including its one fresh retry | accounting-operations, inbox registrar |
| 2b · receipts/extraction-signals.ts | buildExtractionConfidenceSignals, self-VAT and registry-only helpers | batch, documents/operations and reading-operations, tools/pdf-workflow |
| 2b · receipts/booking-policy.ts, rule-targets.ts and payment-matching.ts | supplierCountryNeedsReview, shouldGateCreation, applyReverseChargeAutoDetection, resolveAutoBookingRuleTargets, resolveMergedPurchaseAccountDimension, buildReferencedInvoiceForPaymentReceipt, selectBatchBankTransactions | batch, classification and registrar as needed |
| 2c · receipts/classification-types.ts, classification-policy.ts | group, suggestion, partial status and existing-match types, grouping, statuses, extraction and matching predicates | classification operations and classification-presenter (type only) |
| 2c · receipts/classification-resolution.ts | resolveClassificationSuggestion, resolveSupplierFromTransaction | classification operations |
| 2c · documents/create-outcome.ts | isAmbiguousPostCreateFailure | classification operations and documents/reading-operations |
| Remains · tools/receipt-inbox.ts | registerReceiptInboxTools only | server/register-domain-tools |

**2a · Two small moves.** First change helper-only imports from `tools/crud-tools.ts` to `tools/crud/shared.ts` in tools/receipt-inbox, tools/receipt-inbox-booking, receipts/classification-operations, documents/operations, documents/reading-operations and tools/pdf-workflow. Keep ApiContext imports type-only. The first three redirects alone leave a four-member cycle in a graph simulation. Do not declare the cycle solved.

Next move the two identity functions to the destinations above. Keep the registry-code helper beside company-identity and independent of receipts. Test VAT precedence, deleted clients, a unique name, ambiguous names, missing endpoint, first lookup failure and failed fresh retry. Preserve who can proceed without a name. Redirect the factory mock in `accounting-operations.test.ts:56` and assert it actually received the call.

**2b · Medium.** Move batch helpers by the table. Preserve rule priority, existing VAT decisions, supplier-country checks, self-identification, uncertain gross amounts and owner routing. Move private constants with their sole owner. Leave file access, server registration, approval manifests and response formatting outside policy functions. Check proposed actions as well as held reasons.

Remove the `buildDryRunCreatedInvoicePreview` re-export at `tools/receipt-inbox.ts:113`. Point its test at `tools/receipt-inbox.test.ts:20,97` directly to `tools/receipt-inbox-booking.ts`. Preserve the assertions that the preview is neither uploaded nor confirmed.

**2c · Medium, split pure and I/O moves if needed.** Move classification types, grouping, existing-invoice predicates and statuses before async supplier resolution. Use `banking/reconciliation/match-score.ts` directly for matchScore and getInvoiceMatchEligibility. Keep scoreTransactionToInvoice with receipt extraction. Retain the current presenter wrapping and post-approval re-resolution. Update the classification presenter’s type import, tests and every consumer. Require `server/register-domain-tools.ts` to be the only production importer of the inbox registrar. No compatibility re-exports from that registrar at exit.

Move `resolveClassificationSuggestion` and `resolveSupplierFromTransaction` together into `receipts/classification-resolution.ts`. Their internal call at `tools/receipt-inbox.ts:640` must stay local. Compare the number and `execute` arguments of external calls at `receipts/classification-operations.ts:779,1452,1553` before and after the move. Retarget the `resolveSupplierFromTransaction` spy in `tools/purchase-historical-vat.test.ts:125` to `receipts/classification-resolution.ts`. Assert read-only calls with `execute=false` during preview and fingerprint recheck. The historical VAT hold must prevent every `execute=true` call and both client and invoice creation. Include an eligible new-supplier control that reaches the same spy with `execute=true` after approval.

**2d · Medium.** Extract matchesPurchaseAmountDate, detectDuplicatePurchaseInvoice, private date predicates, filter types and window constants from `tools/document-audit.ts` into `documents/duplicate-evidence.ts`. Redirect the invoice lock, receipt matching, batch and both document operations. Leave missing-document reporting and output wrapping where they are. Preserve invalidated and mixed matches, ±7/8 day boundaries, blank and numbered references, signed amounts, missing amounts and explicitly supplied zero. Test the actual candidate set and ordering.

Exercise both `confirm_purchase_invoice` branches at `tools/crud/purchase-invoices.ts:444–542` through the scan and refusal boundary. Run existing end-to-end correction tests unchanged. Keep 2d free of API changes.

- Without a handle, check the fresh scan under the purchase lock. Exclude the draft itself. Compare the approved correction’s proposed gross when present, otherwise the draft gross. Include a different-number invoice matching only the corrected gross and require refusal before PATCH or registration. Test an explicit zero for a numbered draft, a missing gross, and a blank number requiring a positive supplied gross. Verify the limited override and refusal of mixed or blank-number matches even with the override.
- Bind the scanned draft fingerprint and recheck the fresh correction preview. With a handle, consume the reviewed fingerprint, skip the scan and reject corrections. For both branches assert zero PATCH and register calls on any pre-write refusal or drift.

**Milestone exit.** Rebuild the graph. The seven-member cycle must be gone and neither receipt operation may reach a tool registrar, even indirectly. The two other groups can remain unchanged. Reject a new indirect path through the extracted helpers. Check that the PDF-specific path from document operations is still recorded for step 3b. Stop here for a cost and feature-priority review.

**2e · Implemented.** If extraction rules change, begin with a small keyword/article and term-day module. Handle amount-candidate discovery and adjudication in separate medium slices after recording parser order and Estonian and English cases. Test OCR noise, competing dates and totals, currency ambiguity, cross-field conflicts and refusal signals. No OCR engine or heuristic replacement in that move.

## Comparison tests before decision changes

For 3a compare only prediction inputs, rows and cents, plus existing API tests. For 3c, 5b and 5c compare effects at the affected entry points. Apply handle, marker and nonce checks only where those values occur. For mechanical moves in 2, 4 and 6 use existing tests, targeted fixtures, byte checks where applicable and a graph diff. Surface snapshots and response budgets alone cannot demonstrate behavior parity.

1. In a tests-only PR add typed Vitest helpers in `__fixtures__/refactor-parity.ts`. For each scenario run the existing entry point against a fresh synthetic store, fixed clock and recording API doubles. Save reviewed literal expectations from the parent in the relevant suite. Run the same test and fixtures on the candidate. Never invoke two real writers.
2. Record structured results before serialization, final MCP outputs, ordered reads and writes, audit entries, digest inputs, saved plans, intents and retry state. Include independent assertions for expected cents and hold decisions. Keep stable IDs, warnings, reasons, source digests, approval bytes and ordering exact.
3. Keep source identity deterministic. Use the same resolved fixture path and bytes in both runs. `file-input-snapshot.ts:233` hashes the resolved path into `locator_sha256`. For portable literal fixtures, use a fixed synthetic resolver or inline bytes where applicable. Test local-path binding separately by changing only the path and expecting drift. Never mask a locator or content digest.
4. Validate handle references, expiry and consumption. For indeterminate creates, correlate each random marker ID across the error text, subsequent verify hold, explicit release and audit on the same connection. Test two distinct markers and a wrong-connection release. Only then substitute consistent one-to-one labels for transient values in comparisons. Preserve all business fields and signable bytes.
5. Check each wrapper’s paired delimiters and exact text before labelling nonces. Each call to `wrapUntrustedOcr` on nonempty invoice or supplier text gets a fresh nonce, even for identical text. Preserve references to already wrapped strings. Wise command text uses a separate HMAC that repeats for identical command identity, field and text within a loaded module. Vary each input independently and require distinct nonces. An independently loaded module gets its own secret.
6. Require two fresh parent runs to compare equal after those checks. Seed a one-cent difference and a separate swap of two commands. Each must produce a specific failing comparison. Remove the injected changes and retain the comparator tests. Investigate every unexpected difference before extraction.

## 3 · Purchase decisions after the first milestone

### Purchase creation contracts before extraction

All six paths submit invoice lines and the caller’s VAT status to `createAndSetTotals`. Keep rounding in the API and compare the last-line adjustment independently against the prediction. Preserve the supplied chart for explicit non-deductible rows and the existing four-argument path for receipt and classification creates.

| Caller | Inputs and proof | Duplicate check and outcome |
|---|---|---|
| PDF workflow | Model lines, supplied VAT/gross, chart | Document lock and intake scan, upload and readback before confirmation |
| Guided documents | Model lines, guided VAT/gross, chart | Document lock, intake scan and unavailable-value handling, attachment and draft verification |
| Reviewed reading | Reviewed booking, effective chart and signed totals | Recheck accepted and heuristic keys under the document lock. Preserve the source binding and uncertain-create marker |
| Direct CRUD | Supplied rows, totals and chart | Invoice lock, explicit zero counts, limited duplicate override and audit. No attachment required |
| Receipt booking | Prepared items and extracted totals, chart at readback | Document lock, owner holds and fresh scan. Preserve attachment, readback and payment match results |
| Bank classification | Projected lines, derived VAT and transaction gross, chart at readback | Invoice lock, duplicate and ledger checks, verified draft before matching. No uploaded document |

Keep cleanup and partial failures local to each workflow. Never infer confirmation authority from a successful prediction.

**3a · Medium.** Compare `documents/reading-operations.ts:606–612` and `documents/purchase-draft-verification.ts:96–102`. Extract only the common residual calculation and prediction into `documents/expected-purchase-items.ts`. Accept normalized items and the existing preview, return a fresh list and predictions. Keep error and fallback decisions with callers. Reading supplies its non-deductible flag and draft verification classifies model items with accounts.

The API selects the non-deductible path on `!isVatRegistered && data.items?.some(hasVatAccountFields)`. Chart availability affects proof only. PDF, guided, reviewed reading and direct CRUD pass the chart argument to `createAndSetTotals`. Receipt booking and classification omit it and retain folding for non-VAT companies. Both still pass the chart to `draftReadbackMismatches` at `tools/receipt-inbox-booking.ts:775` and `receipts/classification-operations.ts:1672`. Assert both call signatures.

Keep the API independent of the new helper. Use hand-computed cents and capture actual requests with a synthetic transport. Test matching and mismatched readbacks for each applicable path.

| API path | Proof required before the move |
|---|---|
| Ordinary and folded, `api/purchase-invoices.api.ts:672–748` | Predict before POST. Compute totals from returned row net and VAT, including a case where they differ from predictions. Check original rows with returned IDs, the row-count fallback and its fringe-classifier refusal. Assert exact PATCH totals, last-row residue of ±1 cent, multiple rates, zero VAT and foreign base amounts where applicable. |
| Non-deductible, `api/purchase-invoices.api.ts:799–847` | P1 proves intended rows with the chart before POST. P2 checks the first GET against the immutable baseline and proves the actual rows with their own sums. PATCH the intended totals and baseline rows with returned IDs only. P3 proves the fresh stored rows and totals against that intent. Test missing chart, changed rows and mismatched totals. |

Assert no POST on failed preflight, no PATCH after failed P2 and no registration after failed P3. For both paths test failed PATCH and the respective cleanup branches. Capture the draft ID, delete attempt, `InvoiceCreationError` and `deleted`, `failed` or `unknown` cleanup outcome. Preserve each caller’s audit, partial-result and retry rules. Record the ordinary path’s returned final GET separately from the awaited P3 read.

**3b · Small per helper group.** Extract the helpers imported by documents/operations.ts:38–45 and reading-operations.ts:54,77 from tools/pdf-workflow.ts. Move input validation, buyer and text checks into document policy. Isolate upload/cleanup and audit in operations. Redirect tools/document-attachments.ts. Test cleanup after failed upload, including uncertain deletion. Require neither document operation to reach PDF or audit registrars via helpers. Move the `BookingSuggestionCore` type with its owner and redirect the type-only import at `documents/types.ts:8`.

**3c · Conditional, medium per pair.** PDF and guided creation already share `scanPurchaseIntakeDuplicates` and `purchaseIntakeDuplicateRefusal` in `documents/purchase-invoice-lock.ts`. Guided creation also handles unavailable comparison values itself. Before extracting anything, identify two sites that still compute the same fact from equivalent inputs at the same stage. Show the repeated expressions and matching comparison results. Skip the slice if none qualify. Apply the same gate to direct CRUD and receipts, then reading and classification.

Move one proven fact per PR. Keep source capture, file handles and mutable data refresh at their current stage. Distinguish known duplicate, possible match, unavailable scan and clear evidence. Retain simultaneous evidence and known matches even if another row has no EUR valuation. Keep warn/hold policy local, purchase lock before owner lock, post-lock recheck, reservation cleanup and ambiguous-write recovery. Preserve reviewed reading’s union of accepted and heuristic keys and classification’s AUTO-TX ledger repartition.

Simulate a competing create, approval drift, failed attachment and timeout after upstream creation. Repeat the 2d confirmation cases. Assert exact calls, journal IDs, audit and holds, including zero downstream writes after a hold. Count earlier supplier creation separately.

Before any change to correction or registration behavior, exercise `confirmWithTotals` with synthetic transport. Retain the existing tests even if 3c is skipped. For an approved correction that changes totals, expect one totals PATCH to `/purchase_invoices/{id}`, then a fresh check of the corrected PROJECT draft against the scanned identity and authorized changes. On readback failure or drift report the mutation and prevent registration. On success expect a separate PATCH to `/purchase_invoices/{id}/register`. Include the fresh chart proof for non-VAT registration.

## 5 · Wise

**5a · Two small test PRs.** Type the setup in `tools/wise-import.test.ts` in place first. Replace the casts at 247 and 314 and the three untyped API parameters at 355, 364 and 378 with typed test doubles. Lower the exact `ANY` baseline of 29 by at least five in `scripts/test-typecheck-baseline.json` in the same change. Then move helpers around 227–403 to `__fixtures__/wise-import.ts` with zero new allowances. Keep all seven file-level mocks and `vi.hoisted` in the suite. Inject the audit, progress and cache handles into a fixture factory so the helpers use the suite’s spies. Compare collected test names and make a named digest test fail locally by breaking the pass-through at line 35. Restore it and verify green. Defer splitting the test cases until there is an independent reason to duplicate or redesign the mock setup.

**5b · Medium per change. Separate invoice decisions from text.** First lock down this reader inventory with comparison tests. Follow all references again at implementation time.

| Reader | Contract to preserve |
|---|---|
| `wise/projection.ts:2494–2622`, `wise/types.ts:397` | Match eligible outgoing payments to unpaid confirmed invoices by normalized supplier, date within ±5 days, amount and currency. Group resulting candidates by `wise_id` and mark every member of a multiple match `ambiguous_skipped`. Preserve candidate order and internal invoice state |
| `wise/executor.ts:986,997,1039–1068,1093,1103,1771` | Preserve fileless gate, command and state digest, typed plan review, counts and returned candidates. The candidate list itself is outside the digest |
| Full, `wise/presenter.ts:457–478,540,608` | Include counts and all candidates when present. Replace ambiguous action text with the manual-resolution message using wrapped supplier text. Exclude these advisories from approval impact |
| Compact, `wise/presenter.ts:767,849` | Count all candidates. Emit warnings only for `advisory` results |
| Autopilot, `tools/accounting-inbox-autopilot-service.ts:631–635` | Create one follow-up per candidate, including ambiguous matches. Preserve the invoice number and original proposed action in the summary |
| `workflow-response.ts:543` | Read the total with candidate count as fallback when the block is present |

Test both EUR-funded cases. For a foreign card payment require matching target currency and gross difference below 0.01, skipping an already matching base gross and rate. For a EUR invoice use the rounded nonzero gross difference below 0.10 in absolute value. Test both boundaries, a non-EUR funding currency and multiple candidates sharing a Wise ID.

Extract structured decisions first, keeping the old text adapter. Carry current and proposed base gross, rate and difference as internal data. Before adding fields replace both the full candidate `Omit` type and the rest spread in `wise/presenter.ts:95,472` with an explicit public type and field-by-field construction. Allow only `wise_id`, `date`, `supplier_name`, `target_amount`, `target_currency`, `source_amount_eur`, `wise_currency_rate`, `invoice_id`, `invoice_number`, `invoice_currency`, `invoice_gross`, `current_base_gross`, `current_currency_rate`, `category`, `proposed_action`, `proposed_correction` and `result`. Preserve optional omissions and restrict the correction to the existing rate/base-gross pair or gross alone. Assert exact public keys with an extra internal field in the fixture.

Then move sentence construction and wrapping together across all three displays. Test multiline wrapper lookalikes, ambiguity, plan pages and failures. Require the fresh invoice and supplier nonces and stable command HMACs defined in the comparison tests, unchanged digest and persisted representations, and zero invoice writes.

Finally move `projectWiseCommand`, the HMAC display wrapper and both prefix constants to presentation together. Preserve `wisePlanReviewProjection` for paged review. The two identical mcp-json exceptions represent different imports. Track the count **2 → 2 → 1 → 0** through decision extraction, removal of `wrapUntrustedOcr` and the command presentation move. Extend pure-module checks without new exceptions.

**5c-0 · Medium, tests only.** Fees and FX share the long `projectWiseCommands` closure. Inventory every binding read or changed around lines 2284 and 2358. Record literal outputs and before/after state for each conditional projection at `wise/executor.ts:930,939,956,978`. Include initial input with and without journals, lazy journal snapshot assignment after a surviving command, fee IDs and clients when a fee survives deduplication, and frozen FX outcomes. Assert which stages are skipped. Compare changed fields, map keys, array order and shared row identity explicitly. Deep freezing would prevent legitimate mutations.

**5c-1 · Medium.** Extract fee handling with explicit inputs and effects. Trace `taggedWiseRegistration`, existing transactions, Wise side index, journals, acknowledgement maps, command and created-row splices, skipped rows, held codes, review rows and ownership reviews. Keep their order. Cover a fee-only retry and linked legs.

**5c-2 · Medium.** Extract FX separately. Preserve grouping of failures by ID, removal from acknowledgements and hold-check rows, and coordinated changes to FX, `create_payload.currency_rate`, EUR `confirmation_distribution` and corresponding created rows. Test grouped failure, independent rows surviving a local hold and no fresh rate fetch during frozen replay.

Use named parameters for each region. Keep one executor loop, existing lock coverage, per-leg guards and post-write journal rechecks. Require drift after approval consumption to prevent writes and an uncertain result to stop subsequent writes. If the interface needs the whole closure, stop after characterization and reconsider the boundary.

## 6 · Lightyear

**6a · Small.** Move `PoolOrder`, `compareOrder`, `eventOrder`, `checkpointOrder` and its dependency `endOfDaySeconds` from `lightyear/usd-pool.ts` to an import-free `lightyear/pool-order.ts`. Keep record-specific `orderOf` and `poolFrontier` with the pool. Permit the type-only `UsdPoolResult` edge. Require zero runtime imports from pool-statement to usd-pool, remove the cycle exception and prove same-second and checkpoint order unchanged. Redirect `lightyear/pool-statement.ts`, `lightyear/rebuild.ts`, `tools/lightyear-investments.ts` and `__fixtures__/lightyear-pool-harness.ts` to the order module directly. Leave record types in the pool and remove forwarding exports.

**6b · Medium.** Move CSV types, headers, timestamp parsing and row parsers into Lightyear CSV modules. Update `tools/accounting-inbox.ts:14`, `lightyear/rebuild.ts:30–41` and `__fixtures__/lightyear-pool-harness.ts:9` including `lightyearTimestampSeconds`. Test single-digit dates, blank and invalid dates, separators, quoted newlines, FIFO ownership and duplicate rows.

**6c · Implemented by responsibility.** Before moving code, expand the following proposed map with all callers, mocks, types and captured dependencies. Stop if a move would change pending approvals or require a data migration.

| Proposed owner | Symbols | Consumers |
|---|---|---|
| Trade projection | extractTrades, matchSellsToCapitalGains, computeTradesProjection | Trade planner and read-only rebuild where used |
| Distribution projection | classifyLightyearStatementPool, extractLightyearDistributions, computeDistributionsProjection | Distribution planner and rebuild where used |
| Separate trade and distribution review modules | tradesFingerprint, tradesReviewCommands, distributionsFingerprint, distributionsReviewCommands | Respective planners and review paths |
| Separate application planners | planLightyearTrades, planLightyearDistributions | Investment tool handlers |
| Existing execution and recovery owner | executeLightyearJournalCommands | Keep locking and recovery together |

Redirect rebuild directly to these modules. Preserve distinct plan domains, source identities, verified EUR evidence, posting dimensions, FX replay and read-only rebuild. Keep journal execution and recovery together. Cover failure before create, deferred commitment, conflicting checkpoint, partial retry, journal-free conversion and successful recovery without duplicate creation. Do not change persisted pool keys or record formats.

## 7 · Independent improvements

**7a · Medium.** Derive guided membership in tool-catalog.ts and tool-profile.ts from one ordered dependency-free list, including manage_sale_invoice only for guided-sales where applicable. Keep catalog audience distinct from actual exposure and maintain fingerprint bytes. Factor repeated prompt eligibility only where semantics are identical. Server instructions need availability before registration. Keep internal handler capture separate from public filtering. Test setup, guided, guided-sales, standard, full and both lean and granular custom variants against real list responses, prompt references and next-action availability. Do not change the default.

**7b · Small per workflow or documentation change.** Share pinned eng/est OCR asset preparation, cache and SHA checks from `.github/workflows/ci.yml` with `publish.yml` before the release suite. Pass the verified `TESSDATA_PREFIX` to the test step itself. Keep one source for the pins and use it in the local gate below when available. Account for Node 22 CI, Node 24 publishing and the existing minimum-runtime job. Check cold and warm runs and a wrong checksum without publishing. Replace the stale tool count in ARCHITECTURE.md with a link to the generated snapshot. Correct the integration-test instructions in CLAUDE.md. Document single-instance lifecycle and the dependency rules. For future test moves, reduce the file’s existing ANY and untyped payload counts first and require zero new allowances in extracted files.

**7c · Implemented.** When CAMT next changes, break duplicate-identity ↔ marker-render-v1 by extracting the minimum shared definitions into a leaf. Preserve legacy marker bytes, truncation and parsing against historical fixtures. No marker upgrade in the move.

## Merge and rollback checklist

For every extraction, inventory named imports, re-exports, dynamic references, vi.mock/vi.doMock, spyOn and source-string tests in the same commit. Change mocks to the new module before removing old exports. Prove a synthetic call hits the intended mock and that reverting just the mock target fails. In particular retarget accounting-operations.test.ts:56 and tools/document-attachments.test.ts:3 at their respective moves. Keep old imports working only for an explicitly scheduled transition. Do not mask failures with a network fallback.

Use isolated synthetic stores with live integration disabled. Run focused tests on each commit and the full gate on the merge candidate. Do not refresh snapshots or raise allowances to silence failures. Disabling live accounting tests still allows network access. A cold OCR cache needs the pinned files and the packed runtime smoke test uses `npm install --prefer-offline`, which can fetch missing packages. Claim an offline run only when network access was disabled and the required caches were populated.

Use `npm test --` followed by the affected suites. Include src/server/connection-audit-scope.test.ts and src/server/connection-rules-scope.test.ts for lifecycle changes, src/architecture-boundaries.test.ts, src/architecture-graph.test.ts, src/plan-canonicalization.contract.test.ts and src/internal-mcp-delegation.contract.test.ts for structural changes, src/receipts and src/documents plus related tool suites for purchase changes, src/wise and src/tools/wise-import.test.ts for Wise, src/lightyear and src/tools/lightyear*.test.ts for investments, and src/tool-profile.test.ts, src/prompt-tool-surface.test.ts and src/tool-surface-contract.test.ts for registration.

Use `scripts/prepare-tessdata.sh` to prepare English and Estonian models for both CI and the tagged publish workflow. The same composite action runs on Node 22 in CI and Node 24 during release. Verify the action from CI before tagging. Exercise an empty cache, a warm cache and a corrupted cached file in a temporary directory. Require failure before any release command on a checksum mismatch. The stable-tag workflow stays gated. For a disconnected run, pass a populated cache directory as the script’s argument.

```bash
set -eu
export EARVELDAJA_INTEGRATION_TEST=false
TESSDATA_PREFIX=$(bash scripts/prepare-tessdata.sh)
export TESSDATA_PREFIX
npm run release:check
out=$(mktemp -d)
npm run measure:surface -- --output "$out"
diff -qr testdata/tool-surface "$out"
npm run measure:responses
git diff --check
```

`release:check` includes the test type ratchet. `measure:responses` reports differences. `context-budget.test.ts` enforces equality. Record the graph difference, focused results, skips and response budgets in each review. Reject unexplained contract or effect changes. Never use a real company to compare paths. Roll back in reverse dependency order, preserving pending intents, audit and plan state. Re-preview consumed approvals and reconcile uncertain writes before any retry.
