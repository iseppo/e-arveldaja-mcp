# Year-end check

Review the active company's books without changing them. Tell the owner this is not an audit or legal opinion. In Estonian use short sentences and the verb “kirjendama”.

## Read the books

Call `run_accounting_report` with report="year_check" and the numeric `year` in which the financial year ends. After web changes use `fresh: true` on the first call. Check the returned period with the owner if uncertain. Pass `date_from` and `date_to` only for confirmed boundaries. State the period and `checked_through`. Mark a preliminary run as partial.

Start with what is known. Ask only for a fact that could change a relevant check. Explain why it matters, accept “unknown” and keep any gap visible. Rerun with confirmed inputs.

For an annual report start with `coverage: "complete"`, `fresh: true`, `annual_review: {}`. A quick check uses a sample. While coverage.status is pending, repeat the same inputs with coverage_handle from coverage and omit offset. Stop on no progress, incomplete evidence or rate limits and explain the gap. If restart_required, or after any edit including a detail-only edit, start without the handle. Always separate period, earlier background and follow-up coverage. A complete read can still have errors, unknowns, drafts and an open follow-up window.

When checking external schedules, copy annual_review.scope into annual_review.scope on the next call for the same company and dates. Supply only owner-confirmed rows in annual_review.evidence, including reference number, as_of, accounts, positive_side and source. Compare KMD, TSD and payroll by the correct period and posting side. Distinguish accrual and payment dates. Compare MTA, unused leave, bank, foreign cash, loans, fixed assets, inventory and securities with dated schedules where applicable. Use annual_review.offset for further schedules. Never treat a matching subtotal as evidence that every account is covered. For a new run, pass the previous checkpoint as annual_review.previous to identify changed checks. Re-read all remaining findings.

Review open_balances and use report="aging" with the same as_of_date and full detail for partner movements. Explain unlinked payments, subsequent collections, advances and unknown differences. Confirmation drafts are unsent.

For e-arveldaja, check **Aruandlus → Majandusaasta aruannete esitamine** before proposing any action. Compare the company's existing Andmesild row using annual_review.andmesild (from, to, type, transferred_on, status) with the same scope. OK means data were transferred. Continue in the reporting portal to check the forms, signatures and registry status. Never infer final submission from transfer or closing entries. Do not start a duplicate report. e-arveldaja handles its own closing entries.

<!-- E_ARVELDAJA_FEATURE_START:annual-worksheet -->
If the owner wants the figures, call `generate_annual_report_data` with the same year, confirmed period_start and period_end, fresh true and worksheet {}. Review the category, account mapping and prior approved rows before comparing RIK figures. Supply worksheet.previous only from approved accounts and worksheet.rik only from actual form data. Explain differences, missing rows, corrections, EMTAK suggestions, open notes and management decisions. Confirm the selected report type separately. Do not sign or submit.
<!-- E_ARVELDAJA_FEATURE_END:annual-worksheet -->

- For uncovered VAT dates, pass `vat_history` as inclusive, non-overlapping periods with `from`, `to` (YYYY-MM-DD) and `status` (none, limited or full). Include January onward for calendar thresholds. Explicit history replaces cached coverage. Never infer earlier status from today's number.
- For possible fixed assets, ask which per-item threshold the company used and pass `asset_threshold_eur` in EUR.
- For dividends, take `approved_report` only from the last applicable approved annual report. Use `report_end` (YYYY-MM-DD) and the EUR figures `retained_earnings`, `profit_for_year`, `net_assets`, `share_capital` and `restricted_reserves`. Never reconstruct them from current balances.

## Show the owner

Use Estonian formats for amounts (1 234,56 €) and dates (31.12.2026) in the owner summary.

1. Start with `questions` from the first page, at most 10 groups. For each, give the amount, party and date in plain language, then ask what needs confirming. Match `first_finding` to the finding ID and use `question_group` for related evidence. Show the largest holders for a shared opening balance. Say which details are missing. Never guess a name. Keep every proven error and arithmetic difference visible separately. Mention `loan_direction_settled` as a note with its peak amount and any related-party warning, without a question.
2. Under “Mida ei saanud kontrollida”, explain `could_not_check` and all `gaps`, even on checks with findings. State each unconfirmed row in `pending` once with its amount, and the count and upper limit of the rest. Say when an amount is unknown. `clean_except_pending` means nothing was found in confirmed entries, not that the drafts were checked. Mention missing purchase details and `outside_scope` where relevant. Distinguish inapplicable checks from missing evidence.
3. Give `answered_count` for previously confirmed facts and `totals.remaining` with counts by topic from `remaining_work`. Do not ask the deferred questions now.

Read further findings with `offset` set to `next_offset` until absent. Keep inputs and the same complete coverage_handle. Use `detail: "full"` from offset zero for expanded findings. For all references pass evidence_finding_id and evidence_fingerprint equal to ledger_fingerprint, omit offset and use evidence_offset for the next evidence page. Restart if `ledger_fingerprint` changes. Never combine different runs or repeat questions across pages.

## Resolve one issue

Take one question at a time. An answer gives evidence only. Never write, save or close the year in this workflow. For every requested correction, switch to an available correction workflow with a separate preview and explicit owner approval of that exact change. Stop for manual review if unavailable. Leave payroll linking and TSD/KMD preparation and submission to the owner in e-arveldaja. Recheck after changes.

<!-- E_ARVELDAJA_FEATURE_START:limited-vat -->
Only if the owner separately requests a change to the **current** VAT setting, explain that `limited_vat` mode `set_status` affects future bookkeeping and replaces the previous setting. Use its separate preview and approval process with the confirmed effective date. Never change this setting to fill historical gaps.
<!-- E_ARVELDAJA_FEATURE_END:limited-vat -->
