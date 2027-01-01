import { describe, expect, it } from "vitest";
import { z } from "zod";
import { PROMPT_REGISTRY } from "./prompt-registry.js";
import { buildWorkflowPromptSourceText } from "./workflow-prompt-source.js";
import { MAXIMUM_VALID_PROMPT_ARGUMENTS } from "../scripts/prompt-surface-files.js";
import type { ToolProfile } from "./tool-profile.js";
import type { ToolExposureConfig } from "./config.js";

const NORMAL_EXPOSURE: ToolExposureConfig = {
  enableLightyear: true, enableTaxTools: true, enableReferenceAdmin: true,
  enableAnnualReport: true, enableSales: true, enableProducts: true,
  exposeGranularTools: false, exposeSetupTools: false,
};

function render(name: string, profile: ToolProfile, exposure: ToolExposureConfig = NORMAL_EXPOSURE, setupMode = false) {
  const entry = PROMPT_REGISTRY.find(item => item.name === name)!;
  const args = z.object(entry.argsSchema ?? {}).parse(MAXIMUM_VALID_PROMPT_ARGUMENTS[name as keyof typeof MAXIMUM_VALID_PROMPT_ARGUMENTS] ?? {});
  return buildWorkflowPromptSourceText(entry.slug, args, entry.variants, { toolProfile: profile, toolExposure: exposure, setupMode })
    .split("Canonical workflow source:")[1]!;
}

describe("month-end close safety (core prompt review 2026-10-30)", () => {
  const standard = render("month-end-close", "standard");

  it("runs the duplicate check before any purchase-invoice action, across the month boundary", () => {
    expect(standard.indexOf("detect_duplicate_purchase_invoice")).toBeLessThan(standard.indexOf("confirm_purchase_invoice"));
    expect(standard).toContain("the first day of the PREVIOUS month");
    expect(standard).toContain("Route these cases to **Book Invoice**");
  });

  it("never batch-confirms purchase invoices or journals and shows journal postings first", () => {
    expect(standard).toContain("Never batch-approve purchase invoices or journals");
    expect(standard).not.toContain("ask for one batch approval");
    expect(standard).toContain("call `get_journal`, show its number and postings");
    expect(standard).toContain("Dividend-shaped and year-end close journals: do not confirm them as ordinary blockers");
  });

  it("routes transfers and other bank rows to their appropriate review", () => {
    expect(standard).toContain("use `reconcile_inter_account_transfers`, never `confirm_transaction`");
    expect(standard).toContain("Check the proposed invoice or account distribution and any duplicate warnings");
  });

  it("derives HAS BLOCKERS from imbalance and exact duplicates, and leaves KMD/1516 to e-arveldaja", () => {
    expect(standard).toContain("off by 0.01 EUR or more, OR exact duplicates were found");
    expect(standard).toContain("Missing documents, suspicious duplicate matches and overdue items are WARNINGS");
    expect(standard).toContain("prepayment-account (1516) entries. Do not compute, propose, or book those entries here.");
  });

  it("points December to the year-end close only when prepare_year_end_close is registered", () => {
    expect(standard).toContain("`prepare_year_end_close` with `year`");
    expect(render("month-end-close", "custom", { ...NORMAL_EXPOSURE, enableAnnualReport: false })).not.toContain("prepare_year_end_close");
    expect(render("month-end-close", "guided")).not.toContain("prepare_year_end_close");
  });
});

describe("VAT threshold exclusions (core prompt review 2026-10-30)", () => {
  it("asks about excluded turnover and re-runs with taxable_turnover_adjustment", () => {
    const body = render("vat-registration-threshold", "standard");
    expect(body).toContain("ask which sale invoices are fixed-asset disposals or have a non-Estonian place of supply");
    expect(body).toContain("Re-run with `taxable_turnover_adjustment` when the answer changes the amounts");
    expect(body).toContain("at least 80% of the threshold");
  });
});

