# Architecture Diagram

## Server lifetime and dependencies

Run one server instance per process. A server may switch between configured companies. Audit and accounting-rule lookups use the invocation's connection snapshot and generation. Switching away and back interrupts the invocation too. Restart the process to replace the server.

Keep registration at the edge. Run `npm run build && npm run check:architecture` to check the emitted static import graph for cycles. A separate reachability check follows re-exports and literal dynamic imports to tool registrars. The nine roots in `scripts/architecture-baseline.json` cover receipt operations, document operations, Wise decisions and Lightyear planning and rebuild. All nine must stay independent of registration. Type-only imports disappear at build time.

Shared plan serialization lives in `src/plan-canonicalization.ts`. Preserve the independent Wise approval digest and the API's independent verification of purchase invoice totals. For the investment module boundaries see the [Lightyear ownership map](docs/superpowers/plans/2026-12-13-lightyear-ownership.md).

## Checking a reviewed change at write time

The production RIK transport boundary is [src/api/rik-write.ts](src/api/rik-write.ts). BaseResource and ReferenceDataApi retain a GET-only view of the client. A resource method supplies an action and its typed input. The writer derives the request, business key and affected caches, then dispatches synchronously up to the HTTP call. Existing HTTP scheduling, rate limiting and retry rules still apply. The writer never retries on its own.

The shared attempt distinguishes success, definitive rejection and an uncertain outcome. Resource and reference caches remain separate. Transaction registration preserves the original rejection so TransactionsApi can decide whether a client change can be restored. An uncertain result requires a fresh observation, followed by another eviction of all affected caches. A later status alone cannot prove who registered the transaction.

To add a write, expose a resource method, extend the command mapping and add an independent wire and failure case in [rik-write.test.ts](src/api/rik-write.test.ts). Keep authorization, the final comparison of business data, response verification, compensation and audit records with their existing owners. Both the architecture check and unit suite check production source for direct transport access. See the [decision and limits](docs/write-layer-plan.md).

1. Use the same identity and amount rules in analysis, preview and execution. Preserve explicit conflicts when filtering candidates. Apply holds to every affected leg before selecting matches, including rows outside a display filter.
2. Bind the approved inputs to the write. Under the relevant lock, reload linked records first and the object being changed last. Compare the material fields and allow only the approved transition. A local lock cannot exclude external RIK edits.
3. Check uniqueness at the scope of the business reference. Lightyear balances use the pool key, while statement references cover the company. Wise split legs need evidence that they represent distinct movements. Missing history requires review.
4. Verify the result against independent evidence. For an invoice, recompute totals from the original quantities and prices and reconcile row tax with the header. Matching the outgoing PATCH alone can reproduce an arithmetic error.
5. Preserve each completed write, attempted registration, observed status and cleanup outcome separately. Carry those facts and the affected IDs into the compact result. An unknown outcome requires inspection before retry.

Regression tests should introduce a change between approval and mutation, assert which API writes actually occurred and check the next action offered in the guided view.

### Checking a whole transaction

Test equivalent inputs together. A change in representation must preserve the accounting result or produce an explicit review when evidence is lost.

| Workflow | Change the input | Check the result |
| --- | --- | --- |
| Wise | Reverse split rows, then retry with a partial export | Each stored payment and fee covers at most one matching leg. A tag and an amount match on the same transaction count once. |
| Invoice settlement | Split a payment across several lines for one invoice | The allocated cents reconcile to the bank amount. Net plus VAT matches gross and a zero VAT amount stays zero. |
| Lightyear | Interrupt a write between local records, then retry with a competing reference or changed journal | Recovery and normal booking agree on one journal identity. Conflicting evidence cannot replace an established ID or complete the pending trade. |
| Bank transfers | Reverse candidate order, swap currency direction or add a competing row after confirmation | A disputed row stays out of other pairs. Recheck both sides before deleting a duplicate. |
| Currency adjustments | Change a payment or add an FX journal after the first invoice in a batch | Stop before changing the affected invoice and report earlier writes. Include zero differences and cent corrections. |
| Invoice reports | Move the closing date across an invoice or payment date and repeat with a deleted invoice | The report reflects the requested date. A missing or ambiguous record must be visible when it affects coverage. |
| Transaction deletion | Repeat a single deletion as a batch, then simulate an audit write failure | Both paths require a fresh live draft. Report the deletion outcome separately from the audit warning. |

