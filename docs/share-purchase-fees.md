# Purchase fees on shares: into the price or into expenses?

When your company buys shares, the broker may charge a fee. Where the fee goes depends on **how your annual report measures shares**. It is not a free choice per purchase, and the broker makes no difference.

## Which method applies to you

Answer from top to bottom and stop at the first match. This covers companies that use the Estonian financial reporting standard and hold shares as an investment.

| Your company | Shares are kept at | Purchase fee | `reporting_method` |
|---|---|---|---|
| Micro-enterprise that files the **micro-enterprise abridged report** (*mikroettevõtja lühendatud aastaaruanne*) | Cost. Fair value is not allowed, even for listed shares | Into the share's price | `efs_micro_abridged_cost` |
| Any other company, or a micro-enterprise that files the small-enterprise abridged or full report, with shares whose fair value can be measured reliably (for example **listed shares**) | Fair value | Into expenses | `efs_fair_value` |
| The same companies, with shares that are not actively traded and whose value cannot be measured reliably | Cost | Into the share's price | Not covered by the Lightyear tools. Ask your accountant |

**Being small is not enough.** What decides is the type of annual report you file. A micro-enterprise may choose a fuller report, and then listed shares are kept at fair value.

## Are you a micro-enterprise?

Yes, if at least two of these three are true on the reporting date:

- total assets are at most €450,000
- income for the year is at most €900,000
- the average number of employees is at most 10

A company loses the status only after failing the test on two reporting dates in a row. If you mainly sell goods and services, you may use sales revenue instead of total income.

## Example: €1,000 of shares and a €5 fee

| | At cost | At fair value |
|---|---|---|
| Shares | €1,005 | €1,000 |
| Expenses on purchase | €0 | €5 |
| Paid | €1,005 | €1,005 |
| At year-end | Stays at €1,005, written down only if the value has fallen (impairment) | Adjusted to the market price, the change goes to profit or loss |
| On sale | Compare the sale with €1,005 | Compare the sale with the latest book value |

If you sell part of a holding at cost, the same share of the fee leaves with it. Under both methods the fee reduces profit: with cost, only when you sell or write down the shares.

## If the fee has been booked the wrong way

- **An earlier mistake does not set your method.** Use the method that matches your report.
- Material errors from earlier years are corrected retrospectively. Small amounts may be immaterial, but that is for you and your accountant to decide.
- Moving to another type of report can change the method. See the next section.

The yearly check compares the annual report you file with how your shares are booked, and lists the entries and fees that do not fit. It reports a mismatch when:

- the saved choice for purchase fees is the other method;
- your shares should be at cost, but a purchase fee is in expenses or an entry is marked as fair value;
- your shares should be at fair value, but an entry is marked as cost.

It asks you, and does not report a mismatch, when the entries cannot prove one. If your shares are kept at cost, this includes the fee of a dollar exchange that is in expenses although one purchase came right after it. It also asks about shares for which no method is known, and about an account that holds both other shares and those of a Lightyear account without movements that year.

Other dollar exchange fees are shown separately and are not a mismatch. An expense inside a monthly entry at cost is shown for information only, because that entry cannot show what the expense was for.

Entries you made yourself are not judged. If your report keeps shares at cost, the check asks about those that raise the value of shares together with income, or that book an expense beside the shares. A company that reports under another standard, such as IFRS, gets no conclusion.

## Moving to the other method

**From cost to fair value.** A company loses micro-enterprise status when it is over the limits on a second reporting date in a row. The fuller report for that year keeps listed shares at fair value from the first day of that financial year. The report you have already filed for the year before is not redone.

1. **Make one entry on the first day of that financial year.** Move the difference between the market value and the book value at the end of the previous year between investments and retained earnings. If the market value was higher, debit investments and credit retained earnings. This does not affect the profit for the year.
2. **Recalculate the previous year's figures in the new report** as if the other method had been used then too. Effects from even earlier years go into that year's opening retained earnings. Give the reason and the amounts in the notes.
3. **If the previous year cannot be measured reliably,** apply the new method from the start of the reporting year and explain why.

Purchases you have already booked at cost during that year need no rebooking, provided the shares are valued at market price at year-end. The total profit is the same. Only its split between fees and value changes differs. The yearly check still reports these purchases as a mismatch, because their entries stay at cost. You can accept that once the shares are at market value at year-end.

**From fair value to cost.** This happens when a micro-enterprise starts filing the micro-enterprise abridged report. The steps are the same in the other direction: on the first day of the financial year, the book value goes back to cost including purchase fees, less any impairment, against retained earnings.

**What the tools do.** `reporting_method_change` changes only where purchase fees go from a given day. You get a warning if that day is not the first day of a financial year, because one annual report uses one method for the whole year. A later day is right only when it corrects how small fees were booked and you have agreed to it. The tools do not calculate this move yet: take market values from your broker's report, and have the entry made only after you have approved it.

The rules are in the Accounting Act, § 22 (2), and RTJ 1, points 69–73. They do not name this particular move, so confirm it with your accountant when the amounts are material.