describe("control prompt review 2026-10-31", () => {
  it("asks about turnover outside confirmed sale invoices before concluding ok too (VAT threshold)", () => {
    const body = render("vat-registration-threshold", "standard");
    expect(body).toContain("Before drawing a threshold conclusion from the turnover figures, ask whether there is taxable or 0% turnover without a confirmed sale invoice");
    expect(body).toContain("establish the full registration's effective date separately");
  });

  it("checks exact numbers and amounts across all months before offering a purchase-invoice confirm", () => {
    const standard = render("month-end-close", "standard");
    expect(standard).toContain("call `detect_duplicate_purchase_invoice` with its `clients_id`, `invoice_number`, `gross_price` and `invoice_date`");
    expect(standard).toContain("Read other live IDs in `candidate_same_amount_date_matches`");
    expect(standard.indexOf("Omit `date_from` and `date_to`")).toBeLessThan(standard.indexOf("offer `confirm_purchase_invoice`"));
  });

  it.each(["month-end-close", "company-overview"])("%s refreshes guided reports with fresh:true after UI changes", name => {
    const guided = render(name, "guided");
    expect(guided).toContain("pass `fresh: true` on the first `run_accounting_report` call");
    expect(guided).not.toContain("may lag those edits");
  });

  it.each(["standard", "guided"] as const)("company overview checks drafts of all months with one call on %s", profile => {
    const body = render("company-overview", profile);
    expect(body).toContain("checks the reporting month once");
    expect(body).toMatch(/the reporting month, once.*earlier_unconfirmed_in_year.*earlier_draft_records.*drafts_before_last_close/);
    expect(body).not.toContain("the reporting date's YYYY-MM");
  });

  it("treats the owner-expense continuation as a draft and offers registration per profile", () => {
    const standard = render("prepare-accounting-review-action", "standard");
    expect(standard).toContain("creates the journal as an unconfirmed draft");
    expect(standard).toContain("`journal_entry.api_response.created_object_id`");
    expect(standard).toContain("ask for explicit approval to register it, then call `confirm_journal` for that one journal");
    const guided = render("prepare-accounting-review-action", "guided");
    expect(guided).toContain("creates the journal as an unconfirmed draft");
    expect(guided).toContain("No tool on this profile registers a journal");
    expect(guided).not.toContain("confirm_journal");
  });

  it.each(["standard", "guided"] as const)("accounting inbox requires the owning tool's preview for a plan handle on %s", profile => {
    const body = render("accounting-inbox", profile);
    expect(body).not.toContain("do not repeat them unless the user asks");
    expect(body).toContain("run its owning tool's own preview (the call that returns the `plan_handle`) unless that handle was already supplied");
    expect(body).toContain("follow `workflow.recommended_next_action` on standard/full and `workflow.next_action` on guided");
    expect(body).toContain("`delete_proposed_mirrors: true`, explicit owner approval of the planned deletion");
  });
});

describe("control prompt review 2026-11-07", () => {
  const profiles = ["guided", "guided-sales", "standard", "full"] as const;

  it.each(profiles)("month-end blocks a failed balance-sheet check and a one-cent imbalance on %s", profile => {
    const body = render("month-end-close", profile);
    expect(body).toContain("0.01 EUR or more is a blocker");
    expect(body).toContain("`check.balanced` is false");
    expect(body).toContain("off by 0.01 EUR or more, OR exact duplicates were found");
    expect(body).not.toContain("off by more than 0.01 EUR");
  });

  it.each(profiles)("accounting inbox routes owner-confirmed third-party Wise payments through a fresh import preview on %s", profile => {
    const body = render("accounting-inbox", profile);
    expect(body).toContain("If the owner confirms a held row is a payment to or from a third party");
    expect(body).toContain("no candidate own-account evidence on any bank");
    expect(body).toContain("**Import Wise** workflow with that exact Wise ID in `not_own_transfer_ids`");
    expect(body).toContain("Keep all earlier owner decisions");
    expect(body).toContain("fresh preview, plan handle and digest");
    expect(body).toContain("owner approval before execution");
    expect(body).toContain("conflicting or uncertain own-account evidence stays held");
  });

  it.each(profiles)("CAMT acknowledgement distinguishes drift from storage, context and handle refusals on %s", profile => {
    const body = render("prepare-accounting-review-action", profile);
    expect(body).toContain("`plan_drift` means the journal or review item changed");
    expect(body).toContain("For other refusals, follow the returned `error_code` and explanation");
    expect(body).toContain("`camt_ack_store_unavailable`");
    expect(body).toContain("single-file rules mode cannot store acknowledgements");
    expect(body).toContain("`camt_ack_needs_inbox_scan`");
    expect(body).toContain("invalid, expired or consumed plan handle");
    expect(body).toContain("fresh preparation and approval");
    expect(body).not.toContain("a `plan_drift` or refusal means the journal changed");
  });
});

