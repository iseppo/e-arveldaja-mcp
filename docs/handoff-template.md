# Handoff template

Use this for every fix handoff and in the commit body of a change that touches
a matcher, a window, a guard or a hold (`docs/review-threat-model.md`). Quote
counts and codes only: no counterparty names, IBANs or amounts from real data.

```
Change:        <one line>, branch <name>, commits <hashes>

Closes:        scenario <id> / test <name> (the wrong booking it prevents)
Newly holds:   extraction corpus  <k> / 153   (<codes>)
               bank replay        <k> rows    (<codes>), labelled true_hold / false_hold / unknown
No longer holds: <rows and codes that disappeared>, with the same labels
Exit:          HoldSpec.exit of each new or changed code
Siblings:      other paths that make this decision, and what they do

Verification:  npx tsc --noEmit; npm test; npm run typecheck:tests; npm run check:architecture
               bank replay: <diff summary or "0 rows">
Review:        rounds used <n>/2, open findings (severity, realistic or contrived)
Owner decisions needed: <list, or none>
Follow-ons:    <recorded MINORs and debt>
```

A fix with `Newly holds` above zero on real data waits for the owner's yes.
