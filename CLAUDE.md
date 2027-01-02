# e-arveldaja MCP Server

TypeScript MCP server for the Estonian e-arveldaja (RIK e-Financials) REST API.
134 tools by default on the `standard` profile; opt-in `guided` / `guided-sales` expose 19 / 20 tools, and `full` exposes all 153. The prompt registry holds 17 workflow prompts (guided profiles register fewer — a prompt whose required tools are all absent is not registered) and there are 15 resources across 12 modules. Supports multiple companies/accounts.

## Quick Start

```bash
npm run build          # tsc -> dist/
npm run start          # node dist/index.js (stdio transport)
npm run dev            # tsx src/index.ts (development)
```

## Credentials

All `apikey*.txt` files are scanned from the working directory (where the server is launched). Multiple files = multiple connections (companies).

Credentials are loaded in this priority order (see `src/config.ts`):

1. **`EARVELDAJA_API_KEY_FILE`** env var pointing to a specific file
2. **Environment variables**: `EARVELDAJA_API_KEY_ID`, `EARVELDAJA_API_PUBLIC_VALUE`, `EARVELDAJA_API_PASSWORD`
3. **`.env` files** — local working directory first, then global config directory (`~/.config/e-arveldaja-mcp`)
4. **`apikey*.txt` files** — scanned from the working directory (import source, not long-term store)

The `apikey.txt` format:
```
ApiKey ID: <key_id>
ApiKey public value: <public_value>
Password: <password>
```

Set `EARVELDAJA_SERVER=demo` for the demo API (default: `live`).

### Multi-account (multiple companies)

Place multiple `apikey*.txt` files (e.g. `apikey.txt`, `apikey (1).txt`) next to the project.
Use `list_connections` to see all available accounts and `switch_connection` to switch between them.
Switching clears all cached data to prevent cross-company data leaks.
The active connection is in-process state: a server respawned by the MCP host starts on
`EARVELDAJA_DEFAULT_CONNECTION` (index or name; default 0, unknown values fail startup).
With 2+ connections every non-readonly tool gains an optional `connection` argument
(index or name); a mismatch with the active connection is refused (`connection_mismatch`)
before any API request. Pass it on every write in multi-company sessions (GitHub #61).
After a `switch_connection` every call admitted while the stop is armed (captured in its
snapshot as `pendingSwitch`) stops before its first RIK write (any non-GET) or plan-handle consume with
`owner_confirmation_required_after_company_switch` (both companies named, nothing sent, plan not spent)
unless that call carries `owner_confirmed_company_switch: true` (owner-only, after a fresh preview on that
company). A refusal is terminal for the whole call; only a confirmed call's successful write in the same
generation clears the stop, for later calls (GEAR S18; `assertWriteAllowedAfterSwitch`).
Threat model: it catches an agent that switched and carried on by mistake, not a forged flag, and holds
only within one running server process (restart, a second process and local files are outside it).
Connection names are unique: when two distinct credentials derive the same name
(e.g. `apikey.txt` + `apikey.TXT`, or `env-local` from two working dirs), later ones
in load order get a deterministic `-2`, `-3`, … suffix, so a name-pinned call is never ambiguous.

**NEVER commit `.env` or `apikey.txt` to git.** The `.gitignore` is configured to exclude them.

### Accounting-knowledge storage location

Company-specific booking rules (see `src/accounting-rules.ts`) are stored as an
Open Knowledge Format bundle. Two env vars control where it lives:

- **`EARVELDAJA_RULES_DIR`** — points to the bundle directory (OKF: one concept
  per `.md` file + reserved `index.md`/`log.md`). This is the recommended override.
  In this (default) bundle mode, a legacy `accounting-rules.md` found in the
  bundle's parent dir is migrated non-destructively into the bundle on first write.
- **`EARVELDAJA_RULES_FILE`** — opts into legacy single-file mode: rules stay in
  that one `accounting-rules.md` (no bundle, no migration). For people who want
  the old behaviour byte-for-byte. Only the Lightyear stores are kept too, in the
  folder `<rules file>.data`, each record stamped with its connection.

Without either var the default location is chosen by `chooseDefaultBundleStorage()`:

- If rules already live next to the project (an initialized `accounting-rules/`
  bundle or a legacy `accounting-rules.md` at `getProjectRoot()`), that location
  is kept in place — existing setups never move.
- Otherwise (a fresh / packaged install) the bundle defaults to the per-user
  global config dir — `getGlobalConfigDir()` (`~/.config/e-arveldaja-mcp/accounting-rules`
  or the platform equivalent), the **same convention credentials use** — so the
  knowledge survives reinstalls and is shared across MCP clients.

Set `EARVELDAJA_RULES_DIR` explicitly for a stable per-company path
(e.g. `~/.config/e-arveldaja-mcp/<firma>/accounting-rules`) when running several
companies. Concurrent writes from multiple MCP clients sharing one bundle dir are
serialized with an `O_EXCL` lock file at `<dir>.lock` (`withBundleLock()`).

Only the default per-connection hashed bundle is private to one company;
`EARVELDAJA_RULES_DIR`, `EARVELDAJA_RULES_FILE` and a kept-in-place project/global
root bundle are shared by every connection of the server. The rule-saving tools
(`save_auto_booking_rule`, `save_annual_report_account_rule`) say so at the point
of saving: `rule_scope: "this_company" | "shared"` (`describeAccountingRuleScope()`,
shared = not `isPerConnectionBundleStorage()`), plus a plain-language
`rule_scope_warning` when the store is shared and the server has more than one
connection. The save is never refused.

**Company-keyed default store** (`src/company-identity.ts`). The API has no
registry-code field, so the company's registry code comes from public registers:
(a) with `/vat_info.vat_number`: EMTA's KMKR query (the shared `src/emta-kmkr.ts`
lookup/cache) — the "Isikukood/registrikood" cell of the one active row, accepted
only with a valid 8-digit check digit (`isValidEstonianRegistryCode`, weights
1..7 then 3..9, mod 11), source `emta_kmkr`; (b) no VAT number: the business
register autocomplete (`GET https://ariregister.rik.ee/est/api/autocomplete?q=<name>`,
10 s, 256 KiB enforced while streaming, redirects refused) by `/invoice_info.invoice_company_name` — accepted automatically
(official register, owner decision) only when exactly one ACTIVE company (status
R/L/N; K = deleted excluded; historical names do not count) has a name exactly
equal after `exactCompanyName` (NFC, whitespace collapsed, trimmed, lowercased),
source `ariregister_name`. A name match is also refused when the company's own
client record carries another registry code (`ariregister_client_record_mismatch`;
an unreadable clients list is `client_record_unavailable`) or another mapped
connection on the same server has that code with a VAT number or another name
(`ariregister_conflicting_mapping`). (c) Anything else (none, several, only
deleted, name null, network failure) is unresolved: the per-key store stays,
with a reason (`unresolvedCompanyReason`) shown in the export notes. Never guessed.
The mapping fingerprint → `{server, registry_code, source, resolved_at,
vat_number, company_name}` is persisted in `<globalConfigDir>/company-identity.json`
(0600), written under `withBundleLock(<file>)` after a fresh re-read. A damaged
file (bad JSON, unknown version, an invalid entry, > 1 MiB) is logged and never
overwritten: its valid entries are still used, new connections stay unresolved
(`company_identity_file_unreadable`). A company already adopted in this process
is never dropped or switched (stores never change mid-process). Resolution runs
lazily at the tool-invocation wrapper in `create-server.ts`, only once a signed
request of that key got a 2xx answer in this process (`hasAuthenticatedSuccess`,
`src/api-health.ts`; startup metadata does not count, so stale keys never send
it), once per connection per process (an unresolved one is retried after 1 h);
hidden requests are `/vat_info`, then EMTA, or the business register plus the
clients list, never again once mapped. Rules reads never touch the network: the
company is adopted from the mapping file (`adoptedCompany`) at tool-call start.
A resolved company uses `accounting-rules/<company key>/`, company key =
sha256("company\0" + server + "\n" + regcode): plain 64-hex like a per-key dir
(domain-separated), because released versions (≤ 0.41.x) treat any other child
of `accounting-rules/` as a shared root bundle; its lock/staging siblings
(`<key>.lock`, `<key>.migrating`) match their scoped-name patterns too (pinned by
a test that runs the released `chooseDefaultBundleStorage`,
`src/__fixtures__/released-rules-storage.ts`). Legacy file:
`<globalConfigDir>/<company key>/accounting-rules.md`. First use copies
(non-destructively, under the company dir's lock and the source store's lock,
symlinks skipped) the most recently modified per-key store of any fingerprint
mapped to the same company into `<key>.migrating`, stages its legacy file inside
(`legacy-accounting-rules.pending`), writes `migration.json` (`kind: "company"`,
`company_key`, `source_scope`, `migrated_at`, `not_merged`), renames the staging
dir into place, then moves the legacy file out (finished on the next use after a
crash; a leftover staging dir is redone). The other per-key stores are never
merged and are reported as `storage_notice` in the save tools' `rule_scope`
answer and the export notes; so are a per-key store that appears after the
company store exists and a source store modified after `migrated_at`. A failed
migration keeps the per-key store for the whole process. Record stamps: new
writes carry `company:<key>`; reads accept that stamp, the current fingerprint
and every fingerprint mapped to the same company (so records survive key
rotation); every other stamp is still refused. Read caches key on the sorted
accepted-stamp list (`bundleRecordIdentityCacheKey`). `RULES_DIR` / `RULES_FILE`
/ kept-in-place root bundles are unchanged.