describe("setup prompts handle secrets (core prompt review 2026-10-30)", () => {
  it.each(["setup-credentials", "setup-e-arveldaja"])("%s forbids reading, pasting or committing secrets", (name) => {
    for (const setupMode of [true, false]) {
      const body = render(name, "standard", NORMAL_EXPOSURE, setupMode);
      expect(body).toContain("Never read, print, or quote the contents of `apikey*.txt` or `.env` files");
      expect(body).toContain("never ask the user to paste the API password");
      expect(body).toContain("Never `git add` or commit");
    }
  });

  it("reviews the full import projection and suggests removing the apikey file only after the stored credential is proven", () => {
    const body = render("setup-credentials", "standard", NORMAL_EXPOSURE, true);
    expect(body).toContain("`masked_api_key_id`, `env_file`, `storage_scope`, `target`, any `profile`, and any `legacy_exposure_keys_removed`");
    expect(body).toContain("Include `profile` in the preview only when the user explicitly asks");
    expect(body).toContain("verify each actual path separately");
    expect(body).toContain("Explain any `profile_warning` before approval");
    expect(body).not.toContain("EARVELDAJA_DISABLE_*");
    expect(body).toContain("the complete `suggested_execute_args` from that preview, unchanged");
    expect(body).toContain("This workflow can inspect, append, replace, or remove stored `.env` credentials.");
    // An explicit key file wins over the stored .env and fails startup once it is gone,
    // and raw apikey*.txt scanning hides whether the stored credential works.
    expect(body).not.toContain("After the import is verified, suggest moving the `apikey*.txt` out of the working directory or deleting it");
    const steps = [
      "Keep the source `apikey*.txt` in place until the restarted server is proven to use the stored credential:",
      "1. If `EARVELDAJA_API_KEY_FILE` is set in the MCP launch configuration or environment, remove it there first",
      "2. Before restarting, record the stored credential the import reported (`env_file`, `storage_scope`, `target`) and, while it is still advertised, the stored inventory from `list_stored_credentials`",
      "Then restart the MCP server with the source file still in place.",
      "3. After the restart, refresh the tool list. Use `list_stored_credentials` only if it is advertised; otherwise check the recorded `env_file` / `storage_scope` / `target`. Either way, make one authenticated read that returns the intended company's data.",
      "A successful restart or a non-empty `list_connections` is not proof",
      "4. Only then suggest moving the `apikey*.txt` out of the working directory or deleting it.",
      "If the stored credential's use cannot be established, keep the file",
    ];
    const positions = steps.map(step => body.indexOf(step));
    for (const [index, step] of steps.entries()) expect(positions[index], step).toBeGreaterThanOrEqual(0);
    expect(positions).toEqual([...positions].sort((left, right) => left - right));
  });
});

describe("reconcile-bank duplicate and document-reference handling (fix review 2026-10-30)", () => {
  const standard = render("reconcile-bank", "standard");
  const guided = render("reconcile-bank", "guided");

  it("resends the dry run's min_confidence, block_on_duplicate and transaction_ids on standard execute", () => {
    expect(standard).toContain("the dry run's `min_confidence`, `block_on_duplicate` and `transaction_ids` unchanged");
    expect(standard).toContain("pass `transaction_ids: [<id>, …]` (1–100 IDs)");
    expect(standard).toContain("`min_confidence: 90` and `block_on_duplicate: true`");
  });

  it("keeps distinct_source_reference suspects visible and names the profile's scan-unavailable signal", () => {
    for (const text of [standard, guided]) {
      expect(text).toContain("still a suspect: show it, never drop or auto-clear it");
    }
    expect(standard).toContain("`duplicate_scan_note`");
    expect(guided).toContain("`duplicate_scan_unavailable` warning");
    expect(guided).not.toContain("`duplicate_scan_note`");
  });

  it("never sends document-reference candidates to classification", () => {
    for (const text of [standard, guided]) {
      expect(text).toContain("They are NOT unmatched rows and are never auto-confirmed");
      expect(text).toContain("Never send these rows to Step 5 or Classify Unmatched");
    }
    expect(standard).toContain("`result.document_reference_candidates`");
    expect(guided).toContain("`document_reference_candidate` warnings");
  });
});

