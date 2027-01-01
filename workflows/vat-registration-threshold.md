# VAT Registration Threshold

Check whether a non-VAT-registered Estonian company may need to register as a VAT payer after crossing the {{E_ARVELDAJA_VAT:THRESHOLD_DISPLAY}} calendar-year threshold.

This workflow is read-only. It presents dated informational facts and an advisory compliance check, not a hard legal decision or a substitute for fact-specific professional advice. The VAT rates and registration threshold were verified on {{E_ARVELDAJA_VAT:VERIFIED_DATE}}.

## Legal scope

Under the scope effective {{E_ARVELDAJA_VAT:SCOPE_EFFECTIVE_DATE}}, the {{E_ARVELDAJA_VAT:THRESHOLD_DISPLAY}} threshold includes:

- taxable turnover, including 0% turnover, except fixed-asset disposals
- non-incidental real-estate turnover covered by KMS §16(2) points 2, 3, and 6
- non-incidental insurance-services turnover
- non-incidental financial-services turnover

The threshold does not include:

- social-type exempt services such as healthcare or education
- fixed-asset disposals
- incidental real-estate, insurance, or financial transactions
- turnover whose place of supply is not Estonia

Current Estonian VAT rates in this dated metadata are {{E_ARVELDAJA_VAT:CURRENT_RATES}}. The standard rate is {{E_ARVELDAJA_VAT:STANDARD_RATE}}, effective from {{E_ARVELDAJA_VAT:STANDARD_RATE_EFFECTIVE_DATE}}. Do not infer the correct rate or input-VAT deductibility for a fact-specific transaction without reviewing its date, supply, and restrictions.

Official EMTA sources:

- Registration threshold and scope: {{E_ARVELDAJA_VAT:THRESHOLD_SOURCE_URL}}
- VAT rates: {{E_ARVELDAJA_VAT:RATES_SOURCE_URL}}
- Input-VAT deduction restrictions: {{E_ARVELDAJA_VAT:INPUT_VAT_RESTRICTIONS_SOURCE_URL}}

## Workflow

If the check fails because the company's VAT status is unknown, withhold the conclusion. Report only returned figures. A failed lookup does not establish zero turnover. Verify status separately with the owner. Never change a setting as part of this read-only check.

1. Call `check_vat_registration_threshold` for the requested year. For periods before {{E_ARVELDAJA_VAT:SCOPE_EFFECTIVE_DATE}}, report historical turnover as evidence only. Withhold a threshold conclusion until the rules for that period are verified.
2. First establish the source of each amount. If the user mentioned finance, insurance, real estate, exempt services, or incidental transactions, pass those amounts in the matching arguments:
   - `financial_turnover`
   - `insurance_turnover`
   - `real_estate_turnover`
   - `exempt_social_turnover`
   - `incidental_excluded_turnover`

   Track `taxable_turnover_adjustment` separately. The source flag applies only to the five buckets above.
3. One `manual_bucket_source` applies to all manual buckets together. If sources are mixed or unknown, keep separate subtotals by source and reconcile each amount against the confirmed invoices with the owner. Never combine mixed sources under one flag or add totals from separate runs that each include the same invoice base. Withhold a conclusion until the amounts can be represented without double counting. For a single source:
   - use `outside_sale_invoices` when the manual bucket amounts are not already included in confirmed sale invoices
   - use `included_in_sale_invoices` when the manual bucket amounts are a reclassification of confirmed sale-invoice turnover; this prevents double counting
4. Review `status`:
   - `already_registered`: the company is currently a fully registered VAT payer. A limited VAT registration is evaluated against the threshold. The tool uses the current status even for a historical year.
   - `exceeded`: ordinary taxable/0% turnover alone exceeds {{E_ARVELDAJA_VAT:THRESHOLD_DISPLAY}}
   - `needs_manual_review`: the result depends on non-incidental finance, insurance, or real-estate turnover, or on a confirmed sale invoice left out of the EUR turnover (no EUR base amount; named in `input_warnings`)
   - `approaching`: counted turnover is at least 80% of the threshold; monitor the next invoices and turnover buckets
   - `ok`: no threshold issue from supplied data
5. Before drawing a threshold conclusion from the turnover figures, ask whether there is taxable or 0% turnover without a confirmed sale invoice (sales without an invoice, unconfirmed invoices, invoices issued outside e-arveldaja). When the ordinary or conditional turnover approaches or crosses the threshold, ask which sale invoices are fixed-asset disposals or have a non-Estonian place of supply. Re-run with `taxable_turnover_adjustment` when the answer changes the amounts (negative to exclude, positive to add), and report the change. For a historical period with `already_registered`, establish the full registration's effective date separately before drawing a conclusion about that period. Report historical turnover as evidence even when the current status still yields `already_registered`.
6. For every status, including `already_registered` and `exceeded`, read `input_warnings` first. If reclassified buckets exceed confirmed turnover, reconcile the source amounts and withhold a conclusion until corrected. For each confirmed sale invoice left out for a missing EUR base amount, ask the owner for its EUR value and re-run with that value added once to `taxable_turnover_adjustment` (negative for a credit invoice). The warning stays after that: keep the list of invoice IDs already added, keep the whole adjustment on every re-run, and never add an invoice twice. For finance, insurance or real-estate turnover, ask the user to classify it as incidental or non-incidental. Keep the conclusion qualified until every such question is answered.

## Output

Summarize:

- VAT registration status
- confirmed sale-invoice turnover for the year
- whether manual bucket amounts were outside sale invoices or reclassified from sale invoices
- any `taxable_turnover_adjustment` and what it excludes or adds
- ordinary sale-invoice turnover after any manual bucket reclassification
- finance, insurance, and real-estate turnover that would count if not incidental
- turnover explicitly not counted
- threshold total and excess/remaining amount only when the period and source classification are resolved
- the specific manual review questions that decide the result

Do not create, update, confirm, send, or delete records in this workflow.