## Currency exchange fee when buying foreign shares

The guideline defines a transaction cost as an unavoidable cost that **would not have arisen without the purchase**. It does not name currency exchange, but the definition covers the fee for an exchange made only for that purchase. The definition excludes the cost of financing, such as loan interest. Exchanging your own money is not financing.

| What happened | At cost | At fair value |
|---|---|---|
| Euros were exchanged as part of this share order, and the exchange would not have happened without it | Into the share's price, like the broker's fee | Into expenses |
| You exchanged euros in advance and kept a dollar balance | Into expenses. The fee cannot be tied to one purchase | Into expenses |
| The exchange rate moved between exchanging and buying, or differs from the official rate | Exchange gain or loss, not a fee | Exchange gain or loss |

Treat all purchases the same way.

**What the Lightyear tools do.** When the statement shows an exchange that belongs to one purchase, for example pounds for a British share, its fee follows the table. Entries already booked stay as they are.

**Dollars.** The tools keep one dollar balance and pay every dollar purchase from it. Lightyear still makes the exchange for a particular order: it happens in the same second as the purchase or one second before it. The fee belongs to that purchase when exactly one dollar share purchase follows the exchange that closely and no other exchange does. The amounts do not have to match, because Lightyear often exchanges only the missing dollars. If you exchanged more than the purchase took, only that part of the fee goes into the share's price.

For example, you exchange euros for $300 with a €0.90 fee and buy $200 of shares in the same second. At cost, €0.60 goes into the share's price and €0.30 into expenses.

In every other case the dollar exchange fee is an expense: an exchange at another time, one before two purchases, selling dollars, or moving dollars into a cash fund. The preview shows each fee and where it goes.

When the fee goes into the share's price, the title of the exchange entry ends with `tasu aktsia hinnas` and a code for the purchase. Keep it: later calculations use it to find the right purchase. Without it, and with several purchases at that moment, the sale waits.

The yearly check can only ask about a dollar exchange fee in expenses, because a free exchange has no entry. Check the Lightyear statement before you correct anything.

If your dollar cash was too small for a purchase and no exchange is in the statement, something is missing. The purchase then waits, because its exchange fee could not be added later. Dollars in the cash fund count only after they are sold, and interest or dividends only from the day they were paid. If nothing is missing at Lightyear, book the purchase by hand or confirm a new start after it. If you had enough dollars, the purchase is booked without an exchange fee.

## When to ask your accountant

- Subsidiaries and associates, bonds, and companies that report under IFRS follow other rules.

## Which year's rules apply

Use the rules that applied to the financial year you are reporting, not the newest ones.

| Financial year begins | Accounting Act | RTJ 1 and RTJ 3 |
|---|---|---|
| 1 January 2024 to 31 December 2026 | The micro-enterprise limits above apply to years beginning on or after 1 January 2024 | [RTJ 1](https://www.fin.ee/sites/default/files/documents/2020-10/RTJ%201%20RAAMATUPIDAMISE%20AASTAARUANDE%20KOOSTAMISE%20%C3%9CLDP%C3%95HIM%C3%95TTED.pdf), [RTJ 3](https://www.fin.ee/sites/default/files/documents/2025-02/20250211%20Lisa%203%20-%20RTJ%203%20-%20Finantsinstrumendid_0.pdf) |
| 1 January 2027 or later | A new version took effect on 1 January 2027. Check the limits before using them | [RTJ 1](https://www.fin.ee/sites/default/files/documents/2026-09/RTJ%201%20%C3%9CLDP%C3%95HIM%C3%95TTED_0.pdf), [RTJ 3](https://www.fin.ee/sites/default/files/documents/2026-09/RTJ%203%20FINANTSINSTRUMENDID.pdf) |
| Before 1 January 2024 | Other limits applied. Check the version for that year | Check the version for that year |

The points used in this note have the same meaning in the guidelines for 2024–2026 and for 2027.

## Sources

Checked on 1 January 2027.

- [Accounting Act](https://www.riigiteataja.ee/akt/110072025003) (*raamatupidamise seadus*), version in force until 31 December 2026, § 3 point 14: who is a micro-enterprise.
- RTJ 1, point 7: no fair value in the micro-enterprise abridged report, and the right to choose a fuller one. Points 69–73: changing a method. Points 80–85: errors. Points 93–97: foreign currency.
- RTJ 3, points 9, 11, 12 and 33: what cost includes, and when shares are kept at fair value or cost. Example 3 shows the fee as an expense at fair value.
- [The Accounting Standards Board's answers, 2026](https://www.fin.ee/sites/default/files/documents/2026-07/Toimkonnale%20esitatud%20k%C3%BCsimused%20ja%20vastused%2020260625_0.pdf), question 9: a micro-enterprise may not use fair value for listed securities in its abridged report, but may file the small-enterprise report instead. The ban comes from EU Directive 2013/34/EU, Article 36(3).

This note explains the rules in general and does not replace advice from your accountant.