describe("astra prompt review 2026-11-04", () => {
  it("never deletes a stored entry just because the owner says an automatic match is a different movement", () => {
    for (const name of ["import-camt", "import-wise"]) {
      for (const profile of ["standard", "guided"] as const) {
        const body = render(name, profile);
        expect(body, `${name}/${profile}`).toContain("that alone does not make the stored transaction");
        expect(body, `${name}/${profile}`).toContain("never delete or change it on that basis");
        expect(body, `${name}/${profile}`).toContain("only once it is shown to be erroneous or a duplicate");
        expect(body, `${name}/${profile}`).not.toContain("the undo is to correct or delete");
      }
    }
    expect(render("import-camt", "guided")).not.toContain("create_transaction");
  });

  it("books a foreign-currency GL confirm at the EUR base amount and keeps a guided single-ID lookup from inferring no match", () => {
    expect(render("reconcile-bank", "standard"))
      .toContain("The distribution `amount` is the transaction amount only for a EUR transaction (`cl_currencies_id` EUR).");
    const guided = render("reconcile-bank", "guided");
    expect(guided).toContain("Report \"no match\" only when `summary.counts.matched` is 0; never infer it from a missing sample.");
    expect(guided).not.toContain("If no match exists for that transaction, report that and stop.");
  });

  it("checks the registration of already-attached receipts on guided and reads their invoice id from the right place", () => {
    expect(render("receipt-batch", "guided")).toContain("neither proves the invoice is registered");
    const standard = render("receipt-batch", "standard");
    expect(standard).toContain("`result.results[].already_attached_to.invoice_id`");
    expect(standard).toContain("`result.already_booked.ids`");
    expect(standard).toContain("pools exact attachment hits and likely duplicates");
    expect(standard).toContain("unresolved hold in review");
    expect(render("receipt-batch", "guided")).toContain("If file identity is unverified");
  });

  it("holds historical and mixed-period VAT plans until the closing period is reconciled", () => {
    const body = render("month-end-close", "full");
    expect(body).toContain("including any earlier limited period");
    expect(body).toContain("`included_invoices[].service_date`");
    expect(body).toContain("leave the plan unexecuted (including adoption)");
  });

  it("new-supplier re-checks final identifiers and stops on review holds and deactivated clients", () => {
    const body = render("new-supplier", "standard");
    expect(body).toContain("First re-check duplicates with the final identifiers");
    // resolve_supplier matches registry code, VAT number and name only — never the IBAN.
    expect(body).toContain("The IBAN is not a match key");
    expect(body).not.toMatch(/IBAN added in step 4 can match/);
    expect(body).toContain("`requires_manual_review: true`: nothing was created and this is NOT an ordinary not-found result");
    expect(body).toContain("`registry_data.status: \"K\"`");
    expect(body).toContain("call `reactivate_client` with its ID");
    expect(body.indexOf("First re-check duplicates")).toBeLessThan(body.indexOf("present one approval card"));
  });

  it("a CAMT journal review for another payment is never acknowledged, and guided keeps it open", () => {
    const guided = render("resolve-accounting-review", "guided");
    expect(guided).toContain("never use `prepare_action` for it");
    expect(guided).toContain("keep the item unresolved");
    expect(guided).not.toContain("create_transaction");
    expect(render("resolve-accounting-review", "standard")).toContain("`create_transaction`");
  });

  it("month-end describes missing-document counts as attachment-only", () => {
    expect(render("month-end-close", "guided")).toContain("The counts are attachment-only");
  });
});