**Company data export / import** (`accounting_data_transfer`,
`src/tools/accounting-data-transfer.ts`; standard/full, workflow group, no
opt-out flag): `file_path` must be absolute in both modes
(`file_path_not_absolute`). `mode: "export"` writes one new `.json` file (`file_path` under
the allowed roots, `O_EXCL`, 0600; `output_exists` if present) with header
`{format: "e-arveldaja-mcp-company-data", version: 1, exported_at, server,
company: {name, registry_code, registry_code_source (`emta_kmkr` |
`ariregister_name` from the mapping, else `client_record` best effort), vat_number, tax_refnumber},
source_identity, rule_scope}` and `files`: every transferable rule file of the
active bundle (`isTransferableRuleFile`: index/log, `auto-booking/*.md`,
`owner-expense/policy.md`, `annual-report/{settings,liability-classification,cash-flow-category}.md`
— other connections' hashed subdirs are never included) plus the state
stores (`statement-balances.json`, `receipt-attachment-digests.json`,
`camt-review-acknowledgements.json`, `limited-vat.json`,
`lightyear-usd-pool.json`, `lightyear-trade-history.json` (both read-only evidence through version 0.64),
`lightyear-cost-method-periods.json`, `lightyear-movement-list.json`, `lightyear-account.json`)
holding only this connection's records, unstamped.
`mode: "import"`: strict schema (echoed values strictly shaped: ISO `exported_at`,
`https://` `server`, 8-digit `registry_code`, plain VAT/tax numbers; the
`company_mismatch` reason is sandboxed), 16 MiB cap, known relative paths only
(`import_path_refused`), per-store record shape check; `compareCompanyIdentity`
refuses `company_mismatch` when any identifier both sides have differs or none
of equal registry code / equal tax reference number / equal name on the same
server holds. Dry run lists per file `new | identical | differs | skipped`
(index/log are regenerated/kept), sandboxed row-level diffs and `imported_text`
for new or differing rules. Show these to the owner before approval. An
incomplete preview (over 4000 characters, 200 changed rows or 200 detailed
files) holds only the affected files as `rule_preview_incomplete` even if
named for replacement. The dry run names these in `notes` and shows state
record counts, issuing a `plan_handle` bound to the file digest, the args and a
digest of the touched local files; execute re-checks both under `withBundleLock`
(`plan_drift`). A differing rule file is replaced only when named in
`apply_rule_files`. An imported booking rule whose supplier match and category
a local file of another name already holds is compared with that file
(`local_file`) and replaces it, so the two never compete; several such files,
here or in the export, hold it. An export without a registry code, tax reference number or company name is
refused (`company_not_identified`). A state store with existing records for this connection is
held (`state_store_exists`) unless named in `replace_state_stores`.
The three current Lightyear stores move as one group. Naming any one replaces all three.
A missing movement list clears the previous reading. `lightyear_write_unfinished` blocks
replacement while a local write is unresolved. Older pool and trade records import only into
empty stores. A conflicting method on a live trade still holds new bookings. Imported
state records are restamped to the active connection; other connections'
records stay. Single-file mode refuses (`bundle_storage_required`). An export
from another API server (demo vs live) has its state stores held
(`state_store_server_mismatch`, not lifted by `replace_state_stores`); its rule
files can still be imported. A `rule_scope: "shared"` export imported into a
company's own store gets a warning note listing the rule files. The import is
not atomic (files are written one by one); every import answer says to rerun the
dry run to see what is in place after an interruption.

### Document interpretation

Maintain one Markdown file per layout under `knowledge/ee-documents/` and one synthetic case in `src/ee-document-layouts.test.ts`. The strict JSON header between `---` lines is validated by `src/ee-documents.ts`. Set `registry_code` to a verified Estonian registry code or null. Use alternative literal names and mandatory literal markers. The body explains the reading in Estonian. Only fixed review hints reach MCP output. VAT guidance uses the active status and defers uncertain dates to review. See README for the company override format.

The batch holds recognized travel tickets, including plain Sõidupilet and Sõidupilet/Arve. Direct PDF and verified reading refuse them. Guided prepare and create require the same explicit owner confirmation of company payment. Keep the ticket reading bound to the reviewed plan and recheck under the purchase document lock. Bank text never proves the payer. Show ledger matches as candidates for comparison only. The one exception is a proven byte match (fresh SHA-256 of a live invoice's current attachment): the batch reports the ticket `already_attached` and guided prepare blocks with `travel_ticket_already_attached` (no payer question, no plan handle). Either way nothing is written. Owner-facing batch text names no tool, argument or profile. A held row carries `travel_ticket_hold.code`. Keep the generic detection, QR and footnote checks independent of knowledge files.

### Opening balances (algbilanss)

e-arveldaja's REST API exposes "Algbilansi kanded" as `operation_type=INITIAL`.
`loadJournalsWithOpeningBalance` identifies the opening journal in the original
API journal set, preserving IDs, dates, clients, postings and dimensions. It never
synthesizes or prepends a second journal. All balances, statements, annual reports
and dividend checks use that same API data. INITIAL journals are starting
positions, never cash flows or year-end close candidates.

Registration, deletion, date, client and dimension filters still apply. A draft,
deleted or empty opening is disclosed without applying its amounts; multiple
non-deleted INITIAL journals or malformed D/C amounts fail for manual review.
Missing dimension attribution is disclosed without dropping account-level totals.
If no INITIAL exists after a complete API read, there is simply no opening entry;
this is not an API coverage failure.

The local parser, store and `import_opening_balances` tool have been removed.
Existing `opening-balances.json` user files are untouched and no longer read.

### Cash-flow report

The annual report retains the indirect method (`indirect-evidence-v2`). Its
per-journal profit, depreciation and working-capital bridge removes proved
noncash and nonoperating components exactly once. Investing and financing use
actual cash receipts/payments, with FX shown separately. A complete result needs
both the bridge and independently classified cash movements to agree; unresolved
amounts remain visible with gross totals and `requires_review`, never a plug.

Supplier/customer invoice chains require exact transaction item references to
registered invoice journals and matching transaction/posting amounts, direction,
accounts and dimensions. A homogeneous operating source proves the cash-flow
purpose even when the invoice was booked after payment or historical invoice
capacity is unavailable; classification does not certify the invoice's open
balance. Invoice-capacity safeguards still apply to capital and mixed sources.
An unrelated customer's clearing cannot veto a proved operating payment.
A payment booked straight to a settlement account names no invoice: it is
operating unless equipment, a loan or another non-operating item is open on that
account for its client (any client when it has none), whatever the dates. Linked
payments of the period settle such an item; one from an earlier period counts
only as far as the client's balance on the account was still open at the start,
and in full when the opening entry has a payable without a client there.
Liability working capital is 22xx (customer prepayments), 23xx and 25xx–27xx.
24xx (group/related/other payables) is trade debt or a loan by nature: it is
`unclassified` unless a `cash_flow_category` rule says `operating` (then it also
enters both bridges) or `financing`; `isLiabilityWorkingCapitalAccount` is the
single decision both bridges use. A rule-less 24xx account with cash movements
gets a `cash_flow_account_reviews` entry (Estonian when-to-choose guidance and
the `save_annual_report_account_rule` call to make, file row as fallback). That
tool (annual-report group, standard/full) writes `cash_flow_category` and
`liability_classification` rows into the same table the readers parse (bundle
concept file or single-file section), after checking the account against the
active chart (cash flow: Varad/Kohustused/Omakapital; liability: Kohustused).
Re-saving the same value is `unchanged`; a different value reports old → new.
Exact invoice plus direct operating-account distributions are supported when
their signed amounts and account/dimension slices cover the registered cash
movement completely. Realized FX within an operating payment follows that
payment rather than becoming a separate cash revaluation.

Reads are selective and bounded to 500 transaction details, including exact
internal-cash plus external distributions. Proven internal cash legs are
eliminated; only the external portion contributes to cash flows. Partial mixed
capital invoices, shared VAT allocation and missing evidence remain unresolved.
Homogeneous capital payments include VAT in gross investing cash; a proved
investment-principal/FX-result bundle uses actual cash without a duplicate FX
effect. Principal/result proof requires a genuine nonzero asset principal,
compatible asset/result family and the correct signed cash direction. It
preserves securities acquisition fees and conventional fixed-asset disposals,
including chart-proved accumulated-depreciation reversals and zero book value.
An increasing asset plus income does not establish sale proceeds. Rejected
bundles cannot fall through into a generic complete classification. Unsupported
financing-principal/FX bundles require review; ordinary operating interest and
fees retain their category. Capital-invoice evidence must bind source, item and
payment to the same account/dimension and signed slice; an unsupported single
invoice with multiple settlement dimensions remains unresolved.

Malformed evidence keeps review status but retains every independently valued
cash receipt/payment and identifies unvalued cash separately. Foreign raw units
are never substituted for EUR, and INITIAL never becomes an external movement.
Proven received interest/dividends use the operating
default; ambiguous result-only accounts (3820/7100/7110/8330/8335) require review
without principal evidence or an explicit account rule. Standard 1420/1430
receivables retain their operating default. Explicit account rules take
precedence. Public provenance lists are capped at
500 rows with full counts/totals; pure calculation evidence remains uncapped.

For financial periods beginning in 2018–2026 the pinned standard is [RTJ 2](https://www.fin.ee/sites/default/files/documents/2020-10/RTJ%202%20N%C3%95UDED%20INFORMATSIOONI%20ESITUSVIISILE%20RAAMATUPIDAMISE%20AASTAARUANDES.pdf),
paragraphs 37–44 (indirect corrections, gross investing/financing and cash FX).
For periods beginning on or after 2027-01-01 use the [new RTJ versions](https://www.riigiteataja.ee/akt/124072026006), including RTJ 2.
The effective date was verified on 2026-12-24. The new RTJ 2 paragraph numbers have not been verified.
Opening balances are maintained in e-arveldaja. Statement-closing snapshots
(`statement-balances.json`) retain their separate connection-scoped bundle store.

### Tool exposure (per-session token cost)

`tools/list` is loaded into the client context on every session, so the tool
surface is a fixed per-session token cost. Eight env flags control optional
parts of the surface (see `getToolExposureConfig()` in `src/config.ts`):

`EARVELDAJA_PROFILE` selects one of four profiles. `guided` has 19 daily bookkeeping tools. `guided-sales` adds `manage_sale_invoice` for reading, preparing, creating, updating, deleting, confirming, invalidating, sending and recurring sales invoices, including finding or creating the customer (20 tools in total). The default `standard` profile has 134 tools. `full` includes all 153 tools, including granular and setup tools and `get_workflow_page`. Any explicitly set legacy exposure flag selects `custom` and preserves the flag combination below. The profile and catalog fingerprint affect both plan and file references. Restart and obtain a fresh preview after changing them.

`EARVELDAJA_READ_ONLY=1` filters the selected profile at `PublicToolRegistrar` to the explicit ledger-read allowlist in `src/read-only-mode.ts`. Separately, every `HttpClient` refuses non-GET RIK requests before sending (`read_only_mode`). Workflow prompts and startup credential import are disabled; the flag does not make the local filesystem or credentials read-only. Unset, the profile surface and write behavior are unchanged.

The guided surface is sized for routing clarity, not token cost (per-tool measurement shows no cost cliff at 20). The **≤ 20** figure is a target, not a hard wall: 21–24 is a deliberate-exception band (allowed only with a recorded `CHANGELOG` rationale when no existing tool can absorb the capability), and 24 is the hard backstop above which the surface must be redesigned by merging tools rather than adding. Before adding any guided tool, apply the add/don't-add criteria in [`docs/guided-tool-policy.md`](docs/guided-tool-policy.md) — prefer a new `mode` on an existing façade, a `continue_accounting_workflow` continuation, or `standard`/`full` placement (as with `get_server_status`) over growing the daily surface.

`EARVELDAJA_DOCUMENT_READING=1` is not an exposure flag: it adds the opt-in verified-reading modes `read` / `verify` to `process_accounting_document` (create and confirm route on the reading-domain handle), so no tool count and no profile changes (guided stays 19). Off, the tool's schema and description are byte-identical. The workflow guidance for the reading path is carried by the flag-gated tool description and the `read` / `verify` / `create` outputs, not by `workflows/book-invoice.md` (prompt feature sections are tool-gated, and the flag adds no tool).

Lost dot-leader values (`text_layer_value_lost`): liteparse < 2.21.2 dropped the value painted after a dot leader (Google Cloud invoices; upstream #622, fixed in 2.21.2; floor `^2.26.0`). The hold stays as the safety net: whichever cell lost its value (a date, number, billing ID or total), the card asks the owner to type the invoice date and the invoice number (§5.3); a lost amount is still caught by the amount checks, not typed. With the number lost and the date printed, `verify` skips only the number binding; `create` binds the booking again on the typed number and runs every duplicate scan on it. The image-crop transcription path (`lost_value_reading`, crops on `read`, server-OCR agreement) was removed in 0.43.0; the synthetic tripwire `src/__integration__/lost-value-image.test.ts` fails loudly if liteparse loses such values again. A read invoice number whose evidence line starts with a lost cell's own label of at least two words followed by the number (Google's header `Arve number: …`; `printedUnderLostLabel`), with no other hold on the field, gets a confirm row instead of the typed row (audit `text_layer_number_kept_under_label`); the date never takes this route. Signature lines: before the hold is raised, `readingPacketOf` (`src/tools/document-text-hazards.ts`, used by every path that checks the hold) renders each lost row's full-width band and OCRs it. The band comes from `leaderRowBand`: the row is unique on its page, the band runs from two row heights (the tallest row item) above it to 0.4·h below, at most 6 rows on 2 pages, and each lost cell is bound to its own label item. `ocrItemsOnPage` maps OCR words to page points using the OCR's extent (`OcrPngResult.size`) over the crop's real rect (`croppedPixels`). `leaderRowIsBlank` clears the row only when both hold:
- OCR read each cell's last label word on that label item, on the row;
- every OCR item is accounted for. Host = the item under the OCR item's centre; a number keeps its sign and punctuation and gets no slack. "On the leader" means the host holds a leader run (a combined label+leader item counts wholly), the box reaches into such an item, or there is no host. On the leader, only the host's label words (counted) pass; a number, any other word, or punctuation other than leader glyphs holds, unless the item is a smudge (< 0.2·h, confidence < 0.5, no digit). Off the leader, a word must be the host's word (counted), or have no digit and not be only look-alikes. Each lost cell is bound to its own leader run (`lostLeaderRunIndex`); the row's items must hold the line's runs one for one.

Cleared rows go to `blank_leader_lines`. The digest is unchanged, but the reading plan binds the set: a different set at create is `packet_changed`, and the audit records `blank_leader_lines`. Any failure keeps the hold. Owner-accepted gaps: a digit-free lost value over printed text can be cleared, and OCR that skips a value entirely while reading every label is not detected. Off with `EARVELDAJA_READING_LOST_VALUE_IMAGES=0` (the name is kept from the removed image path) or `EARVELDAJA_LITEPARSE_OCR_ENABLED=false`; a remote OCR server (`EARVELDAJA_LITEPARSE_OCR_SERVER_URL`) is accepted as the server check (owner decision). Unusual page geometry (`/Rotate`, `/UserUnit`, a non-zero MediaBox origin, a CropBox differing from the MediaBox or any CropBox in a PDF with several page sizes, an indirect box, encryption, more than 256 or 32 MB of object streams; `pdfPageBoxRefusal`, name escapes decoded) and a page over 40 Mpx at 300 dpi get no band crop (the row stays held).

Page coverage (#65): every heuristic intake path (`receipt_batch`, `extract_pdf_invoice`, `process_accounting_document` prepare) gets `page_coverage_incomplete` from `textHazardSignals` when `pageCoverageGap(parsed)` finds a source page (liteparse `totalPages`, counted before page selection) that was not returned or failed (`pageErrors`, defensive: the parser does not set `continueOnPageError`, so a page failure fails the whole parse); the detail `page_coverage` names them. It is in `CREATION_GATING_EXTRACTION_SIGNALS`: the batch holds the file, `process_accounting_document` prepare makes it a blocker (no plan handle) and its `create` re-checks the parse of the snapshot it uploads, the granular extract warns, `create_purchase_invoice_from_pdf` refuses on a parse of its upload snapshot before any write (no draft, no confirm handle), and the owner-expense continuation (`prepare_action` / `execute_review_action`) refuses a receipt carrying the hold. A page selection that still returns every page is complete. Verified reading keeps its own packet holds.

Narrowed false holds (live rebuild 2026-12-19): `foreign_currency_marker` counts a non-€ currency symbol (`\p{Sc}`) only within two words of a number in its cell (its own word included: `$12`, `US$ 5`, `12,00 £`) or in a header-like position (`($)` / `[£]` as its own word, as in "Amount ($)", or a cell holding only the symbol), and never a run of the same symbol (`$$123456`, an Elron ticket's QR payload; `currencyScan`, `src/document-reading-tokens.ts`); ISO codes and letter symbols are unchanged. A reverse-charge footnote body `[n] …` is also recognised when the earlier row prints the marker after a space in the rate's own item (`0% [1]`, `isReverseChargeFootnoteBody`), so it no longer binds the leading digit of the footer's invoice id below it as VAT (Anthropic, VAT 9 on a 0% invoice).

More extraction holds (no extracted value is changed): `non_invoice_heading` (creation-gating; a prepayment / proforma / order-confirmation / reminder heading in the first eight lines), `invoice_date_ambiguous` (creation-gating; a slash date with both parts ≤ 12 and different, unless other slash dates prove day-first), `invoice_number_ambiguous` also when the fallback number's label names a customer, client, contract, order, PO or registered number, and the medium signal `domestic_reverse_charge_phrase_unverified` (reverse-charge wording with a matched supplier of country EST or an EE VAT number, gated in every mode).

OCR documents (#65 part 3, `src/tools/receipt-extraction.ts`): rules that apply only when most text items carry an OCR confidence (`isOcrDominant`; for the shared text hazards, `ocrDominantPages` of the packet), so text-layer PDFs are untouched (native replay and field evidence identical). A lost/moved decimal point (`isOcrDecimalShiftOf`: same digits ×10/×100/×1000) is repaired only when two printed amounts confirm the third (`withOcrDecimalShiftRepaired`: final net + VAT = gross and the other two labelled amounts printed and equal; or another total label printing net + VAT exactly); never from one amount. Standalone zero-led OCR digit words ("0041", "050") are no amounts (layout and text path; a thousands group such as "2 000" is kept, `OCR_STANDALONE_ZERO_LED_RE`); a lone em dash before an amount on an OCR page without a credit word is no sign, only on lines without a total/gross/VAT label (`isOcrRuleDash`). Field gate: `low_field_ocr_confidence` (detail `low_field_ocr_confidence_fields`) when the `field_provenance` word of the gross, VAT or invoice date has confidence < 0.65 (`LOW_FIELD_OCR_CONFIDENCE_THRESHOLD`); the date word is located by its printed form (`findTextItemForDateValue`, also split over same-row words). It holds only in `receipt_batch` and the accounting inbox; `process_accounting_document`, `extract_pdf_invoice` / `create_purchase_invoice_from_pdf` warn, and the owner-expense `prepare_action` returns `low_field_ocr_confidence_warning` (the caller supplies the values there). An OCR gross/VAT whose word is not located gets an `ocr_field_word_not_located` note, no hold; the invoice number below 0.85 only adds the `invoice_number_low_ocr_confidence` extraction note (owner rule: one-glyph slips never hold). Thresholds were picked on 40 synthetic scans + 40 photos of the truth corpus (private `p2-batch/p3-report-2026-12-11.md`); regression fixtures in `src/tools/receipt-ocr-amounts.test.ts` are synthetic.

Field evidence (#65 part 2, same file): the text selection of the invoice number, invoice date and due date passes on the label pattern that won (`selectDates`, `extractInvoiceNumberCandidates` → `LabelledSelection`), and `bindSelection` finds that label with that value in the layout (beside it on one row, or below it in the same column when the text prints it below). It binds only when the layout shows exactly as many copies as the text and no other copy of the value in the same column is nearly as close to the label; otherwise `label` is absent, and `pageNum` / `bbox` are given only for a date printed once. `field_provenance` of these three fields carries `label` (`text` = fixed label words, `bbox`), `text_origin` (`native` | `ocr`) and `fallback: true` (unlabelled date, bare "nr", file-name number); `due_date` has an entry. Location only: no value changes, `source` is computed as before (the verified-reading check trusts `label` sources), and the invoice date's `confidence` stays the weakest copy's, so `low_field_ocr_confidence` holds exactly the same documents. Different dates at one explicit label add a note (`invoice_date_labels_disagree` / `due_date_labels_disagree`), never a hold.

Payment reference on the reading path: `ref_number` and `notes` are refused arguments; `verify` derives the viitenumber from the packet (`src/document-reading-reference.ts` `printedPaymentReference`: an Estonian label `Viitenumber`/`Viitenr` followed on the same line by a whole-token 2–20-digit number with a valid 7-3-1 check digit, `isValidEstonianReferenceNumber` in `src/ref-number.ts`; English `Reference` labels are not read). Exactly one distinct value is bound as the booking's `ref_number` (`bank_ref_number` on the draft, covered by the fingerprint, drift and readback checks); several distinct values bind nothing and `verify` returns `payment_reference_note`.

`get_server_status` is a compact read-only tool (version, active profile, any active point-of-use release notices, and `auth_brakes` — per-server 401 brake state `cooldown_until` / `distinct_connections_401`, present only while unexpired 401s (last 60 s) or a cooldown are present) registered unconditionally like `get_setup_instructions`; it needs no credentials and belongs to no opt-out group, so it is visible in `standard`/`full` (and setup mode) but not the guided surfaces. The fixed per-session `instructions` string is kept lean (built in `src/server/server-instructions.ts`, under 1.5 KiB; its entry-point tool names are profile-aware — the guided façades on `guided`, the granular entry points on `standard`): detailed VAT / bank-direction / reporting guidance lives in the owning `workflows/*.md` prompts, and the v0.22.0 incoming-direction regression advisory is a point-of-use release notice (`src/server/release-notices.ts`) surfaced only at the start of the affected bank flows, not in the global text.

- **`EARVELDAJA_DISABLE_LIGHTYEAR=1`** — do not register the Lightyear
  investment tools (`book_lightyear_*`, `parse_lightyear_*`,
  `lightyear_portfolio_summary`, `save_lightyear_booking_frequency`) or the `lightyear-booking` prompt. Use when
  the company does not track investments. Default: Lightyear is enabled.
- **`EARVELDAJA_EXPOSE_GRANULAR_TOOLS=1`** — also register the 10 granular
  constituent tools whose functionality is fully covered by merged mode-based
  entry points: `reconcile_transactions`, `auto_confirm_exact_matches`
  (→ `reconcile_bank_transactions`), `parse_camt053`, `import_camt053`
  (→ `process_camt053`), `scan_receipt_folder`, `process_receipt_batch`
  (→ `receipt_batch`), `classify_unmatched_transactions`,
  `apply_transaction_classifications` (→ `classify_bank_transactions`),
  `resolve_accounting_review_item`, `prepare_accounting_review_action`
  (→ `continue_accounting_workflow`). Default: hidden — the merged tools keep
  routing to the same handlers internally, so no functionality is lost.
  `reconcile_inter_account_transfers` is not granular-gated and stays registered
  on `standard`/`full`; the merged `reconcile_bank_transactions` also executes
  inter-account transfers via `mode="execute_inter_account"` (the only route on
  the guided profiles).
- **`EARVELDAJA_DEFAULT_CONNECTION=<index|name>`** — connection a freshly started
  server activates (default: index 0). An unknown index/name fails startup rather
  than silently using index 0. Pair with the per-call `connection` guard argument
  that multi-connection servers add to non-readonly tools.
- **`EARVELDAJA_EXPOSE_SETUP_TOOLS=1`** — also register the credential-management
  tools (`import_apikey_credentials`, `list_stored_credentials`,
  `remove_stored_credentials`) when the server already has configured
  connections. They are always registered in setup mode (no connections) and
  hidden by default once credentials exist, since they are only needed to add or
  rotate credentials. `get_setup_instructions` is never gated, so the agent can
  always explain how to add a connection (set this flag to add a second company
  without a restart).

The next five are opt-out feature-group flags (default enabled; the group is
registered unless the flag is set). They cut the surface for a lean deployment
without changing the default:

- **`EARVELDAJA_DISABLE_TAX_TOOLS=1`** — do not register the Estonian tax
  helpers (`check_vat_registration_threshold`, `prepare_dividend_package`,
  `create_owner_expense_reimbursement`, `check_tax_free_limits`, `limited_vat`, `check_foreign_tax_credit`) and the
  VAT-threshold prompt. The statutory tax-rules advisory layer used by
  `suggest_booking` is unaffected — only these six tools are unregistered.
  Use when the deployment never runs VAT-threshold/dividend/reimbursement/
  tax-free-limit workflows. Saves ≈1.5k tokens.
- **`EARVELDAJA_DISABLE_REFERENCE_ADMIN=1`** — do not register the reference-data
  administration tools that create, update, or delete configuration:
  `create/update/delete_bank_account`, `create/update/delete_invoice_series`,
  `update_invoice_info`, and the single-record `get_bank_account` /
  `get_invoice_series` reads. The `list_*` / `get_invoice_info` / `get_vat_info`
  reads stay registered so the agent can still inspect the configuration. Use
  when the chart of accounts, bank accounts, and invoice series are already set
  up and managed in the e-arveldaja UI. Saves ≈1.7k tokens.
- **`EARVELDAJA_DISABLE_ANNUAL_REPORT=1`** — do not register the annual-report /
  year-end tools (`prepare_year_end_close`, `generate_annual_report_data`,
  `execute_year_end_close`, `save_annual_report_account_rule`). Use for the bulk of the year; re-enable at closing
  time. Saves ≈0.8k tokens.
- **`EARVELDAJA_DISABLE_SALES=1`** — do not register the sales-invoicing side:
  the 11 sale-invoice tools (`list/get/create/update/delete/confirm/invalidate_sale_invoice`,
  `get_sale_invoice_delivery_options`, `send_sale_invoice`,
  `get_sale_invoice_document`, `get_sale_invoice_xml`),
  `create_recurring_sale_invoices`, and the accounts-receivable report
  `compute_receivables_aging`. The accounts-payable report
  `compute_payables_aging` and all purchase-invoice tools stay. Use on a
  purchase-side-only bookkeeping deployment. Saves ≈2.7k tokens (13 tools).
- **`EARVELDAJA_DISABLE_PRODUCTS=1`** — do not register the product-catalog tools
  (`list/get/create/update/deactivate/reactivate/delete_product`). Products are
  the sale-invoice line-item catalog (not used by purchase invoices), so a
  `DISABLE_SALES` deployment usually sets this too — but the flags are
  independent. Saves ≈1.3k tokens (7 tools).

Standard exposes 134 tools including `run_accounting_report`. The legacy custom profile starts at 133 without this report tool and drops to 126 with `DISABLE_LIGHTYEAR`.
`EXPOSE_GRANULAR_TOOLS` adds the 10 granular tools, `EXPOSE_SETUP_TOOLS` the 3
credential tools; enabling both (with `full`'s `get_workflow_page`) raises it to the full 153. The five opt-out
group flags trim the default further — `DISABLE_TAX_TOOLS` (−6),
`DISABLE_REFERENCE_ADMIN` (−9), `DISABLE_ANNUAL_REPORT` (−4), `DISABLE_SALES`
(−13), `DISABLE_PRODUCTS` (−7) — so a lean purchase-side-only deployment with
every disable flag set (incl. Lightyear) lands at 87 tools. (The former
`prepare_accounting_inbox` / `run_accounting_inbox_dry_runs` tools were
exact aliases of `accounting_inbox` `mode="scan"` / `mode="dry_run"` and have
been removed — use `accounting_inbox` with the matching `mode`.)

`recommend_workflow` filters its suggestions to the registered surface, so it
never names a tool an opt-out flag has dropped (and it hides a whole workflow
whose tools are all gated, e.g. `lightyear-booking` when Lightyear is off). The
MCP workflow prompts are profile- and exposure-aware too: `registerPrompts`
derives the registered tool set (`promptToolAvailability` in
`src/prompt-registry.ts`, the same derivation the server `instructions` use),
renders a `workflows/*.md` feature section only when its tools are registered
(e.g. the `standard` granular flow vs the `guided` façade flow, the `sales`
extension), and does not register a prompt whose `requiredTools` are all absent
(e.g. `lightyear-booking` / `new-supplier` on `guided`).
`src/prompt-tool-surface.test.ts` pins, for every profile, that rendered
prompts and instructions name only registered tools. The static
`.claude/commands/*.md` mirrors are profile-agnostic: they contain every
section, each wrapped in a capability condition ("run only when these tools are
advertised …") so the agent skips sections whose tools are not in `tools/list`.

## Authentication

HMAC-SHA-384 signing (`src/auth.ts`):
- Message: `{keyId}:{utcTime}:{urlPath}`
- Signature: `BASE64(HMAC-SHA-384(message, password))`
- Headers: `X-AUTH-KEY: {publicValue}:{signature}`, `X-AUTH-QUERYTIME: {utcTime}`
- Every e-arveldaja request also sends `User-Agent: e-arveldaja-mcp/<version>` (`USER_AGENT`, `src/http-client.ts`; not signed, no user or company data)
- Signing uses the URL path only (no query params)

## API Endpoints (RIK e-Financials v1)

OpenAPI spec: `GET /openapi.yaml` on the API server. HTML docs: `/api.html`.

### Action endpoints
- **Confirm/Register**: `PATCH /{entity}/{id}/register` (not `/confirm`)
- **Invalidate**: `PATCH /{entity}/{id}/invalidate`
- **Reactivate**: `PATCH /clients|products/{id}/reactivate`
- **Deactivate**: `PATCH /clients|products/{id}/deactivate`
- **Deliver sale invoice**: `PATCH /sale_invoices/{id}/deliver` (not `/send_einvoice`)

### Document endpoints
- **User-uploaded docs**: `GET/PUT/DELETE /{entity}/{id}/document_user` (PUT to upload, not POST). Implemented generically on `BaseResource` (`getDocument`/`uploadDocument`/`deleteDocument`, keyed on `basePath`) and exposed by the entity-agnostic tools `attach_document` / `get_document` / `delete_document` (`entity_type` ∈ purchase_invoice, sale_invoice, journal, transaction) in `src/tools/document-attachments.ts`. RPS requires a source document on every entry, so manual journals and directly-booked bank transactions can carry one too — `find_missing_documents` flags those that don't. PUT replaces an existing document, so `attach_document` checks first and refuses with `document_exists` unless `replace_existing: true` (tool is destructive). A lost upload answer is never retried blindly: `uploadDocument` reads the slot back (same bytes = done, still empty after a dropped connection = sent once more, another file or a failed read = outcome unknown).
- **System-generated sale invoice PDF**: `GET /sale_invoices/{id}/pdf_system` (tool `get_sale_invoice_document`)
- **System-generated sale invoice e-invoice XML**: `GET /sale_invoices/{id}/xml` (tool `get_sale_invoice_xml`) — the structured machine-readable e-arve, distinct from the human-readable PDF

### Sale invoice numbers (live 2026-12-22)
- RIK does not number sale invoices: `number_suffix` empty, null or missing gives 409 ("Please fill required field number_suffix").
  The number is `number_prefix` + `number_suffix`; without a prefix it has none, whatever the default series is. An exact
  duplicate gives 409; `031` is not a duplicate of `31`.
- `nextInvoiceNumbers` (`src/sales/invoice-number.ts`) is the one place that proposes a number, for both create routes and recurring
  copies: given prefix or the one active default series, highest numeric suffix + 1 from a fresh list, no gap filling. It is computed under
  the sale-create lock, bound into the plan (`plan_drift`, never a silent renumber) and stored in the recovery marker.

### Sale credit notes (live 2026-12-22)
- Only `sale_invoice_type: "CREDIT-INVOICE"` + `credit_sale_invoices_id` (a CONFIRMED original) with lines `amount` < 0,
  `unit_net_price` >= 0 and a negative `total_net_price` is a credit note. The draft already gets the number
  `<original number>K`, whatever number is sent (but an empty one is refused, so we send the original's). Confirming books
  C 1210 / D revenue / D VAT and sets the note `PAID`, the original `PAID` or, for a part, `PARTIALLY_PAID`. The original's
  `credit_invoices` lists drafts too. A discounted line has a negative `discount_amount`.
- RIK refuses (409) an item that is not on the original, a quantity or line value above it, and notes that together (drafts included) exceed it.
- `"CREDIT_INVOICE"` is stored verbatim and booked as an ordinary sale (D 1210 / C revenue); with an original it gives 500. The annual related-party total and EMTAK split therefore keep its sign (`hasWrongSaleInvoiceType` before `signedByInvoiceType`).
- Both create routes go through `resolveSaleInvoiceCreate` (`src/sales/credit-note.ts`): type spelling, original, line signs and number
  are settled before the write; a draft stored with another type than `INVOICE`/`CREDIT-INVOICE` is not confirmed.

### Transaction registration
- Body is a **top-level JSON array** of `TransactionsDistribution` objects (not wrapped in `{items: [...]}`)
- Each distribution: `{related_table, amount, related_id?, related_sub_id?}`
- `related_table` values: `"accounts"` (book to a GL account), `"purchase_invoices"`, `"sale_invoices"`
- Example (purchase invoice): `PATCH /transactions/{id}/register` with body `[{"related_table":"purchase_invoices","related_id":123,"amount":59.94}]`
- Synthetic example (account with dimensions): `[{"related_table":"accounts","related_id":1360,"related_sub_id":42,"amount":100.00}]`
- **`related_sub_id` is REQUIRED when `related_table="accounts"` and the account has dimensions.** Pass the dimension ID there. Without it, the API rejects with `"Entry cannot be made directly to the account <code> since it has dimensions"`. Common case: account 1360 "Arveldused aruandvate isikutega" with one sub-account per reporting person.
- **Do NOT pass the dimension ID into `related_id`.** That makes the API try to interpret it as an account ID and produces confusing errors like `"Dimension ID=<truncated> not found"`.
- The dimension ID is the integer `id` value returned by `list_account_dimensions` (NOT a sub-account code or label). `related_id` is the integer account ID, `related_sub_id` is the integer dimension ID — both are the database IDs, not the human-readable account/dimension codes.
- **Card payments often have `clients_id: null`** — confirmation fails with "buyer or supplier is missing". `TransactionsApi.confirm()` auto-fixes this by looking up the client from the linked invoice.
- **CAMT import client**: `clients_id` is set only from the statement's registry code or an exact normalized name. A single client whose name merely contains the counterparty's ("Prisma" / "Prisma Print OÜ") is shown as `possible_client` with `client_match: "single_name_match"` (guided: `camt_possible_client` warning) and never stored (owner decision 2026-12-23): classification treats a stored client as proven.

### Inline confirmation policy
- When a workflow leaves behind `PROJECT` (unconfirmed) transactions, journals, or `needs_review` items and the agent has the IDs/amounts/counterparties loaded, **always offer inline confirmation** via `confirm_transaction` / `reconcile_inter_account_transfers` / `update_transaction` (for supported writable metadata, verified with a fresh readback; `bank_ref_number` is read-only) / `delete_transaction`. Ask the user yes/no for each item.
- **Never** close a workflow with "these need your manual confirmation in e-arveldaja" / "tee see e-arveldaja UI-s käsitsi" as the default. That is a last-resort fallback only when (a) no MCP tool can perform the action, AND (b) the exact API error has already been shown to the user with what was tried.
- If the API rejects an inline attempt, show the raw API error and the exact body that was sent before suggesting manual UI fallback.
- **A bank row that pays salary** (e.g. the remainder of an earlier month's salary on 2610) is never booked by the MCP: a journal D 2610 / C bank, or a bank row confirmed to 2610, leaves e-arveldaja's payroll calculation "tasumata" (unpaid) and keeps the withheld income tax on 2521 (viitvõlg) instead of 2520, which breaks the TSD (owner-confirmed live 2026-12-17). The public API has no payroll endpoints, so the owner does it in the e-arveldaja UI: link the bank payment to the payroll calculation (Personal → Väljamaksete arvestus → the calculation; a linked payment shows under "Tasumised"), or, when the money went through another route (e.g. Wise money booked to 1360 aruandev isik), press "Tühista väljamakse kanded" on the calculation, tick "Märgi makstuks" with the paying account and date, and re-confirm; or, when the payment falls in another month than the payout (e.g. a 0.01 € remainder of November's salary paid in December: the UI will not link it to the November payout; owner-confirmed live 2026-12-20), add a manual payment on the payout ("Lisa käsitsi", the amount from 1360 aruandev isik, dated within the payout month, linked to the payout) and then confirm the bank row to 1360 with the reporting person's dimension (`PAYROLL_OTHER_MONTH_ROUTE_ET` / `_EN`, part of every payroll guidance and refusal text). This is the one exception to the inline-confirmation rule above: a salary payment stays a draft, and the UI step is its route, not a last-resort fallback. The payroll liability is the chart's active account named "Võlad töövõtjatele" (name normalised; `is_disabled` accounts excluded; several such accounts all count, none is picked), else the valid standard 2610 whose name and type do not contradict the role (`resolvePayrollLiability`, `src/banking/salary-payment.ts`).
  - **Link status on lists** (`payrollLinkFields`, `src/banking/payroll-link-status.ts`): the live list endpoint never carries allocations, so `list_transactions` and `search_accounting_records` (transactions) open the page's confirmed, not-incoming rows with explicit salary evidence (at most 20, batches of 5, past the detail cache, 10 s in all) and add `payroll_links` beside the rows: `linked` (`salary_payments_ids`, plus `allocated_accounts` of a split row's other part), `not_linked` (`allocated_accounts`; every active item is on a known other table) or `unknown` (`reason`: `limit`, `read_failed`, `unclear`). A failed read or the deadline stops the rest and never fails the list; a company switch does. Rows without salary wording are not checked and not named (`payroll_links_note`). Kept outside the rows so the brief table stays tabular.
  - **Guidance** (`payrollRemainderRoutes`, `src/banking/payroll-remainder-route.ts`): `month_end_close_checklist`, `run_accounting_report` `month_end` and `analyze_unconfirmed_transactions` (`code: "payroll_payment_link_in_e_arveldaja"`) attach `payroll_guidance` (`owner_sentence_et` + English `next_action`, no journal recipe) to an unconfirmed, not-incoming row with a valid EUR amount that carries explicit salary evidence (`basis: "payroll_text"`, definite; always, also with nothing open or no resolvable liability — named as the resolved account, else the first candidate, else 2610; `open_balance_eur` only when the movements are verified; astra r2), or, with a resolved liability whose registered open credit up to the row's date covers the amount, when the amount equals that open balance, account-wide or of the row's client on the journals (`amount_equals_open_balance` / `amount_equals_client_open_balance`: conditional, check the payee and the calculation first, no "Märgi makstuks"). Explicit salary evidence (`salaryPaymentEvidence`): the owner's Wise answer "salary" (the word `palk` right after `[wise_reviewed]`) or payroll wording (`PAYROLL_TEXT`) in the description narrative (on a Wise row: after the reviewed head, minus the importer's copy of the payee name — a supplier "Palk OÜ" is no salary declaration), `ref_number` or `bank_ref_number`; the owner's Wise `advance_or_other` answer (its tag in the draft) defeats payroll wording and drops the guidance. An unreadable chart or a payroll posting without a verified EUR amount drops it. The analyzer checks `payroll_text` before invoice ranking (a competing open invoice is listed in `candidate_invoices`, evidence only: confirm against it only after the owner says the payment is not salary); an amount-only hint never outranks an invoice match. A row with payroll guidance whose bank reference a journal already books is `manual_review` (`payroll_payment_link_in_e_arveldaja`, the duplicate journal ids kept), never "safe to delete". Exact-match reconciliation skips explicit salary evidence (`salary_payment`) before any invoice key is consumed; amount-only coincidences stay eligible. Those rows are listed in `salary_payment_rows` (also `execution.skipped`; compact: a `salary_payment` warning and count), not under `errors`, each with `owner_sentence_et`; the reason names the routes (link the payment to the payroll calculation, or confirm Wise money to 1360 and „Märgi makstuks”, or for another month than the payout a manual 1360 payment on the payout and the row confirmed to 1360). They do not affect the executed run's status: `reconExecutionStatus` counts the run's own failures (each non-confirmed planned confirm and each failed post-confirm ledger check), never `errors.length` minus skips.
  - **Writes refused** (`src/banking/salary-payment-guard.ts`, B5, owner decision 2026-12-17), only with explicit salary evidence or `payroll_guidance` (amount bases included): `confirm_transaction` and every other bank registration (the `TransactionsApi.confirm` guard) with an `accounts` distribution to the payroll liability; `create_journal`, `update_journal` (a draft whose postings, date, currency, client, title or document number change), `confirm_journal` and `batch_confirm_journals` (`held_salary_payment`, `held_count`) with a net debit to the payroll liability and a credit to a bank account, the evidence read from the journal's title or document number or the bank row its `BANK:` / Wise label names (`BANK:<ref>` matches the native `bank_ref_number` or the verified CAMT marker `br=`); `update_journal` also refuses an edit that keeps the payout and only removes the draft's salary evidence; `delete_transaction` and `batch_delete_transactions` (`held_salary_payment`, `held_count`) of such a row. The refusal (`category: "payroll_payment_link_in_e_arveldaja"`, `salary_evidence`, `mutation_occurred: false`, `automatic_retry_forbidden: true`, `owner_sentence_et`; an amount-only refusal carries `payroll_guidance_basis` and conditional wording: check the payee first, a non-salary row continues matching as usual) names the payroll route: never retry it and never swap in a journal or a deletion. No bypass flag: a duplicate CAMT row is removed only with `cleanup_camt_possible_duplicate`, any other correction is made in the UI. The write decisions read the chart fresh (`getAccounts({ fresh: true })`, past the 10-minute reference cache), the bank-confirm preflight before any client write. `update_transaction` keeps the stored reviewed Wise head (`[wise_reviewed]`, fx, the answer) on a narrative edit, refuses caller text carrying those tokens (`owner_answer_marker_conflict`) and refuses removing a row's only explicit salary evidence (`salary_evidence_would_be_removed`). It also refuses a newly supplied over-cap `ref_number` that does not fit in full next to the kept head (`reference_weave_would_be_lost`, no PATCH; astra final B6). Without explicit evidence the write proceeds with an advisory warning naming the payroll route; ask the owner whether it was salary before treating the row as done.
  - **Classification** (B4): a not-incoming row whose counterparty history names the payroll liability, or that carries explicit salary evidence whatever its history names (astra r2), is review only (`payroll_guidance` with `basis` `payroll_text`, an amount basis or `payroll_liability_history`), never confirmed there from history and never given a journal-and-delete recipe; apply re-derives it from the fresh ledger for every bookable row (`account_distribution` and `purchase_invoice` mode, before any supplier creation; purchase rows' decisions bound as `payroll_check`) and skips it with `review_reasons`. Explicit salary evidence (`basis: "payroll_text"`) is evaluated before a saved `local_rules` rule: analysis, preview and execute (both modes) hold such a row whatever rules are saved; rules for non-salary rows and the statutory category defaults are unchanged (astra final B3).
  - The `account_not_bank_bindable` 409 for the payroll liability (resolved from the chart the guard read; without a chart only 2610), or for any account on a row with explicit salary evidence, returns the payroll guidance instead of the bank-row journal recipe. Other accounts get the recipe only when the refused distribution is one `accounts` row to that account covering the whole row; a split or mismatch gets advice without a recipe and never a deletion. The Wise purpose question counts payroll postings on every candidate liability, and also asks when the payroll wording of a reference sits only in a part the stored draft cannot keep, for every new outgoing activity transfer whatever the payee name resolves to (astra final B5). The Wise "salary or advance?" hold and the narrative word `palk` stay (they identify the row); the answer "salary" leads to this route, not to a journal.

### Transaction type field — SEMANTIC on the write path, not cosmetic
- **The API `type` field drives the cash-account (e.g. 1020) leg at confirmation.** The
  backend books the cash side OPPOSITE the stored `type`: `type: "D"` → cash **debited**
  ("Laekumine" / money in), `type: "C"` → cash **credited** ("Tasumine" / money out). So
  every newly created bank transaction MUST carry the true statement direction:
  incoming → `"D"`, outgoing → `"C"`. This is enforced in one place —
  `createBankTransaction` (`src/bank-transaction-create.ts`) — which sets `type` from the
  explicit direction the CAMT/Wise importers pass, or derives it from the payload's signed
  `source_direction` marker (`signedBankTransactionDirection`, never from a caller's `type`),
  else `"C"`. (Forcing `type: "C"` unconditionally in 0.22.0 booked every incoming row
  backwards; the fix restored the directional mapping.)
- **Read-side direction** (`bankTransactionDirection`): the signed marker (`CRDT`/`DBIT` or
  `IN`/`OUT`) first, then a stored `D` = incoming, else `"unknown"`. Since 17.12.2026 the API
  returns the stored type, also for old rows (verified live 2026-12-22); before that every row
  read back `"C"`. An unsigned stored `C` proves nothing, because MCP 0.22.0 stored some
  incoming rows as `C`. Treat unknown as "could be either": duplicate scans check both bank
  sides, an invoice match takes the side from the invoice kind
  (`bankPostingSideForInvoiceMatch`), and automatic booking that needs a direction
  (classification apply, expense suggestions) leaves the row for review. The reviewed snapshot
  (`snapshotBankTransaction`) carries `type`, so a changed type is material drift.
- **Marker against type:** a row whose signed marker contradicts its stored type (e.g. `IN` +
  `C` from 0.22.0) is never confirmed, because the booking would be reversed:
  `TransactionsApi.confirm` refuses with `changed_fields: ["direction_type_conflict"]` and
  exact matching skips it with the same code. It is held before any write: own-transfer matching
  reports it as `transfer_direction_type_conflict` together with every row within 7 days that may be
  its other leg (none is paired or booked alone), and classification lists and skips it.
  Exit: delete the draft, import the statement again.
- **Type against invoice** (`storedTypeReversesInvoice`): a stored `C` never settles an ordinary sale invoice, nor a stored
  `D` an ordinary purchase invoice (positive gross), whatever the true direction was: `TransactionsApi.confirm` refuses before
  any write (`changed_fields: ["invoice_direction_conflict"]`), exact matching skips it with the same code without using up the
  invoice, and suggest / analyze offer no distribution or split. Credit notes and rows without a type are not judged. Exit: a
  wrong type is corrected by deleting the draft and importing or creating the row again; a real refund goes to 1210 / 2310.
- **Legacy CAMT marker** (no `dir=`): signed over the then-stored type, so when it verifies as
  read, that type is the direction; otherwise it is unverified and held. No retry with the other type.
- **Invoices:** a proven incoming row only matches sale invoices, a signed outgoing row only
  purchase invoices; an unsigned `C` stays open to both as a candidate, but is not booked
  to a sale invoice (above). An unsigned `D` without any marker
  text proves the direction for a sale invoice only (`hasProvenDirectionFor`). A sale credit note
  (`isSaleCreditNote` in `src/money.ts`, the one definition; RIK's own credit notes are `CREDIT-INVOICE` with a negative gross) competes as a
  candidate but is never confirmed automatically (`sale_credit_note`).
- **Own transfers** need the signed marker: a leg proven only by `D` is never deleted, and an
  unsigned `C` + `D` pair is held as `direction_unresolved`.
- **Distribution + direction together** determine the journal at confirmation:
  - Confirming against another bank account → "Laekumine"/"Tasumine" per the account
    relationship (inter-account transfers use the source/target dimensions).
  - Confirming against an expense/purchase-invoice or a plain GL account (e.g. 2110) → the
    backend uses the transaction's `type` to place the cash leg, because a GL account has
    no inherent direction. This is why the create-time `type` must be correct.

### Transaction status
- **`status: "CONFIRMED"`** — registered/confirmed (not an `is_confirmed` boolean)
- **`status: "PROJECT"`** — unconfirmed/draft
- **`status: "VOID"`** — invalidated
- **To delete**: invalidate a confirmed transaction first, then re-read before deleting. The live API returned `PROJECT` after invalidation on 2026-10-18; do not require a `VOID` readback to recognize a successful invalidation.
- **Native GL distribution readback**: a confirmed transaction item may carry `relation_table: "accounts"`, explicit `accounts_id` / `accounts_dimensions_id`, and a composite `relation_id` formed from those two IDs (synthetic example: `1020`, `42`, `102042`). Accept that native shape only by exact equality with the explicit valid IDs, the reviewed target mapping and the actual unique registration journal. Never split a composite to infer missing IDs, and never send it as the request's `related_id`; write requests still use separate account and dimension fields.

### Purchase invoice creation
- **Reverse-charge KMD row:** automatic/history suggestions treat an EU VAT-number prefix on the current document OR the supplier record as EU (EU member-state prefixes, plus XI), regardless of the stored country. Otherwise a non-EU VAT prefix decides, then the client's ISO3 `cl_code_country` when there is no VAT number. EU maps IDs 7/8/9 to 1/2/3 (KMD row 6); non-EU maps 1/2/3 to 7/8/9 (KMD row 7), retaining rate/asset class. Non-EU services also use ID 7 at 24% (RIK #15766149, owner-supplied form/support evidence 2026-11-07). IDs 4/5/6 and explicit caller/local-rule choices stay unchanged. Unknown region keeps the current option (default 1) with a note asking to verify the KMD row; suggestions name the selected row. This selection applies only where reverse charge is already applicable; non-full VAT-status safeguards still apply. Direct `create_purchase_invoice_from_pdf` calls (caller-typed items, A-S2) normalise the items once (`applyPurchaseVatDefaultsAndValidateDimensions`) and check what would be written. `reversed_vat_id` must be a whole option 1–9 (`parsePurchaseInvoiceItems`, also on the granular creates; 99, 7.5, "7x", 0 and "" are refused per item before any default). The region rule runs on the written option (the legacy 9% migration 1→2 / 7→8 is named in the refusal, or disclosed as a warning when nothing else disagrees) against every supplier-attributable VAT number of the server's reading of the upload snapshot (`attributableSupplierVatNumbers`: `supplier_vat_candidates` when the extraction lists two or more, own and buyer-section numbers excluded; a number whose own label names the customer (Customer/Client/Buyer VAT, Kliendi KMKR) or that follows a "Sold to" heading is never supplier evidence (astra r2); GR folds to EL; "VAT ID" / "VAT-ID" labels and a one-space prefix such as `IE 1234567T` are read; any EU number decides; several are named): a disagreement refuses `reverse_charge_row_mismatch` before any write unless `reverse_charge_row_acknowledged: true` (owner-confirmed); unknown region only adds the note to `warnings`. The same tool compares the effective gross / VAT (`previewPurchaseInvoiceTotals`: an omitted header is the total the items make, "computed from the items"), invoice number and invoice date with that reading and refuses `document_field_mismatch` only when the reading is confident, differs and the given value is printed nowhere in the text. Amounts keep their sign (a printed minus also as U+2212 or directly before the number/currency, or with one space after the line start, a currency, a colon or a column gap; never after a word: "Coffee - 3.50" is a separator; a dash after a digit is a range) unless the document carries a credit word above its totals (then the magnitude counts, so an unsigned credit note can be booked with negative totals; a credit word in the footer below the last gross line does not count); a printed negative amount counts in its own direction, and a reading held for consistency still refuses the opposite sign of its amount (astra r2). Astra final: the party word directly before the VAT/KMKR label on its own line decides the party (a "Supplier VAT" / "Seller VAT" / "Müüja KMKR" number counts as supplier evidence even under a "Sold to" heading; the last party word of the label span wins, spacing between it and "VAT" is any whitespace; `labelledParty`), a heading row with a payment label over a row of dates is bound per column (`bindPaymentDateColumns`), a minus before `$`/`£`/`€` and a separated U+2212 keep their sign, and the cut-number warning reuses the extractor's label source (`INVOICE_NUMBER_LABEL_SOURCE`). VAT 0, OCR-dominant documents and invoice numbers within one character after folding I/L→1, O→0, S→5 never refuse. The invoice number at its label printed with a trailing delimiter before a line break (another line ending alike does not count) never refuses and gets a warning to check the full number, also when the number was not read (owner decision 2026-12-17: no line joining; astra r2); ordinal dates ("March 20th, 2026") are read; a date bound to a payment label (directly after it, also across a line break, or later on its line with no other date label between; astra r2) never backs a refusal, and booking it as the invoice date adds a warning naming the document's invoice date (`documentFieldWarnings`). `acknowledged_document_mismatches` lifts exactly the named fields. Both overrides are per-call assertions, not proof of an earlier refusal: the workflow clears them whenever the document, supplier, items or amounts change (`src/documents/direct-create-checks.ts`).
- **At least one item needs a nonzero price** — RIK refuses all-zero items with 409 "At least one item must have nonzero price" (live 2026-12-06; +0.50 / −0.50 rows with gross 0 are accepted); refused pre-create as `purchase_items_all_zero_price` (`purchaseItemsAllZeroPriceRefusal`)
- **Always pass invoice-level `gross_price` and `vat_price`** — confirm fails without them ("Gross sum and net sum with taxes differ")
- **Duplicate scan on every intake writer:** `create_purchase_invoice` scans for a live invoice of the same supplier (same number, or same gross + currency within 7 days under a different or blank number) under `withPurchaseInvoiceLock`, uncached, before the create; handle-free `confirm_purchase_invoice` repeats it on the draft (own id excluded). Refusals come from `purchaseIntakeDuplicateRefusal` (`src/documents/purchase-invoice-lock.ts`), shared with the PDF tool; `allow_duplicate_invoice_number: true` can lift a number or other-number match alone. A blank number or a separate nearby match alongside an exact match still requires review. Handle-free confirmation binds the scanned draft fingerprint and checks the corrected draft again after a totals update. The plan-handle confirms (`confirm_purchase_invoice` with the PDF tool's handle, `process_accounting_document` `mode="confirm"`) rescan the fresh draft the same way under the lock immediately before registration (`planConfirmDuplicateRefusal`); matches the create approval accepted with `allow_duplicate_invoice_number` are bound in the plan and pass, any other match refuses with the same codes, keeps the draft (`created_invoice_id`) and returns a fresh single-use `confirm_plan` (same domain, scope and TTL; bound to the verified draft fingerprint, the accepted ids plus exactly the ids shown, and `duplicate_acknowledgement_required_ids`; owner decision 2026-12-17). Exit on every profile (guided included): show the owner both invoices; same invoice → delete the draft; "not a duplicate" → confirm with that handle and `acknowledged_duplicate_invoice_ids` equal to `confirm_plan.acknowledged_duplicate_invoice_ids` (any order). A missing, different or unexpected acknowledgement refuses `duplicate_acknowledgement_mismatch` (also with the create handle), a further new match refuses again with a fresh handle over the full set, a changed draft is `draft_changed` (no handle), and every refusal registers nothing. Acknowledged ids lift number, other-number and mixed matches (a mixed scan only when every id is acknowledged by name; handle-free confirm still always refuses mixed, intentionally); a blank-number existing match (`existingBlankNumberIds`, also listed on a mixed result) still refuses until that invoice has its number, and a draft without a number or comparison values gets no handle (correct it and confirm handle-free, or delete it). The acknowledgement is refused without a plan handle and outside `mode="confirm"`; never recreate. The verified-reading confirm rescans with its own duplicate set.
- **E-invoice supplier** (`src/documents/einvoice-supplier.ts`, session 2026-12-20): an invoice booked from its PDF blocks accepting the real e-invoice from the e-arveldaja e-invoice inbox (the API has no inbox endpoint). When one of the supplier's 5 newest confirmed, live purchase invoices (by invoice date) reads back with `payment_type` "E-arve" (`einvoiceSupplierInvoiceIds`, from the list each path already read; the intake scan returns it as `einvoiceInvoiceIds`), `create_purchase_invoice_from_pdf`, `create_purchase_invoice` and `process_accounting_document` (prepare warning, create payload; on the verified-reading path `verify` and `create`, before each approval) only warn (`einvoice_supplier` / `supplier_sends_einvoices` with `owner_sentence_et`), and `receipt_batch` holds the row (`einvoice_supplier_hold`, dry run and again in the intake lock before the create, after the matching-invoice check so a match keeps its reuse advice). No batch acknowledgement: a supplier that stopped sending e-invoices is booked with the single-document tools.
- **Supplier-history booking pick** (`suggestBookingInternal`, used by `receipt_batch` and bank classification): a line whose title contains the description on any of the 5 newest confirmed invoices wins; otherwise the newest invoice's first article line. When the recent invoices' first lines disagree on the account and one is a fixed-asset account (`is_fixed_asset === true` in the chart), `history_conflict_note` → `booking_history_conflict` medium signal in `receipt_batch` (no unattended confirm) and `review_only` in classification. Expense-versus-expense disagreement stays automatic (owner decision 2026-12-06).
- **Guarded PDF workflow:** `create_purchase_invoice_from_pdf` with `require_confirm_plan:true` verifies the actual uploaded draft and returns `confirm_plan.plan_handle` only when readback matches. Pass that handle with the exact ID to `confirm_purchase_invoice` after approval of registration. The handle is scoped and single-use; confirmation checks a final fresh draft fingerprint after its other prerequisites. A held result retains the created invoice ID: do not recreate it or fall back to handle-free confirmation. A duplicate refusal at confirm returns a fresh `confirm_plan` for the owner's "not a duplicate" (see the duplicate scan above). Handle-free calls keep their existing manual workflow. The GET/register pair is not atomic.
- Do **not** pass item-level `gross_price` for non-VAT companies — the API computes it from `total_net_price`
- `client_name` is required on creation (API field `client_name2`)
- For VAT tracking on items: set `vat_rate_dropdown`, `vat_accounts_id`, `cl_vat_articles_id`, `project_no_vat_gross_price`
- Reverse-charge rows use `vat_rate_dropdown: "0"` and null `vat_accounts_id`, `vat_accounts_dimensions_id`, `cl_vat_articles_id`; the preserved `reversed_vat_id` option carries the self-assessed rate. Shared purchase VAT defaults canonicalize these rows before any ordinary input-VAT defaults; legacy 9% history maps options 1→2 and 7→8 without changing the service/goods family.
- **VAT-registered items with VAT need `vat_rate_dropdown`**: `createAndSetTotals` predicts item VAT as net × rate before the create; without a rate the item VAT is 0, so an explicit `vat_price` is refused pre-create (`purchase_totals_mismatch`, nothing written)
- **Readback residue (live 2026-10-19, 2026-10-28):** when the invoice VAT differs from the per-line maths by ≤ 1 cent per line, `createAndSetTotals` sends the residue in the last item's `project_no_vat_gross_price`; on a VAT-registered row the API ignores it (reads back null, item `vat_amount` = net × rate) while keeping the header `vat_price`. `draftReadbackMismatches` accepts exactly that shape on the last row only; the header VAT and every other row field are still compared.
- **VAT-free row readback:** for a VAT-registered company the API returns a `"-"` row with all seven VAT fields `null`. `draftReadbackMismatches` accepts only that whole shape: sent and read back as `"-"`, expected VAT zero, every one of the seven fields `null` (#68). Anything else goes through the ordinary comparison.
- Non-VAT companies have two purchase forms: folded VAT (no VAT account, rate `"-"`, invoice `vat_price: 0`, gross in `project_no_vat_gross_price`) and non-deductible VAT (VAT account and dimension equal the item's cost account and dimension, article 11, one document rate, invoice `vat_price` equal to document VAT). Synthetic example: cost account 7910 / dimension 42, net 10.00 + VAT 0.90 = gross 10.90 at rate 9. Exact source readback evidence is retained outside the repository. The latter is EUR-only and requires the chart account's `is_vat_account === false`; never use input-VAT account 1510. The same proof checks intended rows, both create read-backs and the fresh draft/chart before registration. Unproven drafts are held, never corrected automatically; edit rows in the UI or recreate the draft. Receipt batches and auto-classification keep folding.
- **PATCH requires `items`** — updating invoice fields without including items fails with "Products/services are missing"
- **Accounts with dimensions**: If an expense account (e.g. 5120) has dimensions (sub-accounts), you MUST pass both `purchase_accounts_id` (the account ID) AND `purchase_accounts_dimensions_id` (the dimension ID) on each item. Passing only one fails with "Entry must be made to account's dimension." Use `list_account_dimensions` to find dimension IDs for an account.

### Inter-account transfer reconciliation
- For a Wise card payment funded from more than one balance, compare the main rows and fees by Wise ID, currency and amount. A plain EUR entry may predate currency-aware imports. When `wise_legacy_leg_ambiguous` appears, retry with every leg. If even the complete statement leaves two possible matches, reconcile the original entry and book only the missing leg manually.
- CAMT-imported transactions confirmed as inter-account transfers create journal entries touching both bank accounts
- If the other side (e.g. Wise import) is also confirmed against the same bank account → **duplicate journal entries** and incorrect balance
- **Always use `reconcile_inter_account_transfers`** (or `reconcile_bank_transactions` `mode="execute_inter_account"`) for inter-account confirmation — it checks existing journals before confirming. A live journal whose document number carries either leg's bank reference (plain, `BANK:` or the hashed marker key) on any date is the booking when it alone, registered, moves the transfer (both rows `already_handled`, nothing written); any other such claim, or a registered journal under another label that moves the transfer within `max_date_gap`, is a review whose reason names every such journal and confirms inline only for an owner-confirmed separate transfer. Execute re-reads the journals before the confirm and before the mirror delete (`transfer_journal_claimed`); a journal that began to move the transfer after the plan was matched, without a number or at a fee or exchange-rate difference, stops it too
- Every own-transfer confirm of this server (`confirm_transaction`, reconciliation, the Wise import) checks the journals and registers under one lock, `withConfirmLock("own_transfer")`, so two rows of one transfer confirmed at once book it once. Another process is not covered
- A currency exchange between own accounts has two EUR values, one per bank, and more may arrive than left. Reconciliation and `analyze_unconfirmed_transactions` hold both waiting rows, or the row whose other side is already booked, within the limits of `possibleFeePair` / `exchangeDifferingTransferJournals` (`conflicting_transfer_amounts`); `confirm_transaction` only warns
- An unnumbered journal within `max_date_gap` that registers another row of a leg's own account under a different bank reference (`differentSourceReference`) is an equal, separate transfer: the row or pair is held in `ambiguous_refless` (`registers_other_row`), not reported as already journalized, unless each waiting row has a free unnumbered journal within `max_date_gap` that registers no row of its own account (two real equal transfers, each booked from a different side). The hold names every other journal moving the amount within 7 days. A mirror deletion is proposed only when no other journal could book the row (`otherPossibleBookings`, rechecked before the delete: `mirror_not_unique`); otherwise the reason asks to count the equal transfers `confirm_transaction` books it without an exception
- A Wise execute reads the whole ledger once. Before every write it reads `/transactions` and `/journals` again, but only the dates of the rows the run writes (rows with a command, not filtered-out, held or already imported ones) ± 35 days (`createWiseLedgerRecheck`, `src/wise/recheck-window.ts`, with CAMT's `camtRecheckWindow` and `mergeRecheckWindow`), merged into that whole read, so checks by Wise ID, label or payment history still see every date. A record that left the window is looked up in a fresh whole read (some checks rely on it being gone). A record whose status changed between two reads (this run's own rows excepted), or a whole read that omits a record the window read listed, stops the rest of the run (`ledger_reads_disagree`, naming the record; exit: a fresh dry run, and a draft the run already created is confirmed separately). Residual, as for CAMT: a write made elsewhere during the run and dated outside the window is not seen.
- The Wise import tool (`import_wise_transactions`) has built-in duplicate detection for inter-account transfers (BookingGuard Lane B: ±1 day, labelled journals identity-only; with no candidate inside ±1 day, a journal on the one date up to 2 business days away — the transfer-leg window, `transferLegWindow` — holds the row as `wise_transfer_journal_ambiguous`, releasable with `acknowledged_journal_holds`, never a quiet skip; the registration journal of another stored Wise row is never a candidate). Before it creates and confirms an own transfer (plan, the pre-write check of each leg, the pre-confirm check), the bank-posting duplicate scan (`findDuplicatePostingsInJournals`, ±7 days, same direction, gross or net-of-fee amount to the cent) on the Wise account holds it as `wise_transfer_journal_ambiguous` for a journal more than one day away (a hand journal on the other leg's date, a hand-entered Wise row; gap G1), except journals labelled with another Wise ID, another stored Wise row's registration, journals mapped to another Wise ID and another statement row's Lane B journal (`wiseTransferPostedNearby`, `claimed_by_other_rows`); every ambiguous hold of a row lists the union of its Lane B and scan journals, released by `acknowledged_journal_holds` listing all. `journalized_transfer_ids` also accepts the one journal the scan holds the row on, and that journal, labelled with the row's Wise ID, is taken as the booking on later imports. A Wise row gets the live client named "Wise" / "TransferWise" (`client_match: "wise_client"`) only when it is Wise's own activity (`isWiseOwnActivityRow`: an `ACCRUAL` / `FEE` / `INTEREST` / `CHARGE` activity id) with Wise as counterparty and no client carries the name exactly; a transfer to "Wise Media OÜ" etc. keeps the name and history lookup. With several such clients the one the account's earlier `WISE:FEE:` rows carry wins; otherwise no client and `client_ambiguous` (note names the several Wise clients). It auto-confirms only same-currency EUR own transfers — cross-currency ones go to review for `reconcile_inter_account_transfers` (H10), and it never modifies confirmed purchase invoices (invoice FX corrections are advisory). A pending fee (transfer or not) is also held for a hand booking up to 7 days away, as far as the principal scan reaches (`wiseFeeHandBookingEvidence`, Astra high B2): a journal whose Wise postings move exactly the fee out (fee-only) or the payment plus its fee in the row's direction (combined); a transfer row → `wise_transfer_journal_ambiguous` (`wise_transfer_journal_existing_elsewhere` when a journal within one day also matches), any other row → `wise_fee_journal_existing_elsewhere`, released by `acknowledged_journal_holds`; the fee pre-write rechecks repeat it. An indeterminate Wise write (outcome_unknown) is kept in the in-process pending-write store shared with CAMT (`src/camt/pending-writes.ts`, key API server + connection, Wise dimension, the row's `WISE:` tag, transaction id when known): later previews and executes hold every writing row of that Wise ID as `wise_write_outcome_pending` until the transaction is listed (without an id: a row carrying the tag), or a live read shows it deleted, VOID or gone (a server restart also clears it) (Astra high B3)
- When manually confirming transactions against another bank account, `confirm_transaction` refuses by default (`possible_duplicate_posting`) when a registered journal within ±3 days moves the same amount between the same two dimensions in the same direction and belongs to no other row of this account. `acknowledged_duplicate_journal_ids` naming every such journal releases a separate transfer the owner has confirmed (audited). Weaker matches (4–7 days, a fee difference, `exchange_differing_journal_ids`) only warn; `block_on_duplicate: true` refuses those too, and refuses with `duplicate_scan_unavailable` when the bank rows that would show the other currency cannot be read. Unreadable journals or bank accounts refuse with `duplicate_scan_unavailable`
- Reciprocal legs (each names the other's account; the stored types are not compared) are auto-confirmed only when exactly one leg carries a signed outgoing marker agreeing with its stored `C`; otherwise they go to `ambiguous_pairs` with `code: "direction_unresolved"` (the stored type cannot say which account the money left). A mirror leg is deleted automatically only with a signed incoming direction (the importer's marker), whatever IBAN or name it carries, and the delete's final check repeats this: otherwise the signed leg is booked one-sided and the mirror goes to `ambiguous_refless` with `code: "mirror_direction_unproven"`, since it could be a separate transfer. On a later run an unsigned row that a ref-less journal would cover in either direction is not reported as already journalized: it stays in that review unless the journal shares its transfer reference
- Legs dated beyond `max_date_gap` (e.g. Fri → Mon): when no candidate lies inside the gap, a leg at most 2 business days (Mon–Fri, no holiday calendar) and ≤ 7 days away pairs normally; two or more such candidates go to `ambiguous_pairs` with `code: "transfer_leg_outside_date_gap"`. Before a one-sided booking, a reciprocal pending row or Lane B journal within ±7 days (same EUR amount, opposite own dimension) is searched: one journal within 2 business days counts as the booked other leg, any other hit holds the row for review. A pair beyond the gap counts as already booked only by a journal dated within [earlier leg − `max_date_gap`, later leg + `max_date_gap`] that registers no row of either leg's own account. A fee-deducted leg beyond the gap (`transferFeeLimitCents`: max(5 EUR, 5 %) within 7 days or `max_date_gap`) is review only. The same limit applies to a leg whose other side is already booked at its own amount (100.00 out, 97.00 in; Lane B keys carry the amount and cannot see it): `feeDifferingTransferJournals` holds it in reconcile (`possible_fee_deducted_transfer` in `ambiguous_refless`), the Wise import (`wise_transfer_journal_ambiguous`, plan and execute recheck), analyze (`manual_review`) and `confirm_transaction` (warning with `fee_differing_journal_ids`; refusal with `block_on_duplicate`; a CAMT review digest covers those ids and so acknowledges them, while an exact duplicate still refuses). Exempt: a journal registering another row of the held row's own account, and a journal whose leg on that account is another waiting row, matched to it by the exact check: in reconcile a row already reported as handled by that journal (settled first, so row order does not matter), in analyze each row takes at most one journal and a row that pairs with another waiting row takes none. A waiting row of the same amount alone is no proof. The hold's steps book the transfer once: invalidate the registered row, confirm the outgoing row with the fee split, delete the incoming row (a hand journal is corrected instead; for a held Wise row, one journal labelled with the Wise ID). A fee is never booked automatically. The mirror rule for a row re-imported after such a correction: `nearbyTransferJournals` finds a journal within ±7 days that moves the row's own amount on its own account with the other own account opposite, whatever it moves there; reconcile holds the row on a labelled one (`transfer_leg_outside_date_gap`; unlabelled ones come from the wide search), analyze returns `manual_review`, `confirm_transaction` counts it as a duplicate. Exempt in reconcile and analyze: the exemptions above and a journal whose document number is another live row's reference on that account; in `confirm_transaction` only a journal registering another row of that account. A lone row matched only by a ref-less registration journal (operation_type TRANSACTION) beyond the gap goes to `ambiguous_refless` (`transfer_leg_outside_date_gap`), not a quiet skip. Deliberate exception (owner, 2026-12-15): when pairing two wide pending legs, a ref-less registration journal on the other leg's account inside the window is not treated as a competing candidate — it cannot double-book (both outflows are real), at worst the pairing picks a different same-amount row
- CAMT / LHV MCP import uses the same transfer-leg window: a row whose only Lane B journal lies beyond ±1 day but within 2 business days is held as `camt_journal_transfer_leg_review` (e.g. the mirror row reconcile deleted after pairing a weekend transfer, on every re-import). Owner exit, per run and never stored: `acknowledged_transfer_legs: [{ movement_identity, journal_id }]` on `process_camt053` / `import_camt053` / `process_bank_input`, copied from the hold's `transfer_leg_acknowledgement`, skips that row as `camt_transfer_leg_acknowledged`. It applies only when it names exactly the hold's one journal, the movement occurs once in the statement, no other row or acknowledgement names that journal, and no entry left out by `date_from`/`date_to` has the same amount and direction within 14 days (else `refused`, row stays held); it is bound into the plan arguments; unmatched ones come back as `unused_transfer_leg_acknowledgements` / `camt_transfer_leg_acknowledgement_unused`.
- Not supported (outside the threat model, owner 2026-12-16): own-transfer legs, hand journals and cross-source reports of the same movement more than 7 calendar days apart. No window ties them, so the movement can be booked twice; the statement closing-balance check is the only signal (`docs/review-threat-model.md`, sweep `OUTSIDE_THREAT_MODEL`)
- Executed runs (`reconcile_inter_account_transfers`, `auto_confirm_exact_matches` and their `reconcile_bank_transactions` modes; H6): every planned item ends `confirmed` / `failed` / `indeterminate` / `not_attempted` (`reconItemOutcome`, `src/tools/bank-reconciliation-plan.ts`) with `failure_code`; each incomplete item is an `errors` row (inter-account: `code: "execution_incomplete"`), and the payload carries `status: completed | partial`. A matched pair whose duplicate-leg delete failed or has an unknown outcome adds its own `execution_incomplete` error row, like an unfinished mirror delete. Failure causes (owner request 2026-12-19): a step that throws in prepare or confirm carries `failure_detail` on the item, its error row and the execution report's partition item: `http_status`, `error_code` (`HttpError.code`, `upstream_not_found`, or the thrown error's category), `upstream_detail` (already sandbox-wrapped) and `message` (the error's top line with URLs and query strings cut out; wrapped unless it is an `HttpError`'s own line). The local audit log gets `PREPARE_FAILED` / `CONFIRM_FAILED` with the same cause as plain text (`runReconCommands` / `confirmFailureDetail`, `src/banking/reconciliation/executor.ts`; generic hook `runPlanCommands` `describeFailure`). Never put credentials or full request URLs in it.
- Inter-account pair distributions use authoritative EUR amounts on both legs, validated with the one-sided amount resolver. A foreign pair leg must carry an explicit `base_amount` agreeing with any supplied `currency_rate`; missing or conflicting evidence holds both legs for review, never substituting nominal currency or deriving a pair's value from the rate alone. One-sided transfers retain their existing amount-resolution rules (H10).

### Cross-mechanism bank-posting duplicate guard

The same real-world cash movement can be booked twice through *different*
mechanisms — a manual journal that credits a bank dimension directly, a
`create_transaction` bank row, a reconcile exact-match confirm, and a
receipt/PDF intake all land on the same bank account but each only detects
duplicates *within its own* mechanism. `src/bank-posting-duplicate-guard.ts`
closes that gap: it scans **all** registered journal postings on a bank
account's dimension for a same-direction, same-amount, nearby-date posting and
surfaces it as a **POSSIBLE duplicate** — a SUSPECT, never a certainty (two
legitimate identical payments are possible).

- **Advisory by default.** The guard is wired into `create_transaction`,
  `create_journal` (fast-pathed — consulted only when a posting touches a known
  bank dimension), the reconcile exact-match confirm + suggest flows, and the
  receipt/PDF intake (`create_purchase_invoice_from_pdf`, the inbox dry-run).
  It never auto-deletes or auto-merges. Each of the mutation tools takes an
  opt-in `block_on_duplicate` (default `false`) that REFUSES creation **only**
  when the scan is available AND actually found a suspect; an unavailable scan
  never blocks. A nearby posting in the same direction without a verified EUR
  valuation is a suspect with `amount: null`. It stays visible alongside
  known matches and blocks creation when `block_on_duplicate` is enabled.
- **Exception: `receipt_batch` holds.** A batch has no person reading each
  advisory, so a receipt whose intake scan finds a suspect is `needs_review`
  with `possible_duplicate_journal_ids` in dry run AND execute (never created).
  Execute drops the journals list cache right before each pre-create scan, so a
  payment booked after the projection is still seen. An unavailable scan never
  holds. A legitimate second identical payment is booked through the
  single-document tools, which stay advisory.
- **`receipt_batch` also holds on a journal reference**
  (`src/journal-reference-scan.ts`). A receipt whose invoice number a live
  journal (`is_deleted !== true`, any type, drafts included) already carries
  in its `document_number` or `title` is `needs_review` with
  `referencing_journal_ids`, in dry run and execute (same cache drop before
  each create). The cash scan misses these: a manual prepayment journal
  `ETR1:EE1966453` has no bank posting in the ±7 day window. Matching is token
  equality, never substring: tokens split on anything but letters, digits and
  `-` `/` `.` `_`, then again on those internal delimiters; runs of 2-3
  adjacent tokens and of 2-4 adjacent sub-tokens across the whole field are
  joined (`ETR1-EE1966453` hits `EE1966453`, `ETR1-INV 2024/001` hits
  `INV-2024-001`; `XEE1966453` and `EE19664531` do not). A strong reference (6+ characters with a digit, not date-shaped)
  matches any token of document_number or title; a weak one (4-5 characters,
  or date-shaped) only the whole document_number or its remainder after one
  `PREFIX:` (`LY:1234`), never a title, sub-token or join; shorter or
  digit-less numbers are never matched. No date window. `receipt_batch` also
  scans the document's label-anchored prepayment references
  (`Ettemaksuarve nr EMSS70002960`, `Ettemaks`, `Prepayment invoice`; one
  unspaced value on the label's line, never an amount, date or IBAN) under the
  same strength gate. Generic payment references (viitenumber, makse viide)
  are not scanned: they repeat on every invoice of a customer. In `receipt_batch` an
  unavailable scan is retried once and, still unavailable, holds the row
  (`journal_reference_scan_unavailable: true`, dry run and execute alike); on
  the single-document tools it only adds a note (a
  `journal_reference_scan_unavailable` warning at
  `process_accounting_document` prepare). Receipt extraction never changes the
  captured invoice number (an invoice booked under it must still be found as
  a duplicate), but a number the line continues past through a delimiter
  (`AB1.234` read as `AB1`, `INV-0042.Date`) is held as
  `invoice_number_ambiguous`, so a cut-short number cannot slip under the
  strength gate. `process_accounting_document` and
  `create_purchase_invoice_from_pdf` get the advisory
  `invoice_referenced_by_journal` / `referencing_journal_ids` and still create
  (also with `block_on_duplicate`).
- **Match key:** account + dimension + amount (±0.01 EUR) + direction (`D`/`C`)
  + effective date within ±7 days (`DUPLICATE_SCAN_WINDOW_DAYS`). Intake mode
  scans every bank dimension (the invoice's settling account isn't known yet)
  and compares against a real EUR gross only — never a guessed conversion.
- **Fail-safe.** The guard's own reads degrade rather than fail the host tool:
  a journals-fetch past the 200-page cap, or a `getBankAccounts` /
  `getAccountDimensions` reference-read error (`resolveBankDimensionsSafe`),
  both surface a "Duplicate scan unavailable" note and let the booking proceed.
  An advisory sub-check must never be the reason a legitimate booking fails.
- **Untrusted text:** suspect journal titles are `wrapUntrustedOcr`-wrapped at
  every MCP output site; block-reason strings carry only numeric journal ids.

### Source-reference idempotency (`ref_number` / `document_number`)

- **`ref_number` is canonicalized at the single write boundary**
  (`createBankTransaction` → `canonicalRefNumber`, `src/ref-number.ts`): trimmed
  and capped at `REF_NUMBER_MAX_LENGTH = 20` (the maintainer-reported backend
  limit — a fallback, not demo-probe-confirmed). When a reference exceeds the
  cap, the FULL value is woven into `description` so it is never lost, inserted
  **before** any trailing `[source_direction=…]` / `[e-arveldaja-mcp:camt …]`
  marker so the end-anchored direction/metadata regexes still match (a
  marker-only description gets the ref on its own line to preserve the camt
  `(?:^|\n)` anchor). Wise dedup keys on the `WISE:{id}` description tag, not
  the reference, and the execute-time `createdTransactionMatchesApprovedPayload`
  mirrors the canonicalization, so an over-cap Wise row neither double-imports
  nor fails its stored-row precondition.
- **A clipped reference is not complete evidence** (Astra high B3, owner decision
  2026-12-17). `effectiveBankTransactionFields` (`src/bank-transaction-create.ts`) is
  the one pure source of the stored `ref_number` / description (write boundary, Wise
  stored-row precondition, Wise preview). `bankReferenceClipped` recognises a stored
  row whose cap-length `ref_number` the description continues (the weave before the
  trailing marker; no marker of its own): it gets no reference points in `matchScore`
  and no exact or automatic match (`computeExactMatchProjection` skip
  `reference_clipped`; exit: confirm the right invoice individually after checking the
  original), for Wise and CAMT rows alike. Wise activity drafts weave the full
  reference, or its fitting part when the optional narrative gives way. The payer's
  reference is stored without owner-answer tokens and importer-marker text
  (`withoutImporterMarkerText`, astra r2), so it can always be woven; a cut reference
  that still finds no room is not drafted (an `error` skip; check the original). Payee
  name and category never fill the owner-answer slot (`outsideOwnerAnswerSlot`). A
  narrative edit through `update_transaction` re-weaves a clipped row's continuation
  while its `ref_number` stays the prefix, else refuses `reference_weave_would_be_lost`
  (older drafts written without a weave are not recognised). The preview shows `stored_ref_number`,
  `stored_description` and `reference_clipped`. A Wise reference that is only
  `[wise_reviewed]` counts as no reference, and a reference-less transfer whose stored
  draft already proves the movement is skipped as `already_imported` before the payroll
  purpose question.
- **Equity guards** (`src/equity-journal-guard.ts`, policy `src/equity-journal-policy.ts`):
  applied by `create_journal`, `update_journal` on a draft whose postings, date or currency
  change (merged draft), `confirm_journal`, each `batch_confirm_journals` item (no flags:
  `held_equity_guard`, `held_count`), and the `accounts` rows of every bank registration
  (`TransactionsApi.confirm` guard set per connection in `create-server.ts`; only
  `confirm_transaction` passes the flags, other callers fail closed). Postings on
  share capital (2900) / unpaid share capital (2950), by number or name, are refused
  (`share_capital_change_requires_confirmation`) unless `share_capital_change_confirmed: true`
  (owner-confirmed business-register change). A dividend shape (debit on 2960/2970 by
  number or name + credit on a Varad or Kohustused account: payable, bank or owner
  receivable; on a bank row: money out or unknown direction to 2960/2970) is checked against
  the registered balance of 2960/2970 (9000 excluded, INITIAL included, journals list cache
  dropped first) up to the date, minus the booking's net decrease of 2960/2970 (Σ D − Σ C,
  so a 2970 → 2960 transfer in the same journal is not a payout): below zero →
  `dividend_exceeds_retained_earnings`; unreadable ledger or a foreign amount without
  `base_amount` (posting currency before journal currency; a non-EUR bank row) →
  `dividend_capacity_check_unavailable`; `dividend_over_limit_acknowledged: true` lets an
  owner-reviewed already-paid payout or prior-period correction through with a warning.
  A flag counts only with the single-use `equity_exception_handle` the refusal returned
  (`src/equity-exception-plan.ts`, plan store domain `equity_exception`, 10 minutes, bound to
  the exceptions, step, journal/transaction id, date, currency and posting signature; a flag
  alone, a reused, expired or mismatched handle is refused with a fresh handle; no runtime →
  `runtime_safety_context_required`). It does not prove consent. One refusal lists every
  exception the booking needs (`additional_exceptions`) and its handle covers them all.
  A ledger floor only: drafts and later-dated distributions are not subtracted, so it is not
  cumulative and not the § 157 check of `prepare_dividend_package`. Neither flag nor the
  handle reaches the API. A booking the guards apply to (dividend shape or share capital) runs its check, the write and the cache invalidation under one per-connection equity lock (`withEquityLock` / `acquireEquityLock`, shared by the journal tools and `TransactionsApi.confirm`), so two concurrent payouts cannot both pass the floor; ordinary bookings never take it. Classification never books history on 2900/2950/2960/2970, and never creates a supplier-history purchase row on an equity account.
  Equity (Omakapital) accounts are refused (`validateAccounts` `rejectEquity`) on owner-expense,
  Lightyear, FX-rounding and invoice-row targets; a limited-VAT invoice row on one is
  `limited_vat_item_account_is_equity`.
- **`create_journal` document_number advisory:** when `document_number` is set,
  the tool scans existing live journals for the same reference and warns
  "source reference already used by journal N" (creation still proceeds; a
  deleted journal with the same number does not warn). Use a stable source
  reference (`WISE:{id}`, `LY:{ref}`, `BANK:{stmt-ref}`) for imported or
  mechanism-crossing entries so duplicate detection has a key.

### Known issues — Wise account
- **Wise balance has ~0.03 EUR discrepancy** with the real account balance (8.71 vs 8.68 EUR as of 2026-03-22). Root cause not yet identified — likely a pre-existing duplicate or rounding issue from earlier imports. Does not affect LHV balance.
- **Statement closing-balance tripwire (CAMT).** When a CAMT statement carries a
  CLBD closing balance bound to a bank dimension, `import_camt053` compares it
  against the expected balance (opening-balance fold + booked postings up to the
  balance date + signed unconfirmed PROJECT rows) with a **0.10 EUR tolerance**
  (chosen to clear the ~0.03 EUR Wise drift with headroom) and surfaces a
  `statement_balance_check` with an advisory warning when they diverge. It is
  advisory-only and fail-safe (never blocks or throws out of the import), the
  comparison is EUR-base only. A non-EUR close returns the signed amount,
  date, dimension and `statement_currency` without a tolerance verdict.
  On successful execution with created entries, the per-dimension
  closing balance is persisted to `statement-balances.json` in the accounting
  bundle (bundle mode only; skipped with a note under single-file rules mode).
- **LHV statements** (`src/lhv/statement-adapter.ts`, `src/camt/day-reconciliation.ts`, `src/camt/executor.ts`). Fetch `get_account_statement` through yesterday in Tallinn with balances. On expired auth or missing `statements:read`, ask the owner to reconnect. Pass the unchanged JSON as a `.json` file (preferred; its save time marks a last day saved before it ended as incomplete), `json:<raw JSON>` or `base64:json:<data>`, with the exact plan-bound `statement_period`. Never echo inline statements. Preview first, ask the owner about holds and obtain approval before execution.
  - Closed LHV statements must balance (`lhv_statement_unbalanced`). Today's rows are provisional. A range ending today allows no cross-source creates. Exception: `statement_period.provisional_row_ids` (owner-approved, 1–10 LHV transaction IDs, `from` = `to` = today only) lets a booked outgoing EUR row of today be created when every ledger check passes and no unaccounted row of its amount, currency and a compatible direction lies within ±7 days (else `cross_source_possible_duplicate`); it is outside the balance gate, and the closed import of that day recognises it by bank reference and counts it in its gate. A stored LHV row whose marker carries the statement row's bank reference but another amount, currency or date holds it (`lhv_booked_row_mismatch`). Signed markers can carry `src=lhv`, settlement second `t=`, split leg `l=` and proof of a complete payment reference `r=p`.
  - Cross-source checks apply to LHV MCP statements and to CAMT with an LHV row on this dimension within seven days of the statement dates or period. Same-source identity still uses bank references (LHV transaction IDs). Journal labels are scoped to their marked source.
  - For a CAMT row farther than seven days from every LHV row, check the original statement before accepting a journal match. Another row's cross-source match can take its registration journal out of the scan. Use the same evidence a CAMT-only import would see, including competing claims outside the requested date filter.
  - Across sources require one unique, unused ledger row matching Tallinn booking date, amount, currency, direction, payment reference and byte-identical text. Both references may be empty. EndToEndId alone is no reference. Compare settlement seconds when both are available. A draft needs signed direction. Unproved references, uncertain text, stored split legs and competing matches require review. Split CAMT entries never match (`camt_split_entry_day`). Amount and name alone cannot establish identity.
  - `cross_source_ambiguous` also covers possible replays that a net balance cannot detect. A twin released by its sibling's bank-reference match is still held (kind `key`, `released_twin`) while an unaccounted row of its amount and direction lies within the settlement window, or a complete signed split CAMT entry (`l=i/n`, every index once, one entry by its `t=` second or bank reference) whose legs add up to its amount: a missing or misdated row could offset the replay in the closing balance (Astra high B1; the split case astra r2, the review names every leg); legs without `t=` whose detail references differ are also read together: legs of one date, direction, currency and leg count that supply every `l=i/n` index once and add up to the twin's amount hold it, every such combination named, never created (astra final B2, `dateOnlySplitsOf`); an existing possible-duplicate or opposite-replay review keeps its kind and gains the rows. Compare nearby unmatched rows of the other source or unmarked rows by amount and plausible direction. Hold candidates booked after the close and possible duplicate debits and credits when both directions occur. These checks can only request review. A hold that names a booked row dated before the statement's first day (e.g. the lone claimant of such a row) says to start the statement period at least 7 days earlier, so the row is inside the period (`earlierStartNote`; the rule itself is unchanged).
  - `cross_source_possible_duplicate`: an unmatched booked row of the same date, cents, currency and direction holds the statement row (never created, listed as `camt_held_row`). A booked row is absorbed only by the entry whose counterparty name, IBAN (also the marker's) or text agrees; a row another review names holds every entry of its key. The one agreeing row of a key that is CONFIRMED with exactly one matching registration journal is a quiet `cross_source_ambiguous` skip (`quiet_cross_source: true`), listed for review again when the closing balance does not reconcile. Next step: compare the named transaction with the statement; confirm an existing draft instead of creating another.
  - Require a complete past EUR range with one signed closing balance at its end. Compare to the cent against booked postings including opening balances, plus signed PROJECT rows and proposed creates. Unknown draft direction, unresolved opening dimensions or missing foreign base amounts prevent a pass. `cross_source_balance_gate` reports the reason and any measured difference. A statement saved before its last day ended (`incomplete_day`) is gated with a plain reason (`provisionalCloseGate`: nothing was created, the close is provisional, for CAMT that LHV MCP rows lie within 7 days) naming the exits (the same dates through LHV MCP, a complete past range ending yesterday starting at least 7 days before the first missing row, previewed with `process_bank_input`; or a new CAMT after that day) and an `owner_sentence_et` on each held row. Before each create under lock, refresh ledger and journals, repeat matching excluding this run's own rows, and check the balance with the remaining creates. Drift stops the run. The refresh re-reads only the statement's dates ± 35 days (`camtRecheckWindow`, `/transactions` and `/journals` date range); the rest comes from the run's one whole read before the plan check, and a record the window read no longer lists keeps its earlier copy (`mergeRecheckWindow`). A draft whose registration journal is already in the journal read is not counted again. A create the closing balance must clear of a plausible replay (an unaccounted row of its amount, or split legs, within the settlement window: `findCrossSourceMatches` `residual`) first re-reads the whole transaction and journal lists once and makes them the run's whole read, so a late older posting outside the window reaches the gate (Astra high B2). Every refresh keeps the records a window read of the run listed (merged by id, fresh status wins); a whole re-read that does not list one stops the write (`ledger_reads_disagree`, fresh dry run) (astra r2 B2). A record a refresh lists with another status (transactions: `status`/`is_deleted`; journals: `registered`/`is_deleted`) than the run's earlier read of it, other than the run's own creates, stops the write the same way instead of letting either copy win (astra final B1, `readsConflictOnState`). A stopped run lists each incomplete command in `errors`/`needs_review` (`camt_row_not_written`) as `failed` (stopped by a check, or rejected by the API: nothing written), `indeterminate` (sent, outcome unknown: the row may exist) or `not_attempted` (nothing sent), with summary `failed_count` / `indeterminate_count` / `not_attempted_count` (compact `counts.failed` / `indeterminate` / `not_attempted`) and one result-detail item per command in plan order, and recommends a fresh dry run (N3). An inline statement (`json:` / `base64:` `file_path`) is never echoed, so the suggested execute arguments lack it: the `camt_inline_source` note says to pass the same inline `file_path` on the first execute call, since a call without it fails; on `process_camt053` it also uses up the plan (fresh dry run), on `process_bank_input` the plan stays usable for a call that passes the statement (N4, astra r2).
  - CAMT-only imports retain the existing duplicate rules. A booking mismatch holds the day (`camt_booking_date_mismatch`). Pending writes are tracked in process by API server and IBAN. A write whose created ID is known holds nearby days until that row is listed or a live read shows it deleted, VOID or gone; a write with no created ID holds them for the rest of the server session, even once a look-alike is listed (`write_outcome_pending`; a server restart clears it). A definitive rejection (HTTP 4xx other than 408, `mutation_rejected`) wrote nothing and records no pending write. Never retry a pending write manually.
  - MCP imports leave clients unset. Reconciliation holds ambiguous transfers before pairing (`instruction_id_unavailable`). Inbox scans and journal acknowledgements exclude MCP statements. The one-time https://lhv.ai tip is for preview only.
  - An equal signed offset from missing or held rows can still hide a duplicate. Concurrent server processes and manually removed or altered markers are outside this guarantee.
- **Receipt attachment digests**: every successful purchase-invoice document
  upload (receipt batch, PDF / document booking, `attach_document`) records
  `{ sha256, entity_id, … }` in `receipt-attachment-digests.json` in the same
  bundle (connection-stamped, `src/connection-scoped-bundle-store.ts`; off in
  single-file rules mode). A record is a hint only: `receipt_batch` reports a
  file `already_attached` only after a fresh read of the invoice and a SHA-256
  of its current `document_user` bytes (≤ 20 downloads per run, shared by
  every file, each invoice downloaded at most once per pass and its result —
  these bytes, other bytes, or unresolved — reused by every later file).
  Every upload gets a new `base_document_files_id`, also for identical bytes,
  and downloads are byte-identical (live 2026-12-17): a stored record of the
  same invoice whose numeric id equals the fresh read's gives its `sha256` as
  the current bytes without a download (hints and backfill alike; several
  records of that id naming different bytes, another id, or no id download).
  Only downloads spend the 20; fresh reads have their own cap of 200 per run
  (`MAX_ATTACHMENT_READS`); a candidate past either cap is unexamined. Upload
  sites record no id, so a check's download records it and the next scan
  reuses it; an execute after a download-capped dry run may then end in
  `plan_drift` (nothing written; the next dry run decides every file).
  Before anything is decided, each receipt gets its own candidate table from
  its own extracted number, gross and date: invoices named by a recorded
  digest of its bytes, live attached invoices of any supplier under its
  invoice number, and every live attached invoice within EUR 0.02 and 7 days
  of it (any supplier, any number — AUTO or real — any currency; no per-file
  cap, nearest date first). The backfill (dry run and its execute projection)
  examines the whole table, also after a match, so one file's match never
  shortens another file's evidence (Astra A4). A file is `already_attached`
  only on a byte match (in its table or on any invoice the run has read); it
  is creatable only when every candidate in its table is resolved as other
  bytes (or proved deleted, voided or without an attachment). A candidate the
  budget leaves unexamined, or whose read/download fails or decodes to no
  bytes (empty or whitespace-only; backfill or recorded digest; the record is
  kept), holds the file (`needs_review`, `attachment_check_incomplete`,
  `attachment_check_unexamined_invoice_ids`), never "no match". A matched
  file whose own table kept such a candidate still counts in the
  sibling-duplicate search (a later sibling is held naming it). After the
  loop, a preview whose bytes another file's table proved on an invoice is
  re-decided as already attached (file order never decides). An unreadable
  digest store skips only the recorded hints; the backfill still runs. A record
  is dropped only after a successful non-empty download of other bytes or a
  proved deletion/invalidation/removed attachment (not when only another
  record of the current id names other bytes); changed metadata alone
  (also a number changed between list and fresh read) gets a fresh byte read. A held receipt keeps its
  supplier and still counts in the sibling-duplicate search.
- **CAMT review acknowledgements**: an owner-approved "journal N books this
  statement row" check (`continue_accounting_workflow` prepare/execute on a
  `camt_journal_review` item) is stored in `camt-review-acknowledgements.json`
  (same store factory; off in single-file mode). The CAMT projection applies one
  only when its full key matches, an inbox scan in this server process kept the
  statement for import for the active connection (in-memory registry keyed by
  connection + statement digest; after a restart or on a direct import of an
  unscanned statement the row stays a review, `camt_ack_needs_inbox_scan`), the
  movement is unique in the statement and across that connection's kept
  statements, and the one journal still moves exactly the row's amount; never a
  booking. The candidate carries its statement digest, and prepare and execute
  refuse `camt_ack_needs_inbox_scan` unless that digest has scan context for the
  active connection (also for a candidate saved before a restart). A second
  statement row that could use that journal prevents acknowledgement, even if
  a date filter or another review keeps that row out of the preview.

## Architecture

```
src/
  config.ts              # Env/file credential loading, server URL selection
  auth.ts                # HMAC-SHA-384 request signing
  http-client.ts         # Authenticated HTTP client (rate-limited, 60s timeout)
  cache.ts               # In-memory TTL cache (300s default, 500 entry max)
  index.ts               # Process entry point: stderr tee + createMcpServer() + fatal handling
  server-bootstrap.ts    # Thin re-export barrel (createMcpServer, buildSetupInstructionsPayload) — see server/
  server/
    create-server.ts     # createMcpServer composition root: config/setup-mode, McpServer, registration-order boundary, transport connect
    register-system-tools.ts # Multi-account + audit-log + credential + cache-control tool registrations (exact order)
    register-domain-tools.ts # Full domain-tool + resources + prompts registrations (exact order — security boundary)
    setup-mode.ts        # Setup-mode payloads/errors, credential-blocked API proxy, buildSetupInstructionsPayload
    server-instructions.ts # Lean per-session `instructions` string (< 1.5 KiB)
    release-notices.ts   # Point-of-use release notices + get_server_status payload
  runtime/
    connection-manager.ts  # Active-connection state + atomic switch_connection core (generation bump + dual cache clear)
    invocation-scope.ts    # Per-invocation AsyncLocalStorage snapshot store + connection-scoped API context
    audit-label-resolver.ts # Resolve-on-first-use audit-log company-name labelling
    runtime-context.ts     # Assembles + constructs the runtime safety context (plan/file-ref/op-result/workflow stores)
  prompt-registry.ts     # Canonical workflow-prompt registry (names, string-only arg schemas, sales variants)
  prompt-arguments.ts    # Strict string→typed parsers for prompt arguments
  workflow-prompt-source.ts # Loads workflows/*.md bodies + run-data for the registry
  prompt-surface.ts      # Shared renderer: safety wrapper, external-text sandbox, 64k budget
  prompts.ts             # Registers the rendered prompts as MCP prompts (text comes from the pipeline above)
  api/
    base-resource.ts     # Generic CRUD with caching (listAll max 200 pages)
    shared-read.ts       # Identical list reads in flight are sent once, per cache key + cache generation (a read after an invalidation, incl. `fresh`, never joins an older one); a joining caller runs its own connection guard
    clients.api.ts       # Clients (buyers/suppliers)
    products.api.ts      # Products/services
    journals.api.ts      # Journal entries with postings
    transactions.api.ts  # Bank transactions
    sale-invoices.api.ts # Sales invoices
    purchase-invoices.api.ts # Purchase invoices
    readonly.api.ts      # Reference data (accounts, articles, templates, etc.)
    pagination.ts        # Page metadata, completeness and terminal-page checks shared by resource and reference lists
  tools/
    crud-tools.ts        # ~50 CRUD tools for all entities + reference data
    purchase-vat-defaults.ts # Purchase VAT article/account resolution from reference data
    account-balance.ts   # D/C balance computation, client debt
    pdf-workflow.ts      # PDF text extraction, invoice validation, supplier resolution, booking suggestions
    bank-reconciliation.ts # Transaction matching, auto-confirmation, inter-account transfer reconciliation
    financial-statements.ts # Trial balance, balance sheet, P&L, month-end close
    aging-analysis.ts    # Receivables/payables aging buckets
    recurring-invoices.ts # Clone sale invoices for recurring billing
    estonian-tax.ts      # Dividend package, owner expense reimbursement
    document-audit.ts    # Duplicate detection, missing documents
    lightyear-investments.ts # Lightyear MCP and CSV reading, summary and registration of booking tools
  types/
    api.ts               # All TypeScript interfaces (~530 lines)
  resources/
    static-resources.ts  # MCP resources (accounts, articles, templates, etc.)
```

Workflow prompt text is generated by one pipeline — the canonical registry
`src/prompt-registry.ts` (names, string-only argument schemas, sales variants) →
the `workflows/*.md` bodies loaded by `src/workflow-prompt-source.ts` → the
shared renderer `src/prompt-surface.ts` → MCP prompts registered in
`src/prompts.ts` and the generated `.claude/commands/*.md` mirrors. It is not
hand-written in `src/prompts.ts`. See `ARCHITECTURE.md` → Workflow prompt
pipeline.

## Key Accounting Concepts

- **Year-end check** — `year-end-check` calls `run_accounting_report` with `report: "year_check"` on the four named profiles. Keep `src/reporting/year-check/` pure apart from the GET-only loader. Use read-only stores, explicit dates, wrapped party names and the ledger fingerprint for paging. Show errors, gaps and deferred counts even when ten questions are shown. Only a matching owner-confirmed dated VAT setting counts as remembered. Never save historical inputs, suppress arithmetic differences or perform corrections from the report.

- **Monthly overview**: `month_overview` (`src/reporting/month-overview.ts`) takes every figure from the function behind `profit_and_loss`, `balance_sheet` or `month_end`, over the one snapshot `loadMonthEndScan` returns as `source`. Unknown is null with a reason. The cost limits are in `UNUSUAL_COST`. A block is `provisional` only when a known question could change that figure: list the rest with `affects: []`. Never return payroll recipients or journal titles. Names are wrapped in the façade only. `operatingFigures` uses the account ranges of the annual report and returns the rest (3000, custom accounts) as `unclassified`. Cash on both sides of an entry is an own transfer only as far as its other accounts cannot explain it: what may be either is the question `mixed_cash_entries`. In an open month nothing is reconstructed, so amounts are `face_value`, never `known_part`.

### D/C Balance Logic

For annual report preparation start with `run_accounting_report`, `report: "year_check"`, `coverage: "complete"`, `annual_review: {}`. Keep the same confirmed period throughout. Use `coverage_handle` only for unchanged inputs, omit offset to advance reads, and start again after edits. Treat each source gap, draft and unresolved partner as independent evidence. A review checkpoint identifies changed checks, never authorises posting and does not store owner decisions. Compare approved prior figures and RIK rows in `generate_annual_report_data` using `worksheet` when available. Andmesild OK confirms a transfer only. Check the existing report in the reporting portal. Never submit twice or recreate native closings.

`src/estonian-tax-rules-annual-notes.ts` is the one list of annual report parts and notes (micro, small, full), by the START date of the financial year. Its rules come from RPS and RTJ 15 with a paragraph reference, never from memory. The lists are minimums: write "ei ole kohustuslike lisade nimekirjas", never "not needed", and keep `not_seen` apart from "does not exist". Disputed points get level `check`. `src/reporting/annual-notes.ts` chooses the list and adds what the books show.

For dated receivables and payables, use `cutoff.total_open` and `open_balances`. A null total or an unavailable control account is unknown. A verified subtotal excludes unresolved partners. Full aging includes unsent drafts for supported balances. Do not send them as part of a read-only review.
- **D-type accounts** (assets, expenses): balance = debits - credits
- **C-type accounts** (liabilities, equity, revenue): balance = credits - debits
- Journal postings use `base_amount` (EUR) when available for multi-currency entries
- Balance sheet handles **contra-accounts** (e.g., accumulated depreciation is C-type within Varad)

### Account Types (Estonian)
- **Varad** = Assets (normal balance: D, but contra-assets like kulum are C)
- **Kohustused** = Liabilities (normal: C)
- **Omakapital** = Equity (normal: C)
- **Tulud** = Revenue (normal: C)
- **Kulud** = Expenses (normal: D)

### Cache Invalidation
All mutating API methods (`create`, `update`, `delete`, `confirm`, `deactivate`, `uploadDocument`, `deleteDocument`) call `cache.invalidate(this.basePath)` after a successful API call, ensuring stale data is never served from cache.

Journal postings (`src/api/journal-postings-cache.ts`): the `/journals` list omits postings, so `listAllWithPostings` GETs each journal. A fetched journal is kept per connection namespace (one cache entry `<namespace>:journal-postings`, outside the `/journals` prefix, 120 s from its first entry) with its version = every scalar field of the Journals schema (the API has no modification timestamp), and reused while the freshly read list row has the same version. The list itself is still re-read after every write; only unchanged journals skip their GET. A write sent through `rik-write` (success or unknown outcome) drops what it may re-post: a journal write that journal, a transaction register/invalidate its registration journal (`operations_id`), other transaction/client/product writes nothing, any other write everything. A fetch is kept only when no invalidation happened since it started and it matches the list row. `clear_cache` and `switch_connection` clear it with the namespace. A caller that needs a fresh read passes `listAllWithPostings(range, { fresh: true })` / `loadJournalsWithOpeningBalance(api, { fresh: true })`: the list cache is dropped and every journal is GET again (fetched journals still refresh the store). The draft-reading decisions do so: dividend commitments and pre-report drafts on execute (`prepare_dividend_package`), year-end draft/existing-entry detection on execute; registered-only reporting may use the store. A confirm/invalidate/delete sequence of 10 rows over 40 journals: 955 → 60 journal GETs (`journal-postings-cache.test.ts`).

### Lightyear investments
- Ordinary booking with Lightyear connected needs no file. The separate closed-period review also requires the original Account Statement. The host reads listAccounts and all unfiltered listActivity pages (size 50) and passes them as `mcp_activity` (`src/lightyear/mcp-activity.ts`) to the parse, trades, distributions, revaluation and summary tools. The activity is translated into the CSV's `AccountStatementRow`s and runs the CSV planners: same keys, amounts, accounts, USD pool and holds. Never reconstruct a CSV.
- **MCP coverage**: the whole history is `read_from` 2020-01-01. Missing or inconsistent pages are refused (`activity_page_missing`, `activity_page_size`, `activity_pages_inconsistent`). Lightyear's paging also counts entries it does not show, so a full page may have fewer than 50 items: re-read, then `short_pages`. `activity_ref` keeps passed pages in this process for the day; each period has its own ref. `page_files` entries carry the requested page number. `INVESTMENT_PLAN_ORDER` / `ORDER_DRAFT` count as their nested orders only when these add up to the outer amount.
- **Opening from history** (`cost_basis.opening_from_history`, MCP only): `openingFromHistory` (`cost-comparison.ts`) computes the lots and answers `opening_confirmation_required`; nothing is booked until `confirmed_opening` equals its `opening_confirmation` (binds company, account, day, method, fee treatment, reconciliation, splits, the lots digest and the resolved investment and broker accounts and dimensions). A suspected split is always the owner's answer (`splits` / `no_split_isins`).
- **Confirmed facts** live in `lightyear-account.json` beside the rules bundle or under `<rules file>.data`. The owner approves the start, opening lots, answers, valuation dates and report costs. `account-facts.ts` also keeps the reading limit, ECB rates and unfinished writes. A dry run changes none of them. The 0.64 files supply historical suggestions and method evidence only.
- **One movement key** (`movement-key.ts`) uses UTC second, type, currency, security and quantity. Both legs of a conversion share one key. The sources can name one security differently (SAP.DE, SAP): a movement with the same ISIN, type, currency and second counts as a possible replacement of one that is no longer shown, so both wait for the owner. Preserve the original CSV reference for certificates. Journal numbers carry `LY:<key>`, the monthly member hashes or the valuation day, plus a digest of date, membership and balance-sheet postings (`numbers.ts`).
- **Start** (`start.ts`). Confirm `book_lightyear_fx_revaluation` in opening mode for each Lightyear account and broker account or dimension, even with no USD or after an upgrade. It saves the day, USD quantity, EUR carrying value, keys in the overlap and highest journal ID. No journal is created. The start must cover earlier versions’ entries. Newer journals after that day are checked normally, even after losing local files. A previously unseen movement in the overlap or a newer journal dated up to the start needs review.
- **Complete days** (`settlement.ts`, `movement-list.ts`). A reading can advance through its end or the UTC reading date minus seven days, whichever is earlier. For CSV assume the last file day as the reading date unless the owner confirms `statement_exported_on`. Ask for an export through today first. Overlap the last complete day or start by 14 days. The inbox reports `read_through` and `read_from`. A reading alone says nothing about booking.
- **Movement list**. An executed run keeps the rows since the start and its overlap in `lightyear-movement-list.json`. The list combines both sources and preserves repeated keys, changes and missing rows. `openRun` in `run.ts` loads the company journals and the account’s movements, rates and answers for both booking tools and valuation. A lost list requires a fresh reading.
- **Corrections**. For a CSV without a confirmed export date, keep the earliest and latest possible observation days with the movement. An older file cannot reinstate a superseded payment. When export order is uncertain, resolve conflicting rows with current MCP activity or a confirmed later export. If the USD total remains uncertain, check the actual holding before supplying `expected_usd_holding` for the opening.
- **One coverage decision**. Only `coverageOf` in `src/lightyear/coverage.ts` decides whether a movement is booked, open, disputed or needs no entry. It uses live journals, movements and confirmed answers. A valid number and digest with no competing claim proves a booking. An unregistered draft also prevents a duplicate. Registration still requires separate approval. An absent journal can reopen its movement. A partly missing group stays disputed.
- **Owner questions**. Each unmatched broker journal, including a changed or copied tool entry, gets one question covering nearby movements and any members the journal names. Matching totals are hints. A bank transfer between broker and bank accounts is excluded. `own_entries` carries `journal_id`, `question_id` and `books` with the exact references or an empty list. Changes to entry facts or new candidates invalidate the answer. A title edit alone does not. Multiple manual entries may cover a movement together.
- **Execution**. `src/tools/lightyear-executor.ts` rechecks the books under the Lightyear lock before each journal. A write is marked unfinished before sending and resolved by an explicit rejection or verified readback. A later preview can find the exact number and digest. Otherwise all Lightyear bookings wait until the owner checks the books and supplies the absent number via `not_booked`. Never infer absence from a timeout.
- **Per trade or monthly**. `save_lightyear_booking_frequency` records the account’s choice from a full month boundary. `monthly_mixed` groups a complete, settled month after the start. A partly booked month cannot be grouped. `monthly-mixed.ts` totals debit and credit separately by account and dimension. Review the totals and digest of all rows and use `monthly_page` for the itemised list. Income remains separate.
- **Printed rate too short** (`dealt-rates.ts`): when the printed rate misses the dealt amounts only by rounding, the amounts give the rate (MCP rows, the comparison, the opening, and USD conversions from the CSV). A rate that contradicts the amounts both before and after the fee holds the conversion.
- **Cash funds**. BRICEKSP and ICSUSSDP are omitted from ordinary trade booking by default. They are money also with `skip_tickers: "none"` (owner decision 2027-01-02): no fee method in the title or in the saved choice, no purchase-fee treatment, and the yearly share check ignores them, also in old entries.
- **USD is never paired** (owner decision 2026-12-25): every USD row is booked by its own type and exact cents through the USD pool (below). Do not reintroduce a time window, a cent tolerance or a match between a trade and "its" conversion for USD amounts, rates, pool movements, identity or order. **One exception, for the fee only** (owner decision 2027-01-01): at cost, the fee of an EUR to USD conversion belongs to the share when exactly one USD share purchase follows it 0 or 1 second later and that purchase has no other such conversion (`exchange-fees.ts`). Evidence: in two real statements 119 of 130 conversions had exactly one such purchase, none had two, and the next nearest was almost two minutes away. Many covered only the missing dollars, so time is the evidence and equal amounts must not be required. Up to 0.64 a purchase or income was booked together with its conversion; those journals stay as they are.
- **Other currencies** have no USD pool. A trade requires its own conversion. Income uses its corresponding conversion when available, otherwise the ECB rate. No FX-source preference is required.
- **Sales** use reconciled quantities and EUR carrying values in FIFO or moving weighted average. `positions.ts` reconstructs them from confirmed lots and later orders. Unresolved trades hold later sales of the same security. A change outside the statement (split, impairment or account transfer) requires a fresh start. A fee-expensed sale can use an approved Lightyear gains report. Save its cost and method per sale. Moving from such sales to calculated costs requires a new start with lots.
- **Purchase fees have no default** (`fee-method.ts`). `reporting_method` says whether the fees of a purchase go into the share's cost (`efs_micro_abridged_cost`) or into expenses (`efs_fair_value`, RTJ 3 p 9-11). When a plan depends on it and neither the call nor the saved `fee_method` fact gives it, nothing is booked and the owner is asked. Fee-free purchases, conversions and cash funds at par are not held for it. The fact holds dated periods per account scope and is saved only with an approved plan that uses it or with an opening with positions. It is never derived from journals. It is saved before the first entry is created, like every fact of a plan, so it stays when that entry is refused. An answer that no entry has used is corrected with `reporting_method_change` on its own first day. The reporting method of a reviewed opening counts as saved. `reporting_method_change` starts a new period. Each trade uses the treatment of its own day and each sale the carrying amount of its lot. The title check refuses entries that contradict the recorded periods. The fee of a conversion made for one purchase follows the order fee: in other currencies the paired one, in USD the one that `exchange-fees.ts` ties by time. A USD conversion larger than the purchase gives only its pro rata part. Any other conversion fee is an expense, and an unclear case is a warning, never a hold. The USD fee stays in the conversion's own entry (D investment / C broker), so the purchase entry does not show it, but its lot cost includes it. Such a conversion waits while its purchase cannot be booked. A purchase without one waits only when its exchange is missing from the reading (`usdShortfalls`): the USD cash before it, fund units excluded, is known and too small. Income counts from its own day, a fund sale up to a second later. Enough or unknown cash never holds it beyond the ordinary seven settlement days, and fair value never does. The cash is known from `usd_cash_cents` of the start, from a start at zero, or once all USD is gone. One shortage ends that knowledge, so a booked gap holds nothing later. An exchange made for a purchase that is not booked is never planned without a policy, also when that purchase is held. A booked exchange proves its own fee: a debit on the investment account is in the cost of the purchase whose hash ends its title (`shareFeeTitle`), whatever a later reading shows next to it. Without that hash and with several possible purchases, their sales wait. A debit on another investment account or dimension holds the purchase. An exchange whose entry is gone waits when a booked sale or the reconciled lots have counted its fee, or may have. Known limit: an exchange at 23:59:59 UTC is not tied to a purchase at 00:00:00, because US and European exchanges do not trade then. Compare whole seconds of `time` and `fillTime` in both sources, never `bookedTime`: an exchange can settle a day after its order. Entries through 0.82 expensed these fees also at cost. They keep what they hold: `exchangeFees` (`trade-planner.ts`) reads it from their debits for every lot-cost path, and a purchase that is already booked takes no more. `src/reporting/share-method.ts` compares the chosen annual report with the saved periods and the registered purchases of a financial year, by the guideline edition of that year. It advises only: the worksheet, `annual_review` and `prepare_year_end_close` show it, and it never blocks or changes anything.
- **One cost method per company**. `planCostMethod` (`cost-method.ts`) gets journal evidence and checks each trade against the company period for that day. Earlier periods are derived once from pre-upgrade records at start confirmation. With no saved decision, an unmarked report sale counts as FIFO. A cash fund sold at par supplies no evidence. `earlier_gains_method` requires owner confirmation and cannot override a recorded trade. A justified change (`cost_basis.method_change` or `capital_gains_method_change`) can start only on a verified first day of a financial year. No account may have used the old method from that day onward. A change alone requires no new start when the lots are known. Check again before saving periods and before each journal. A failed or deleted journal does not cancel the method decision. `compare_cost_methods` uses the planners in memory for both methods. Only owner-confirmed splits restate earlier quantities.
- **Unknown rows**: both booking tools warn about rows of an unknown or mis-cased type; a trade with an empty `Reference` is `reference_missing` (review)
- **Dry run default**: `book_lightyear_trades`, `book_lightyear_distributions` and `book_lightyear_fx_revaluation` default to `dry_run=true`

- **Historical review** (`opening-conflicts.ts`, `historical-positions.ts`). A shared document number requires distinct movement evidence, complete historical balances, verified FIFO costs and a separate owner decision. The reviewed opening binds the account, ledger and positions. Recheck changes before later booking. Preserve the underlying journals.
- **Closed FIFO periods** (`closed-reconciliation.ts`, `closed-ledger.ts`, `closed-cash.ts`). For `closed_period` use the independent Account Statement only to identify orders and linked receipts in settled, complete MCP history. Replay FIFO from registered purchase debits, check individual sale differences and compare cash at USD-flat closes. Match each group of signed differences to identified adjustments. Keep unrelated bank transactions on the same investment dimension separate. Report the first intermediate deficit for explicit owner acknowledgement and reject a negative unrelated closing balance. Preserve every historical warning. A two-line net receipt with a fee requires `net_fee_evidence` and no withholding. Display `net_only_fees` for separate review. Only the cash is verified. An unchanged entry of these tools (key and digest, `isToolEntry`) is its own document for a surviving purchase. Withheld tax may be one debit on any other asset account only when it equals the tax of its linked receipt.
- **Approval and continuity** (`closed-period.ts`). The first preview requires no attestation. Bind its review ID to the account, ledger, source, full activity, splits, links and allocations. After explicit owner approval and both position attestations, a separate plan execution stores the start and lots. It creates no answers or historical journals. Recheck all evidence on use, including later approved lots and their acquisition references, the ledger and activity through their date. Use a fresh complete MCP read for bookings. A mid-month cutoff can support a monthly draft only after checking the whole month for a neutral earlier period and competing journals.
- **Monthly simulation** (`lightyear-month-simulation.ts`). Use the production planners on a detached ledger and compare the results with a fresh read of the books. The supplied opening and fee policy remain assumptions. Registration is separate from coverage. Compare each available movement, broker cash and savings, ISIN quantities and ledger carrying amounts before revaluation. A simulation cannot authorise writes or establish that a period is closed. `closing-entries.ts` checks the projected postings of individual movements and complete monthly groups. After a reviewed opening, verify separate bank transactions and each day’s balance before adjusting the investment comparison. A deficit retains the raw registered balance for review.

### ECB reference rates

Keep the transaction date and the observation date separate. For foreign-currency
transactions and monetary balances use the rate in effect on the transaction date
and reporting date respectively ([RTJ 1 §§93–94](https://www.fin.ee/sites/default/files/documents/2020-10/RTJ%201%20RAAMATUPIDAMISE%20AASTAARUANDE%20KOOSTAMISE%20%C3%9CLDP%C3%95HIM%C3%95TTED.pdf#page=17)).
For the services covered by the limited VAT tool use the ECB rate in effect on
the VAT date under [KMS §§11 and 29(13)](https://www.emta.ee/ariklient/maksud-ja-tasumine/kaibemaks/kaibemaksu-arvutamine-ja-tagastamine/arvestatud-kaibemaks).
The [ECB publishes reference rates](https://www.ecb.europa.eu/stats/policy_and_exchange_rates/euro_reference_exchange_rates/html/index.en.html)
on working days except [TARGET closing days](https://www.ecb.europa.eu/ecb/contacts/working-hours/html/index.en.html).
For Sunday 2026-12-27 the applicable publication is Thursday 2026-12-24.
Friday 2026-12-25 was a TARGET closing day.

`src/fx/ecb-rates.ts` reads the ECB euro reference rates from
`https://data-api.ecb.europa.eu/service/data/EXR/D.{CCY}.EUR.SP00.A?startPeriod=…&endPeriod=…&format=csvdata`
(public, no credentials; HTTPS, fixed host, 10 s timeout, ≤ 64 KiB body, every row's `KEY`,
`TIME_PERIOD` and `OBS_VALUE` checked; `OBS_VALUE` is foreign units per 1 EUR, kept as the
published string). A lookup can return the latest observation within seven calendar days.
Before using it for a new booking, check `isRateDayFor` via `replayApplicableFx`.
Only weekends and TARGET closing days may separate the observation from the requested day.
A missing scheduled observation gives `ecb_rate_day_missing`. Retry the preview once the
rate is available. An invoice comparison stays advisory. Today or later (Europe/Tallinn)
gives `ecb_rate_not_final`. No observation, a network failure or an HTTP error gives
`ecb_rate_unavailable`. A malformed answer gives `ecb_response_invalid`.

Cache a rate as final only when `isRateDayFor` accepts its date and the response
includes a later observation. Otherwise the next preview asks again. This cache
holds public data and survives `switch_connection`.

Dry runs freeze the outcomes they used, including failures, in the plan's private
`fx_outcomes`. Execution checks applicability again without fetching. A key the
plan never resolved gives `fx_rate_unbound`. If the commands change, execution
stops with `plan_drift`. For historical evidence `replayFrozenFx` can still read
the observation used by a previous version. Retain the EUR amount of a registered
journal. Replacing a deleted journal requires an applicable rate.

### Lightyear USD balance and valuations

`src/lightyear/replay.ts` starts with the confirmed USD cash plus ICSUSSDP and their EUR value. It replays movements in UTC order, inflows before outflows within one second, then by key. Each tool values new entries from this replay. The coverage decision is independent of it.

- EUR to USD adds the EUR spent before fees. The fee is never part of the USD value: it is an expense, or at cost part of the one share that the exchange was made for. USD income and sales add dollars at the ECB rate of their day. A purchase uses the average EUR carrying cost of the USD it consumes. Book the security at the ECB value under the chosen fee policy and recognise the exchange difference separately. Exchanging USD into EUR also realises the difference. A conversion with no fee or exchange result needs no journal.
- A verified journal contributes its actual broker and investment amounts. For a combined entry, replay the members and allocate the remaining difference to the last applicable member. Show differences that a late movement or changed rate would have caused. Never change an earlier entry automatically.
- A manual entry covering a single USD movement contributes its own broker value. For a combined manual entry use calculated amounts, show any difference and hold later USD outflows if the totals disagree. An earlier open or disputed USD movement holds later USD outflows and valuations.
- `book_lightyear_fx_revaluation` in `revalue` mode compares `expected_usd_holding` with the replay and values the balance at the ECB rate of `as_of`. Save every approved date, also without a journal. `FX:<day>` uses the same coverage function. Deleting its journal reopens that valuation. Restore it after review, or withdraw that date with approved `mode: "drop"`.

The rules are held together by `src/tools/lightyear-ledger.property.test.ts` (seeded histories over both tools, both sources, both methods and books made by 0.64;
`LY_SEEDS=60`, `LY_FROM=<first seed>` for fresh ones). A failing seed is a bug or a wrong rule; never loosen an invariant to pass it.

Read-only rebuild (`src/lightyear/rebuild.ts`, script `npm run lightyear:rebuild-compare`): `simulateLightyearYear`
runs the production planners `extractLightyearDistributions` / `planLightyearDistributions` / `planLightyearTrades`
(the code `book_lightyear_distributions` and `book_lightyear_trades` run after reading their files) over an
in-memory ledger from an asserted opening. The simulation uses the same movement list, coverage and valuation code and touches no company records.
`compareWithBooks` (pure) diffs the proposal with live journals over the run's inclusive `--from..--to` range per account/month, `LY:` reference (equal = one
journal, same effective date, same posting multiset) and broker TRANSACTION transfers. The script's `GetOnlyHttpClient` throws on any non-GET before sending; nothing is written.

## Security Notes

- File read operations (PDF, CSV) resolve symlinks via `realpath()` and re-check extensions
- `safeJsonParse` enforces 1MB input size limit
- `listAll()` is bounded to 200 pages max
- HTTP client rate-limits to ~10 req/sec
- No health probe: failure advice comes from the failing request alone, no extra request is sent. An unauthenticated probe cannot tell a healthy API from an all-401 incident / IP block — the healthy live API answers unauthenticated `GET /v1/openapi.yaml` with 401 (live-verified 2026-11-04) — so it was removed. A 401 gets the key/IP/clock list plus "if several connections fail at once or this one worked moments ago, suspect a server/IP-side block, do not change keys"; 5xx/network/timeout gets "API did not answer, probably not credentials, retry later"
- 401 brake (`src/api-health.ts`, `authBrakeFor(baseUrl)`): ONE brake per API server shared by every connection (switching connections does not bypass it). each connection keeps its own 401 history (a success resets only that connection's history, so a healthy connection cannot erase a stale one's failures); 3×401 within a sliding 60 s across those histories → 60 s local `auth_cooldown` (nothing sent) with `distinct_connections_401` (connection labels counted, never secrets; ≥ 2 = server/IP-side problem). The cooldown is rechecked immediately before every fetch (after rate-limit waits and retry delays); the local refusal is never counted as an upstream 401. Expired sub-threshold 401s drop out of `get_server_status`. The per-tool audit-label lookup (`GET /invoice_info`, `src/runtime/audit-label-resolver.ts`) is not retried for 5 min after a failure, never feeds the brake (`excludeFromAuthBrake`; the cooldown still refuses it), and never runs for `get_server_status` or the catalog's `setup` / `connection` groups, so credential-free tools on stale keys cannot trip the brake. `get_session_log` and `list_audit_logs` wait at most 10 s for it (`AUDIT_LOG_READ_WAIT_MS`), then answer with a notice that entries saved under the company's name may be missing; they skip the company-identity lookup; the name lookup goes on for later calls and is aborted at shutdown once no call runs. All other tools, `clear_session_log` included, wait for its outcome
- 429 cooldown (`src/api-health.ts`, `rateLimitCooldownFor(baseUrl)`): ONE per API server shared by every connection. A 429 whose Retry-After (seconds or HTTP date) exceeds 15 s blocks further sends for that time; up to 15 s it is waited out, at most 20 s per request (23 s with 503 retries after it, below the 30 s lock waits). A 429 still there after the retries or that time (also with no, invalid or past Retry-After) blocks for 60 s. A block holds back further sends, is bounded to 15 min, runs on the monotonic clock (the shown time is wall clock) and is never shortened by a later answer. Later, queued and retry-sleeping requests are refused locally before sending (`HttpError` status 429, code `rate_limit_cooldown`, `retry_not_before`), a definite non-write. The 429 that started it carries `retry_not_before` without the code. `batch_confirm_journals` / `batch_delete_transactions` stop there (`stopped_early.not_attempted_ids`). A 503 never starts it
- Error messages are sanitized — upstream API body text is kept off `Error.message` and forwarded on `HttpError.upstream_detail`, OCR-sandbox-wrapped
- Cache is bounded to 500 entries with LRU eviction
- `get_session_log` drops whole entries from the old end when the text passes 20,000 characters (`newestAuditEntries`) and says how many were left out
- `logAudit` warns (non-blocking) when an entry exceeds PIPE_BUF (4096 B); cross-process append atomicity is guaranteed only below that bound

### OCR / untrusted-text sandbox policy

External-provided text (PDF/OCR, CAMT XML, Wise/Lightyear CSV, upstream API
error bodies) can carry prompt-injection payloads. To keep these out of the
LLM's instruction stream, the affected MCP tool outputs wrap the relevant
fields with a per-call random nonce sandbox via `wrapUntrustedOcr` in
`src/mcp-json.ts`:

```
<<UNTRUSTED_OCR_START:<128-bit-hex-nonce>>>
...untrusted content...
<<UNTRUSTED_OCR_END:<128-bit-hex-nonce>>>
```

**Wrapped at MCP output:**
- Direct processing tools: `extract_pdf_invoice`, `parse_camt053`,
  `import_camt053`, `process_receipt_batch`, `parse_lightyear_capital_gains`,
  `parse_lightyear_statement`, `import_wise_transactions`, etc. (Granular-gated
  tools listed here stay wrapped when exposed; the merged entry points that
  delegate to them — `process_camt053`, `receipt_batch`, … — inherit the same
  wrapped output.)
- `get_document`: the stored/uploaded-document filename (`name`) — it is
  user-supplied content, so it is wrapped in both the metadata-only and
  full-payload branches.
- Review/analysis tools consuming imported data: `reconcile_transactions`,
  `reconcile_inter_account_transfers`, `analyze_unconfirmed_transactions`,
  `classify_unmatched_transactions`, `suggest_booking`,
  `find_missing_documents`, `detect_duplicate_purchase_invoice`,
  `month_end_close_checklist`, `generate_annual_report_data`,
  `compute_account_balance` (with `include_entries=true`),
  `compute_receivables_aging`, `compute_payables_aging`,
  `create_recurring_sale_invoices`.
- Upstream API errors: `HttpError.upstream_detail` (forwarded to MCP via
  `toolError`).

**Length cap on OCR blobs:** the OCR `raw_text` inlined by `extract_pdf_invoice`
and the receipt-batch output is truncated to `MAX_UNTRUSTED_TEXT_CHARS` (~20k
chars) via `capUntrustedText` before wrapping, with `raw_text_truncated` /
`raw_text_length` markers when cut — booking uses the structured `extracted`
fields, so a pathological/oversized document cannot flood the consuming LLM's
context.

**Stored import-origin text in CRUD reads (wrapped since D01, 2026-07-18, 5147c681):**
- Generic CRUD read handlers (`get_journal`, `list_journals`, `get_client`,
  `list_clients`, `get_transaction`, `list_transactions`, `get_sale_invoice`,
  `list_sale_invoices`, `get_purchase_invoice`, `list_purchase_invoices`,
  etc.), the guided `search_accounting_records` / `inspect_accounting_record`
  and the dynamic resources return the API payload with ONLY the
  import-origin free-text fields of `EXTERNAL_TEXT_POLICY`
  (`src/external-text-renderer.ts`: client/product `name`, journal `title`,
  transaction `description` / `bank_account_name`, invoice `client_name` and
  `items[].custom_title`) wrapped by `renderExternalEntity`. These fields can be
  auto-created from OCR/CAMT/CSV and persisted without character-by-character
  review, so reading them back was a stored (second-order) prompt-injection
  vector; the earlier "trusted once persisted" decision is superseded for them.
  Every other field (ids, amounts, dates, references, status) stays raw, and the
  write side strips markers from the same fields (`desandboxExternalEntity` /
  `desandboxAllStrings`). Each wrapped value costs about 90 characters of
  output; the 128-bit nonce is deliberate, do not shorten it.

**Intentionally NOT wrapped — conscious architectural decision:**
- Operator-configured reference data in CRUD reads (chart of accounts,
  dimensions, currencies, articles, templates, bank and invoice settings) is
  returned raw: it is not import-origin.
- MCP resources in `src/resources/static-resources.ts` follow the same
  policy: they expose configured reference data (accounts, articles,
  templates), not imported content.
- MCP resources in `src/resources/accounting-knowledge-resources.ts`
  (`earveldaja://accounting_knowledge` and `…/{path}`) expose the OKF
  accounting-rules bundle as trusted, unwrapped operator configuration.
  Alongside `save_auto_booking_rule` and `save_annual_report_account_rule`,
  `accounting_data_transfer` can install rules after operator approval.
  During import, treat each proposed rule's `imported_text` and `diff` as
  untrusted data. Show both and all holds to the operator before approval.
  Invalid or incompletely previewed rules stay held. Replacing a differing
  rule requires naming it in `apply_rule_files` and reviewing the new preview.
  Concept reads are path-traversal-guarded (resolved/realpath must stay
  inside the bundle, `.md` only).

**Tool inputs are strict.** The connection-scoping Proxy in
`src/server/create-server.ts` wraps every raw-shape input schema in
`z.object(shape).strict()` after adding the `connection` guard, so an argument a
tool does not declare is refused (SDK input-validation error) instead of being
silently dropped. A remapped action (`remapHiddenGranularTool`, derived from
the catalog's `granular_of` — `selector` names the branch argument, `mode` or
`action`; `remapGuidedBankFacade`; `remapGuidedInterAccount`) must emit only
keys its destination declares in that profile — pinned per profile by
`src/tool-surface-contract.test.ts`. A single-connection server declares no
`connection` argument, so passing one there is refused too.

**When adding a new tool:** if it emits text from OCR/CAMT/CSV, upstream API
errors, or fields known to be populated by import flows (journal title
originating from auto-booking, client/supplier names auto-created from
receipt OCR), wrap at MCP output. CRUD `get_*`/`list_*` render through
`renderExternalEntity` (import-origin fields wrapped, everything else raw);
add a new import-origin field to `EXTERNAL_TEXT_POLICY`.

## Estonian Tax Rules

- **KMD INF**: Partner invoice data, threshold 1000 EUR net per partner, separately for issued and received invoices. For tax periods from 2027-01-01 it is part of the one VAT return, not an annex (KMS § 27 lg 1²)
- **Standard VAT rate**: 24% (from 1.07.2025)
- **VD**: Intra-Community supply data (EU only). A separate report through December 2026; for tax periods from 2027-01-01 it is part of the VAT return, due with it on the 20th (KMS § 27 lg 1⁵; § 28 repealed). KMD row numbers do not change
- **CIT on dividends**: 22/78 from 2025-01-01; 20/80 before (date-gated `CIT_RATE_TIMELINE` / `getCitRateForDate` in `src/estonian-tax-rules.ts`, re-exported from `src/tools/estonian-tax.ts`)
- **Dividend booking (net vs. gross)**: `prepare_dividend_package` debits **only the net dividend** to retained earnings (Jaotamata kasum; account resolved by name against the company chart, standard 2960, override with `retained_earnings_account`). The CIT is a current-period **income-tax expense** (the P&L "Tulumaks" line), booked to an 8900-series Kulud account (auto-detected via `resolveIncomeTaxExpenseAccount`, override with `income_tax_expense_account`, default 8900), NOT a second debit to retained earnings. Per Estonian GAAP / RTJ the dividend income tax (TuMS § 50) is charged against current-year profit, not equity directly. All equity/liability accounts (retained earnings, dividend payable → standard 2650, dividend income-tax payable → standard 2656, share capital → standard 2900) are **name-resolved** against the actual chart via `src/account-resolution.ts`, with the standard number as fallback.
- **ÄS § 157 lg 1 starts from the APPROVED annual report** (`src/dividend-capacity.ts`, called by `prepare_dividend_package`). Required inputs (schema-optional, handler-required → `approved_annual_report_figures_required` with a ledger diagnostic for the named cut-off): `approved_report_year` and optional `approved_report_period_end` R = the report's last day (default 31 December of that year; the year is the one R falls in, else `approved_report_period_end_invalid`; required when e-arveldaja's own close titles show a financial year not ending 31.12 and the latest native close does not end 31.12 → `approved_report_period_end_required`; a native close of that year ending on another day → `approved_report_period_end_conflicts_native_close`; these titles are read for the hold only, never for an amount; bound in the plan args; R must satisfy (Y−2)-01-01 ≤ R < dividend date, Y = dividend year, else `approved_report_year_out_of_range`), `approved_retained_earnings` and `approved_profit_for_year` = the balance-sheet lines "Eelmiste perioodide jaotamata kasum (kahjum)" and "Aruandeaasta kasum (kahjum)" of that report — taken from the owner or the report, never computed. lg 1 = approved − Σ d(j) over every non-deleted journal (registered or draft, any date) after R, d(j) = max(0, −ΔEQ, −ΔALLEQ) in cents (EQ = 2960/2970/9000 by number and name incl. inactive accounts + the configured result account; ALLEQ = every Omakapital account ∪ EQ): monotone, so nothing booked after the report raises lg 1 (credits, income, corrections into equity never add; a debit correction or a late legacy loss close counts, conservatively). Cross-check: ledger L_R = Σ(C−D) on EQ ∪ Tulud/Kulud of registered journals up to R (plus a registered INITIAL dated exactly the day after R, the boundary opening); a difference holds `approved_report_ledger_mismatch` unless `ledger_difference_acknowledged` equals approved − L_R to the cent (only after checking the owner's report). Other holds: `distribution_history_incomplete` (registered INITIAL after R other than the boundary opening; no acknowledgement lifts it), `dividend_amount_unverified` (a foreign posting without `base_amount` on any account the calculation reads), `pre_report_equity_draft` (draft dated ≤ R with an equity posting, unless ΔEQ = 0, ΔNA = 0 and it posts to no protected share-capital/restricted-reserve account, e.g. a draft RIK result entry or 2970 → 2960 transfer), `pre_report_draft_reduces_net_assets` (any other draft dated ≤ R whose ΔNA < 0, e.g. a pending year-end expense: register or delete it so the books match the approved report; its postings are EUR-checked too). Holds return only a `diagnostic`, no maximum or verdict; `force` never lifts them. No closing-journal detection in the dividend path (`isYearEndClosingJournal` is reporting-only). Advisory EMTA check (`src/emta-cit-double-expense.ts`, in `prepare_dividend_package`, month-end and the annual report; outside every plan): a registered EMTA prepayment-account draw-down (D income-tax expense / K 1516) that repeats a booked dividend CIT. Corrections are allocated by date to the latest earlier draw-down (else the earliest later one); an allocated correction settles only its own draw-down's liability, never an earlier one's. A correction is proposed only when the CIT of the previous month's dividend payouts (live non-EMTA debits on the dividend payable account, date-gated rate) matches it and an open CIT liability covers it (`matched_dividend_tax`), the liability being the one with the accrual or else the only one covering it (several → `liability_ambiguous` with `ambiguous_liability_accounts`, warning only; it consumes no open credit, so a later finding on any of those accounts is `liability_ambiguous` too); without a payout it is `accrual_without_payout` (ask the owner, nothing proposed), else `open_liability_only`.
- **lg 3 net-assets floor (ÄS § 157 lg 3, § 278 AS) is GROSS-based**: as-of net assets (registered, Σ(C−D) on ALLEQ ∪ Tulud/Kulud, verified cents) − floor (share capital clamped ≥ 0 + per-account clamped restricted reserves: name-detected "Kohustuslik reservkapital" ∪ 2940 and share premium "Ülekurss" ∪ 2920, override `restricted_reserve_accounts`; the year-end reserve-capital target and the year-end close/financial-period recognition sets exclude share premium, `includeSharePremium=false`) − commitments ≥ gross. Commitments: every draft after R and every registered journal dated after the dividend date (d = 0 journals such as a split CIT draft included) reserves max(0, −ΔNA) + per-account increases of protected accounts. `maximum_distributable.max_net_dividend` = largest integer-cent net with net ≤ lg 1 and net + CIT (rounded as booked) ≤ headroom (`no_positive_capacity` when 0). `force=true` overrides only these two numeric shortfalls (use only alongside a legitimate action such as a capital reduction), never a hold or the ledger-imbalance block. Proposed journal targets are role-checked (`dividend_target_invalid`, also for a missing or inactive target, with a `diagnostic` and the compliance notes): retained target in EQ and Omakapital, CIT expense Kulud 8900–8999, payables Kohustused, share capital by name or 2900, no account in two roles, posting targets active; an override never establishes its own role. One journal per shareholder+date: an identical retry (same client, date, EUR currency and postings) returns `duplicate`; any difference is `dividend_key_conflict` with `mismatch` (`client`/`effective_date`/`currency`/`postings`, or `journal_unreadable` when the same-key journal could not be read). After the holds, a journal among `distributions_since_report` (except one numbered with the canonical key `DIV-<its own date>-<its own client>`; a hand-chosen `DIV-001` counts) whose d equals the requested net to the cent and whose client is the shareholder or empty refuses `possible_existing_dividend_journal` (`candidate_journals`; most likely the same dividend booked by hand); `separate_from_journal_ids` equal to exactly those ids (plan-bound) lifts it with a warning.
- **Financial period** (`src/financial-period.ts`, `resolveFinancialPeriod`, used by `prepare_year_end_close` / `execute_year_end_close` / `generate_annual_report_data`): the financial year is named by the calendar year it ends in (`year`; also the `YEC-*-YYYY` numbers and the lock key). Native evidence (`nativeClosePeriods`) = the title "periood: DD.MM.YYYY-DD.MM.YYYY" of a registered, non-deleted journal that is e-arveldaja's own `operation_type: "YEAR_CLOSING"` (any postings, e.g. its D 2970 / K 9000 "parandamine") or close-shaped (9000 ↔ 2970, 2970 → 2960/reserve, legacy YECL; accrual/insurance titles never count), at most 18 months long. **Calendar books** (no native period ending on another day than 31.12, and no `period_end` other than 31.12) run the calendar resolver unchanged: the year ends `year`-12-31 and starts at (a) the `from` of a native period ending 31.12.`year` (a short first year counts; differing ones → `financial_period_native_conflict`; a native period containing 31.12.`year` strictly inside → `financial_period_year_inside_longer_period`), (b) optional `period_start` (≤ `year`-01-01, ≥ (`year`−1)-07-01 = 18 months; must equal native evidence → `period_start_conflicts_native_close`), else (c) 1 January — but registered non-INITIAL revenue/expense postings in [(`year`−1)-07-01, `year`-01-01) with none older, no earlier native period and no earlier close (RIK entry A/B, a 2970 → 2960/reserve transfer on any day up to `year`, legacy YECL, `YEC-*` number) refuse `financial_period_start_required` (earliest date, P&L sum before 1 January). **Non-calendar books** (`nonCalendarPeriods` not empty, or `period_end` ≠ 31.12): (1) the native period ending in `year` (`native_close`; two different → `financial_period_native_conflict`; a differing `period_start`/`period_end` → `period_start_conflicts_native_close`); (2) else `period_end` (`period_end_invalid`, `period_end_out_of_range` when not in `year`; start = `period_start` or 12 months before, at most 18 months → `period_start_out_of_range`; overlapping a native period → `financial_period_overlaps_native_close`; a registered 9000 ↔ 2970 journal inside → `financial_period_contains_close`; when the start is omitted, unexplained P&L in the preceding six months also triggers `financial_period_start_required` for a possible long first year; source `period_end`); (3) else, for a year after the latest native close, its pattern (same month end, contiguous; `native_pattern`; a latest close ending 31.12 gives calendar years); (4) else `financial_period_end_required` — never the calendar year. Out of scope: a short transitional year not titled by e-arveldaja; years before the first non-calendar close (pass `period_end`); a non-calendar year closed only by hand with no `YEAR_CLOSING` period title anywhere (treated as calendar unless `period_end` is passed); legacy YECL stays calendar-dated; other reports take explicit dates. `period_start` and `period_end` are bound in the plan args, the period in the fingerprint. Output `period: {from, to, source: native_close | native_pattern | period_start | period_end | calendar}`. The dividend path has its own `approved_report_period_end`.
- **Year-end close (RIK method).** e-arveldaja's annual report ("Majandusaasta aruanne") books the close itself as `operation_type: "YEAR_CLOSING"` journals titled with the period: "Aruandeperioodi tulemuse kinnitamine (periood: …)" D 9000 / K 2970 on the last day, "Tulemuse sulgemiskanne (periood: …)" 2970 → 2960 on the next day, and "Aruandeperioodi tulemuse parandamine (periood: …)" when 9000/2970 already booked in the period differs from its own result (live: Seppo AI OÜ 27487409/27487410, Seppo OÜ 30108075/30108074). So `prepare_year_end_close` is primarily a readiness and verification check: unresolved items, accrual review, and `native_year_end_close` (`status: booked | not_found`, the native journals of the period, `result_entries_net` / `matches_result` of the whole entry-1 set, `possible_duplicate_journal_ids` = hand-made or MCP-made entries beside a native close that make it disagree). Its default next step says e-arveldaja's annual report books these entries; do not book them by hand. It still proposes RIK's two manual entries (guide "Äriühingu majandusaasta lõpetamiskanded e-arveldajas") as a fallback only: (1) on the financial year's last day profit D 9000 "Arvestuslik koondtulemus" / K 2970 "Aruandeaasta kasum" (loss reversed), document `YEC-RESULT-YYYY`; (2) on the next day D 2970 / K 2960 (optional `reserve_capital_amount` to 2940), document `YEC-RETAINED-YYYY`. `execute_year_end_close` books them only with `annual_report_outside_e_arveldaja: true` (owner confirms the report is made outside e-arveldaja; bound in the plan args, so the preview needs it too), else `native_year_end_close_expected` before the handle is used; it never books beside a native close of the period (`native_year_end_close_exists`). Revenue/expense accounts are NOT zeroed and 9000 is not part of the income statement: every P&L surface (`compute_profit_and_loss`, `run_accounting_report`, `generate_annual_report_data`, prepare's result) excludes it, while the balance sheet keeps it in open P&L so equity balances. Existing entries are detected structurally (date + accounts touched, any document number, drafts included); legacy `YECL-YYYY` journals (the old zero-all-P&L close, `src/year-end-closing-journal.ts`) that post to 2970 count as entry 1 — never book either twice. Entry 1 is a set: the journals on the last day; when they do not move the result, the 9000 ↔ 2970 journals earlier in the financial year are added if the whole set then does (e-arveldaja's parandamine corrects a catch-up; it only ever turns a mismatch into a match). A `YEC-RESULT-YYYY` dated on another day joins the set as a `mismatch` with a `correct_result_entry` blocked entry (never proposed again). With none of these, a journal that moves 9000 only into equity (9000 ↔ 2970 on another day, or a one-step 9000 ↔ 2960/reserve) is treated the same way (`findMisplacedResultEntries`): one in the year unless the year's own result stays open beside it (then it closed an earlier year), or one dated before the next year's last day, whatever its amount, unless it moves exactly what earlier years left open; from that day on only one of exactly this result. A draft reversal never releases a registered entry. A journal whose title names another financial period or whose number is another year's is left out, so `YEC-RESULT-<year>` assigns a journal to its year. Closing accounts need their role, not just to exist: 9000 is Tulud/Kulud, 2970 and 2960 are distinct `Omakapital`, and the saved profit-account rule may not name share capital or a reserve (an account the chart itself names "Aruandeaasta kasum" passes with a standard reserve or share capital number). A registered journal without posting rows (`journalsWithoutPostings`) blocks the proposals, and every statement names it. Entry 2 is 2970 against 2960 and/or reserve accounts only (an all-to-reserve D 2970 / K 2940 counts); it is also recognised on any date inside the next financial year when its amount matches (operators often transfer on another day), and by its `YEC-RETAINED-YYYY` number on any date; a journal numbered `YEC-RETAINED-`/`YEC-RESULT-` of another year is never this year's, not even on this year's last day / the next day; an unnumbered transfer-shaped journal on the last day of the close year is dropped as an earlier year's late transfer when it moves exactly the earlier years' 2970 residual (ambiguous if it also equals this year's result), otherwise it needs manual review. Both entries are checked for direction and amount; a mismatch is reported as `mismatch`/`partially_closed` in `blocked_entries` and blocks booking — `allow_additional_transfer` acknowledges only a smaller same-direction transfer on the transfer day (the remainder is booked); an off-date, ambiguous, over- or reversed transfer and a wrong entry 1 always need manual correction.
- **Dividend dry run**: `prepare_dividend_package` defaults to `dry_run=true` and returns a connection-scoped single-use `plan_handle`. After approval, execute with the same material inputs, `dry_run=false` and that handle. Inputs and the complete proposed journal are bound; a change refuses as `plan_drift` with "Nothing was written." Fresh-ledger capacity checks still run at execution; a refusal consumes the handle and needs a new preview.
- **Year-end preview approval**: `prepare_year_end_close` returns a connection-scoped single-use `plan_handle` binding year, `period_start`/`period_end`, reserve options, `allow_additional_transfer`, `annual_report_outside_e_arveldaja` and the proposed journals (including resolved subaccounts). `execute_year_end_close` requires that handle and `confirm=true`; a fresh analysis must match or return `plan_drift` before writing. A failed or partial execution needs a new preview, which detects existing drafts. Reserve targets must be active `Omakapital` accounts independently identified as reserves and distinct from 9000/2970/2960 roles.
- **Verified EUR reporting amounts**: `verifiedPostingEurAmount` uses posting currency or inherited journal currency and the existing `eurGross` resolver. A foreign posting without finite `base_amount` holds financial calculations and existing-close comparisons as `posting_eur_amount_unverified`; EUR or absent currency can use `amount`. API types make `base_amount` optional and do not guarantee valuation.
- **Historical purchase VAT**: a purchase dated before full registration's `effective_from` holds as `purchase_vat_historical_review_required`; present-day full status never automatically authorizes its deduction. After owner review, granular purchase create/confirm and totals-correction preview accept `pre_registration_vat_deduction_approved:false` for the existing non-deductible route or `true` only for a statutory exception. Correction preview and confirmation check the fresh invoice date and require the same reviewed decision. Automated document paths hold before applying input-VAT defaults; correct deductible rows before non-deductible confirmation.
- **Foreign tax credit (TSD lisa 7 part Ib)**: `check_foreign_tax_credit` (`src/tools/foreign-tax-credit.ts`, pure core `src/foreign-tax-credit.ts`, law texts `src/estonian-tax-rules-foreign-credit.ts`) is read-only and works on neutral income rows, from the Lightyear CSV or `rows`. Payer country, name, registry code, holding, maximum rate and proof come only from `payer_facts`; a missing one makes the row `not_ready`, never a guess. 7150 = lowest of tax, gross × `max_rate_percent`, gross × Estonian rate (22% of GROSS, not 22/78). Every row is valued at the ECB rate of the day received, also one Lightyear converted; gross and tax are converted directly from the original decimals and rounded once, not with the booking helpers' net + tax, and an earlier rate day must pass `isRateDayFor` (`src/fx/target-days.ts`). A Dividend row with zero tax is listed apart (ADR tax is taken before the broker) and gets amounts only from `certificate_amounts`. Those replace anything only with an accepted, conflict-free per-payment certificate. Repeated references and a key that is one payment's reference and another's ISIN are refused; look-alike payments (same day, currency and cents, any kind, source or certificate figures; only two different ISINs with valid check digits, `src/isin.ts`, prove separate payments) are held as `possible_duplicate` until listed in `separate_payments`. The tool is exempt from the hidden audit-label and identity lookups in `create-server.ts`: it sends no RIK request. `prepare_dividend_package` always carries one general sentence about unused credit: withheld tax and fees can share account 8610, so the books give no reliable sign
- **Dividend statutory prerequisites** are echoed as `compliance_notes` on every path: ÄS § 157 lg 1 requires an APPROVED annual report + profit-distribution decision (attach the decision via `attach_document`), ÄS § 157 lg 3 uses the last approved report for the statutory floor, and the CIT is declared on TSD annex 7 by the 10th of the month after payout (TuMS § 54). The gross ledger test is an additional prudential check. Confirm the capitalised development costs and unpaid founding contributions restrictions separately.
- **Capital gains (company)**: securities gains are ordinary income in the P&L (Lightyear sells: gain balancing to 8330/8335); there is no tax at realisation — Estonian CIT is deferred until profit is distributed (dividend / TuMS § 50)
- **Third-party payer / receipt client alignment**: e-arveldaja copies a registration journal's `clients_id` from the bank transaction (payer), not from the linked invoice, and postings carry no client — so a payer that differs from the invoice client books the receivable credit into the wrong client sub-ledger (verified live 2026-09). `TransactionsApi.confirm` refuses such a confirm (`linked_invoice_client_mismatch`) unless `reassignClientToInvoice` (tool param `reassign_client_to_invoice`, an explicit approval) is set; a distribution linking invoices of several clients is always refused (`linked_invoice_clients_ambiguous`, no reassignment can fix one journal/one client — split the payment); the registration journal is located by `operation_type = "TRANSACTION"` + `operations_id = tx id` (the register call returns no journal id) and checked after every invoice-linked confirm (`src/banking/receipt-ledger-check.ts`); exact-match reconciliation routes these to `third_party_payer_reviews`; `run_accounting_report` `receipt_client_alignment` audits existing books. Repair is invalidate → reassign → re-confirm; a one-journal reclassification between two clients is not expressible.
- **State treasury** (Rahandusministeerium, 70000272; `src/banking/state-treasury.ts`): proven by the client's registry code, or a treasury IBAN on a row without a client, never by name. Rule `state_treasury_invoice_number` confirms a payment whose text gives one open EUR invoice's whole number for the exact amount (a receipt also needs RKID or a label, and the invoice's date) and moves it to that invoice's client; otherwise `state_treasury_review`, which blocks every rule when the stored text may have lost its end (`storedTextEnd`). CAMT/LHV import shortens the RKID token, then the body name in the middle (`RKID NAME.. number date`); re-import recognises older forms.
- **Saved rule VAT rate** (not reverse-charge): "-" = never deduct (cost account, article 11), above 0 = deduct. Only a rule matching the supplier's whole normalised name overrides opposite history, for the VAT treatment only (owner decision 2026-12-23). A partial "-" holds unless history kept the VAT in the cost (also with no or unclear history); history that did not clearly deduct holds without a rule. Both hold as `input_vat_deduction_unclear` / `reading_input_vat_choice_required`; half-deducted history always holds.
- **Input-VAT deduction restrictions** (`src/estonian-tax-rules.ts`): single date-gated source for the standard VAT-rate timeline (20→22%→24%), the dividend-CIT timeline (20/80→22/78), the 40 000 EUR VAT registration threshold, current reduced rates, and the deduction detectors. `suggest_booking` returns these as `tax_notes` — `KMS § 30` (külaliste vastuvõtt / esinduskulu: input VAT non-deductible; also `TuMS § 49 lg 4` representation limit 50 €/month + 2% of payroll) and `KMS § 30 lg 3` (M1 passenger car: 50% cap, exceptions in lg 4). Pass the new invoice's `invoice_date` to `suggest_booking`. For exclusive business use the EMTA notification under lg 6 applies through 2026. From 2027 the separate notification ends and KMD boxes 5.3 and 5.4 remain. An undated note explains both periods. KMS § 30 lg 1 also excludes staff catering and accommodation, except business-trip accommodation under lg 2. Notes are advisory; `workflows/book-invoice.md` requires surfacing each on the approval card. `validate_invoice_data` also uses the rate timeline to warn when a line's standard rate (20/22/24%) does not match the invoice date. The full dataset is browsable read-only at `earveldaja://tax_rules` — including the `TuMS § 49` representation/donation limits, `TuMS § 48` fringe-benefit pointer, the profit-distribution rules (`ÄS § 157 lg 1, 3 and 3¹`, `§ 520¹ lg 3`, `TuMS § 50`), and the RPS process rules (`§ 10` corrections, `§ 12` 7-year retention, `§ 15` inventory) — plus a `verified_at` stamp (`TAX_RULES_VERIFIED_AT`). `check_tax_free_limits` computes the cumulative `TuMS § 49` representation/donation limits and the 22/78 tax on any excess from caller-supplied year-to-date figures (it does not read the ledger). Update the figures in this module when the law changes — the Estonian-tax tool descriptions render their rates/thresholds from these constants, so they follow automatically (pinned by tests).

- **Limited taxpayer (piiratud maksukohustuslane, KMS § 21)**: `/vat_info` only has `vat_number`, so the company VAT status (`none | limited | full`) is decided in one place, `resolveCompanyVatStatus` / `isCompanyVatRegistered` (`src/company-vat-status.ts`), used by every VAT-treatment site (receipts, PDF/document booking, document reading, classification, owner expense, VAT threshold, purchase-invoice CRUD, annual report). The API has no limited/full field (live-verified 2026-11-04: `/vat_info` = `tax_refnumber` + `vat_number` only), and e-arveldaja shows a limited taxpayer's new KMKR in `vat_number` at once, so a number alone never means `full`. Resolution: (1) an owner-approved `limited_vat` `mode: "set_status"` record made for the current `vat_number` wins (plan handle binds the previous stored setting and the VAT number — a number change between preview and execute is `plan_drift`; `effective_from` ≤ today Europe/Tallinn; a record saved before numbers were bound is bound to the current number on first read); (2) otherwise a number is looked up in EMTA's public KMKR query (`src/emta-kmkr.ts`: `GET https://apps.emta.ee/saqu/public/kmkrnr?lang=et` for the CSRF token + cookie, `POST …/kmkrnr/query` with only `personCode=EE…`; 10 s deadline per request including the body, 512 KiB cap while streaming, structural tag-by-tag parse of the one `table.grid` (any quoting; unclosed rows/cells, text outside cells, a nested or second grid table → invalid) and the limited marker count must equal the limited rows (a marker elsewhere is invalid, never `full`); concurrent lookups of one number share one request; a 403/429 or timeout starts a process-wide 60 s cooldown for every number): the one active row of that number (empty deletion date) is `limited` when its code cell carries the `Piiratud käibemaksukohustuslane` span, else `full`, `effective_from` = registration date, source `emta_lookup`; cached per number in `limited-vat.json` (`emta_lookup:<EE…>`) and in-process (public data, survives connection switch), re-checked after 7 days (one `emta_lookup` record per number holds the latest evidence: `success` (registration) or `contradiction` (`not_found` / `deleted` / `ambiguous` / `contradictory_page` = a parser-refused page carrying any registration content: the limited marker, an EE number or a dd.mm.yyyy date — even one deleted row); unavailability is never stored; written with `upsertIf` only when the evidence supersedes the stored record (newer `looked_up_at`, or equal time and more cautious: contradiction > limited > full); after every outcome the store is re-read and the superseding evidence of stored and own decides; a contradiction whose persistence fails still yields to an applicable owner decision — a contradiction is `unknown`, an expired success with an unavailable re-check is `stale`; the in-process cache never reuses an entry older than the stored record; an in-process failure is retried after 60 s); the store is re-read after the lookup so an owner decision saved meanwhile wins (re-read failure → `unknown`); a legacy unbound decision whose binding cannot be persisted is `unknown`; `set_status` and month execute resolve with `freshVatInfo` (`/vat_info` past its 10-minute cache); (3) a failed lookup (network, timeout, HTTP, shape → `company_vat_status_lookup_unavailable`) or an inconclusive one (no row, deleted only, several active → `company_vat_status_lookup_ambiguous`) is `unknown` until EMTA answers or the owner confirms with `set_status`; (4) no number is `none`. The business register does not show limited/full and is not used. Single-file rules mode cannot store a decision or lookup (in-process cache only; `set_status` unavailable). The store is re-read at every decision (another process may have written); an unreadable or invalid store is status `unknown` (`company_vat_status_unknown`). Every VAT decision throws `CompanyVatStatusUnknownError` (message = reason code + fix, with an Estonian owner sentence) on `unknown` (never a derived `full`); read-only displays (`limited_vat` `status`, annual-report flag, point-of-use notes) do not throw. Unit tests: the vitest setup file fakes the EMTA query as an active full registration for any number. Only `full` is VAT-registered: `limited` gets no input-VAT deduction and no reverse-charge input leg (a supplier-history `reversed_vat_id` is dropped). `limited_vat` (standard/full, tax group) modes: `guide` (Estonian guidance, `src/limited-vat-guidance.ts`, also in `earveldaja://tax_rules`), `status` (status, source, `vat_number`, `decision_status` / `decision_vat_number`, `effective_from`, the `emta_lookup` row with `looked_up_at` and `stale`, `reason` / `lookup_error` when unknown; for `none`: read-only foreign-service candidates and monthly would-be VAT), `set_status`, `month` (dry run → approval → `execute: true` + `plan_handle`). `month` (`src/limited-vat.ts`) takes confirmed purchase invoices of foreign (non-EST) suppliers whose KMS § 11 date (earliest of invoice date and linked payment date) is in the month; payments on the earliest prepayment date that do not alone cover its gross (invoice currency, cents, tolerance 0) or whose amount or sign is unproved (negative on an invoice, mixed on a credit note) make it a `limited_vat_partial_prepayment` review in every early-payment month and the invoice month (no split), and the fingerprint binds payment dates and amounts; an EX-suffix supplier is a `limited_vat_supplier_ex_number` review until the owner classifies it (exempt only when the scheme applies in Estonia), financial-service suppliers by default (owner can override); an unclassified supplier, a supplier with an Estonian VAT number (EE…) or Estonian invoice country (even when classified), and an invoice or credit note where the supplier charged VAT (absolute values; OSS, an open point — ask EMTA) are review items, never booked; candidates are all invoices dated from the month start on (no look-ahead cutoff; a later invoice beyond the 300-read budget is a `limited_vat_coverage_incomplete` review); foreign currency at the frozen ECB rate of the § 11 day (failure → review); VAT per line = EUR base × date-gated standard rate, half-up; journal `PKM-YYYY-MM` D cost account/dimension / K output-VAT account (name-resolved "Käibemaks müügil (täismäär)" = standard 2511, else "Käibemaksukohustis" / "Arvestatud käibemaks", else an explicit `liability_account`, never guessed; always an active `Kohustused` account distinct from every cost target; the KMD collection account — name "Käibemaksu võlg"/"km.kogumiskonto", standard 2510 — is refused `limited_vat_liability_account_is_collection`, because e-arveldaja books every filed KMD as "EMTA KMD alusel kanne" D 2511 / C 1510 / remainder 2510 (live-verified Seppo AI 2025–2026; RIK #15766149 confirmed D2511/K2510 for a limited taxpayer), so a 2510 credit would double the debt), created and confirmed through `BookingGuard`; re-runs are `already_booked` (journal registered, not deleted, dated on its approved month-end date and equal to its stored booking record; the same check on a create-time duplicate), changes `limited_vat_journal_conflict`; a lone unrecorded `PKM-YYYY-MM` (hand-booked or lost record) equal to the full proposal is `already_booked` with `adoption` — dry run issues a plan handle (fingerprint binds its journal id, posting signature and the included invoice ids → `plan_drift` on change), execute stores its booking record (no journal write, `status: "adopted"`) so later invoices become deltas; one that differs (including a hand journal that no longer equals the month because an invoice was added before adoption) stays a conflict — no adoption; the plan fingerprint binds every included invoice's calculation, the supplier country/VAT number and the KMD projection, late invoices a `PKM-YYYY-MM-Pn` correction delta. Output carries KMD rows 1/4/6/7 with RIK's e-arveldaja KMD steps (delete the "sh pöördmaksustamisega seotud käive" row and row 5, fill row 12 by hand when asked) and the 20th-of-next-month deadline, also as the ordered `kmd.kmd_steps` list (`kmdSteps`: delete rows, rows 1/4, rows 6/7 only when nonzero, row 12 = row 4, reminder; a month with no included invoice is one `no_return` step, KMS § 27 lg 2 p 2, unless review items are open: then one `decision_open` step); the MCP never files the KMD. Point-of-use notes (never holds) on `receipt_batch`, `suggest_booking` / `process_accounting_document` (`tax_notes` code `KMS § 21 lg 1`) and `create_purchase_invoice_from_pdf` (`limited_vat_note`).

**Non-goals — do NOT reimplement in MCP (e-arveldaja does these natively; reimplementing risks double-booking):**
- **No KMD/VAT return (käibedeklaratsioon)** — e-arveldaja generates it from the confirmed ledger and files it to EMTA. The tax-rules layer is advisory only.
- **No EMTA prepayment-account tax-expense entries** — a bank transfer to EMTA is booked as a prepayment-account (ettemaksukonto, acct 1516) top-up; the draw-down tax entries come from e-arveldaja's EMTA prepayment-account statement.
- **`update_transaction` is deliberately metadata-scoped** — bank-reference/description fields only; never amounts, postings, or distributions. On a CAMT-marked row every writable field is covered by the signed marker and `bank_ref_number` is read-only (never sent), so an edit that changes one is refused (`camt_identity_would_break`, no PATCH).

## Changelog style

Write `CHANGELOG.md` entries for a casual user first. Each bullet opens with a
bold plain-language sentence saying what changes for them (no tool names, error
codes or parameter names there), optionally a "Before, …" sentence describing
the old problem, then "Details:" with the technical part (tools, parameters,
codes, limits) in the same bullet. Applies to new entries; released sections
are not rewritten.

## Development

```bash
npx tsc --noEmit      # Type-check without emitting
npx tsc               # Full build to dist/
npm run typecheck:tests   # typecheck tests + fixtures against the ratchet baseline
```

Test typing ratchet: `npm run typecheck:tests` also counts explicit `any` and untyped `parseMcpResponse` calls in
test sources (codes `ANY` / `UNTYPED_PAYLOAD`); they may only go down. Parse tool payloads with
`parseToolPayload<T>()` from `src/__fixtures__/mcp-response.ts`, where `T` is the payload type the producing
presenter exports. After removing loose typing, run `npm run typecheck:tests:update`.
A change that alters a tool's output shape also exports or updates that payload's type (in the producing
presenter/tool module) in the same commit, so producer types appear where output changes, not only where tests are added.

Before splitting a test file, reduce its existing `ANY` and `UNTYPED_PAYLOAD` counts where nonzero. Extracted files must need zero new allowances.

Unit tests use **vitest**. Local and agent lanes run targeted files or `test:fast`
with 1–2 workers each (four total across lanes). Run the full suite once after merge.
Set `VITEST_MAX_WORKERS` to an integer from 1 to 4. The default is 4.
```bash
VITEST_MAX_WORKERS=1 npm test -- src/scenario/movement-coverage.test.ts
VITEST_MAX_WORKERS=2 npm run test:fast
npm run test:slow         # all slow files
npm run test:manifest     # verify disjoint, complete unit discovery
npm run test              # vitest run (all unit tests)
npm run test:watch        # vitest in watch mode
```

Default integration tests use the built server and synthetic inputs. Only the optional live tests require API credentials and `EARVELDAJA_INTEGRATION_TEST=true`. The OCR check downloads pinned models on first use and verifies both files on every run. For disconnected runs, pass a preloaded directory to the script.

```bash
npm run build &&
  TESSDATA_PREFIX=$(bash scripts/prepare-tessdata.sh) &&
  EARVELDAJA_INTEGRATION_TEST=false TESSDATA_PREFIX="$TESSDATA_PREFIX" npm run test:integration
```

Manual testing via MCP client connection:
```typescript
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({ command: "node", args: ["dist/index.js"] });
const client = new Client({ name: "test", version: "1.0.0" });
await client.connect(transport);
const { tools } = await client.listTools(); // 134 tools (standard profile)
```