## Public tool catalog and profiles

See the [generated standard-profile snapshot](testdata/tool-surface/standard.json) for the exposed tools.

`src/tool-catalog.ts` is the exhaustive metadata authority for the full MCP tool surface. Every public registration carries its `ToolMeta` through `registerTool`; `PublicToolRegistrar` validates uniqueness, catalog coverage, reference integrity, and destructive-annotation parity, then filters only the real top-level server. Internal Accounting Inbox capture servers therefore continue to receive the full handler set.

`EARVELDAJA_PROFILE` resolves to `guided`, `guided-sales`, `standard`, `full`, or the legacy-flag-derived `custom`. The public boundary hides excluded tools, while runtime safety binds both the normalized profile and stable catalog fingerprint into execution plans and file references. Guided structured actions are projected before serialization: safe granular calls remap to merged facades; unavailable advanced or future calls become review-only proposals with `advanced_action_unavailable_in_profile` and only `get_setup_instructions` as an executable next action.

```mermaid
graph TB
    subgraph Client["MCP Client"]
        Claude["Claude / AI Assistant"]
    end

    subgraph Server["MCP Server (Node.js + TypeScript)"]
        Entry["index.ts → server/create-server.ts\nMCP entry point + bootstrap"]

        subgraph Tools["tools/ — MCP tools"]
            CRUD["crud-tools.ts\nBasic CRUD"]
            PDF["pdf-workflow.ts\nInvoice PDF"]
            OCR["receipt-extraction.ts\nReceipt OCR"]
            Bank["bank-reconciliation.ts\nTransaction matching"]
            CAMT["camt-import.ts\nISO 20022 parsing"]
            Fin["financial-statements.ts\nP&L, balance sheet"]
            Tax["estonian-tax.ts\nDividend / VAT"]
            Inv["lightyear-investments.ts\nTrade booking"]
            Inbox["accounting-inbox.ts\nFile scanner"]
        end

        subgraph Resources["resources/ — MCP read-only data"]
            Static["static-resources.ts\nChart of accounts, VAT"]
            Dynamic["dynamic-resources.ts\nCompany defaults"]
        end

        subgraph Core["Core Infrastructure"]
            Cache["cache.ts\nLRU 500, TTL 300s"]
            Auth["auth.ts\nHMAC-SHA-384 signing"]
            HTTP["http-client.ts\n~10 rps, 60s timeout"]
            Config["config.ts\nMulti-company credentials"]
            Audit["audit-log.ts\nlogs/*.audit.md"]
        end

        subgraph APIs["api/ — 7 resource clients"]
            Base["base-resource.ts\nGeneric CRUD + pagination"]
            Clients["clients.api.ts"]
            Products["products.api.ts"]
            Journals["journals.api.ts"]
            Transactions["transactions.api.ts"]
            PurchaseInv["purchase-invoices.api.ts"]
            SaleInv["sale-invoices.api.ts"]
            Readonly["readonly.api.ts"]
        end
    end

    subgraph External["External Services"]
        EArv["e-arveldaja API\nrmp-api.rik.ee/v1"]
        Registry["Estonian Business Registry\nariregister.rik.ee"]
        LiteParse["LiteParse OCR\nlocal server"]
    end

    subgraph Files["Local Files"]
        APIKey["apikey*.txt\nCredentials"]
        CSVs["Wise / Lightyear CSVs\nBank / trade exports"]
        PDFs["PDF / JPG / PNG\nReceipts & invoices"]
        AuditLog["logs/*.audit.md\nMutation history"]
    end

    Claude -->|MCP protocol| Entry
    Entry --> Tools
    Entry --> Resources

    Tools --> Core
    Resources --> Core

    CRUD & PDF & OCR & Bank & CAMT & Fin & Tax & Inv & Inbox --> APIs

    APIs --> Base
    Base --> Cache
    Cache --> Auth
    Auth --> HTTP

    HTTP -->|HTTPS| EArv
    OCR -->|HTTPS| LiteParse
    CRUD -->|lookup| Registry

    Config --> APIKey
    Bank & CAMT & Inv --> CSVs
    PDF & OCR --> PDFs
    Audit --> AuditLog
```

