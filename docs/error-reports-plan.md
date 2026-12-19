# Error reports to the developer (plan)

Status: **planned**, not implemented. Scheduled after 0.55.0.
Owner decisions: 2026-12-19.

## Why

The server runs only on the user's machine and has no telemetry. When a bank import or reconciliation fails for an npm user, the developer never learns about it. On 2026-12-19, a live reconciliation step failed with `preparation_failed`, and its cause was lost even on the owner's own machine.

**Prerequisite (0.54.0).** Failure causes are kept locally: in the per-item tool result (with upstream text sandbox-wrapped) and in the local audit log.

## How the user decides

Consent is asked per error. There is no global switch to configure in advance.

1. A failed tool result carries an offer: "Send this error report to the developer?" The offer includes the exact payload that would be sent, and the path of the local copy (see below).
2. A separate tool, e.g. `send_error_report`, sends the report. The agent calls it only after the user agrees.
3. The user has three choices:
   - **"Saada"**: send this one report.
   - **"Saada alati küsimata"**: always send without asking. The choice is persisted and can be revoked later.
   - **"Ära enam küsi"**: never ask and never send. The choice is persisted.
4. Every offer, and the first automatic send, explains in plain Estonian and English what is sent and what is never sent.

## Local copy

Every report that is actually sent is also appended, verbatim, to a file on the user's own machine: `~/.config/e-arveldaja-mcp/saadetud-veateated.md` (or the platform's global config dir), mode 0600.

The file is human-readable Markdown, with one section per report:

```markdown
## 19.12.2026 19:42 — reconcile_bank_transactions
Ülekande kinnitamine ebaõnnestus ettevalmistusel.

- veakood: preparation_failed
- HTTP staatus: 409
- versioon: 0.55.0
- veatüüp: account_dimension_required
```

## What a report contains

All of it is technical data. None of it is bookkeeping content.

**Environment**
- MCP server version and git sha, Node version, OS.
- Profile (`standard` / `guided` / …) and exposure flags.
- Harness: the client name and version from the MCP `initialize` `clientInfo` (Claude Code, Codex, opencode, Claude Desktop, …).
- Model, if the client exposes it. Otherwise the agent may fill it in when the user agrees to send.

**What failed**
- Tool name, mode and step, and plan stage (prepare / execute / confirm).
- Our internal error code (`preparation_failed`, `transaction_client_missing`, …).
- RIK request as method plus path template, with ids replaced (`PATCH /transactions/{id}/register`).
- HTTP status.
- RIK's message:
  - sent as text only when it matches a fixed vocabulary of known RIK messages, such as "Entry must be made to account's dimension";
  - otherwise only its hash.
- Stack frames of this package only (file:line), with no values.

**Context shape (counts, no content)**
- Rows in the plan, and the index of the failed item.
- Outcome counts: confirmed / failed / indeterminate / not_attempted.
- Retries, and the counts of 429 and 401 answers.
- Elapsed time, and cache hits and misses.

**Correlation**
- A random report id.
- A hashed install id. It links one installation's reports without identifying the person.
- The error codes that came earlier in the same session.

## Never sent

- amounts;
- names of people or companies;
- IBANs;
- descriptions and references;
- document text;
- record ids;
- company name or registry code;
- credentials.

## Receiving side

**Chosen: a Cloudflare Worker** on the developer's account, the same account that hosts seppo.ai. It accepts only the schema above, rate-limits per install id, and stores the reports in D1 or KV. It may forward a summary as an issue to a **private** GitHub repo, keeping the GitHub token server-side.

**Considered instead:**
- **GitHub issues opened directly from the MCP.** Rejected for these reasons:
  - It would need a GitHub token shipped in the npm package. Anyone could extract it and spam the repo, or worse.
  - The repo is public, so reports would be public.
- **A pre-filled GitHub "new issue" link** that the user opens and submits with their own account. This needs no backend and stays useful as a manual fallback. It cannot support "Saada alati küsimata", needs a GitHub account, and the issue is public.