describe("money prompt review 2026-11-07", () => {
  it.each(["standard", "full", "guided", "guided-sales"] as const)("requires movement identity before CAMT direction repair on %s", profile => {
    const body = render("import-camt", profile);
    expect(body).toContain("same date and amount with opposite bank postings do not prove movement identity");
    expect(body).toContain("prove that the named transaction is the SAME statement movement before proposing invalidation or deletion");
    expect(body).toContain("Preserve a transaction that books a different real movement");
    expect(body).not.toContain("the ledger is wrong until that row is fixed");
    expect(body).not.toContain("rows need the existing booking fixed");
  });

  it.each(["standard", "full"] as const)("uses invoice and supplier VAT prefixes for reverse-charge region on %s", profile => {
    const body = render("book-invoice", profile);
    expect(body).toContain("An EU member-state VAT prefix (including XI) on EITHER the current invoice OR the supplier record selects EU row 6");
    expect(body).toContain("`EU…` OSS numbers are non-EU prefixes, not EU member-state VAT numbers");
    expect(body).toContain("otherwise use a non-EU VAT prefix, then the client's ISO3 country only when neither has a VAT number");
  });

  it.each(["standard", "full"] as const)("resolves full versus limited VAT status before allowing deduction on %s", profile => {
    const body = render("book-invoice", profile);
    expect(body).toContain("Call `limited_vat` with `mode: \"status\"`");
    expect(body).toContain("Only resolved `full` status permits ordinary input-VAT deduction");
    expect(body).toContain("Never infer `full` from a VAT number");
    expect(body).toContain("For `none` or `limited`, use non-deductible treatment");
  });

  it("keeps the tax-disabled VAT fallback explicit without naming an unavailable status tool", () => {
    const body = render("book-invoice", "custom", { ...NORMAL_EXPOSURE, enableTaxTools: false });
    expect(body).not.toContain("limited_vat");
    expect(body).toContain("`get_vat_info` alone cannot distinguish full from limited registration");
    expect(body).toContain("If status remains unknown, stop before choosing VAT treatment or asking for booking approval");
  });

  it.each(["standard", "full", "guided", "guided-sales"] as const)("gets CAMT acknowledgements from a retained inbox scan on %s", profile => {
    const body = render("import-camt", profile);
    expect(body).toContain("first scan the statement with `accounting_inbox` in the current server process");
    expect(body).toContain("complete review item / `resolver_input` containing `acknowledgement`");
    expect(body).toContain('`mode: "dry_run"`, `workspace_path`: the statement folder, and `bank_account_dimension_id`: the reviewed bank dimension');
    expect(body).toContain("`autopilot.needs_accountant_review[*].resolver_input`");
    expect(body).toContain('`review_type: "camt_journal_review"` and `item.acknowledgement`');
    expect(body).toContain("The default scan and guided workflow `next` do not return that payload");
    expect(body).not.toContain("next action to retrieve the review");
    expect(body).toContain("A compact warning or plan exclusion is not that complete item");
    expect(body).toContain("Acknowledgements require bundle storage");
    expect(body).toContain("After a server restart, scan again");
  });

  it.each(["standard", "full", "guided", "guided-sales"] as const)("keeps acknowledged Wise third-party payments as drafts on %s", profile => {
    const body = render("import-wise", profile);
    expect(body).toContain("Third-party payments (`not_own_transfer_ids`) remain PROJECT and need later reconciliation");
    expect(body).toContain("only eligible own-account transfers are confirmed against their reviewed counterpart account");
    expect(body).not.toContain("the released row is created and confirmed as a new transaction");
  });

  it.each(["guided", "guided-sales"] as const)("uses compact inter-account execution follow-up fields on %s", profile => {
    const body = render("reconcile-bank", profile);
    expect(body).not.toContain("command_partitions");
    expect(body).not.toContain("stop_reason");
    expect(body).not.toContain("incoming_action");
    expect(body).toContain("After inter-account execute, inspect `summary.status`, `summary.blockers` and `summary.warnings`");
    expect(body).toContain("Follow `summary.details` with `get_operation_result_page`");
  });

  it("refreshes the Lightyear trade preview after prerequisite bookings before execution", () => {
    const body = render("lightyear-booking", "standard");
    expect(body).toContain("After confirming a start line or booking prerequisite distributions, run a fresh `book_lightyear_trades` dry run");
    expect(body).toContain("Never execute the earlier trade handle after those prerequisites change");
    expect(body).toContain("Review the fresh trade plan completely and obtain approval for newly bookable or changed effects");
  });
});

