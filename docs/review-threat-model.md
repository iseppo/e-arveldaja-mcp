# Review protocol and threat model

Every review prompt for this repository starts with this file. It sets what a
finding must be about and when a review stops. The background is
`.omc/research/root-cause-2026-12-15/PLAN.md` §3.

## Threat model

In scope. A finding must show how one of these books something wrongly or blocks a legitimate case:

- bank files: CAMT, LHV MCP JSON, Wise CSV and Lightyear CSV, including overlapping files and re-imports;
- OCR and PDF text, and any text from outside (counterparty names, references, descriptions);
- tool arguments an agent or owner sends, including wrong or stale ones;
- a repeated approval, a reused plan handle or a retried execute;
- a lost API response (the write may or may not have happened);
- a re-import of a source that is already booked.

Out of scope. Label these `contrived` and do not ask for a fix:

- markers edited by hand in e-arveldaja;
- several server processes writing the same company at the same time;
- contrived sequences of manual journals built to defeat a guard;
- records of the same movement more than 7 calendar days apart (own-transfer legs, a hand journal and the bank row it books, or an LHV MCP and a CAMT report of one row): these are not supported, and the statement closing-balance check is the only signal for them (owner decision 2026-12-16, sweep cells `OUTSIDE_THREAT_MODEL` in `src/__fixtures__/window-gap-sweep-probes.ts`, run by `src/scenario/window-gap-sweep-*.test.ts`).
- amounts written with 16 or more significant digits (for example 12000000.01000001) in an API readback, a bank or broker file or a sum of such amounts: the comparisons snap them to cents as float noise (`FLOAT_NOISE_MIN_DIGITS` in `src/money-cents.ts`), so a sub-cent gap hidden in the 16th digit is not detected (owner decision 2026-12-16, Astra EV5 findings 3–5).

## Two questions, both required

For every change, the reviewer answers:

1. What can this book wrongly?
2. What legitimate case does it now hold or leave without a way forward?

Each finding is labelled `realistic` or `contrived` and gets a severity
(BLOCKER, MAJOR, MINOR). A guard that stops a real owner case without an exit
is a finding in the same way as a missed duplicate.

## Rules

1. A fix that adds a hold on real data (bank replay or extraction corpus, `k > 0`
   rows) needs the owner's yes before merge.
2. A new hold code needs its exit stated: owner acknowledgement (tool and
   argument), clears when (which evidence), fix the input, manual in
   e-arveldaja (why no tool), or none (with an owner reference).
3. The bar is "no BLOCKER or MAJOR". MINORs are recorded as debt, not fixed in
   the same round.
4. At most two review rounds per lens. A third round needs a failing scenario
   test, not prose.
5. Reviews by external models (Codex, Neon) get synthetic data only: the
   scenario ledger, never the replay corpus or live evidence.

## Measuring both sides

Before a change to a matcher, a window or a hold merges, run the bank replay
(`scripts/replay/run.ts`, local only, needs `EARVELDAJA_REPLAY_CORPUS`) and,
for intake changes, the extraction corpus. Report the hold diff in the handoff
with the template in `docs/handoff-template.md`.

The corpus is real data and stays out of git. It lives in the main checkout at
`.omc/research/replay-snapshots/<company>/<YYYY-MM-DD>/` (`cases.json`,
`inputs/`, `snapshot.json`, `meta.json`, `expected/`, `labels.json`, optional
`state/`; layout in `scripts/replay/corpus.ts`). Point
`EARVELDAJA_REPLAY_CORPUS` at `replay-snapshots/`. The runner is read-only on
the corpus unless given `--write` (which writes only to `replay-out/`), and
prints codes and counts unless given `--rows`. Capture and `--write` refuse a
corpus root inside a git working tree unless git ignores it, symlinked
destinations, case ids with path components and colliding output names, all
before the first file is written. Each output path is checked on its own, with
git run from its nearest existing directory. Only "not a git repository" with
no `.git` above, or "git-ignored", is accepted. A missing git binary or any
other git answer refuses.

Every case must be an explicit dry run (`process_camt053` needs
`mode: "dry_run"`). CAMT cases also need `detail: "full"`, because the compact
envelope drops the journal ids of skipped rows. The run compares each case
row by row (source row, matched transaction and journal ids, the cash side,
client and stored text of a CAMT create, the dimensions and allocations of a
Wise confirmation, the presented amount and date of an exact-match
confirmation, the evidence, acknowledgement and fee journals of a Wise hold,
the intended action and kept leg) with the capture
(`captured/`, re-normalised) and with the recorded evidence. It reports
counts-only evidence (inbox summaries) separately from row evidence. The hold
count is the length of the tool's review list, which must agree with each
summary counter. Every payload (replay, capture and recorded) must answer the
case's own route: the tool, the mode and the delegated tool of a merged entry
point, with the inner shape of that delegate. A case's `recorded` names
exactly one of `file` and `counts`. It exits non-zero on any difference, a
payload that fails its shape or route check, a case declaring both or neither
evidence source, a tool error in the replay, capture or recorded evidence
(expected-error behaviour belongs in unit tests, not replay cases), a missing
capture or recorded file, a GET miss, a response that changed during capture,
a refused write at capture (`meta.json`) or replay (any non-GET except the
server's EMTA identity lookup), a corpus date with `cases.json` but no
`snapshot.json`, or a `false_hold` label without an owner note.

False-hold policy (owner decision, 2026-12-15): a `false_hold` label with an
owner note in `labels.json` is an accepted, known open item. The run lists it
with its row count and does not fail; the note text (free text) is printed only
with `--rows`, otherwise a short hash. A false hold keeps the row out of the
ledger (fail-closed), so nothing is booked twice. The 8 Seppo AI
`camt_held_row:cross_source_ambiguous` rows in `camt-1101-1210` are accepted
on this basis. This supersedes the round-one plan's rule that a false hold
fails until fixed. A `false_hold` label without a note still fails.

Use `--acceptance` for a merge gate. It also needs recorded evidence for every
case and a non-empty case set for every company in
`scripts/replay/acceptance.json` (`ai`, `oy`), or for the `--company` given.
It fails when the corpus is absent instead of printing "corpus not present,
skipped".

Follow-on: the capture's GET-only client (`GetOnlyRecordingFetch`) duplicates
`GetOnlyHttpClient` in `src/lightyear/rebuild.ts`; merge them later.