## Layer Summary

| Layer | Role |
|---|---|
| **Tools** | Domain logic — invoices, bank, tax, OCR, reporting |
| **API clients** | Resource-specific REST wrappers (CRUD + pagination) |
| **Cache** | In-memory LRU, auto-invalidated on mutations |
| **Auth** | Signs every request with HMAC-SHA-384 |
| **HTTP client** | Rate-limited, timeout-guarded outbound calls |
| **Config** | Multi-company credential loading & switching |
| **Audit log** | Append-only markdown log of all mutations |

## Runtime bootstrap decomposition

Server startup is composed from focused modules rather than one god-file. The
former `src/server-bootstrap.ts` is now a thin re-export barrel (kept only so
existing `./server-bootstrap.js` importers — `index.ts`, the tool-surface
fixture, `tool-profile.ts`, `elicitation.ts`,
and several contract tests — need zero churn). `createMcpServer` and
`buildSetupInstructionsPayload` are re-exported from it.

- **`src/index.ts`** — process entry point: installs the stderr tee and calls
  `createMcpServer()`, with top-level fatal-error handling. The stdio transport
  connect, `setLogger` wiring, and setup-mode startup credential import remain
  owned by the `createMcpServer` orchestrator (behavior-preserving: those steps
  are ordered against the connected server and the `connect:false` test seam).
- **`src/server/create-server.ts`** — the `createMcpServer` composition root:
  config loading + setup-mode detection, connection/audit initialization, the
  `McpServer` construction, the registration-order security boundary (scoping
  Proxy → public catalog/profile boundary → `wrapToolHandler`/`wrapResourceHandler`),
  transport connect, and startup messaging. Owns `buildApiContext`,
  `verifyImportedCredentials`, and credential storage-scope resolution.
- **`src/server/register-system-tools.ts`** — the multi-account / audit-log
  system tools (`get_setup_instructions`, `get_server_status`, `list_connections`,
  `switch_connection`, `get_session_log`, `list_audit_logs`, `clear_session_log`)
  plus `registerCredentialTools` and the cache-control tool, in exact order.
- **`src/server/register-domain-tools.ts`** — the full domain-tool surface,
  resources, and prompts, in the exact registration order (a documented
  security boundary).
- **`src/server/setup-mode.ts`** — setup-mode payloads/errors, the credential-
  blocked API proxy, and `buildSetupInstructionsPayload`, shared by the
  handler-wrapping machinery and the system-tool registrations.
- **`src/server/server-instructions.ts`** — the lean per-session `instructions`
  string (see Workflow prompt pipeline for where detailed guidance lives).
- **`src/runtime/connection-manager.ts`** — active-connection state creation and
  the atomic `switch_connection` core (generation bump + dual cache clear).
- **`src/runtime/invocation-scope.ts`** — the per-invocation `AsyncLocalStorage`
  snapshot store and the connection-scoped API context.
- **`src/runtime/audit-label-resolver.ts`** — resolve-on-first-use audit-log
  company-name labelling.
- **`src/runtime/runtime-context.ts`** — assembles and constructs the runtime
  safety context (plan / file-reference / operation-result / workflow-state
  stores + active-scope resolver).

The decomposition is strictly behavior-preserving: the tool surface, schemas,
instruction text, and responses are byte-for-byte unchanged
(`npm run measure:surface` / `measure:responses` show +0 on every profile).

## Opening balances

e-arveldaja's `/journals` API exposes opening balances as `operation_type=INITIAL`.
`loadJournalsWithOpeningBalance()` returns the original complete API journal set
and identifies its opening journal for status reporting. It never reads a local
opening register or prepends a synthetic journal. All financial reports,
statement comparisons and dividend checks share this loader. Annual cash flows
and closing detection exclude INITIAL journals as starting positions.