describe("astra prompt review 2026-12-06", () => {
  it("identifies a dividend draft by its postings and never registers or rebooks it as an ordinary draft", () => {
    const standard = render("month-end-close", "standard");
    expect(standard).toContain("when the checklist marks it `dividend_shaped`, or when its postings debit retained earnings (2960/2970)");
    // Shape is a reason to ask, never a classification: a correction is kept and confirmed on its own (Astra verify C1).
    expect(standard).toContain("The shape alone does not make it a dividend: show its postings and ask the owner what it records");
    expect(standard).toContain("is kept as it is and confirmed on its own after the owner approves it");
    expect(standard).toContain("never route a correction through `prepare_dividend_package`");
    expect(standard).toContain("A hand-made draft the owner confirms is a new dividend");
    expect(standard).toContain("whatever its number");
    expect(standard).toContain("so exactly one dividend booking exists. Never create a second booking while the draft exists");
    expect(render("month-end-close", "guided")).not.toContain("prepare_dividend_package");
  });

  it("continues an approved fallback year-end close to readback and one-by-one confirmation, with FY-relative hint timing", () => {
    const standard = render("month-end-close", "standard");
    expect(standard).toContain("read each back with `get_journal`, compare its postings with the approved preview, and offer `confirm_journal` for each one separately");
    expect(standard).toContain("Whenever the checklist returns `year_end_hint`, mention it");
    expect(standard).not.toContain("For November and December the checklist returns");
    expect(standard).not.toContain("muidu vali suurem osa");
    expect(standard).toContain("When its `dividend_tax_journal_ids` is empty, no 89xx expense was found");
  });

  it("resolves an unvalued foreign sale invoice before asking about incidental turnover", () => {
    const body = render("vat-registration-threshold", "standard");
    expect(body).toContain("read `input_warnings` first");
    expect(body).toContain("Keep the conclusion qualified until every such question is answered");
  });

  it("never rebooks an already-booked Lightyear row before a later start", () => {
    const body = render("lightyear-booking", "standard");
    expect(body).toContain("if there is one, keep (or correct) that journal and never create another");
    expect(body).toContain("Only a movement verified as missing from the books is booked by hand");
  });

  it.each(["standard", "guided"] as const)("keeps an unbooked Wise fee open instead of calling the transfer done on %s", profile => {
    const body = render("import-wise", profile);
    expect(body).toContain("the row is complete only when a journal also books its fee");
    expect(body).toContain("Never acknowledge the hold for it: that would book the transfer again");
    expect(body).not.toContain("If one of them books the transfer, nothing is needed");
  });

  it("allows the non-bindable-account journal recipe and reports guided needs_review", () => {
    expect(render("reconcile-bank", "standard")).toContain("when `confirm_transaction` refuses with `account_not_bank_bindable`");
    expect(render("reconcile-bank", "guided")).toContain("`needs_review` means the executed confirmations stand");
  });

  it("distinguishes confirmed deletion from uncertain upload in both profiles", () => {
    const body = render("book-invoice", "standard");
    expect(body).toContain("checks for a PROJECT draft before attempting deletion");
    expect(body).toContain('Only `cleanup: "deleted"` confirms deletion');
    expect(body).not.toContain("attempts to invalidate the draft invoice");
    const guided = render("book-invoice", "guided");
    expect(guided).toContain('If `cleanup: "deleted"`, report the deleted ID');
    expect(guided).toContain("An uncertain upload leaves cleanup `not_attempted`");
    expect(guided).toContain("attachments with `inspect_accounting_record`");
    expect(guided).not.toContain("`delete_purchase_invoice`");
  });
});

describe("Astra review 2026-12-11 safety sentences", () => {
  it("page coverage is never acknowledged or answered away", () => {
    expect(render("book-invoice", "standard")).toContain("`page_coverage_incomplete` cannot be acknowledged");
    expect(render("resolve-accounting-review", "guided")).toContain("answered VAT or business-use questions do not clear it");
    expect(render("prepare-accounting-review-action", "guided")).toContain("answers never clear it");
  });

  it("an older dividend-package draft is not confirmed on its creation-time check", () => {
    const monthEnd = render("month-end-close", "standard");
    expect(monthEnd).toContain("registered or still a draft");
    expect(monthEnd).toContain("month-end never confirms a package draft");
    expect(monthEnd).not.toContain("with nothing registered since");
  });

  it("guided receipt approval shows the booking and guided classification accounts for every transaction", () => {
    expect(render("receipt-batch", "guided")).toContain("the booking from `prepared_booking`");
    expect(render("receipt-batch", "guided")).toContain("its `invoice_date`, `journal_date`, `due_date` and `term_days`");
    expect(render("classify-unmatched", "guided")).toContain("report each `transaction_not_booked` warning");
  });
});

