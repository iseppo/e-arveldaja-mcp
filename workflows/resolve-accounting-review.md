# Resolve Accounting Review

Take one accounting review item and turn it into the next concrete step with the fewest possible user questions.

## Arguments

- `review_item_json` must retain the entire `autopilot.needs_accountant_review[*].resolver_input` object, including `review_type`, any source and identifiers, and the nested `group` for `classification_group` or `item` for receipts and CAMT. If only a raw row is available, retrieve its matching resolver input before continuing. Never send a bare `code` or classification to `resolve_review`.

## Workflow

### Step 1: Resolve the review item

Call `continue_accounting_workflow`:
- action: "resolve_review"
- `review_item_json`: the provided JSON object

Treat the tool response as the source of truth:
- `recommendation`
- `compliance_basis`
- `unresolved_questions`
- `suggested_workflow`
- `suggested_tools`
- `next_step_summary`

### Step 2: Present the result in the right order

Always present:
- the recommendation first
- a short plain-language explanation of the compliance basis
- only the unresolved questions, if any
- the next concrete workflow or tool step

For owner-paid expense receipts:
- With full VAT registration applicable to the expense date, ordinary business input VAT is generally deductible subject to the document and statutory restrictions.
- For an owner expense with status `none` or `limited`, enter the printed net amount and VAT with `vat_deduction_mode: "none"`. The full gross becomes the expense. If VAT status or the applicable registration date is unresolved, resolve it before selecting the deduction.
- Likely restricted categories (representation, passenger-car, etc.): need confirmation, unless a saved company booking rule already defines the policy.
- A receipt held with `page_coverage_incomplete` (in its notes or confidence signals) stays held: answered VAT or business-use questions do not clear it. Re-read the whole document and review the fresh result before preparing anything.
- To book it, continue with `action: "prepare_action"` (see the `prepare-accounting-review-action` workflow, "Owner-paid expense receipts"): the answers go into `review_item_json.item.owner_expense`, and the prepared journal is booked with `action: "execute_review_action"`.

For CAMT journal reviews (`review_type: "camt_journal_review"`):
- Compare the named journal with the statement row. If it books the row and the owner confirms, continue with `action: "prepare_action"` (see the `prepare-accounting-review-action` workflow, "CAMT journal reviews the owner has checked"), so later imports do not raise it again; nothing is booked.
- If the movement is not booked yet (the named journal is another payment), never use `prepare_action` for it: that acknowledgement records that the journal books this row, the opposite decision.<!-- E_ARVELDAJA_FEATURE_START:standard --> Create the missing transaction inline after approval with `create_transaction` (as in the **Import CAMT** workflow).<!-- E_ARVELDAJA_FEATURE_END:standard --><!-- E_ARVELDAJA_FEATURE_START:guided --> This profile cannot create it: keep the item unresolved and route it to the `standard` or `full` profile (`EARVELDAJA_PROFILE`).<!-- E_ARVELDAJA_FEATURE_END:guided -->

### Step 3: Keep the interaction minimal

- if `unresolved_questions` is empty, do not invent extra questions
- do not execute any mutating follow-up without explicit approval

### Step 4: When the review item is already understood

If the next step is clear, continue with `continue_accounting_workflow` and `action: "prepare_action"` instead of inventing your own action plan — for a CAMT journal review only after the owner has confirmed that the existing journal books this movement.