The selected journal retains its IDs, effective date, clients and dimensions.
Normal registration/deletion/date/client filters determine which amounts enter
figures. Draft, deleted or empty openings are disclosed; multiple active INITIALs
or malformed D/C amounts stop calculation for review. Nonzero opening postings
without a dimension remain in account totals and the unassigned dimension row,
while dimension reports disclose partial attribution and statement comparisons
skip the tolerance check. No INITIAL is a normal absence, not incomplete API
coverage.

The local parser, store and import tool are removed. Existing user
`opening-balances.json` files are neither read nor deleted. The independent
`statement-balances.json` store remains in the accounting-rules bundle.

## Workflow prompt pipeline

Review the affected prompts whenever a workflow, public field, approval step or tool profile changes. At each refactoring checkpoint, compare the rendered guidance with the actual responses in compact and full modes. Check what happens when results are ambiguous, incomplete or held, and verify that each proposed next action is available on that profile. Run `npm test -- src/prompt src/workflow-prompt-source.test.ts`. After editing workflow text, run `npm run sync:workflow-prompts` and `npm run validate:release`, then review the generated command diff.

For each review, try a complete case and a case with missing evidence. The first should reach the required approval without asking for known facts. The second should identify the exact gap, explain why it matters in the user's language and offer one practical next step. Check legal claims against the official provision applicable to the transaction date and company. Label internal controls separately. For example, [Raamatupidamise seadus § 7](https://www.riigiteataja.ee/akt/107012025012.pdf#page=4) covers source evidence. The server's approval card is a workflow safeguard.

The 16 workflow prompts and their `.claude/commands` slash-command twins are
generated by one pipeline, not hand-written per surface. The stages are:

**registry → workflow source → shared renderer → MCP prompts and slash commands**

1. **Canonical registry — `src/prompt-registry.ts`.** The single source of truth
   for every workflow prompt: its `name`, `slug`, description, feature
   predicate, sales-aware variants, and its argument schema.
   Every prompt argument is a string (parsed through `src/prompt-arguments.ts`),
   not numeric or boolean — a client always passes wire strings, and
   the registry parses them into typed values. Malformed values and undeclared
   arguments are rejected with a bounded MCP `InvalidParams` error.
2. **Workflow source — `workflows/*.md` via `src/workflow-prompt-source.ts`.**
   The prose body of each prompt lives in a Markdown file under `workflows/`,
   loaded by slug. Prompt **text does not live in `src/prompt-registry.ts` or
   `src/prompts.ts`** — those wire the pipeline; the words come from the
   workflow Markdown, with `E_ARVELDAJA_FEATURE_*` markers delimiting the
   **sales-aware variant** sections that are kept or dropped per deployment.
3. **Shared renderer — `src/prompt-surface.ts`.** Both surfaces share the safety
   wrapper and a 64,000-character budget. MCP rendering selects feature sections
   for the active tools and surrounds runtime data with a fresh per-call
   `E_ARVELDAJA_RUN_DATA` boundary. Static rendering retains the sections with
   instructions for checking tool availability.
4. **Output surfaces.** `src/prompts.ts` registers the **MCP prompts**.
   `npm run sync:workflow-prompts` generates the `.claude/commands/*.md` slash
   commands from the same Markdown sources and capability definitions.
   Static commands also state the registry's overall `requiredTools` gate:
   at least one required tool must be advertised before entering the workflow.
   Individual capability sections retain their all-required/unless conditions.

### Load-bearing safety claims the pipeline states

- **A plan handle is not user approval.** The shared wrapper states that a
  server-issued plan handle binds scope only; explicit human approval is
  recorded separately, and no data text can waive an approval gate before a
  mutation. A preview alone is never approval. Existing explicit approval
  remains valid for the same reviewed effects; changed effects need new review.
  Mutating workflows (CAMT, reconciliation, Lightyear, Wise,
  credentials) are one-attempt server plans with pre-mutation drift gates.