describe("Astra high review 2026-12-17 workflow text (package I)", () => {
  it.each(["standard", "guided"] as const)("checks salary first, including a €0.01 remainder, before any reconcile option on %s", profile => {
    const body = render("reconcile-bank", profile);
    const salary = body.indexOf("**Salary first.**");
    expect(salary).toBeGreaterThan(-1);
    expect(body).toContain("even a 0.01 EUR remainder");
    expect(body).toContain("Personal → Väljamaksete arvestus");
    expect(body).toContain("Never confirm it to the payroll liability, book it as a fee, invoice payment or journal, or delete it.");
    expect(body).toContain("An amount basis alone is a coincidence: ask the owner first. Never try a write to provoke a refusal.");
    const next = profile === "standard" ? body.indexOf("- Small amounts (<1 EUR), not salary:") : body.indexOf("Route the other unmatched rows");
    expect(next).toBeGreaterThan(salary);
    // Astra r2: before every approval and repair step too, including the earlier Auto mode.
    for (const step of ["### Auto mode", "Show what would be confirmed. Ask user for approval.", "## Step 4: Inter-account transfers"]) {
      expect(body.indexOf(step), step).toBeGreaterThan(salary);
    }
    expect(body).toContain("A `salary_payment` skip: keep the row as a draft");
    expect(body).not.toContain("- Small amounts (<1 EUR): likely bank fees");
  });

  it("409 2625 / 5230: replaces a row by a journal only on an actual non-payroll journal_recipe", () => {
    const body = render("reconcile-bank", "standard");
    expect(body).toContain("when `confirm_transaction` refuses with `account_not_bank_bindable`");
    expect(body).toContain("and returns a `journal_recipe` (never for the payroll liability), follow that recipe");
    expect(body).toContain("only then delete the bank row after the owner separately approves");
    expect(body).not.toContain("follow its journal recipe: book the journal");
    expect(body.indexOf("**Salary first.**")).toBeLessThan(body.indexOf("One exception: when `confirm_transaction` refuses"));
  });

  it("inline next action: a clipped bank reference is confirmed individually, never automatically", () => {
    const body = render("reconcile-bank", "standard");
    expect(body).toContain("A `reference_clipped` skip: the bank reference was cut to 20 characters");
    expect(body).toContain("so it never confirms an invoice automatically");
  });

  it.each(["standard", "guided"] as const)("salary history: a payroll-history group is review only before every other option on %s", profile => {
    const body = render("classify-unmatched", profile);
    const payroll = body.indexOf("- A group with `payroll_guidance`");
    expect(payroll).toBeGreaterThan(-1);
    expect(body).toContain("`basis: \"payroll_liability_history\"` or an amount basis is not: ask the owner what the payment is");
    expect(body).toContain("Never confirm such a row to the payroll liability from history, never book a journal for it and never delete it.");
    const recipe = body.indexOf("- When the history account cannot be used on a bank row in e-arveldaja (any account other than the payroll liability");
    expect(recipe).toBeGreaterThan(payroll);
  });

  it("salary history: an already-booked row and a history confirm are checked for salary first", () => {
    const body = render("classify-unmatched", "standard");
    expect(body).toContain("Only a row that is not a salary payment can then be deleted (`delete_transaction`, after approval)");
    expect(body).not.toContain("Verify that journal, then the PROJECT row can be deleted");
    expect(body).toContain("Only for such a review-only group without `payroll_guidance`: after the user confirms the substance");
    expect(render("classify-unmatched", "guided")).toContain("a hint to the payroll liability follows the payroll bullet above instead");
  });

  it.each(["standard", "guided"] as const)("CAMT keeps an older salary draft for linking before offering confirmation on %s", profile => {
    const body = render("import-camt", profile);
    const salary = body.indexOf("if the older match is PROJECT (unconfirmed), first check whether it pays salary");
    expect(salary).toBeGreaterThan(-1);
    expect(body.indexOf("Otherwise present its current state")).toBeGreaterThan(salary);
    expect(body).toContain("A create the API rejected (HTTP 4xx, not a timeout) wrote nothing and holds nothing.");
    expect(body).toContain("The suggested execute arguments never carry an inline statement (`camt_inline_source`)");
    expect(body).toContain(profile === "standard"
      ? "a call without it fails and, on `process_camt053`, also uses up the plan (then run a fresh dry run);"
      : "a call without it fails (on `process_bank_input` the plan stays usable once the statement is passed);");
    expect(body).not.toContain("a call without it fails with `source_invalid` and uses up the plan");
  });

  it("CAMT reports failed, unknown-outcome and untouched commands apart", () => {
    expect(render("import-camt", "standard")).toContain("`failed_count` (not created: stopped by a check or rejected by the API, nothing written), `indeterminate_count`");
    expect(render("import-camt", "guided")).toContain("`failed` (not created: stopped by a check or rejected by the API, nothing written), `indeterminate`");
    expect(render("import-camt", "standard")).toContain("It also covers a same-day twin");
  });

  it.each(["standard", "guided"] as const)("month-end reads payroll guidance before routing a bank row on %s", profile => {
    const body = render("month-end-close", profile);
    const payroll = body.indexOf("- Transactions: first read each row's `payroll_guidance`.");
    expect(payroll).toBeGreaterThan(-1);
    expect(body.indexOf("Reconcile Bank", payroll)).toBeGreaterThan(payroll);
    expect(body).toContain("only a row the owner says is not salary goes on");
  });

  it.each(["standard", "guided"] as const)("real draft salary / advance and repeated interest on %s", profile => {
    const entry = PROMPT_REGISTRY.find(item => item.name === "import-wise")!;
    const body = buildWorkflowPromptSourceText(entry.slug, { source: "wise_drafts" }, entry.variants, {
      toolProfile: profile, toolExposure: NORMAL_EXPOSURE, setupMode: false,
    }).split("Canonical workflow source:")[1]!;
    expect(body).toContain("(a bare `[wise_reviewed]` counts as none)");
    expect(body).toContain("An already drafted transfer is skipped (`already_imported`), not asked again.");
    expect(body).toContain("never confirm it to the payroll liability, journal or delete it");
    expect(body).toContain("is cut to 20 in the reference field (`reference_clipped`): no automatic invoice match");
    expect(body).toContain("`stored_ref_number`, `stored_description`, `reference_clipped`");
    expect(body).toContain("and may already be booked: check first and book only a verified missing amount, once, after approval");
    expect(body).not.toContain("`held_notes` says how to book them");
  });

  it("pdf guard: effective option, signed totals, field-specific exits and cleared overrides", () => {
    const body = render("book-invoice", "standard");
    expect(body).toContain("option 1 is written as 2 and 7 as 8");
    expect(body).toContain("Net / VAT / gross amounts with their signs");
    expect(body).toContain("a date printed only as the payment date (\"Date paid\") is not the invoice date");
    expect(body).toContain("`reverse_charge_row_mismatch` (a fully VAT-registered company)");
    expect(body).toContain("a number read only from the buyer section never sets the region");
    expect(body).toContain("naming `gross_price` alone leaves `vat_price` refused");
    expect(body).toContain("Clear both `reverse_charge_row_acknowledged` and `acknowledged_document_mismatches` whenever the document, supplier, items or amounts change");
    expect(body).toContain("These overrides are per call and prove nothing about an earlier refusal.");
    expect(body.indexOf("`document_field_mismatch`:")).toBeLessThan(body.indexOf("## Step 12: Confirm and report"));
    expect(render("book-invoice", "guided")).not.toContain("acknowledged_document_mismatches");
  });
});

describe("astra r2: import repair instructions exclude salary rows", () => {
  it.each(["import-wise", "import-camt"] as const)("%s puts the salary exception before the delete/invalidate repair on every profile", slug => {
    for (const profile of ["standard", "guided"] as const) {
      const body = render(slug, profile);
      const exception = body.indexOf("Never invalidate or delete a salary row");
      expect(exception, `${slug} ${profile}`).toBeGreaterThan(-1);
      expect(body.indexOf("delete a draft (PROJECT) row"), `${slug} ${profile}`).toBeGreaterThan(exception);
    }
    expect(render(slug, "standard")).toContain("followed by `delete_transaction` for a CONFIRMED one (never for a salary row).");
  });

  it("the CAMT fallback delete excludes salary rows", () => {
    expect(render("import-camt", "standard")).toContain("only when the cleanup tool is not available on this surface, and never for a salary row");
  });
});
