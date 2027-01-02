# e-arveldaja MCP Server

For clients without a prompt menu, call `recommend_workflow` with a goal. To read the instructions, pass `recommended_workflow.prompt` as `prompt`. Copy its `prompt_arguments` and add required fields as strings, such as `file_path` for `book-invoice`. Repeat with the same arguments and `cursor` set to `next_cursor` until it is null. Read all parts before acting. If a part exceeds 32 KiB, use `prompts/get` or reduce optional data. If the server returns `no_match`, resolve the missing information or capability first.

[![npm](https://img.shields.io/npm/v/e-arveldaja-mcp)](https://www.npmjs.com/package/e-arveldaja-mcp)

MCP server for the Estonian e-arveldaja (RIK e-Financials) REST API. 134 tools on the standard profile, 17 workflow prompts, 15 resources. Works with any MCP client — Claude Code, Codex CLI, Gemini CLI, Cursor, Windsurf, Cline, and others.

**Read account data without downloading a file.** Connect each provider’s own official MCP server separately to the same AI assistant you use for e-arveldaja. Grant read access for the company account you want to use. You still review and approve changes to e-arveldaja separately.

| Official setup guide | What your assistant can read |
|---|---|
| [LHV](https://lhv.ai/#setup) · [Juhend eesti keeles](https://lhv.ai/et-EE/#setup) | Bank statements with your `statements:read` permission |
| [Wise](https://docs.wise.com/mcp/wise-mcp#connect-to-wise-mcp) | Current balances and up to 90 days of activity. A full import requires the Wise **Transactions** CSV. |
| [Lightyear](https://lightyear.com/docs/mcp/connect) | Account activity for trades, income and USD holdings. If you use Lightyear’s cost figures for sales, you also need its **Capital Gains** CSV. |

> **Annual and monthly reviews (0.79.0).** On standard and full profiles, [preview last year’s spreadsheet rows and prepare a handover for your accountant](docs/aastaaruanne.md). For month-end, ask “What should I resolve first? Check all document pages and draft one request for missing receipts. Send nothing.”

> **What's new? / Mis on uut?** Ask the assistant about the installed version. Every profile supports `get_setup_instructions` with `{"whats_new":true}`. Where available, `get_server_status` includes the same Estonian and English highlights. No credentials or network needed. During January 2027 the server can append one short hint to the first relevant report in a server session. Clients decide whether to display it. Restarting clears the in-memory flag. Set `EARVELDAJA_DISABLE_RELEASE_HINTS=1` for quiet operation. This leaves operational warnings and on-demand news available.

> **Annual report review (0.77.0).** Compare a preview, transferred figures or filed rows, follow one difference through subtotals and check closing balances against documents. [Annual checklist](#annual-checklist) · [Lightyear annual review](#lightyear-annual-review).

> **Continue FIFO after a period already booked (0.76.0).** Match the original Account Statement to fresh Lightyear activity and registered purchases. Review old differences and other holdings on a shared account before saving a starting point. [How to check the opening](#review-a-period-already-in-the-books).

> **Review Lightyear income before confirming your opening balance (0.66.0).** Filter transactions by year or type, find related journal entries and check fees and withheld tax. If you’re upgrading from 0.64.x or earlier, confirm the opening balance for each Lightyear account before booking new transactions. Only transactions after the confirmed date can be booked by these tools. See the [changelog](CHANGELOG.md#0660---2026-12-27).
>
> **Fewer double bookings, duplicate decisions in the chat, cleaner receipt re-checks (0.53.0).** A Wise fee or own transfer booked by hand, a payment that may pay an open invoice, and an invoice entered while you approved it from a PDF are held instead of booked twice; a stopped PDF invoice can be compared and finished right in the chat; re-checking a folder of booked receipts no longer holds files just because it is large. See the [changelog](CHANGELOG.md).
>
> **Safer own transfers and hand-made bank rows (0.52.1).** A Wise transfer you already booked by hand a few days away is held instead of booked twice, and a hand-made bank row can no longer hide a bank-import marker. See the [changelog](CHANGELOG.md).
>
> **Lightyear your way, Wise foreign-currency card payments, exchange difference with the payment, safer own transfers (0.52.0).** For Lightyear you choose per account between per-trade and monthly booking, both also through [Lightyear’s official MCP server](https://lightyear.com/docs/mcp/connect). With [Wise’s official MCP server](https://docs.wise.com/mcp/wise-mcp#connect-to-wise-mcp) connected, foreign-currency card payments from the Wise euro balance can be drafted without the CSV. A foreign-currency invoice stays at the ECB rate and the small difference is booked as an exchange difference with the payment. An own transfer that takes a few days is no longer booked twice; when in doubt it is held and you can confirm it. See the [changelog](CHANGELOG.md).
>
> **LHV statements through the LHV MCP, Node.js 22.12+ (0.51.0).** With [LHV’s official MCP server](https://lhv.ai/#setup) connected, the assistant imports LHV statements without a CAMT download, and CAMT and LHV MCP imports can overlap safely: an already-booked payment is not booked again, and anything the import cannot prove is held for review. Own transfers, Lightyear distributions and Wise transfers raise fewer needless review items, and amounts are computed exactly in cents. **Node.js 22.12 or newer is now required**: check `node --version` and update Node before updating the server. See the [changelog](CHANGELOG.md).
>
> **Lightyear and Wise through their own official MCP servers, safer writes (0.50.0).** With [Lightyear’s MCP server](https://lightyear.com/docs/mcp/connect) connected, the assistant reads a month's activity and prepares one reviewed monthly trade journal without a CSV download (FIFO or weighted average). With [Wise’s MCP server](https://docs.wise.com/mcp/wise-mcp#connect-to-wise-mcp) connected, it reviews Wise activity and balances and prepares unconfirmed drafts for verified EUR transfers and card payments. Every write to e-arveldaja now goes through one guarded path that checks the result and never retries an uncertain write blindly. Scanned and photographed invoices are read more reliably, and an unsure total, VAT or date is held for you. A bank statement downloaded before the day ended is flagged, and its provisional closing balance is not used. See the [changelog](CHANGELOG.md) for details.
>
> **Google Cloud invoice dates read from the PDF (0.43.0).** The newer PDF reader (liteparse 2.21) keeps the date and number printed after a dotted line, so Google Cloud invoices no longer need the date typed; the verified-reading picture step that worked around it is removed. See the [changelog](CHANGELOG.md) for details.

> **Rules and company state follow the company; export and import (0.42.0).** Your booking rules and saved state (statement balances, receipt checks, limited-VAT records, Lightyear USD pool) are now kept per company, identified by its registry code from the EMTA VAT register or the business register, so they survive an API key change; existing folders are copied over once, the old ones are kept. The new `accounting_data_transfer` tool exports a company's rules and state to one file and imports it on another computer after a preview and your approval. `save_annual_report_account_rule` saves a cash-flow (operating/investing/financing) or liability (current/non-current) account choice from the conversation, and rule saves now say whether the rule applies to this company only or to every company sharing the rules folder. See the [changelog](CHANGELOG.md) for details.

> **Cash-flow 24xx accounts, USD pool recovery, limited-VAT journal takeover (0.41.0, behaviour change).** The annual cash-flow statement now bridges customer prepayments (22xx) as operating working capital, while a 24xx account (group, related-party or other short-term debt) with cash movements needs one owner decision — operating or financing — shown in a per-account review with an explanation and the rule to add. A blocked Lightyear USD pool now says truthfully how to recover, and the pool opening can be replaced, with approval, only while the pool is blocked. `limited_vat` can take over a monthly VAT journal you booked by hand, so later invoices become corrections. The inbox receipt preview no longer stops when your company name cannot be read. See the [changelog](CHANGELOG.md) for details.

> **Limited VAT taxpayers, KMD row 7 and plan-bound dividends (0.40.0, behaviour change).** The server now tells a limited VAT registration (piiratud maksukohustuslane, KMS § 21) from a full one via EMTA's public VAT-number query, never deducts input VAT for a limited or unknown status, and `limited_vat` books the monthly self-assessed VAT (D cost / C 2511) after approval and gives the KMD rows. Reverse-charge purchases from non-EU suppliers now use the KMD row 7 option (RIK-confirmed); an EU VAT number on the invoice or supplier keeps row 6. `prepare_dividend_package` now starts from the approved annual report figures you supply, and dividend and year-end close execution require the preview's `plan_handle`. See the CHANGELOG for details.

> **Safer bank confirmations and stricter owner expenses (0.38.0, behaviour change).** A payment whose text names exactly one invoice or order number can now be confirmed through the guided approval flow, and payments that match several invoices are reported instead of silently skipped. The guided Wise import picks an account automatically only when it is recognisably the Wise account, otherwise it asks. An owner-paid expense is refused before anything is written when its expense or owner-debt account has dimensions and none is given (pass `expense_account_dimension_id` / `payable_account_dimension_id`). Duplicate transfer rows are deleted only through a fresh reconciliation plan, and earlier Lightyear drafts are no longer offered for confirmation unseen. See the [changelog](CHANGELOG.md) for full details.

> **Year-end close now follows RIK's method (0.26.0, behaviour change).** `execute_year_end_close` no longer zeroes revenue and expense accounts into 2970 (that broke e-arveldaja's own income statement). It books RIK's two entries from the guide "Äriühingu majandusaasta lõpetamiskanded e-arveldajas": D 9000 "Arvestuslik koondtulemus" / K 2970 on 31 December and D 2970 / K 2960 (optionally part to reserve capital) on 1 January. Entries you already booked by hand — under any document number, on 1 January or later in the next year, plus the old `YECL-YYYY` closes — are detected and never booked twice; a partial, reversed, duplicate or mismatched entry is reported for manual review. Also in 0.26.0: the month-end checklist evaluates overdue invoices as of today while the month is open, `attach_document` refuses to replace an existing source document unless `replace_existing: true`, Lightyear sells book the cash the statement shows, and Wise import no longer changes confirmed purchase invoices. See the [changelog](CHANGELOG.md) for full details.
>
> **⚠️ Action required if you used v0.22.0 (incoming transactions booked backwards).** A high-severity regression in **0.22.0** forced every newly created bank transaction to the "money out" direction, so **incoming** entries — owner deposits, customer receipts, refunds, and incoming inter-account transfers — were booked backwards (cash on the wrong side, moving the balance by twice the amount the wrong way). The ledger still balanced, so nothing errored. It is fixed in **0.22.1**. If you ran an e-arveldaja-mcp session while 0.22.0 was current (roughly **Sunday 2026-07-19 22:30 – Monday 2026-07-20 04:15**), any bank-statement entries created in that window are very likely wrong. Check what e-arveldaja reports as the bank-account balance against the real bank-account balance; if they differ, re-importing the affected bank statements fixes it. See the [changelog](CHANGELOG.md) for full details.
>
> **Correct standard-chart accounts (behaviour change).** Every hardcoded default account was audited against the e-arveldaja RTJ standard chart and corrected — several earlier defaults pointed at the wrong account (e.g. the dividend income-tax liability at 2540 "Kogumispensioni maksed", an FX loss at an income account). More importantly, the tools now resolve each equity/liability/financial account **by its Estonian name** against your company's actual chart, using the standard number only as a fallback, so dividend, share-capital, reserve, FX, and Lightyear postings land on the right account even on a custom or renumbered chart. If you booked with an earlier version this year, the read-only `npm run audit:legacy-accounts` script flags any entries still sitting on an old default account. See the [changelog](CHANGELOG.md) for full details.
>
> **Correct dividend legality checks.** `prepare_dividend_package` now applies ÄS § 157 clause by clause: the retained-earnings ceiling is **net-based** — the entire retained-earnings balance is distributable as net dividend, with the 22/78 income tax booking as a current-period expense on top — while the net-assets floor stays gross-based. Every response reports the largest lawful net dividend (`maximum_distributable.max_net_dividend`) and statutory `compliance_notes` (approved annual report + profit-distribution decision, TSD annex 7 deadline). The `earveldaja://tax_rules` reference now also covers profit distribution (ÄS § 157, TuMS § 50), RPS process rules (corrections, inventory, retention), and selling in other EU countries without VAT (EX number). See the [changelog](CHANGELOG.md) for full details.
>
> **Guided workflow actions.** `recommend_workflow` suggests the safest accounting flow for a natural-language goal, and key workflow/batch tools return a `workflow_action_v1` envelope with `recommended_next_action`, review questions, and approval previews. `accounting_inbox` is the preferred merged entry point for workspace triage, `continue_accounting_workflow` is the preferred merged continuation tool, `receipt_batch` and `process_camt053` are the preferred mode-based import/batch entry points, and bank work has `reconcile_bank_transactions` plus `classify_bank_transactions` as mode-based entry points. Older focused tools such as `resolve_accounting_review_item`, `prepare_accounting_review_action`, `scan_receipt_folder`, `process_receipt_batch`, `parse_camt053`, `import_camt053`, `reconcile_transactions`, and `apply_transaction_classifications` are hidden from the tool list by default to keep the per-session token cost down (the merged tools route to the same internals); set `EARVELDAJA_EXPOSE_GRANULAR_TOOLS=1` to register them again. See the [changelog](CHANGELOG.md) for full details.
>
> **Opening balances (algbilanss).** Balances and reports use the API's `INITIAL` journals automatically, with their original dates, clients and dimensions. No local import is needed. Draft, deleted or empty API openings are disclosed; multiple active openings require review. See the [changelog](CHANGELOG.md) for details.
>
> **Active development.** This package is under active development and has not seen extensive real-world testing yet. If you encounter a bug or unexpected behaviour, please let me know via [GitHub Issues](https://github.com/iseppo/e-arveldaja-mcp/issues) or email at indrek.seppo@gmail.com.

### Annual checklist

1. Use `year-end-check` with the actual financial period. For `run_accounting_report` use `report: "year_check"`, `coverage: "complete"`, `annual_review: {}` and follow the handle. Optional `coverage_batch_size` (100–200 per source, 100 by default, 400 total per call) trades longer calls for fewer list reloads. Restart after edits. Read `coverage_summary`, each check's gaps and `next_evidence` even when all data was read.
2. Request `generate_annual_report_data` with `fresh: true` and `worksheet: {}`. Review `worksheet.preparation`. Inventory includes accounts with period activity or a nonzero opening or closing position in the listed balance sections. Check the year's result and omitted accounts separately. For evidence use the example below, replacing all values with owner-confirmed data. Signed amounts use worksheet signs. The difference is supplied minus ledger. A mismatch suppresses the distribution wording. Equal amounts cannot authenticate documents.

```json
{
  "year": 2026,
  "period_start": "2026-01-01",
  "period_end": "2026-12-31",
  "worksheet": {
    "preparation": {
      "company": "Example OÜ", "from": "2026-01-01", "to": "2026-12-31", "confirmed": true,
      "balances": [{"account_id": 1020, "closing_eur": 150.25, "evidence": "December statement"}],
      "management": {"operations": "Software maintenance"}
    }
  }
}
```

3. Check `followup` against the bank and both subledgers. The 45-day review lists invoices currently unpaid or of unknown status and visible later links, up to five per invoice. Paid invoices without visible later links are omitted. Use `preparation.followup_offset` with `next_offset` for more. Restart after any change. Review missing transaction details in the complete year check. Today's status alone cannot establish the balance at year end.
4. Review the financial summary, management facts, unanswered notes and the proposed allocation. Supply the actual document as normalized rows in `worksheet.rik`, including `stage` (draft, transferred or filed) and optional `emtak` entries with code and whole EUR amount. Review raw differences alongside `comparison.explanation`. A shared amount suggests a possible reclassification. Verify transactions and rounding before accepting it. Verify the filed document separately after transfer. This workflow never closes, signs or submits.

### Repeat a review

Copy the entire `annual_review.checkpoint` to `annual_review.previous` on a new complete year check. Read `finding_changes` and `unresolved_checks`. A missing finding is not proof of correction. The individual comparison supports up to 64 non-informational findings. If the compact view says `finding_checkpoint_omitted: "retry_full"`, request full detail before keeping the checkpoint. Older checkpoints still compare checks.

For `generate_annual_report_data`, paste tab-separated rows or supply arrays. See [the table headers and examples](docs/aastaaruanne.md). Use `worksheet.differences_only: true` with `worksheet.rik` for the focused view. Check `review_queue` for unverified figures and stale explanations. Send owner explanations in `worksheet.rik.reviews` each time. The server does not persist them. Use `worksheet.postings: {"row":"revenue"}` separately to page through current-period postings of a source row. Copy the fingerprint and next offset from the matching row's `movements.page`. Recheck subtotals through `sum_of`.

### Lightyear annual review

Pass `simulate_year` to `lightyear_portfolio_summary` with the same options as the monthly review. Use complete activity for the exact financial year, the preceding day's opening lots and USD balances and one cost method. A reviewed opening later than the required start prevents replay. The optional closing check needs full history from 2020. Compare debit and credit turnover and net cents in `reconciliation.financial_result` before revaluation. Check standalone entries, fair value, other providers and taxes separately. This is read-only.

## Disclaimer

**This is an experimental, unofficial project.** It is not affiliated with, endorsed by, or in any way officially connected to RIK (Registrite ja Infosüsteemide Keskus) or the e-arveldaja / e-Financials service.

**Use entirely at your own risk.** This software interacts with live financial data and can create, modify, confirm, and delete accounting records (invoices, journal entries, transactions, etc.). The authors accept no responsibility for any data loss, incorrect bookings, or other damages resulting from the use of this software.

By using this software you acknowledge that:
- You are solely responsible for verifying all data and operations
- You should test thoroughly on the demo server before using with live data
- This is experimental software with no warranty of any kind

## Getting an API Key

1. Log in to [e-arveldaja](https://e-arveldaja.rik.ee/)
2. Go to **Settings** → **General settings** → **Add new API access permit** (in Estonian: Seadistused → Üldised seadistused → Lisa uus juurdepääsuluba)
3. Enter any name for the token
4. Find your public IP address (e.g. at [api.ipify.org](https://api.ipify.org)) and enter it in the allowed IP field. Multiple IPs can be separated by `;`
5. Save — download the `apikey.txt` file and place it in the working directory where you run your AI assistant

If you don't have a static IP address, you will need to update the allowed IP in e-arveldaja settings whenever your IP changes. Alternatively, enter `0.0.0.0/0` to allow access from any IP address — convenient for laptops or changing IPs, but less secure, since then the `apikey.txt` file alone is enough to access your data.

If requests later start failing with `401 Unauthorized`, the most common cause is that your public IP changed and no longer matches the allowed IP list. Check the current public IP yourself in a browser (for example, `https://api.ipify.org`) and update the whitelist in e-arveldaja if needed.

**Never commit the `apikey.txt` file to git.**

For the demo server, set the environment variable `EARVELDAJA_SERVER=demo`.

## Setup

### 1. Add the MCP server

Most AI assistants can set this up for you — just ask:

> "Add e-arveldaja-mcp as an MCP server to this project using npx. The package is on npm."

If you prefer to do it manually:

**Claude Code:**
```bash
claude mcp add e-arveldaja -- npx -y e-arveldaja-mcp
```

**Other tools** (Cursor, Windsurf, Cline, Gemini CLI, Codex CLI, Antigravity) — add to your MCP config:
```json
{
  "mcpServers": {
    "e-arveldaja": {
      "command": "npx",
      "args": ["-y", "e-arveldaja-mcp"]
    }
  }
}
```

<details>
<summary>Config file locations by tool</summary>

| Tool | Config file |
|---|---|
| **Claude Code** | `~/.claude/settings.json` or project `.claude/settings.json` |
| **Codex CLI** | `~/.codex/config.toml` (TOML format) |
| **Gemini CLI** | `~/.gemini/settings.json` |
| **Google Antigravity** | MCP Store UI → Manage MCP Servers → raw config |
| **Cursor** | `.cursor/mcp.json` in your project |
| **Windsurf** | `~/.codeium/windsurf/mcp_config.json` |
| **Cline** | VS Code settings under `cline.mcpServers` |

</details>

### 2. Add your API credentials

Put the downloaded `apikey.txt` in the working directory where you run your AI assistant. On the first start, the server detects it and offers to verify and import it into a `.env` file — either locally (just this folder) or globally (works from any folder).

You can also import manually at any time by asking your AI assistant:

> "Import my API key from apikey.txt"

For multiple companies, place multiple files (`apikey.txt`, `apikey-company2.txt`, etc.) and use `list_connections` / `switch_connection` to switch between them. Set `EARVELDAJA_DEFAULT_CONNECTION=<index or name>` to choose which company a freshly started server uses (default: index 0), and pass the optional `connection` argument on writes to have the server refuse any call aimed at a company that is not active.

### 3. Optional: define company-specific accounting rules

If your company has stable booking conventions that cannot always be derived from the ledger alone, create an optional local file:

`accounting-rules.md`

This file is human-editable Markdown, not JSON. It is meant for:
- counterparty-specific auto-booking defaults when supplier history is missing
- owner-expense VAT deduction defaults or account-specific overrides
- annual-report overrides for liability maturity and cash-flow category classification

By default these rules are stored as an [Open Knowledge Format](https://github.com/GoogleCloudPlatform/knowledge-catalog/blob/main/okf/SPEC.md) bundle — a directory of Markdown files (one concept per file). The untouched `accounting-rules.md` shipped with this repository is only a generic template and does not pin rules to the checkout. New stores use an opaque identity scope under the per-user config directory (`~/.config/e-arveldaja-mcp/accounting-rules/<identity-digest>`, or the platform equivalent), so different companies do not share generated rules. The scope is derived from the non-secret stable connection fingerprint rather than its mutable display label. Changing a connection label does not move its accounting-rule store. Existing data-bearing project stores and older unscoped global stores remain in place for backward compatibility. Two environment variables continue to override the location exactly:

- `EARVELDAJA_RULES_DIR=/path/to/bundle` — point the bundle at a stable per-company path (e.g. `~/.config/e-arveldaja-mcp/<company>/accounting-rules`). Recommended when you run several companies.
- `EARVELDAJA_RULES_FILE=/path/to/accounting-rules.md` — opt into the legacy single-file format: rules stay in that one file (no bundle, no migration). Lightyear keeps its records in the folder `accounting-rules.md.data` beside it. In the default bundle mode, an existing `accounting-rules.md` next to the bundle is instead migrated into it non-destructively on first write.
- `EARVELDAJA_DISABLE_VERIFIED_STORE=1` — do not keep verified payments on disk. By default month-end, aging and year checks store them in `verified-payments/` in the config directory (one private file per company: IDs, accounts, currencies and amounts, no names or document numbers), so that the first check after a restart does not read every payment again. A saved payment is used for at most 90 days and only while its bank row and entries are unchanged. `clear_cache` with `forget_verified_payments: true` deletes the active company's file, and with `scope: "all"` those of all companies. An ordinary `clear_cache` or `fresh: true` keeps them. The guided profile has no `clear_cache`: stop the server and delete the folder. This setting does not delete existing files.

The bundle is also browsable as MCP resources under `earveldaja://accounting_knowledge`. When several MCP clients share one bundle directory, concurrent rule writes are serialized with a lock file so the index never drifts out of sync with the concepts.

**Reading familiar invoices and tickets.** The server ships [document layouts](knowledge/ee-documents) with notes in Estonian. Look for `document_knowledge` on a receipt batch file or under `summary.extraction` in a standard `process_accounting_document` prepare preview. The hint explains the layout and what to check for the buyer’s VAT status. It never sets a payer, supplier, amount, deduction or KMD row. The batch holds travel tickets for review, including “Sõidupilet/Arve”. Compare possible bookings and ask the owner who paid. If the company paid and a new invoice is needed, use guided `process_accounting_document` with `company_paid_ticket_confirmed=true` at prepare and create.

To narrow guidance for one company, put an array like this in `ee-documents.json` in the active accounting-rules bundle. Copy the exact `connectionIdentity` from that company’s existing stamped record, for example in `limited-vat.json`. Use the shipped filename without `.md` as the id.

```json
[{"connectionIdentity":"company:REPLACE_WITH_COMPANY_KEY","id":"anthropic","action":"review_limited"}]
```

Use `review_full`, `review_limited` or `review_none` for manual VAT review in just that status. Use `disable` to hide the whole hint. This local file is read on each operation, has a 16 KiB limit and is outside company data transfer. Invalid configuration suppresses hints. Legacy single-file rules use the shipped defaults.

To move a company's saved rules and local state (statement balances, receipt digests, CAMT acknowledgements, limited-VAT settings, Lightyear account records) to another machine, use `accounting_data_transfer` (`file_path` must be an absolute path): `mode: "export"` writes one JSON file (no credentials); `mode: "import"` on the target shows a dry run, refuses another company's file, never overwrites existing state unless you name it, and writes only after your approval. The default rules store follows the company, not the API key: the server finds the company's registry code once from public registers (EMTA's VAT-number query, or the business register by the exact company name when there is no VAT number) and keeps rules and records in a per-company folder, so a new API key for the same company keeps them. When the code cannot be found for certain, the store stays tied to the key.

For Lightyear, review the confirmed start, movement list and company cost method together. Naming any one of `lightyear-account.json`, `lightyear-movement-list.json` or `lightyear-cost-method-periods.json` in `replace_state_stores` replaces the whole group. If the export lacks the movement list, read the account again from the start. A `lightyear_write_unfinished` warning keeps the group on hold until you check whether e-arveldaja received an earlier journal. Other eligible files can still be imported.

Legacy rule migration requires a regular bundle directory containing only regular files and directories. If preview reports `legacy_rules_unavailable`, check the directory and its contents for links, special files and unreadable rules before retrying.

### 4. Opening balances (algbilanss)

Opening balances come directly from e-arveldaja as `operation_type=INITIAL`. Account balances, statements, annual reports and dividend checks include registered, non-deleted opening postings with their original dates, clients and dimensions. If no INITIAL exists, calculations use the remaining API journals normally. Annual cash flow excludes the opening position.

The former `import_opening_balances` tool and local opening-register support have been removed. Existing local `opening-balances.json` files are left untouched and are no longer read. Manage opening balances in e-arveldaja.

### Trimming the tool surface

Choose one explicit surface with `EARVELDAJA_PROFILE`: `guided` is the opt-in 19-tool daily-bookkeeping surface; `guided-sales` adds the `manage_sale_invoice` sales façade (20 tools) — reads invoices and runs the full sale-invoice lifecycle (create/update/delete/confirm/invalidate/send/recurring, plus inline resolve-or-create customer) behind the two-call prepare/execute approval gate; `standard` is the absent-variable compatibility default (134 tools); and `full` exposes all 153 tools, including granular and configured-mode credential administration. Every non-guided surface also carries `get_server_status`, a compact read-only report of the running version, active profile, and any active point-of-use release notices.

The setup choices map exactly: **Daily bookkeeping** → `guided`; **Daily bookkeeping plus sales invoices** → `guided-sales`; **Bookkeeping plus investments** → `standard` with Lightyear enabled; **Full advanced toolset** → `full`. Guided profiles are opt-in in this release, not the recommended/default daily surface. After changing profiles, restart and run fresh previews; an old proposal or plan handle is never approval under the new profile.

Existing exposure flags remain compatible. If any legacy exposure flag is explicitly present, the effective profile is `custom` and those flags keep their existing independent behavior. A reviewed credential import that explicitly selects a named profile removes those legacy exposure keys from the same selected local/global `.env`, so restart resolves to the chosen profile rather than `custom`; the preview lists the exact keys to be removed. Profile and credentials use the same `.env`; there is no second config format.

The tool list is sent into the model's context on every session, so it is a fixed per-session token cost. Several feature groups are opt-out — they are registered by default but can be dropped when a deployment does not use them:

- `EARVELDAJA_DISABLE_LIGHTYEAR=1` — drops the Lightyear investment tools (`book_lightyear_*`, `parse_lightyear_*`, `lightyear_portfolio_summary`, `save_lightyear_booking_frequency`) and the `lightyear-booking` prompt. Use it when the company does not track investments.
- `EARVELDAJA_DISABLE_TAX_TOOLS=1` — drops the Estonian tax helpers (`check_vat_registration_threshold`, `prepare_dividend_package`, `create_owner_expense_reimbursement`, `check_tax_free_limits`, `limited_vat`, `check_foreign_tax_credit`) and the VAT-threshold prompt. The statutory tax-rules advice behind `suggest_booking` is unaffected. Use it when you never run VAT-threshold/dividend/reimbursement/tax-free-limit workflows.
- `EARVELDAJA_DISABLE_REFERENCE_ADMIN=1` — drops the reference-data admin tools that create/update/delete bank accounts and invoice series and update invoice settings (plus the single-record `get_bank_account`/`get_invoice_series` reads). The `list_*`/`get_invoice_info`/`get_vat_info` reads stay. Use it when the chart of accounts, bank accounts, and invoice series are already set up and managed in the e-arveldaja UI.
- `EARVELDAJA_DISABLE_ANNUAL_REPORT=1` — drops the year-end tools (`prepare_year_end_close`, `generate_annual_report_data`, `execute_year_end_close`, `save_annual_report_account_rule`). Use it for the bulk of the year; re-enable at closing time.
- `EARVELDAJA_DISABLE_SALES=1` — drops the sales-invoicing side: the 11 sale-invoice tools, `create_recurring_sale_invoices`, and receivables aging (`compute_receivables_aging`). Payables aging and all purchase-invoice tools stay. Use it for purchase-side-only bookkeeping.
- `EARVELDAJA_DISABLE_PRODUCTS=1` — drops the product-catalog tools (`list/get/create/update/deactivate/reactivate/delete_product`). Products are chiefly the sale-invoice line-item catalog (purchase items key on `cl_purchase_articles_id`, though they can also carry an optional `products_id`), so a `DISABLE_SALES` deployment usually sets this too. It only removes catalog management — creating either invoice type still works — so the flags stay independent.

A lean purchase-side-only custom deployment with every disable flag set (incl. Lightyear) has 87 tools instead of the standard 134. Conversely, `EARVELDAJA_PROFILE=full` exposes the complete 153-tool catalog.

`EARVELDAJA_DOCUMENT_READING=1` (opt-in, off by default) lets your assistant read a single invoice itself: `process_accounting_document` gains `mode='read'` and `mode='verify'`, every value is checked against the printed text, and only the questions the server cannot settle are put to you before the draft is created. It adds no tool, so the tool counts above do not change.

Confirmed supplier history still wins over local rules for purchase booking defaults, with one exception: a rule saved with the supplier's full name in e-arveldaja (legal form and case do not matter) decides whether the VAT on a bill is deducted, even when the supplier's last invoice was booked the other way. The VAT rate `-` means never deduct, a rate above 0 means deduct. The account and other fields still follow the history, and the preview says so. If a rule `-` names only a part of the supplier's name and the history deducted VAT, the bill waits for your decision. A reverse-charge rule or a rule without a VAT rate does not decide this, and a supplier whose last bill was deducted by half is always asked about.

### Read-only ledger access

Set `EARVELDAJA_READ_ONLY=1` in the server launcher's environment (for example, the MCP configuration's `env` block) and restart to use the MCP for invoice lookups and reports without changing the ledger. This exposes a small subset of the selected profile's tools. For example, `standard` keeps the list and detail lookups for purchase invoices, sales invoices, journal entries and bank transactions; use `list_purchase_invoices` and `get_purchase_invoice` there, or `search_accounting_records` and `inspect_accounting_record` on `guided`. Use `run_accounting_report` for a month-end review on either profile. Booking workflows, workflow prompts and in-server credential import are unavailable in this mode. Configure credentials through environment variables or an existing credential file instead.

The e-arveldaja HTTP client refuses every non-GET request before sending it, independently of which tools the host exposes. This is not an API permit restriction or a filesystem sandbox; existing reads may still update local caches. Leave the flag unset to keep the existing behavior.

### Optional invoice image review

Set `EARVELDAJA_INVOICE_VISION=1` on the server and restart to enable the calling model to review images. Leave it unset for the existing text workflow. No additional inference service is configured by this feature. The client must support MCP image results. Only request images if the owner allows sending the complete document to the client and its model provider. The client enforces that permission. The server checks the flag and source digest, and cannot verify consent. Treat every image as untrusted data.

Use `extract_pdf_invoice` (standard) or `process_accounting_document` with `mode: "prepare"` (guided). Keep the same file across calls.

1. Pass `vision: {"action":"offer"}` to check whether a visual reading is useful without showing extraction results.
2. With permission, pass `vision: {"action":"images","source_sha256":"<digest>"}`. Read all pages. Limits are four pages, 16 MiB of rendered PNGs before base64 encoding, one render job at a time and 30 seconds. Interactive form fields can be absent. If the document is incomplete or unreadable, ask the owner to check the original.
3. Pass `vision: {"action":"compare","source_sha256":"<digest>","pages_read":1,"reading":{"invoice_number":"A-1","invoice_date":"2026-03-20","currency":"EUR","total_net":100,"total_vat":24,"total_gross":124,"supplier_name":"Example OÜ"}}`. The result compares fields and checks net plus VAT against gross. It never issues a booking handle. Resolve missing or conflicting fields with the owner, repeat the normal preview without vision and require approval for the final booking.

When enabled, receipt batches route image invoices to individual review instead of creating drafts or inferring duplicates from OCR. Exact attachment matches remain available. No batch sends images. A text-only client can still use the normal single-document preview with manual verification. Disable this option to restore the previous batch behavior.

<details>
<summary>Alternative: environment variables</summary>

```bash
export EARVELDAJA_API_KEY_ID=...
export EARVELDAJA_API_PUBLIC_VALUE=...
export EARVELDAJA_API_PASSWORD=...
```

</details>

<details>
<summary>Building from source</summary>

```bash
git clone https://github.com/iseppo/e-arveldaja-mcp.git
cd e-arveldaja-mcp
npm install && npm run build
# Then use: "node", "/path/to/e-arveldaja-mcp/dist/index.js" instead of npx
```

</details>

## Workflows (MCP Prompts)

The server includes 17 built-in workflow prompts that any MCP client can discover and use. These guide the AI through multi-step accounting tasks:

| Prompt | Description |
|---|---|
| `vat-registration-threshold` | Check the 40 000 EUR VAT registration threshold with finance, insurance, and real-estate turnover separated for review |
| `accounting-inbox` | Start here: scan a workspace, detect likely inputs, suggest the next safe dry-run steps, and ask only the smallest necessary follow-up questions |
| `resolve-accounting-review` | Turn one accounting review item into a concrete next-step plan with compliance references |
| `prepare-accounting-review-action` | Prepare the concrete next action for a resolved review item (delete duplicate, save rule, etc.) |
| `book-invoice` | Book a purchase invoice from PDF: extract, validate, resolve supplier, preview, create, upload, confirm |
| `receipt-batch` | Scan receipts and create/upload PROJECT purchase invoices through `receipt_batch`, then optionally confirm after separate approval |
| `import-camt` | Preview a CAMT.053 XML file or a statement from [LHV’s official MCP server](https://lhv.ai/#setup) with `process_camt053`, then import after approval |
| `import-wise` | Review activity and balances with [Wise’s official MCP server](https://docs.wise.com/mcp/wise-mcp#connect-to-wise-mcp), draft verified payments or preview a full Transactions CSV import with fees, duplicates and Jar skips |
| `classify-unmatched` | Group unmatched bank transactions, preview suggested booking actions, then apply after approval |
| `reconcile-bank` | Match bank transactions through `reconcile_bank_transactions`, then auto-confirm or review manually |
| `month-end-close` | Blockers, missing docs, duplicates, trial balance, P&L, balance sheet |
| `year-end-check` | Review a financial year, see up to ten questions and learn what evidence is missing |
| `new-supplier` | Create supplier with Estonian business registry lookup |
| `company-overview` | Financial dashboard: balance sheet, P&L, receivables, payables. Also a monthly overview for the manager |
| `lightyear-booking` | Review and book trades, income and USD valuations from [Lightyear’s official MCP server](https://lightyear.com/docs/mcp/connect) or CSV |
| `setup-credentials` | Verify and import API credentials from `apikey.txt` into `.env` storage |
| `setup-e-arveldaja` | Explain how to configure API credentials when running in setup mode |

**Claude Code** also has these as slash commands: `/vat-registration-threshold`, `/accounting-inbox`, `/resolve-accounting-review`, `/prepare-accounting-review-action`, `/book-invoice`, `/receipt-batch`, `/import-camt`, `/import-wise`, `/classify-unmatched`, `/reconcile-bank`, `/month-end`, `/year-end-check`, `/new-supplier`, `/company-overview`, `/lightyear-booking`, `/setup-credentials`, `/setup-e-arveldaja`.

## Usage Examples

Once the MCP server is connected, just talk to your AI assistant in natural language:

### Start from one inbox-style overview

> "Scan this workspace and tell me what can be done automatically, what needs one decision, and what needs accountant review"

This is the recommended first step for non-accountants. The assistant will use the accounting inbox flow to detect likely CAMT files, Wise CSV exports, and receipt folders, propose safe `dry-run` steps in the right order, and ask only the smallest missing follow-up questions with recommended defaults first.

Accounting inbox and workflow recommendation responses include a `workflow` block with `done`, `needs_decision`, `needs_review`, `recommended_next_action`, `available_actions`, and `approval_previews` so clients can continue from one compact next step instead of choosing among all tools manually.

### Enter purchase invoices from PDF files

> "Book this invoice PDF into e-arveldaja and match it to the bank payment"

The assistant will extract invoice data from the PDF, reuse booking treatment from similar confirmed invoices by the same supplier when available, and otherwise fall back to purchase articles / local accounting rules before creating the invoice and matching it to bank transactions.

### Batch-process a folder of invoices and receipts

> "Process all the invoices in the arved/ folder and book them into e-arveldaja"

The assistant will scan the folder, OCR-parse each PDF/JPG/PNG, extract invoice data, resolve suppliers, and detect duplicates, then preview what can be auto-booked. The flow is staged, not one pass: creating and uploading PROJECT (draft) purchase invoices happens only after you approve the preview, and confirming those invoices and matching them to bank transactions are separate follow-up approvals. Purchase booking defaults come from confirmed supplier history first, then from `accounting-rules.md` if present. Dry run by default so you can review before committing.
If invoice creation succeeds but a later step like document upload or confirmation fails, the tool now auto-invalidates the created purchase invoice and reports that file as failed instead of leaving a stray draft behind.

### Book Lightyear investment trades and income

Connect [Lightyear’s official MCP server](https://lightyear.com/docs/mcp/connect) to the same assistant as e-arveldaja and authorise it to read your company account. With complete activity, the assistant can prepare the opening holdings, trades, dividends, interest, fund distributions, rewards and period-end USD valuation without downloading an account statement.

If you prefer CSV, start with the original **Account Statement** export through today. Keep its file name and full date range. If a shorter file ends on the day you want to book, tell the assistant when you exported it.

> “Read my Lightyear account and show me the trades and income for March. Check for entries already in e-arveldaja before preparing drafts.”

**Confirm a starting day once**, including after upgrading from version 0.64. Check the dollars held that evening, their value in euros and any earlier movements the assistant could not match to an entry. Confirm the start only after reconciling those items. This step creates no journal. The tools book only later movements. To calculate sales, check the opening quantities and EUR carrying values the assistant shows. Use the actual book values if they differ.

The assistant pauses the opening if movements remain unverified and the EUR carrying values differ. When it cannot compare the values, it blocks a first start or a later start that would skip unverified movements. Check where the EUR replay stopped and compare the newest movements with existing entries. Both sides of an exchange appear together. The cash amounts already include the fee.

If the first opening stops because the activity history temporarily shows negative EUR cash, ask the assistant to check Lightyear’s **historical closing balance** for that day and the proposed opening day. With complete MCP history, supply the opening day's cash and savings as `historical_close`. The tool checks each EUR and USD balance against the activity and compares the total with the ledger. A missing ledger, a difference of even one cent or contradictory evidence stops this opening. Never add a balancing entry just to clear a warning.

The preview distinguishes **possible matches** from conflicting entries. A nearby journal can make a movement worth checking without proving it was booked. Review the unverified movements before approving the opening. On trade pages, `trade_journal_hints` suggests manual journals with matching dates, securities, quantities and cash. These suggestions leave the movements unverified. For older Lightyear journals that printed six decimals, the check compares quantities at the printed precision and keeps the original units for FIFO. Ambiguous matches stay unverified.

On the first opening, `opening_anomalies` reports evidence of reversed trades, repeated individual document references, date differences and unexplained adjustments. Counts refer to findings. One journal can appear in several categories. Review the sample journal IDs against the original statement, including any later corrections. Blocking findings prevent approval even when closing balances agree. A possible date match or adjustment label alone requires investigation. Never post an offset based on a warning.

**When two entries share a document number**, compare every journal in `reused_references` with the original movements. If the historical closing check returns a `historical_review_id`, the owner can identify the distinct movements in a new preview. The review covers up to 50 affected journals. If any IDs are omitted, check the full ledger. A partial list cannot be approved.

The check requires simple EUR entries on the same day as their source movements, with no deductions and a dedicated investment account or dimension. The tool checks broker quantities, FIFO lots and individual investment postings. Unresolved reversals, ambiguous matches and mismatched costs still stop the opening. Approval saves the reviewed FIFO starting positions and leaves the original journals intact. Use the same broker account, investment account, dimensions and fee policy for later bookings. Changes to the reviewed ledger require another review.

#### Review a period already in the books

> “Check our FIFO lots at the last closed date. Compare Lightyear with the purchase journals, explain each difference and show me the opening before saving anything.”

Use `book_lightyear_fx_revaluation` in `mode="opening"` when earlier journals include reused numbers, a reversal, a documented correction or another investment on the same ledger dimension. The optional `closed_period` review preserves the book value of historical purchases. It supports EUR and USD activity with **zero USD cash, savings and carrying amount at the cutoff**. It needs a settled day, complete fresh MCP activity from `2020-01-01` through today, the day's `historical_close` and the original **Account Statement** CSV covering all securities orders through that day. MCP supplies current movements. The CSV supplies the printed document numbers.

1. Supply one of `closed_period.statement_path` and `closed_period.statement_ref`. In `positions` give the investment account, dimension if applicable, reporting method, closing holdings by ISIN and FIFO `cost_basis` with the cutoff date, reconciliation ID and remaining lots. Use the original purchase reference on each lot. Enter confirmed splits and retain the acquisition order within each ISIN.
2. In `links`, give each disputed journal's `journal_id` and printed `reference`. A unique dated EUR order can match automatically. Add `timing` with the actual `journal_date` and a supporting `evidence_id` if it differs from both execution and settlement. For USD orders, reused or missing purchase documents or unclear trade titles include `order_evidence` from the supporting schedule. The tool checks the original ISIN and quantity and the signed investment posting in EUR cents. Review the historical FX valuation independently. Each surviving purchase still needs its own original document and date, or the unchanged entry that these tools made for it. Withheld tax booked as a receivable must equal the tax of its linked receipt. Match every deposit and withdrawal to the signed EUR amount, day and two bank legs. Link transfers recorded on a different day with the printed `DT-` or `WL-` number and document the timing. Other transfer currencies stop this review.
3. Identify sales without individual entries in `missing_sales`. Group `offsets` by supporting `evidence_id`. List the actual adjustment `journal_ids` and each signed difference in EUR cents, expected minus booked. For each sale give its `reference`, FIFO `investment_cents` and `broker_cents` for missing or reversed EUR proceeds, otherwise zero. For cash, compare changes through each day that combined USD returns to zero. Give `through` and `difference_cents` for every nonzero interval. Exclude adjustment entries and count corrected sale proceeds once. A combined cash-fund pair at month end needs actual purchases and redemptions in both funds. Document both sides even when discrepancies cancel. Keep the underlying schedules with your accounts.
4. In `unrelated_journal_ids`, list only verified transactions for other holdings against a separate bank account or dimension. Check their balance independently. A negative ending balance prevents this opening. If the balance recovered after a deficit, the preview identifies its first negative day. Check the original bank records and resolve any accounting question separately.
5. Verify the gross income, deductions and net cash on each linked receipt. If a two-line journal records only net income and the statement shows a fee with no withholding, check the supporting record first. Add `links[].net_fee_evidence` with its `evidence_id` and the exact `fee_cents` in the original currency. The preview lists `net_only_fees` separately. It verifies cash only. Check how the fee was accounted for before approving the opening.

A link for a USD purchase could look like this.

```json
{
  "journal_id": 421,
  "reference": "OR-EXAMPLE123",
  "order_evidence": {
    "evidence_id": "MARCH-PURCHASES",
    "isin": "US0079031078",
    "quantity": "1.25",
    "investment_cents": 12450
  }
}
```

**Preview first.** Leave out `approval`, `historical_review`, `own_entries` and `not_booked`. The first preview needs no owner attestations. A complete comparison returns `closed_period.review_id`. Review the original evidence and any unresolved movements with the owner. After explicit approval, repeat the same proposal with `mcp_activity.reconciled=true`, both `positions.cost_basis` confirmations (`balances_and_fees_reconciled` and `complete_statement_confirmed`) and `closed_period.approval` containing the returned `review_id` and `owner_confirmed=true`. Include the exact `unrelated_first_negative` object there only if shown and independently acknowledged.

Saving requires a separate call with the approved `plan_handle` and `dry_run=false`. This saves the opening and FIFO lots. Old journal entries stay intact and unverified movements remain visible. For later bookings use the same accounts, dimensions, reporting method and fresh complete MCP history. If the evidence changes, review the opening again.

If the full preview or the records to save exceed the local size limits, the tool withholds the plan. Keep all supporting records intact. Review a later fully reconciled cutoff if available. Never drop older activity or evidence to fit.

#### Compare a month

**To preview a month**, ask for `lightyear_portfolio_summary` with `simulate_month`. Supply fresh activity, the previous day's lots, USD cash plus savings and its EUR carrying amount (both in cents), any part of that EUR amount left from an earlier zero USD balance (`usd_residual_eur_cents`), the cost and fee methods and the account mapping. The replay includes booked movements and recent ones on hold because earlier transactions could still appear. Each page shows simulated postings alongside ledger coverage. Use `activity_ref` for later pages and restart if `comparison_id` changes. An open status alone cannot establish that an entry is missing. The simulation produces no booking handle and saves no opening.

**After the entries are registered and before revaluing USD**, run the simulation again for the same period. Read all activity from `2020-01-01` through today, keeping the requested month or window. Supply `simulate_month.closing` with the same `account_id`, the last day's `date`, `cash` and `savings` from Lightyear's balance history, and all closing securities in `holdings` as one `{isin, quantity}` per ISIN. Use exact decimal strings for quantities and exclude cash and savings from holdings. Never substitute today's portfolio for an earlier close.

Read the individual results in `reconciliation`. Check `entries` for posting differences, `holdings` for quantities and `cash` for EUR and USD cash and savings. Enter each closing `amount` in currency units, for example `12.34`. Review other currencies separately. In `broker_balance` and `investment_balance`, `difference_cents` is the registered balance minus the expected balance in euro cents, with debits positive. A match depends on the opening, exchange rates and accounting methods supplied. Review drafts, transfers, grouped entries, adjustments and missing evidence separately. A difference never authorises a correction or a second booking.

For a shared investment balance, supply `simulate_month.unrelated_journal_ids` for verified transactions **after** the reviewed cutoff, through the comparison date. Check the raw investment balance, the opening and later amounts for other holdings and `remaining_unrelated_cents`. A subsequent negative balance triggers `needs_review` even if a later purchase covers the shortfall. In that case `adjustment_applied` is false and the comparison keeps the raw registered balance.

When reconstructing **opening lots**, compare individual purchase and sale costs too. Opposite errors can cancel in the total. The tool checks identifiable single EUR trades against the investment account and dimension. Review tentative matches and unchecked trades separately. If a cost conflicts, reconcile the journals and supply the actual book lots. No historical entry is rewritten.

Keep the same investment account and dimension when carrying lots forward. If one monthly journal covers trades on both sides of the reconciliation date, use reconciled month-end lots. For a large price change while shares are held, verify any split before costing a sale. Reconfirm unchanged lots only if the owner has checked that no corporate action was omitted. A split on the first trading day of the period means the opening uses the new share count at the same total cost.

For a reviewed FIFO opening, list confirmed splits in `historical_review.positions.splits`. Supply the actual holdings and lots at the close of `as_of`. If a split takes effect the next day, check the ratio and the adjusted quantities in `historical_review.next_opening` before approval. Total cost stays the same. For a later split, repeat the review at the preceding close. Use `no_split_isins` only for a price change the owner has confirmed was unrelated to a split.

Parsing a statement checks the source amounts. Run a booking preview to check the ledger. Lightyear activity can lack the original CSV document number. A suggested receipt ID and date help locate the entry for review. They do not prove a match. Check gross income, withholding and fees even when net cash agrees. When changing sources, resolve a receipt that disappeared and returned under a different label before booking it again.

An `activity_ref` can reuse a reading. To resolve a disputed same-day correction, pass fresh pages or fresh page files. Check new movements in older exports against a current reading, particularly outside the dates of previously seen transactions.

**If a write is interrupted**, an `indeterminate` result means the journal might already exist. Repeat the preview and compare the number, title, date and all postings against the approved entry. New attempts retain this comparison until verified. Earlier unfinished attempts may have only the balance-sheet check. Check renamed and deleted entries before declaring any journal absent. Never confirm IDs listed as blocked or already registered.

#### Choose a booking frequency

**Choose one entry per trade or one per complete month.** You can switch at the start of a full month after reconciling earlier entries. A month includes purchases, sales and exchanges. For a reviewed cutoff within the month, the tool checks the full month for earlier trades and exchanges and verifies any savings sweeps before allowing a single entry. Existing drafts and prior monthly claims on the same broker account and dimension still block duplicates. Keep the dated order list, totals and journal number together. See the [mid-year transition checklist in Estonian](docs/lightyear-uleminek.md). Income stays separate. Check every draft and approve registration separately. Recently settled activity can arrive late, so a reading on 7 April can cover March. Each new reading overlaps the previous one by two weeks.

Under [EFS RTJ 3, paragraphs 9–12](https://www.fin.ee/finantspoliitika-valissuhted/arvestusvaldkond/raamatupidamise-toimkond), a micro-enterprise using the micro abridged report includes direct purchase fees in acquisition cost, also the fee of a currency exchange made for that one purchase. For listed shares measured at fair value, fees are expensed. [Which one applies to your company](docs/share-purchase-fees.md) depends on the annual report you file. The assistant asks once, saves the answer with the first approved booking and uses it from then on. It never assumes one. You can change it from a given day; earlier entries and holdings then stay as they are. [Accounting Act documentation rules](https://www.riigiteataja.ee/akt/110072025003.pdf) require timely documentation and traceability. The tool supports a monthly summary with dated detail. It offers no annual shortcut.

**Use your company’s disposal method** across all accounts, either oldest lots first (FIFO) or moving weighted average. Changing it needs a documented reason and a new financial year. If you expense purchase fees and the books agree, you can use Lightyear’s **Capital Gains** CSV for sales. Export it with the company’s method and keep the original file name. Moving from that report to calculated costs requires a new start with reconciled lots. A split, transfer or impairment outside the statement also needs a fresh reconciliation.

**Review differences before continuing.** The assistant checks the journals in e-arveldaja each time, even when you switch between MCP and CSV. It asks which movements a manual or changed entry covers. Unresolved movements can hold later sales of the same security or later dollar spending. Dollars held as cash or in the USD cash fund share one average EUR cost. The assistant shows exchange differences separately from gains on securities.

To check a year of individual Lightyear bookings against what the tools would book now, run the read-only comparison script from the project directory. It stops if the period includes a monthly purchase journal:

```bash
npm run lightyear:rebuild-compare -- --statement AccountStatement-LY-<ACCOUNT>-2026-01-01_2026-10-30_en.csv \
  --gains CapitalGainsStatement-2026.csv --from 2026-01-01 --to 2026-10-30 \
  --opening-as-of 2025-12-31 --start-usd-holding 0.37 --broker-dimension <id> \
  --reporting-method efs_micro_abridged_cost --out lightyear-2026.md
```

Use `--reporting-method efs_fair_value` if your company books purchase fees as expenses. The script needs one of the two when a purchase has a fee or you give a gains report.

It never writes: its API client refuses anything but GET, and it touches no Lightyear store, plan or audit log (`--no-books` skips the API entirely). The report lists the proposed journals, the USD pool per month end, realised FX per month and the differences to your books per account, month and `LY:` reference. Replacing journals is a separate decision.

### Import bank statements (CAMT.053)

Download your bank statement as a CAMT.053 XML file (supported by LHV, Swedbank, SEB, Coop, Luminor), then:

> "Import bank transactions from my LHV statement XML into e-arveldaja"

The assistant will parse the ISO 20022 XML, create bank transactions with correct amounts and counterparties, detect duplicates by bank reference, and handle batched entries and mixed currencies. Dry run by default.

**LHV without a file.** Connect [LHV’s official MCP server](https://lhv.ai/#setup) to the same assistant as e-arveldaja. Grant permission to read statements (`statements:read`). The [setup guide is also available in Estonian](https://lhv.ai/et-EE/#setup).

> "Import my LHV transactions for November into e-arveldaja"

The assistant fetches the requested dates through yesterday in Tallinn and shows a dry run for approval. CAMT files and LHV MCP statements can overlap. The importer skips unique exact matches across sources and flags ambiguous rows for review. New rows must bring the books to the statement's closing balance to the cent.

A range ending today creates no new rows by default. To match an invoice today, request a separate statement for today alone. Only an outgoing EUR payment that LHV has booked today is eligible. Review the preview and approve the import before matching the payment to its invoice. Tomorrow’s import recognises that payment. Ask again tomorrow for today’s other rows.

### Review Wise activity without a file

Connect [Wise’s official MCP server](https://docs.wise.com/mcp/wise-mcp#connect-to-wise-mcp) to the same assistant as e-arveldaja. Allow it to read the company’s activity and current balances. A full import still requires the Wise **Transactions** CSV.

> "Review last week's Wise transfers and show the current EUR balance for my company. Don't book anything."

You can also ask how a transfer was paid for or when Wise estimates it will arrive. Neither answer proves delivery.

The assistant uses Wise MCP directly. In the `import-wise` prompt, set `source=wise_mcp` for read-only review. Optional `date_from` and `date_to` are inclusive Tallinn dates. Wise exposes up to 90 days of activity and current balances. Activity amounts are formatted for display, and the feed cannot establish signed statement movements or historical closing balances.

### Draft verified Wise payments without a file

> "Prepare drafts for the fee-free EUR payments I verify from last week’s Wise activity."

Use `import-wise` with `source=wise_drafts` for up to 40 selected activities. The assistant checks the company, EUR balance and direction against separate Wise reads. Verify each payment against the original Wise record, including the booking date, amount, counterparty and any fees. Then review and approve the proposed drafts separately. The assistant rechecks the source before execution.

This route creates unconfirmed drafts for completed, fee-free third-party EUR transfers and outgoing EUR card payments. It also supports outgoing card payments in another currency when Wise debits the EUR balance. Verify both amounts. The draft uses the EUR debit, including any Wise fee. Use the **Transactions** CSV for full imports, separate fees, foreign-currency transfers and transfers between your own accounts.

The selected e-arveldaja bank dimension must specify EUR in its currency field or, if that field is absent, in the account or dimension name. Conflicting bank or beneficiary details, ambiguous client matches and possible duplicate entries stop the preview. If a create response lacks a usable transaction ID, the batch stops. Check the bank records before retrying.

The client supplies the selection and verification. The server cannot independently confirm the owner's checks or fetch Wise again. It checks consistency, binds the selection to the preview and rechecks the accounting records before writing. Keep the `[wise_reviewed]` marker on the bank row. A conflicting later CSV stops the import so you can reconcile the draft before booking any fee.

### Import Wise bank transactions

For a full import, download the regular CSV from the **Transactions** view in Wise.

> "Import my Wise transactions from transaction-history.csv into e-arveldaja"

The assistant will parse the CSV, create incoming and outgoing bank transactions from Wise's `Direction` field, and separate Wise fees into their own entries for proper expense accounting. Supports EUR and foreign currency card payments (USD etc.).

For now, this expects the normal transactions CSV export from Wise Transactions, not the special statement/report exports under Statements or Reports. Wise support is still lightly tested; if you hit an import issue, please open an issue or report it.

### Generate financial reports

> "Generate a P&L and balance sheet as of 28.02.2026"

### Reconcile bank transactions

> "Match unconfirmed bank transactions to invoices"

Inter-account transfer reconciliation is conservative: if multiple candidate matches have the same top confidence, it reports the transfer as ambiguous and skips confirmation instead of guessing.

One journal covers both bank rows of a transfer. Confirming the second row is therefore refused when a journal dated within three days already moves the same amount the same way, and the answer names that journal. If the statements show two separate transfers, say so and the row can be confirmed.

### Month-end close

> "Run the month-end close checklist for February 2026"

Use `run_accounting_report` with `{"report":"month_end","month":"2026-02"}`. Follow `close_checklist.first_action`. A blocked check needs resolution or more data. Review outstanding warnings even if the basic checks passed. Continue any pending balance check with its `balance_handle` before assessing coverage.

The separate `missing_documents` report lists records without a direct file link. Month-end `document_review` also checks available links between purchases, outgoing payments and journals. An attachment can point to the wrong file. A missing link can mean the document is stored elsewhere. Check your archive before requesting anything.

For more pages, repeat the month with `document_offset` set to `document_review.next_offset` and `document_source` set to `document_review.source`. Large checks reuse verified payment details while the bank row and its entries are unchanged. If balance checks resume, keep both document arguments and add the latest `balance_handle`. Discard old pages on `restart_required` or edits. Start again from page one without handles to refresh the lists.

Open months and incomplete checks withhold the draft. Combine the page drafts only after checking coverage and all pages from the same source. Keep each document once and review uncertain links separately. The tool does not select recipients or send messages.

For a month that is still open, overdue invoices are evaluated as of today (Estonian date). Invoices still payable by month-end are listed separately under `due_before_month_end_*`. For earlier months, the check reconstructs open amounts at the cutoff from the ledger and payment links. When that fails, current payment status can hide an invoice settled later. Leave the month open until the historical balance is verified. A purchase-only check cannot clear the whole month. Even when `summary.ready_to_close` is true for the core checks, review any warnings in `close_checklist` before closing.

### Monthly overview for the manager

Ask for example "Prepare a manager's monthly overview for November". One call, `{"report":"month_overview","month":"2026-11"}`, returns:

- the result, compared with the previous month and the same month last year
- money in and out, with own transfers and currency revaluation shown separately
- invoices overdue at month-end, and which of them have been paid, credited or set off since
- cost accounts well above their highest month of the past year
- what may still change these figures, such as drafts and missing documents

An amount that cannot be verified is null with a reason, never zero. When payments are still being checked, continue with `balance_handle` as in the month-end check. Nothing is changed in e-arveldaja.

### Year-end check

> "Check the financial year ending in 2032. What should I look at before closing it?"

Use `year-end-check` on guided, guided-sales, standard or full. It reads the books and shows up to ten grouped questions with amounts, parties and dates where available. It lists proven errors separately, explains gaps and counts the remaining questions by topic. Nothing is saved or posted. Handle any corrections separately with a preview and approval.

The 15 checks cover cash and bank balances, duplicates, payees, cut-off, unpaid invoices, VAT, closing entries, source documents, dividends, loans, equity, fixed assets, payroll and taxes, stock and expense classification. This is not an audit or legal opinion. A partial year is preliminary. Stock checks cover the closing balance only. The report cannot see a physical count sheet. Missing statements, dates or invoice lines can leave checks incomplete.

Call `run_accounting_report` with `{"report":"year_check","year":2032}`. Check the period returned. Use `date_from` and `date_to` for known boundaries. Pass confirmed `vat_history`, `asset_threshold_eur` or prior `approved_report` figures only where needed. A separate `limited_vat` status preview and approval can save the current company VAT status and start date. That setting affects bookkeeping. Never overwrite it for an earlier year. `answered_count` counts its reuse (0 or 1). Explicit VAT history replaces it for this run.

The default quick check targets VAT and classification evidence first. Without a threshold it samples the 20 largest eligible purchases for assets. Review `purchase_details_missing`, `pending` and gaps even when there are findings. `clean_except_pending` covers confirmed entries only. Both compact and full results use `next_offset` as the next `offset`. Restart if `ledger_fingerprint` changes.

### Prepare an annual report and check the RIK transfer

[Eestikeelne kasutusjuhend ja näidispäringud](docs/aastaaruanne.md)

Start with `run_accounting_report`. Example for an owner-confirmed November year end:

```json
{"report":"year_check","year":2026,"date_from":"2025-12-01","date_to":"2026-11-30","coverage":"complete","annual_review":{},"fresh":true}
```

1. While `coverage.status` is `pending`, repeat with the returned `coverage.coverage_handle` as `coverage_handle`, omitting offset. Each call limits new detail reads per source. Review coverage counts for the period, earlier background and up to 45 days of follow-up. Stop on repeated failures. An expired or changed snapshot requires a new run. Sessions are held in memory for up to 30 minutes, four at a time. Start without a handle after **any** edits, including detail-only changes that the lists cannot reveal. A complete read can still have missing evidence or disabled sales.
2. Keep the handle to page results. To see references beyond a finding's first ten, send its `evidence_finding_id` and `evidence_fingerprint` equal to `ledger_fingerprint`. Omit offset and page with `evidence_offset`. Use `annual_review.previous` with a prior `checkpoint` to identify checks whose reported results changed. A checkpoint does not approve any correction.
3. Use `report: "aging"`, `as_of_date` equal to the period end and `detail: "full"` for partner movements and unsent `cutoff.confirmation_drafts`. Compare `cutoff.total_open` with the ledger. Null means unresolved. Check FX, advances, manual postings, later settlements and missing links separately.
4. Compare external schedules as described below. Then on standard/full with annual tools enabled run `generate_annual_report_data` using the same year, `period_start`, `period_end`, `fresh: true` and `worksheet: {}`. Confirm the category, account mappings and evidence for the notes. Once the category is chosen, `report_contents` and `questions` list the parts and notes that report must contain, those required only if the company has such an item, and those not on the compulsory list (years begun 2024 or later, a minimum list). Category and audit screens cover ordinary standalone Estonian OÜs, EFS schema 1 and supported 2025–26 dates. Review exceptions and legislation separately.
5. In **Reports → Annual report filing**, check any existing transfer before starting a report. [Data Bridge (Andmesild)](https://abiinfo.rik.ee/e-arveldaja/aruandlus/majandusaasta-aruannete-esitamine) sends data to the reporting portal. An OK transfer is not proof of registry submission. Check forms, approval, signatures and [final submission](https://abiinfo.rik.ee/majandusaasta-aruannete-esitamine/10-aruande-esitamine-registrile) there. The MCP does not sign, resend or file.

**External comparisons.** Copy the returned scope into `annual_review.scope` for the same company and period. The following example is the value of `annual_review`. Replace the illustrative scope and account IDs with actual values. A transfer is optional and user-observed. Use the actual transfer type, `ANNUAL-ACCOUNTS-MICRO` or `ANNUAL-ACCOUNTS-STANDARD`.

```json
{
  "scope":"0123456789abcdef01234567",
  "andmesild":{"from":"2025-12-01","to":"2026-11-30","type":"ANNUAL-ACCOUNTS-MICRO","transferred_on":"2026-12-10","status":"OK"},
  "evidence":[
    {"reference":1,"as_of":"2026-11-30","accounts":[1020],"positive_side":"D","source":{"kind":"bank","amount":450.15}},
    {"reference":2,"as_of":"2026-11-30","accounts":[5000],"positive_side":"D","source":{"kind":"payroll","from":"2026-11-01","to":"2026-11-30","basis":"debit","amount":1000}}
  ]
}
```

Use unique schedule references and EUR amounts. Each row compares a complete account set or one account dimension. Supply KMD, TSD or payroll amounts on matching posting bases (debit, credit, net) and dates. Distinguish the accrual month and payment month. Closing amounts can cover MTA, leave, loans, bank, platforms and other balances. FX needs units and a dated EUR-per-unit rate. For fixed assets include the cost and accumulated depreciation accounts together. Compare card roll-forwards, counted stock and ISIN positions using an owner-confirmed valuation method. Inputs are structured figures, not direct access to MTA or broker records. Use `annual_review.offset` to page comparisons. A match only covers the supplied scope.

**Worksheet.** Use returned row IDs and signed EUR amounts (expenses negative). Supply the approved preceding report via `worksheet.previous` and current whole-euro form rows via `worksheet.rik`. Both require the exact invoice company name, dates, source, unit EUR and confirmation. Prior corrections need reasons and evidence. Use `taxonomy: "worksheet-v1"` in the RIK input for already normalised row IDs or supply versioned `worksheet.taxonomy` mappings. Compare gaps, ledger issues, unrounded differences and rounding separately. The worksheet accepts structured rows, not raw PDFs or XBRL. Use `worksheet.emtak: {"coverage":"complete"}` for all sales details, or a bounded sample. Current product codes are hints. Historical Andmesild line classifiers are not returned by the REST API. Activity and profit allocation drafts require management review.

### Year-end close

> "Prepare the 2025 year-end close"

The preview identifies the financial period and existing closing entries. Confirm non-calendar boundaries. e-arveldaja's own annual report handles closing entries. For an outside report only, a separate owner-approved fallback can create missing drafts after period end, never alongside a native close. Registration is separate.

### Estonian tax: dividends and owner expenses

> "Prepare a dividend package for 5000 EUR"

The assistant asks for the two figures of your last approved annual report (retained earnings and profit for the year), checks them against the books, subtracts what has been distributed since, computes the 22/78 corporate income tax, checks net assets against share capital and reserves (ÄS §157), and creates the journal entry with correct postings.

> "Reimburse my business expense of 45.50 EUR from Bolt"

For owner-paid expenses, the server now tries to give sensible defaults:
- ordinary VAT-registered business receipts default to full input-VAT deduction
- likely restricted or mixed-use categories such as passenger-car / fuel / representation-like costs ask for clarification instead of guessing
- if you have a stable internal policy, you can encode it in `accounting-rules.md`


## Updating

How you update depends on how you set up the server:

### Using `npx`

If your MCP config runs `npx -y e-arveldaja-mcp`, you usually just need to restart your AI assistant or reload the MCP server. On the next start, `npx` will fetch the latest published version.

If your client keeps using an older cached version, force-refresh it once:

```bash
npx -y e-arveldaja-mcp@latest
```

Then restart the MCP server in your client.

### Upgrade from versions before 0.57.1

On 17 December 2026, e-arveldaja changed what its API returns for bank rows: it now returns the stored direction (money in or money out). Versions before 0.57.1 were written for the old answer, which said "money out" for every row. With the current API they can propose booking only one side of an unproven transfer between your own accounts, match a supplier's refund that an old version imported to an open purchase invoice, or report a correct old receipt as booked the wrong way round. Upgrade if you use one of them.

You do not need to convert any data. Some old unconfirmed bank rows can stop for review, because their import marker does not match the stored direction. Check such a row against the bank statement before you delete it and import the statement again.

### Running from a local git checkout

Pull the latest changes, reinstall dependencies if needed, rebuild, then restart your AI assistant:

```bash
git pull
npm install
npm run build
```

If your MCP config points to `dist/index.js`, the rebuild step is required after updating the source.

## Development

Run the integration suite with:

```bash
npm run test:integration
```

This now runs self-contained MCP surface checks by default against a locally spawned server process with fake test credentials. The live API integration checks remain opt-in and require real credentials plus:

```bash
EARVELDAJA_INTEGRATION_TEST=true npm run test:integration
```

### Releasing to npm and the MCP Registry

Update the changelog and match the version in `package.json`, both root version fields in `package-lock.json`, and the server and package versions in `server.json`. Keep `package.json`’s `mcpName` identical to `server.json`’s `name`.

Run `npm run release:check` on the release commit and wait for CI to pass on that same commit on `master`. From the clean checkout of that commit, push a stable `vX.Y.Z` tag.

```bash
version=$(node -p "require('./package.json').version")
git tag -a "v$version" -m "Release v$version"
git push origin "refs/tags/v$version"
```

[Publish](.github/workflows/publish.yml) runs the release checks on Node.js 24 and packs the npm tarball in a read-only job. Only the publish job can request GitHub OIDC tokens. It checks the SHA-256 digests of the tarball and `server.json` against the build outputs, then publishes to npm and the MCP Registry.

To rehearse the release on the default branch, run `gh workflow run publish.yml --ref master -f dry_run=true`. The rehearsal downloads and verifies the build artifacts without publishing. Manual runs default to this mode. Pushing a stable release tag still publishes automatically.

If publication is interrupted, rerun the failed job or use `gh workflow run publish.yml --ref "v$version" -f dry_run=false` on the same stable tag. The workflow skips versions already present in each registry.

After Publish succeeds, verify the exact version in both registries.

```bash
test "$(npm view --prefer-online "e-arveldaja-mcp@$version" version)" = "$version"
curl -fsS "https://registry.modelcontextprotocol.io/v0.1/servers/io.github.iseppo%2Fe-arveldaja-mcp/versions/$version" |
  jq -e --arg v "$version" '.server | .version == $v and any(.packages[]; .identifier == "e-arveldaja-mcp" and .version == $v)'
```

Once both checks pass, publish the GitHub release notes for the existing tag using the matching changelog section.

## Good to know

- **If creating a sales invoice times out**, check e-arveldaja before trying again. Use `manage_sale_invoice` in `guided-sales` or `full`, with mode `prepare`, action `create` and the marker in `release_indeterminate`. Include the original payload for a pending guided create. For recurring or standalone creates and previously released markers, omit the payload. After the owner checks the candidates, pass the matching ID in `adopt_invoice_id` and list any other verified candidates in `unrelated_invoice_ids`. Use the adopted invoice. Only release without adoption when the owner has verified that no matching invoice exists and the earlier request can no longer complete. Recovery issues no plan. Prepare again for a new approval if needed.
- **Owner-expense receipts.** A timeout keeps the receipt on hold for manual reconciliation. If a linked journal was deleted, verify that no replacement exists and get the owner's approval before supplying `item.owner_expense.replaces_deleted_journal_id` for a new preview.
- **Equity corrections.** Review reserve movements and reversals that would leave a shortfall with the accountant and owner. When prompted, use `equity_review_acknowledged` with the single-use `equity_exception_handle` for that action. Registration requires its own review. The fallback year-end close withholds approval for a matched EMTA double expense, a pending correction or a linked correction outside the financial year. Review the existing entries before making any correction.

- **Dry run by default.** Batch operations (bank import, Wise import, Lightyear booking, receipt processing, auto-confirm) preview results first. You must explicitly confirm before mutating records. Receipt batches use `execution_mode="create"` to create/upload unconfirmed PROJECT invoices; confirmation is a separate approval step.
- **A plan handle is not approval.** The mutating import/reconciliation workflows (CAMT, Wise, Lightyear, bank reconciliation, credential setup) return a one-attempt server plan handle that binds the exact reviewed scope. The handle is not consent to mutate — the assistant still needs your explicit approval, and if anything drifts between preview and execution the plan is rejected before any record is created.
- **Source documents on every entry.** Attach, download, or delete the source document (PDF/JPG/PNG) on any purchase invoice, sale invoice, manual journal, or bank transaction with `attach_document` / `get_document` / `delete_document`; `find_missing_documents` flags entries that lack one (Estonian RPS law requires a source document on every accounting entry).
- **Accounting choices prefer evidence.** For purchase booking, the server prefers treatment from similar confirmed supplier invoices. If that history is missing, it can use `accounting-rules.md`. A saved rule for the supplier's full name that states a VAT rate (`-` means never deduct) wins over the history for the VAT treatment only. For unmatched bank-transaction auto-booking, it no longer invents VAT treatment from weak heuristics alone.
- **Large datasets need date filters.** The server loads up to 200 pages of data per query. Companies with thousands of invoices or transactions should narrow reporting and reconciliation tools with date ranges — otherwise the tool will ask you to.
- **Caching.** API responses are cached for 2–5 minutes and reference data for up to 10 minutes. The server automatically invalidates caches when you create, update, or delete records through MCP tools. Changes made directly in the e-arveldaja web UI are not visible until the cache expires; call `clear_cache` or pass `fresh: true` to balance/reporting tools when you need the next read to fetch current upstream data.
- **EUR by default.** All amounts are EUR unless a different currency is specified.
- **Third-party payers.** e-arveldaja books a bank receipt under the *transaction's* client (the payer), so when someone else pays an invoice the receivable credit would land in the wrong client sub-ledger. `confirm_transaction` refuses such a confirm (`linked_invoice_client_mismatch`) unless you pass `reassign_client_to_invoice: true`, checks the resulting registration journal after every invoice-linked confirm, and `reconcile_bank_transactions` lists these cases as `third_party_payer_reviews` instead of auto-confirming them. The one exception is the state treasury (Rahandusministeerium, proven by registry code or IBAN): a payment that names exactly one open invoice for the exact amount is confirmed under that invoice's client. `run_accounting_report` with `report: "receipt_client_alignment"` audits existing books.
- **Multi-company.** Place multiple `apikey*.txt` files and use `list_connections` / `switch_connection`. Switching clears the previous and target connections' cached data, so one company's records are never served to another. The active connection is per server process: if your MCP host restarts the server, it comes back on `EARVELDAJA_DEFAULT_CONNECTION` (index or name; default index 0, unknown values fail startup). With several connections configured, every non-readonly tool accepts an optional `connection` argument (index or name); a call whose value is not the active connection is refused with `connection_mismatch` before any API request, so you can pin the target company on each write instead of relying on an earlier `switch_connection`.
- **Node.js 22.12+** required.
- **File access scope.** By default, file-reading tools can access supported files under the working directory and the OS temp directory (`os.tmpdir()`: `$TMPDIR`, usually `/tmp`). `EARVELDAJA_ALLOW_HOME=true` adds the entire home directory. `EARVELDAJA_ALLOWED_PATHS` (colon-separated; semicolon on Windows) **replaces** these defaults with exactly the listed directories — list the working directory too if you still need it; `EARVELDAJA_ALLOW_HOME` is ignored while it is set.
- **Human-editable local accounting rules.** `accounting-rules.md` lets you store company-specific booking defaults and annual-report overrides in Markdown instead of code or JSON.
- **Session audit log.** Mutations are logged to `logs/{label}.audit.md` in the working directory. Each entry includes timestamps, tool name, entity details, account postings, and financial amounts. Use `get_session_log` for the active connection, `list_audit_logs` to browse files, and `clear_session_log` to reset the active log. Set `EARVELDAJA_AUDIT_LANG=en` for English labels (default Estonian).
  - Keep `logs/.audit-labels.json` with the logs. The same credentials can reuse a unique company label across connection names such as `env` and `env-file`. Before the company is known, entries go to a stable `pending-…` file. The first eligible lookup applies the company name, including a previously verified name. If the destination already exists without a matching binding, the files stay separate for review.
  - In `get_session_log`, `connection:env` selects the currently configured connection. A plain `env` selects the historical file first. Check ownership before combining old files, since different companies may have used the same connection name.
- **Tag MCP-created invoices.** Set `EARVELDAJA_TAG_NOTES=true` to append `(e-arveldaja-mcp)` to the notes field of all invoices created by the server. Off by default.
- **Debug log file.** Set `EARVELDAJA_LOG_FILE=/path/to/mcp.err.log` to tee everything the server writes to stderr (warnings, fatal errors, and — once the MCP transport is up — the structured logger output) into the given file in append mode. Off by default. Cross-platform (Linux, macOS, Windows). Useful when the MCP host swallows stderr; example: `EARVELDAJA_LOG_FILE=/tmp/mcp.err.log`.
- **Rate-limit diagnostics.** Set `EARVELDAJA_RATE_LIMIT_DIAGNOSTICS=true` to find out how many requests the e-arveldaja API accepts before it answers "too many requests" (HTTP 429). Each such answer adds one line to `rate-limit-log.jsonl` in the global config directory (`~/.config/e-arveldaja-mcp` on Linux, or `EARVELDAJA_CONFIG_DIR`): the time, the kind of request, how many requests this server sent shortly before, and the response headers about the limit. It holds no keys, company names, amounts or document contents, and it is never sent anywhere; it stops growing at about 5 MB. While it is on, the server also sends requests more slowly for a few minutes after such an answer. Off by default.
- **OCR text is sandboxed.** Raw OCR output from PDFs and images (`raw_text`, receipt-line `description`) is wrapped in per-call nonce delimiters (`<<UNTRUSTED_OCR_START:{nonce}>>` / `<<UNTRUSTED_OCR_END:{nonce}>>`) before being returned to the LLM, so a scanned receipt cannot smuggle tool-call instructions into your agent's context.
- **Cross-system file input.** When the MCP server runs on a different host from your client (e.g. Claude desktop, Cowork, Cursor, or a remote container), file-reading tools also accept a `file_path` of the form `base64:<b64data>` (for PDF / PNG / JPEG / CAMT XML) or `base64:<ext>:<b64data>` (e.g. `base64:csv:QSxCLEMK...`) so files on the client side no longer need to exist on the server's filesystem. Keep inline content under about 7 MB: a larger message exceeds the 10 MiB stdio limit and stops the server. Give larger files as an absolute path on the server.

## Non-goals (handled natively by e-arveldaja)

A few things are deliberately out of scope, because e-arveldaja already does them and duplicating them in the MCP layer would risk double-booking:

- **No VAT return (KMD).** e-arveldaja generates the KMD natively from the confirmed ledger and files it to EMTA. The server's tax-rules layer (`earveldaja://tax_rules`) is advisory only — it informs booking decisions, it does not produce or file returns.
- **No EMTA prepayment-account tax entries.** A bank transfer to EMTA (Maksu- ja Tolliamet) is booked as a prepayment-account top-up (Debit *ettemaksukonto* / Credit bank); the tax-expense entries that draw it down are created by e-arveldaja from its EMTA prepayment-account statement, not by this server.
- **`update_transaction` is metadata-scoped.** It edits only transaction metadata (bank reference and description fields); it never changes amounts, postings, or distributions. Use the reconcile/booking tools for those.

## Privacy

The local configuration directory stores recovery records under `sale-recovery` and `owner-receipts`. Sales records include identifiers, matching fields and digests for uncertain creates. Owner-expense records use a company-scoped receipt digest and store the journal ID when known. Preserve these directories across restarts and upgrades. Separate configuration stores cannot see each other's records, and earlier bookings have no entry in the new receipt index. Reconcile uncertain bookings against the ledger before taking further action.

Document parsing (PDF, JPG, PNG) uses LiteParse OCR locally by default. If you set `EARVELDAJA_LITEPARSE_OCR_SERVER_URL`, the server will send documents to that configured OCR endpoint instead of staying fully local for OCR. Remote OCR endpoints must use `https`; plain `http` is only accepted for localhost / loopback OCR services. By default, the server may also read supported document files under the working directory and the OS temp directory; set `EARVELDAJA_ALLOW_HOME=true` to also include your whole home directory, or `EARVELDAJA_ALLOWED_PATHS` (colon-separated) for an explicit allowlist that replaces the defaults. In all cases, the extracted text is returned to your AI assistant via the MCP protocol, so it will be processed by whichever LLM you are using (Claude, Codex, Gemini, etc.). The server's own outbound connections are therefore limited to the e-arveldaja API (`rmp-api.rik.ee`), optionally the Estonian Business Registry (`ariregister.rik.ee`) for supplier lookups, optionally the European Central Bank data API (`data-api.ecb.europa.eu`, public reference rates, no credentials) during Lightyear dry runs that value USD at the ECB rate (`fx_source: "ecb"` distributions, buys funded from the USD cash fund, `book_lightyear_fx_revaluation` previews — never at execute, which replays the rates the reviewed plan froze), and optionally your configured OCR server.

## Feedback and Bug Reports

After three technical failures on the same connection in ten minutes, the server asks the assistant to offer feedback once per server session. It adds a separate note to the error response. Clients that only display the first content block may omit the note. Validation, approval prompts and cancellations do not count. The suggestion sends nothing. Even if you agree to draft a report, you can still edit or decline it before sending.

Ask your assistant to send feedback directly to the maintainer. For example, “Draft a bug report for the developer. After I choose page two, I see page one again. Show me the text before sending it.”

`send_feedback` is available on standard, full and legacy custom profiles, even without accounting credentials. The guided profiles can use the [web form](https://tagasiside.seppo.ai/). Public, anonymized reports can also go to [GitHub Issues](https://github.com/iseppo/e-arveldaja-mcp/issues).

1. Prepare locally with `{"mode":"prepare","kind":"bug","message":"Selecting page two shows page one again."}`. Choose `bug`, `idea` or `message`. Keep it under 2,000 characters. Omit customer details, company data, documents, logs and keys. Automated checks catch only some sensitive text.
2. Show the whole privacy notice (`disclosure_et`) in the user's language, the recipient URL and the exact message as a separate quote. Offer to send, edit or discard. Editing requires a fresh preview. Discard locally with `{"mode":"cancel","plan_handle":"<latest handle>"}`. Each preview supersedes the last and expires in 10 minutes.
3. Only after separate explicit approval, use `{"mode":"send","plan_handle":"<latest handle>","confirmed":true}`. Agreeing to prepare a draft does not authorize sending. Report success only with a matching message ID. If delivery is unknown, avoid duplicate submissions.

The request body sent to `https://tagasiside.seppo.ai/mcp/180` contains only the approved text, kind and a random message ID. The tool does not attach company or accounting data, conversations, logs or credentials. Check the message itself for sensitive details. Cloudflare processes the IP address for rate limiting. The private inbox records the arrival time and channel. Daily cleanup deletes messages older than 180 days. Submissions made under the earlier 30-day notice retain that shorter period. AI-assisted daily summaries in Gmail and local message IDs may last longer. See the [privacy notice](https://seppo.ai/en/privacy/).

## What should always require approval?

Hosts should never auto-approve external sends, writes, imports, invoice or ledger state changes, file replacements, credential changes or log removal. Show the owner exact effects first. Invalidation removes an entry from registered books and is marked destructive even when it can later be registered again. Clearing a session log retains a deletion marker and does not silently archive private entries. Copy the log first if it must be retained. Inspect each imported rule’s text, account and conditions before applying it. Incomplete previews hold those files.

## License

[Apache License 2.0](LICENSE)