- **Opaque file references.** File inputs are exchanged as opaque `file_ref`
  handles bound to the runtime safety context, not raw filesystem paths, so a
  hostile filename never re-enters a later tool call as a live path.
- **Staged receipts.** In single-document booking, including the attended
  verified-reading flow (`EARVELDAJA_DOCUMENT_READING=1`), one explicit owner
  approval may cover create/upload and registration when the reviewed effects
  stay the same. Creation and confirmation are separate calls. Confirmation
  requires the scoped handle and an unchanged draft fingerprint. Bank links
  require explicit approval of the payment effects.
  Receipt-batch create-and-confirm reviews must show and obtain approval for
  every intended supplier creation, invoice registration, bank confirmation,
  distribution and client reassignment. The per-file effects are
  bound to the plan and paginated in `reviews`; guided readers request full
  detail and follow every cursor before approval.
  Standard/full pages retain up to 50 entries but shrink when the response
  would exceed the hard detail budget. Signed cursors use the actual next
  offset; a single oversized entry still fails explicitly rather than truncating
  approval evidence.
- **Dated VAT/tax metadata.** VAT facts (threshold, rates, effective/verified
  dates) are rendered from the canonical versioned metadata object in
  `src/estonian-tax-rules.ts`, so every prompt and command shows the same dated
  VAT metadata rather than a hardcoded rate.

### Process safety boundaries

`src/documents/purchase-invoice-lock.ts` shares one credential/connection-scoped
FIFO across automated purchase entry points. Its critical section includes the
final fresh duplicate scan and create/readback. Draft fingerprints are shared by
legacy and verified reading through the neutral
`purchase-invoice-draft-fingerprint.ts` helper (re-exported by
`purchase-draft-verification.ts`); a confirm
handle binds the reviewed draft material rather than only its ID. Reading also
binds the current tax, dimension and history decision notes.

The standard PDF workflow opts into this binding with
`require_confirm_plan:true`. After create/upload it reads the actual draft and
returns a scoped one-use confirmation handle only when verification succeeds.
The existing raw confirm tool accepts that `plan_handle`; guarded calls consume
it before business I/O and the API compares a final uncached draft fingerprint after its
other prerequisites, immediately before registration. A failed post-create
check retains the known invoice ID and prohibits automatic recreation. Legacy
handle-free calls remain available. The final GET and upstream register are
separate requests, so this does not provide an atomic compare-and-swap.
On an unverified connection the existing outer audit resolver may first read
company identity from `/invoice_info`; rejected plans still perform no invoice,
chart or registration request.

`src/banking/transaction-material-snapshot.ts` defines the common bank and linked
invoice material comparison used by intake, reconciliation and the final locked
`TransactionsApi.confirm` guard. Allowed client, status and item transitions name
exact before/after values. Known client writes remain visible in drift errors.
Own-transfer cleanup additionally proves the fresh pair against the actual source
registration journal. Receipt-ledger verification derives expected direction
independently of the posted bank side; unknown direction remains unverified.

`src/sales/create-recovery.ts` keeps uncertain sale-create intents in the runtime
safety context, partitioned by captured connection fingerprint and API base URL.
An uncertain POST preserves its client and blocks overlapping aliases. Owner
release follows a fresh scan, returns no create handle and retains mandatory
fresh scans for later prepares and executions.

These queues and recovery holds coordinate one server runtime. They do not
survive restart, coordinate separate processes or exclude web-UI edits. Fresh
reads reduce drift exposure but cannot eliminate the final server-side
GET-to-write race. Historical aging uses current payment status and exposes that
limitation rather than reconstructing historical settlements.

### Sync and validation

- `npm run sync:workflow-prompts` regenerates the `.claude/commands/*.md`
  mirrors from the workflow sources — edit the `workflows/*.md` source, then
  sync; never edit a mirror by hand.
- `npm run validate:release` checks set-equality across the registry, the
  `workflows/` sources, the `.claude/commands` mirrors, and the README workflow
  table (name set + declared count), so a drift between any surface fails the
  release gate.
