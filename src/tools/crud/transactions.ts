import { stopBeforeNextItem } from "../../invocation-stop.js";
import { CONFIRM_TRANSACTION_LANE_B_GAP_DAYS } from "../../ledger-evidence/windows.js";
import type { RuntimeSafetyContext } from "../../runtime-safety-context.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { registerTool } from "../../mcp-compat.js";
import { toMcpJson, wrapUntrustedOcr } from "../../mcp-json.js";
import { desandboxAllStrings, renderExternalEntity } from "../../external-text-renderer.js";
import { readOnly, create, mutate, destructive } from "../../annotations.js";
import { logAudit } from "../../audit-log.js";
import { toolError } from "../../tool-error.js";
import { toolResponse } from "../../tool-response.js";
import { equityReviewParam, lifecycleHandler } from "./lifecycle-handler.js";
import { isNotFoundHttpError, isRateLimitCooldownError } from "../../http-client.js";
import { isMutationIndeterminate, requireCreatedId } from "../../mutation-outcome.js";
import {
  uncertainClientRollback,
  CamtReviewRequired,
  clientWriteBaseline,
  matchesClientWrite,
  LinkedInvoiceClientMismatchError,
  LinkedInvoiceClientsAmbiguousError,
  TransactionClientChangedError,
} from "../../api/transactions.api.js";
import { BookingGuard } from "../../booking-guard.js";
import {
  exchangeDifferingTransferJournals, feeDifferingTransferJournals, journalNamesAnotherRowOf, journalRegistersForeignRow, journalRegistersRowOn, journalsBookingTransfer,
  journalsClaimingTransferReference, nearbyTransferJournals,
} from "../../banking/reconciliation/inter-account-matcher.js";
import { comparableTransactionAmount } from "../../banking/reconciliation/match-score.js";
import { roundMoney } from "../../money.js";
import { snapshotBankTransaction, TransactionMaterialDriftError } from "../../banking/transaction-material-snapshot.js";
import { isStrictDate } from "../../strict-date.js";
import { bankConfirmationPartial } from "../../banking/confirmation-outcome.js";
import { bankTransactionDirection, signedBankTransactionDirection, type BankTransactionDirection } from "../../bank-transaction-direction.js";
import {
  findRegistrationJournal,
  verifyInvoiceReceiptLedger,
  type ReceiptLedgerCheckResult,
} from "../../banking/receipt-ledger-check.js";
import { applyListView, viewParam } from "../../list-views.js";
import { validateTransactionDistributionDimensions } from "../../account-validation.js";
import {
  clippedReferenceText,
  createBankTransaction,
  refNumberCarriesImporterMarker,
  TRANSACTION_DESCRIPTION_MAX_LENGTH,
  weaveFullRefIntoDescription,
} from "../../bank-transaction-create.js";
import { canonicalRefNumber } from "../../ref-number.js";
import { withWiseSourceDirection } from "../../wise/preflight.js";
import { CAMT_DESCRIPTION_METADATA_PREFIX } from "../../camt/duplicate-identity.js";
import { normalizeCamtDescriptionLineBreaks } from "../../camt/marker-identity.js";
import {
  camtMarkerLine,
  leadingWiseTag,
  mentionsOwnerAnswerToken,
  reviewedWiseHead,
  stripImporterMarkerParts,
  wiseDirectionMarker,
} from "../../ledger-markers/description-codec.js";
import { salaryPaymentEvidence } from "../../banking/salary-payment.js";
import { payrollLinkFields } from "../../banking/payroll-link-status.js";
import {
  annotateDistinctSourceReferences,
  differentSourceReference,
  duplicateScanRange,
  findDuplicateBankPostings,
  journalSourceReferenceIdentity,
  resolveBankDimensionsSafe,
  formatDuplicatePostingWarnings,
  transactionSourceReferenceIdentity,
  DUPLICATE_SCAN_WINDOW_DAYS,
  type DuplicatePostingCandidate,
  type DuplicatePostingScanResult,
  type DuplicatePostingSuspect,
  renderDuplicatePostingSuspects,
} from "../../bank-posting-duplicate-guard.js";
import type { ApiResponse, Journal, BankAccount, Transaction } from "../../types/api.js";
import { rateLimitBatchStop, type ApiContext, type RateLimitBatchStop } from "./shared.js";
import { ProtectedEquityDistributionError, evaluateJournalRemoval, withEquityLock } from "../../equity-journal-policy.js";
import { SalaryPaymentRefusedError, salaryBankConfirmCheck, salaryDeleteCheck } from "../../banking/salary-payment-guard.js";
import {
  coerceId,
  idParam,
  isoDateString,
  jsonObjectArrayInput,
  jsonObjectInput,
  pageParam,
  serverPageCounts,
  parseJsonObject,
  parseTransactionDistributions,
  validateTransactionUpdateData,
} from "./shared.js";

// Machine markers the importers write into a transaction description. They are
// the row's dedup identity (WISE:{id} prefix, camt sig/bank ref) and the signed
// statement direction the read-side classifiers use — the same shapes
// `signedBankTransactionDirection` / `stripWisePrefix` match. They are read
// through the description codec views (case-insensitive, no `&#10;` decoding
// of their own: the callers decode first where they did before).
const CAMT_LINE_CI = { caseInsensitive: true, decodeLineBreaks: false } as const;
const CAMT_IDENTITY_FIELDS = ["description", "ref_number", "bank_account_no", "bank_account_name"] as const;

const REF_NUMBER_MARKER_REFUSAL = {
  error: "The reference number contains a line break or importer marker text, which no bank reference has",
  category: "invalid_ref_number",
  next_action: "Pass the bank reference only (no line breaks, [e-arveldaja-mcp:camt …] or [source_direction=…]); set the direction with type.",
} as const;

/**
 * Whether caller text still names the CAMT importer marker after markers were
 * stripped, with entity-encoded line breaks decoded as the readers do. Such
 * text is refused: only the importers write that marker.
 */
function containsCamtMarkerPrefix(text: string): boolean {
  return normalizeCamtDescriptionLineBreaks(text).toLowerCase().includes(CAMT_DESCRIPTION_METADATA_PREFIX);
}

/**
 * Remove importer markers from caller text until none remains: trailing
 * `[source_direction=…]` / CAMT metadata markers one at a time (a description
 * can carry several), and with `wisePrefix` every leading `WISE:{id}` prefix.
 * A single pass would leave the inner copy of a doubled marker in place, where
 * it would claim a statement-proven direction. `markerDirections` lists the
 * direction each removed trailing marker carried, as read in place; one marker
 * is removed per pass, so a marker hidden behind another is read on its own.
 * Markers are matched on the text with entity-encoded line breaks (`&#10;` /
 * `&#xA;`, which the API stores verbatim and every marker reader decodes)
 * decoded, so such a marker is removed like one after a real `\n`; the text is
 * then returned with those breaks decoded.
 */
export function stripImporterMarkers(
  text: string,
  options: { wisePrefix?: boolean } = {},
): { text: string; markerDirections: BankTransactionDirection[] } {
  return stripImporterMarkerParts(text, options);
}

const OWNER_ANSWER_REFUSAL = {
  category: "owner_answer_marker_conflict",
  error: "The new description contains an owner-review token (the reviewed marker, the salary/advance answer tag or a reviewed fx token) that only the reviewed Wise import writes",
  next_action: "Leave these tokens out of the description: the stored row's own reviewed marker, fx amount and salary/advance answer are kept " +
    "automatically. A different answer about the payment's purpose is recorded in the e-arveldaja UI, not by editing the text.",
} as const;

export type TransactionMetadataUpdateResult =
  | { ok: true; payload: Record<string, string | null>; notes: string[] }
  | { ok: false; error: string; category: string; next_action: string };

/**
 * Build the update_transaction PATCH body from the caller's metadata fields and
 * the FRESHLY-read stored row:
 * - a new `description` keeps the stored importer markers (WISE:{id} prefix,
 *   `[source_direction=…]`, `[e-arveldaja-mcp:camt …]`) in the importers' order;
 *   markers inside the caller text are machine-owned and dropped;
 * - `ref_number` is canonicalized like createBankTransaction (over-cap value
 *   woven into the description before the trailing marker);
 * - the owner-written head of a reviewed Wise row (`[wise_reviewed]`, fx, the salary/advance answer) is kept and
 *   caller text may not carry those tokens (astra r2);
 * - a clipped reference's weave is kept on a narrative edit while the prefix stays (astra r2, B3);
 * - an edit may not remove the row's only explicit salary evidence (astra r2);
 * - the result must fit the 150-char description cap (refused, never truncated);
 * - on a CAMT-marked row, a change to any field the signed marker covers is
 *   refused (camt_identity_would_break); bank_ref_number is never sent.
 */
export function buildTransactionMetadataUpdate(
  stored: Pick<Transaction,
    "bank_ref_number" | "date" | "type" | "amount" | "cl_currencies_id" |
    "ref_number" | "bank_account_no" | "bank_account_name" | "description">,
  data: Record<string, string | null>,
): TransactionMetadataUpdateResult {
  const payload: Record<string, string | null> = { ...data };
  const notes: string[] = [];
  const storedDescription = stored.description ?? "";

  // An over-cap reference is woven into the description: it must not carry
  // text that could read as an importer marker there.
  if ("ref_number" in payload && refNumberCarriesImporterMarker(payload.ref_number)) {
    return { ok: false, ...REF_NUMBER_MARKER_REFUSAL };
  }

  // A description sent back unchanged is kept byte-identical: it adds no
  // marker, and rewriting it (e.g. decoding a stored `&#10;`) would change the
  // CAMT-signed text.
  if ("description" in payload && payload.description !== storedDescription) {
    const decodedStored = normalizeCamtDescriptionLineBreaks(storedDescription);
    const wisePrefix = leadingWiseTag(storedDescription);
    const wiseDirection = wiseDirectionMarker(decodedStored)?.toUpperCase() as "IN" | "OUT" | undefined;
    const camtMarker = camtMarkerLine(decodedStored, CAMT_LINE_CI)?.marker;
    const requested = payload.description;
    // The CAMT marker is machine-owned: caller text that still names it once
    // trailing markers are removed (a non-trailing or nested copy, also after
    // an entity-encoded line break) is refused.
    if (requested != null &&
      containsCamtMarkerPrefix(stripImporterMarkers(requested, { wisePrefix: true }).text)) {
      return {
        ok: false,
        category: "direction_marker_conflict",
        error: "The new description contains an importer marker that cannot be removed",
        next_action: "Leave importer markers (WISE:{id}, [source_direction=…], [e-arveldaja-mcp:camt …]) out of the description; the stored row's own markers are kept automatically.",
      };
    }
    // Astra r2: the reviewed Wise head is owner-written; caller text can neither drop nor invent it.
    const storedHead = wisePrefix ? reviewedWiseHead(storedDescription)?.head : undefined;
    const decodedRequested = requested == null ? undefined : normalizeCamtDescriptionLineBreaks(requested);
    const hasCallerMarker = decodedRequested !== undefined && (
      leadingWiseTag(decodedRequested) !== undefined || wiseDirectionMarker(decodedRequested) !== undefined ||
      camtMarkerLine(decodedRequested, CAMT_LINE_CI) !== undefined
    );
    if (wisePrefix || wiseDirection || camtMarker || hasCallerMarker) {
      let text = stripImporterMarkers(requested ?? "", { wisePrefix: true }).text;
      if (wisePrefix) {
        // The caller may send the stored head back unchanged; anything else naming an owner token is refused.
        if (storedHead !== undefined && (text === storedHead || text.startsWith(`${storedHead} `))) text = text.slice(storedHead.length).trimStart();
        if (mentionsOwnerAnswerToken(text) || (storedHead !== undefined && /^fx=/i.test(text))) return { ok: false, ...OWNER_ANSWER_REFUSAL };
        if (storedHead !== undefined) text = text ? `${storedHead} ${text}` : storedHead;
      }
      if (wisePrefix) text = text ? `${wisePrefix} ${text}` : wisePrefix;
      if (wiseDirection) text = withWiseSourceDirection(text, wiseDirection).trimStart();
      if (camtMarker) text = text ? `${text}\n${camtMarker}` : camtMarker;
      payload.description = text === "" && requested === null ? null : text;
      if (wisePrefix || wiseDirection || camtMarker) {
        notes.push("Stored importer identity/direction markers were preserved in the new description.");
      }
    }
  }

  if ("ref_number" in payload) {
    const canonical = canonicalRefNumber(payload.ref_number);
    payload.ref_number = canonical.value ?? null;
    if (canonical.truncated && canonical.full) {
      const base = "description" in payload ? (payload.description ?? "") : storedDescription;
      const woven = weaveFullRefIntoDescription(base, canonical.full, TRANSACTION_DESCRIPTION_MAX_LENGTH);
      if (woven !== base) payload.description = woven;
      // Astra final B6: a newly supplied reference that no longer fits next to the preserved head must not be stored
      // as its bare prefix (it would read as a complete reference, and payroll wording in its end would be lost).
      else if (!woven.includes(canonical.full)) {
        return {
          ok: false,
          category: "reference_weave_would_be_lost",
          error: "The new payment reference is longer than 20 characters and does not fit into the description next to the text that is kept " +
            "(the reviewed Wise head and importer markers), so only its first 20 characters would be stored and the rest, " +
            "including any payroll wording, would be lost.",
          next_action: "Shorten the narrative so the full reference fits (it is added to the description automatically), or send a shorter reference.",
        };
      }
    }
  }

  // Astra r2 (B3): a stored prefix whose weave shows the cut stays marked as cut. A new description is re-woven
  // with the stored continuation while the reference stays that prefix; a change that cannot keep it is refused.
  const storedWeave = clippedReferenceText(stored);
  const finalRef = "ref_number" in payload ? payload.ref_number : stored.ref_number;
  if (storedWeave !== undefined && typeof payload.description === "string" && payload.description !== storedDescription &&
    (finalRef ?? "").trim() === (stored.ref_number ?? "").trim()) {
    const rewoven = weaveFullRefIntoDescription(payload.description, storedWeave, TRANSACTION_DESCRIPTION_MAX_LENGTH);
    if (clippedReferenceText({ ref_number: finalRef, description: rewoven }) === undefined) {
      return {
        ok: false,
        category: "reference_weave_would_be_lost",
        error: "The stored payment reference is only the first 20 characters of a longer reference that the description continues; " +
          "the new description would drop that continuation, so the prefix would look like a complete reference.",
        next_action: "Shorten the new description so the full reference still fits (it is re-added automatically), or keep the description unchanged.",
      };
    }
    payload.description = rewoven;
  }

  // Markers are written only by the importers: the new description, as it
  // will be stored (after any reference weave), must carry exactly the stored
  // row's WISE:{id} prefix and signed direction, never one the caller's text
  // or reference introduced, and no other CAMT marker text.
  const newDescription = payload.description;
  if (typeof newDescription === "string" && newDescription !== storedDescription && (
    signedBankTransactionDirection({ description: newDescription }) !== signedBankTransactionDirection({ description: storedDescription }) ||
    leadingWiseTag(newDescription) !== leadingWiseTag(storedDescription) ||
    containsCamtMarkerPrefix(stripImporterMarkers(newDescription, { wisePrefix: true }).text)
  )) {
    return {
      ok: false,
      category: "direction_marker_conflict",
      error: "The new description would carry an importer identity or direction marker the stored row does not have",
      next_action: "Leave importer markers (WISE:{id}, [source_direction=…], [e-arveldaja-mcp:camt …]) out of the description; the stored row's own markers are kept automatically.",
    };
  }

  const finalDescription = payload.description;
  if (typeof finalDescription === "string" && finalDescription.length > TRANSACTION_DESCRIPTION_MAX_LENGTH) {
    return {
      ok: false,
      category: "description_too_long",
      error: `Transaction description would be ${finalDescription.length} characters (max ${TRANSACTION_DESCRIPTION_MAX_LENGTH}, including preserved importer markers).`,
      next_action: "Shorten the description text; importer markers are kept and cannot be truncated.",
    };
  }

  // Astra r2: an edit may not remove the row's only explicit salary evidence (payroll wording in the text or the
  // reference, or the owner's answer); neutral corrections that keep it pass.
  const before = salaryPaymentEvidence(stored);
  if (before.explicitSalary) {
    const after = salaryPaymentEvidence({
      description: "description" in payload ? payload.description : stored.description,
      ref_number: "ref_number" in payload ? payload.ref_number : stored.ref_number,
      bank_ref_number: stored.bank_ref_number,
      bank_account_name: "bank_account_name" in payload ? payload.bank_account_name : stored.bank_account_name,
    });
    if (!after.explicitSalary) {
      return {
        ok: false,
        category: "salary_evidence_would_be_removed",
        error: "This bank row says it is a salary payment (the owner's answer or payroll wording); the change would remove that evidence.",
        next_action: "Keep the salary wording or answer in the description or reference. A salary payment is linked to the payroll calculation in " +
          "e-arveldaja (Personnel → Salary calculation; Estonian: Personal → Väljamaksete arvestus); if the row is not salary, correct it in the e-arveldaja UI.",
      };
    }
  }

  // A CAMT row's dedup identity is its signed marker, whose signature covers
  // every field update_transaction can write; bank_ref_number is read-only in
  // the API, so it cannot carry the identity across an edit either. Any change
  // to these fields would make the row re-importable (double booking), and a
  // valid marker for the new values cannot be regenerated (the signature binds
  // the statement's own text), so such an edit is refused (review r2 #3).
  const identityChanges = CAMT_IDENTITY_FIELDS.filter(field =>
    field in payload && (payload[field] ?? "") !== (stored[field] ?? ""));
  if (identityChanges.length > 0 && storedDescription.includes(CAMT_DESCRIPTION_METADATA_PREFIX)) {
    return {
      ok: false,
      category: "camt_identity_would_break",
      error: `This row was imported from a CAMT bank statement; its duplicate-import identity is signed over description, ref_number, bank_account_no and bank_account_name, so changing ${identityChanges.join(", ")} would make the statement row importable again (double booking).`,
      next_action: "Leave these fields unchanged on CAMT-imported rows (bank_ref_number is read-only, so the identity cannot be moved to it).",
    };
  }

  return { ok: true, payload, notes };
}

/** Refusal of a confirm whose own transfer `journalIds` already book: the transfer's second bank row. */
function ownTransferAlreadyBooked(id: number, journalIds: readonly number[], directionProven: boolean, warnings: readonly string[]) {
  const ids = journalIds.join(", ");
  const several = journalIds.length > 1;
  const journals = `${several ? "Journals" : "Journal"} ${ids}`;
  const kanded = `${several ? "kanded" : "kanne"} ${ids}`;
  const separate = `If the statements show a separate transfer and the owner approves booking it, retry with acknowledged_duplicate_journal_ids: [${ids}].`;
  return {
    error: `A transfer of this amount between the same two bank accounts is already booked (${journals.toLowerCase()}). Nothing was confirmed.`,
    category: "possible_duplicate_posting",
    conflicting_journal_ids: journalIds,
    ...(warnings.length > 0 ? { warnings } : {}),
    register_attempted: false, mutation_occurred: false, automatic_retry_forbidden: true,
    next_action: `${journals} already ${several ? "move" : "moves"} this amount between the same two bank accounts. One journal covers both bank rows, so if this is the same transfer, confirming transaction ${id} would book it twice. ` +
      (directionProven
        ? `Compare the ${several ? "journals" : "journal"} with both bank statements. If it is the same transfer, leave transaction ${id} unconfirmed, or delete it after the owner approves. ${separate}`
        : `The row does not show whether money came in or went out: check the bank statement first. A transfer back is a separate transfer. Until the statement settles it, keep transaction ${id} as it is. ${separate}`),
    owner_sentence_et: `Sama summaga ülekanne nende kahe konto vahel on juba kirjendatud (${kanded}). ` + (directionProven
      ? "Kui see on sama ülekanne, läheks raha selle pangarea kinnitamisel kirja kaks korda. Kas see on sama ülekanne või väljavõtete järgi eraldi ülekanne? Sama ülekande korral võib selle rea sinu nõusolekul kustutada."
      : "Pangarealt ei selgu, kas raha tuli või läks, seega vaata enne väljavõtet. Tagasi kantud raha on eraldi ülekanne. Kas see on sama ülekanne või eraldi ülekanne?"),
  };
}

export function registerTransactionTools(server: McpServer, api: ApiContext, runtime?: RuntimeSafetyContext): void {
  // =====================
  // TRANSACTIONS
  // =====================

  registerTool(server, "list_transactions",
    "Paged bank rows. Brief direction uses the signed CAMT/Wise marker, else type D = incoming; type C without a marker is unknown. Keep the default brief view to find rows. payroll_links gives the payroll link status of the page's confirmed rows whose text names salary; a row not named there was not checked. For those and for any other allocation open the row with get_transaction. Analyze unconfirmed salary drafts before advising.",
    {
      ...pageParam.shape,
      ...viewParam,
      date_from: isoDateString("Only transactions with date >= this (YYYY-MM-DD). Narrowed server-side.").optional(),
      date_to: isoDateString("Only transactions with date <= this (YYYY-MM-DD). Narrowed server-side.").optional(),
      status: z.enum(["PROJECT", "CONFIRMED", "VOID"]).optional().describe("Filter by status: PROJECT, CONFIRMED, or VOID. Narrowed server-side."),
      type: z.enum(["C", "D"]).optional().describe("Filter by statement direction: D = incoming, C = outgoing, read from the signed CAMT/Wise marker, else a stored D (client-side). Rows stored as C without a marker are left out and counted in direction_unknown_excluded."),
      accounts_dimensions_id: z.number().int().positive().optional().describe("Filter by bank account dimension ID (client-side)"),
      amount_min: z.number().optional().describe("Only transactions whose EUR-equivalent amount (base_amount ?? amount) >= this"),
      amount_max: z.number().optional().describe("Only transactions whose EUR-equivalent amount (base_amount ?? amount) <= this"),
      has_bank_ref: z.boolean().optional().describe("true = only transactions with a bank_ref_number; false = only without"),
      bank_ref_contains: z.string().optional().describe("Case-insensitive substring match on bank_ref_number (client-side)"),
      clients_id: z.number().int().positive().optional().describe("Filter by clients_id. Narrowed server-side."),
      per_page: z.number().int().min(1).max(500).optional().describe("Items per page (default 100, max 500); applies only when a client-side filter (amount/bank-ref/dimension) is active."),
    },
    { ...readOnly, title: "List Transactions" },
    async (params) => {
      // Split filters: the API natively supports date range / status / client
      // (narrowed server-side); amount, bank-ref, account-dimension and type
      // are applied client-side over the narrowed set. `type` is never sent: a
      // stored "C" may be wrong on old rows, so the signed CAMT/Wise marker
      // decides first (`bankTransactionDirection`).
      const hasClientOnlyFilter = params.type !== undefined
        || params.accounts_dimensions_id !== undefined
        || params.amount_min !== undefined
        || params.amount_max !== undefined
        || params.has_bank_ref !== undefined
        || params.bank_ref_contains !== undefined;
      const serverFilter = {
        modified_since: params.modified_since,
        start_date: params.date_from,
        end_date: params.date_to,
        status: params.status,
        clients_id: params.clients_id,
      };
      const hasServerFilter = params.modified_since !== undefined
        || params.date_from !== undefined
        || params.date_to !== undefined
        || params.status !== undefined
        || params.clients_id !== undefined;
      if (!hasClientOnlyFilter) {
        // The API filters AND paginates — no client-side page-walking needed.
        const result = await api.transactions.list({ page: params.page, ...serverFilter });
        const items = renderExternalEntity("transaction", applyListView("transaction", result.items, params.view));
        // Always emit the same superset shape as the client-side path so callers
        // get a stable envelope regardless of which filter route was taken.
        const compact = {
          ...result,
          current_page: result.current_page,
          total_pages: result.total_pages,
          ...serverPageCounts(result),
          items,
          filtered_client_side: false,
          ...await payrollLinkFields(result.items, () => api.transactions),
        };
        return { content: [{ type: "text", text: toMcpJson(compact) }] };
      }
      // A client-side filter is active, so we need the full set. Narrow it
      // server-side first when any API-native filter is present; otherwise fall
      // back to the cached full walk.
      const all = hasServerFilter
        ? await api.transactions.listAll(serverFilter)
        : await api.transactions.listAllCached();
      const bankRefContains = params.bank_ref_contains?.toLowerCase();
      const wantedDirection = params.type === "D" ? "incoming" : params.type === "C" ? "outgoing" : undefined;
      let directionUnknownExcluded = 0;
      const filtered = all.filter((tx) => {
        if (params.date_from && (!tx.date || tx.date < params.date_from)) return false;
        if (params.date_to && (!tx.date || tx.date > params.date_to)) return false;
        if (params.status && tx.status !== params.status) return false;
        if (params.accounts_dimensions_id !== undefined && tx.accounts_dimensions_id !== params.accounts_dimensions_id) return false;
        // Mirror the rest of the codebase (analyze-unconfirmed, reconciliation):
        // EUR-equivalent comparison, not nominal — otherwise a USD 1000 / 920-EUR
        // tx would match amount_min=950 inconsistently with the rest of the tools.
        const comparableAmount = (tx.base_amount ?? tx.amount) as number;
        if (params.amount_min !== undefined && comparableAmount < params.amount_min) return false;
        if (params.amount_max !== undefined && comparableAmount > params.amount_max) return false;
        if (params.clients_id !== undefined && tx.clients_id !== params.clients_id) return false;
        const normalizedRef = (tx.bank_ref_number ?? "").trim();
        if (params.has_bank_ref === true && !normalizedRef) return false;
        if (params.has_bank_ref === false && normalizedRef) return false;
        if (bankRefContains && !normalizedRef.toLowerCase().includes(bankRefContains)) return false;
        if (wantedDirection) {
          const direction = bankTransactionDirection(tx);
          if (direction === "unknown") { directionUnknownExcluded++; return false; }
          if (direction !== wantedDirection) return false;
        }
        return true;
      });
      const perPage = params.per_page ?? 100;
      const requestedPage = Math.max(1, Math.floor(params.page ?? 1));
      const totalPages = Math.max(1, Math.ceil(filtered.length / perPage));
      const outOfRange = requestedPage > totalPages;
      const start = (requestedPage - 1) * perPage;
      const pageRows = filtered.slice(start, start + perPage);
      const items = renderExternalEntity("transaction", applyListView("transaction", pageRows, params.view));
      const payrollLinks = await payrollLinkFields(pageRows, () => api.transactions);
      return {
        content: [{
          type: "text",
          text: toMcpJson({
            current_page: requestedPage,
            total_pages: totalPages,
            total_items: filtered.length,
            page_items: items.length,
            per_page: perPage,
            filtered_client_side: true,
            out_of_range: outOfRange,
            ...(wantedDirection ? { direction_unknown_excluded: directionUnknownExcluded } : {}),
            ...(directionUnknownExcluded > 0
              ? { direction_unknown_note: `${directionUnknownExcluded} row(s) are stored as C without a signed direction marker (e.g. e-arveldaja's own bank import) and were left out; omit type to see them.` }
              : {}),
            items,
            ...payrollLinks,
          }),
        }],
      };
    });

  registerTool(server, "get_transaction", "Get a transaction by ID. Type D means money in. Type C usually means money out, but older rows may carry it wrongly: check the signed CAMT/Wise marker in the description or, for a CONFIRMED row, its registration journal.", idParam.shape, { ...readOnly, title: "Get Transaction" }, async ({ id }) => {
    const result = await api.transactions.get(id);
    return { content: [{ type: "text", text: toMcpJson(renderExternalEntity("transaction", result)) }] };
  });

  registerTool(server, "create_transaction", "Create a bank transaction", {
    accounts_dimensions_id: coerceId.describe("Bank account dimension ID"),
    type: z.enum(["C", "D"]).optional().describe("Statement direction, which decides the cash-account leg at confirmation: 'D' = incoming (money in, cash debited, 'Laekumine'), 'C' = outgoing (money out, cash credited, 'Tasumine'). Defaults to 'C' (outgoing) when omitted. Set 'D' for owner deposits, customer receipts, refunds, and other incoming rows."),
    amount: z.number().describe("Transaction amount"),
    cl_currencies_id: z.string().optional().describe("Currency (default EUR)"),
    date: isoDateString("Transaction date (YYYY-MM-DD)"),
    description: z.string().optional().describe("Description"),
    clients_id: z.number().optional().describe("Related client ID"),
    bank_account_name: z.string().optional().describe("Remitter/beneficiary name"),
    ref_number: z.string().optional().describe("Reference number"),
    block_on_duplicate: z.boolean().optional().describe("Refuse creation when a possible duplicate bank posting is found (default false: warn only)."),
  }, { ...create, title: "Create Transaction" }, async (rawParams) => {
    const unmarked = desandboxAllStrings(rawParams);
    if (refNumberCarriesImporterMarker(unmarked.ref_number)) {
      return toolError({ ...REF_NUMBER_MARKER_REFUSAL });
    }
    // Direction markers ([source_direction=…], the CAMT metadata line) are
    // written only by the importers: a caller-supplied one would claim a
    // statement-proven direction and import identity. One against `type` is
    // refused; any other is removed. A WISE:<id> source reference stays (it is
    // the duplicate key of a hand-booked Wise row).
    const typeDirection = unmarked.type === "D" ? "incoming" : "outgoing";
    const conflict = (markerDirection: string) => toolError({
      error: "The description's importer direction marker contradicts type",
      category: "direction_marker_conflict",
      details: { type: unmarked.type ?? "C", marker_direction: markerDirection },
      next_action: "Set type to the real statement direction ('D' money in, 'C' money out) and leave importer markers out of the description.",
    });
    // Trailing markers are removed one at a time (a description can carry
    // several); each must agree with type. What remains must prove no direction.
    const description = unmarked.description;
    let stripped = description;
    if (description !== undefined) {
      const removed = stripImporterMarkers(description);
      const conflicting = removed.markerDirections.find(markerDirection =>
        markerDirection !== "unknown" && markerDirection !== typeDirection);
      if (conflicting) return conflict(conflicting);
      if (removed.markerDirections.length > 0) stripped = removed.text;
    }
    // Checked on the description as it will be stored: createBankTransaction
    // weaves an over-cap reference into it.
    const canonicalRef = canonicalRefNumber(unmarked.ref_number);
    const stored = canonicalRef.truncated && canonicalRef.full
      ? weaveFullRefIntoDescription(stripped, canonicalRef.full, TRANSACTION_DESCRIPTION_MAX_LENGTH)
      : stripped;
    const residual = bankTransactionDirection({ description: stored });
    if (residual !== "unknown" || (stored !== undefined && containsCamtMarkerPrefix(stored))) {
      return toolError({
        error: "The description carries an importer direction marker that cannot be removed",
        category: "direction_marker_conflict",
        details: { type: unmarked.type ?? "C", marker_direction: residual },
        next_action: "Leave importer markers ([source_direction=…], [e-arveldaja-mcp:camt …]) out of the description; set the direction with type.",
      });
    }
    const hasImporterMarker = stripped !== description;
    const params = hasImporterMarker ? { ...unmarked, description: stripped } : unmarked;
    // The direction lives in `type`; the amount is always the positive statement
    // magnitude. Zero or a signed amount would book a meaningless or reversed row.
    if (!Number.isFinite(params.amount) || params.amount <= 0) {
      return toolError({
        error: "Transaction amount must be greater than 0",
        category: "invalid_amount",
        details: { amount: params.amount },
        next_action: "Pass the positive statement amount and set type 'D' (incoming) or 'C' (outgoing) for the direction.",
      });
    }
    const direction = params.type === "D" ? "incoming" : "outgoing";

    // Cross-mechanism duplicate guard (Task 4): scan ALL journal postings for an
    // already-booked same-key cash movement before creating this transaction.
    // Advisory by default — only refuses when block_on_duplicate=true AND the
    // scan is available AND it actually found a suspect.
    const bankDimsResult = await resolveBankDimensionsSafe(api);
    let duplicateScan: DuplicatePostingScanResult | undefined;
    let candidate: DuplicatePostingCandidate | undefined;
    if (!bankDimsResult.scanAvailable) {
      // Reference-data resolution failed (T3-M1): degrade to scan-unavailable so
      // the advisory note surfaces and the create still proceeds — never block or
      // fail the host tool on the guard's own reference read. accountId is unused
      // when there are no suspects (the note line does not render it).
      candidate = {
        accountId: -1,
        dimensionId: params.accounts_dimensions_id,
        amount: params.amount,
        direction: params.type === "D" ? "D" : "C",
        date: params.date,
      };
      duplicateScan = {
        scan_available: false,
        scan_note: bankDimsResult.scanNote,
        window_days: DUPLICATE_SCAN_WINDOW_DAYS,
        suspects: [],
      };
    } else {
      const dim = bankDimsResult.dimensions.find(d => d.dimensionId === params.accounts_dimensions_id);
      if (dim) {
        candidate = {
          accountId: dim.accountId,
          dimensionId: dim.dimensionId,
          amount: params.amount,
          direction: params.type === "D" ? "D" : "C",
          date: params.date,
        };
        // create_transaction takes no base_amount input, so for a non-EUR row
        // the nominal `amount` is NOT the EUR-equivalent the scan compares
        // against (journal postings' base_amount is EUR). Comparing nominal-vs-
        // base would flag unrelated postings / miss real ones, so skip the scan
        // and surface an advisory note instead. Never block.
        const isEur = (params.cl_currencies_id ?? "EUR") === "EUR";
        if (isEur) {
          // A blocking scan gates the write, so it must not run on a cached
          // journal snapshot that predates UI/other-process bookings.
          if (params.block_on_duplicate === true) api.journals.invalidateListCache();
          duplicateScan = await annotateDistinctSourceReferences(
            await findDuplicateBankPostings(api, candidate),
            () => transactionSourceReferenceIdentity({ ...params, type: params.type ?? "C", cl_currencies_id: params.cl_currencies_id ?? "EUR" }),
            () => api.transactions.listAll(),
          );
        } else {
          duplicateScan = {
            scan_available: false,
            scan_note: "Cross-mechanism duplicate scan skipped: non-EUR transaction (no EUR-equivalent available to compare).",
            window_days: DUPLICATE_SCAN_WINDOW_DAYS,
            suspects: [],
          };
        }
      }
    }

    if (
      params.block_on_duplicate === true
      && duplicateScan?.scan_available === true
      && duplicateScan.suspects.length > 0
    ) {
      const journalIds = duplicateScan.suspects.map(s => s.journal_id);
      return toolError({
        error: "Possible duplicate bank posting",
        category: "possible_duplicate_posting",
        conflicting_journal_ids: journalIds,
        details: duplicateScan.suspects.map(s => ({
          journal_id: s.journal_id,
          journal_title: wrapUntrustedOcr(s.journal_title) ?? "",
          date: s.date,
          amount: s.amount,
        })),
        next_action: `Verify journal(s) ${journalIds.join(", ")} before creating this transaction. Keep it held while any of them may be the same movement. Retry without block_on_duplicate only when fresh evidence (source document, bank statement) shows every listed journal is a different movement and the owner explicitly approves the separate booking.`,
      });
    }

    // Tool-only flags never reach the API payload.
    const { block_on_duplicate: _blockOnDuplicate, type: _type, ...createFields } = params;
    const result = await createBankTransaction(api, {
      ...createFields,
      cl_currencies_id: params.cl_currencies_id ?? "EUR",
    }, direction);
    requireCreatedId(result, "bank transaction", "Look for it with list_transactions (same date, amount and bank account).");
    logAudit({
      tool: "create_transaction", action: "CREATED", entity_type: "transaction",
      entity_id: result.created_object_id,
      summary: `Created transaction ${params.amount} ${params.cl_currencies_id ?? "EUR"} on ${params.date}`,
      details: {
        date: params.date,
        amount: params.amount,
        type: params.type === "D" ? "D" : "C",
        description: params.description,
        accounts_dimensions_id: params.accounts_dimensions_id,
      },
    });
    // Fail-safe surfacing: the operator asked to block on duplicates but the
    // guard could not actually evaluate (dimension not a recognized bank
    // dimension → no scan, or the scan was unavailable). Never block — but tell
    // the operator the transaction was created WITHOUT that protection.
    const blockRequestedButUnevaluated =
      params.block_on_duplicate === true && duplicateScan?.scan_available !== true;

    const extra: Record<string, unknown> = {};
    if (hasImporterMarker) {
      extra.description_note = "Importer direction markers were removed from the description; only the importers write them. The direction is the type you passed.";
    }
    if (blockRequestedButUnevaluated) {
      extra.duplicate_guard_note =
        "block_on_duplicate was requested but the duplicate block could not be evaluated " +
        "(the dimension is not a recognized bank dimension, or the duplicate scan was unavailable); " +
        "the transaction was created WITHOUT that protection.";
    }
    if (duplicateScan && candidate && duplicateScan.suspects.length > 0) {
      extra.possible_duplicate_postings = renderDuplicatePostingSuspects(duplicateScan.suspects);
    }

    return toolResponse({
      action: "created",
      entity: "transaction",
      id: result.created_object_id,
      message: `Created transaction ${params.amount} ${params.cl_currencies_id ?? "EUR"} on ${params.date}.`,
      raw: result,
      ...(duplicateScan && candidate && (duplicateScan.suspects.length > 0 || !duplicateScan.scan_available)
        ? { warnings: formatDuplicatePostingWarnings(duplicateScan, candidate, t => wrapUntrustedOcr(t) ?? "") }
        : {}),
      ...(Object.keys(extra).length > 0 ? { extra } : {}),
    });
  });

  registerTool(server, "confirm_transaction",
    "Confirm a bank transaction by providing distribution rows. " +
    "If the transaction has no clients_id (common for CAMT imports), pass clients_id — " +
    "otherwise the API rejects with 'buyer or supplier is missing'. " +
    "A clients_id that differs from the client already on the transaction is refused unless replace_client is true. " +
    "For invoice distributions, clients_id is auto-resolved from the invoice. " +
    "A transaction whose client differs from the linked invoice's client is refused " +
    "(linked_invoice_client_mismatch) because the journal takes its client from the transaction; " +
    "approve the swap with reassign_client_to_invoice. " +
    "The rest of a partly paid EUR purchase invoice can be confirmed when its earlier payments prove the open amount; the same payment booked already, by another row or a journal, is refused. " +
    "The second bank row of an own transfer is refused (possible_duplicate_posting) when a journal up to 3 days away books the same amount; " +
    "4-7 days away, or a fee or exchange-rate difference, only warns after booking: use reconcile_inter_account_transfers or block_on_duplicate: true to check those first. After an invoice-linked confirm the resulting " +
    "registration journal is re-read and checked against the invoice client and both postings.",
    {
    id: coerceId.describe("Transaction ID"),
      distributions: jsonObjectArrayInput.optional().describe(
        "Array of distribution rows: [{related_table: 'accounts'|'purchase_invoices'|'sale_invoices', related_id, related_sub_id?, amount}]. " +
      "related_id is always REQUIRED (the account or invoice DB ID). " +
      "related_sub_id is REQUIRED when related_table='accounts' and the account has dimensions — " +
      "pass the dimension ID (e.g. 1360 has one sub-account per person); the API rejects dimensioned postings without it."
    ),
    clients_id: coerceId.optional().describe("Client ID to set on the transaction before confirming (required when transaction has no clients_id and distribution is against accounts, not invoices). A different client already on the transaction is refused (client_conflict) unless replace_client is true."),
    replace_client: z.boolean().optional().describe("Explicit approval to replace a different client already set on the transaction with clients_id before confirming (default false)."),
    camt_review_digest: z.string().regex(/^[a-f0-9]{64}$/).optional().describe("Only after the owner checked an unverified CAMT row against the original statement and approved these distributions. Use the digest from the refusal. No client changes."),
    reassign_client_to_invoice: z.boolean().optional().describe(
      "Explicit approval to replace a differing payer client on the transaction with the linked invoice's client " +
      "before confirming (default false). Use when a third party paid someone else's invoice: without it the confirm " +
      "is refused, because the journal's client comes from the transaction and the receivable/payable leg would land " +
      "in the payer's sub-ledger. bank_account_name (the real payer's name) is never changed."
    ),
    block_on_duplicate: z.boolean().optional().describe("Refuse an inter-account confirm (distribution to another own bank account) when an existing transfer journal or a possible duplicate bank posting is found, also a weaker match (default false: only the same amount within 3 days is refused; a journal 4-7 days away or a fee or exchange-rate difference warns after booking)."),
    acknowledged_duplicate_journal_ids: z.array(coerceId).min(1).optional().describe(
      "Only after a refusal that lists journals already booking this transfer or payment (the rest of a partly paid invoice), and only when the owner compared every one with the bank statements and says this row is another transfer or payment: " +
      "those journal IDs, all of them. A journal found later refuses again.",
    ),
    share_capital_change_confirmed: z.boolean().optional().describe(
      "Equity guard (as create_journal): a row to share capital (2900) or unpaid share capital (2950) is refused unless true. " +
      "Set true only after the owner confirmed the business-register change; works only with the equity_exception_handle from the refusal.",
    ),
    equity_review_acknowledged: equityReviewParam,
    dividend_over_limit_acknowledged: z.boolean().optional().describe(
      "Equity guard (as create_journal): money out booked to retained earnings/result (2960/2970) is refused when it takes the registered " +
      "balance below zero or cannot be checked, unless true. Set true only after the owner reviewed the shortfall of a payout that already happened; " +
      "works only with the equity_exception_handle from the refusal.",
    ),
    equity_exception_handle: z.string().optional().describe(
      "Single-use handle from an equity refusal of this exact transaction and distribution; pass it with the flag after the owner confirmed.",
    ),
  }, { ...destructive, title: "Confirm Transaction" }, async ({ id, distributions, clients_id, replace_client, reassign_client_to_invoice, block_on_duplicate, acknowledged_duplicate_journal_ids, camt_review_digest, share_capital_change_confirmed, dividend_over_limit_acknowledged, equity_review_acknowledged, equity_exception_handle }) => {
    const dist = distributions ? parseTransactionDistributions(distributions) : undefined;
    if (camt_review_digest && (clients_id !== undefined || replace_client || reassign_client_to_invoice || !dist?.length)) {
      return toolError(new CamtReviewRequired(id));
    }
    if (clients_id !== undefined && reassign_client_to_invoice === true) {
      return toolError({
        category: "client_conflict",
        error: "Choose one client source before confirming.",
        next_action: "Use clients_id for an explicit client or omit it to reassign to the linked invoice's client.",
      });
    }
    // Inter-account duplicate guard: a distribution onto another OWN bank
    // dimension books a transfer journal touching both banks. If the mirror
    // leg (or a manual journal) already booked it, confirming books it twice:
    // refused unless the owner named those journals as other transfers. Weaker
    // evidence only warns. A manual CAMT retry requires a complete clean scan.
    const interAccountWarnings: string[] = [];
    const interAccountExtra: Record<string, unknown> = {};
    let camtScanSnapshot: ReturnType<typeof snapshotBankTransaction> | undefined;
    let camtBankMap: { dimensionId: number; accountId: number; bankId?: number; accountNo: string; iban: string }[] | undefined;
    let incomplete = false;
    let repeatedTarget = false;
    const consolidate = "Prepare one consolidated distribution per bank dimension and review the full amount against the journals and both statements before requesting a new CAMT digest.";
    let conflictingJournalIds: number[] = [];
    // Journals that differ only as a fee can: a warning that a CAMT digest acknowledges (it is bound to them).
    let feeJournalIds: number[] = [];
    // Journals that book this very transfer, released by acknowledged_duplicate_journal_ids.
    let releasedJournalIds: number[] = [];
    // Journals that move a close EUR amount where one side is in another currency: a warning.
    let exchangeJournalIds: number[] = [];
    const manualDuplicateAdvice = "Check the listed journals against both statements. Resolve any overlap manually in e-arveldaja. The CAMT review digest cannot override a duplicate.";
    const scanUnavailable = () => toolError({
      category: "duplicate_scan_unavailable", error: "Cannot rule out an existing inter-account booking.",
      register_attempted: false, mutation_occurred: false,
      ...(camt_review_digest ? {
        automatic_retry_forbidden: true,
        next_action: "Read the bank dimensions and journals again. Check both statements for duplicates before a new review.",
      } : {
        ...(interAccountWarnings.length > 0 ? { warnings: interAccountWarnings } : {}),
        next_action: "Nothing was confirmed: the bank accounts or journals could not be read, so a journal that already books this transfer could be missed. Send the same confirm again later, when e-arveldaja answers.",
        owner_sentence_et: "Pangarida jäi kinnitamata, sest e-arveldajast ei saanud kontrollida, kas see ülekanne on juba kirjendatud. Proovi hiljem uuesti.",
      }),
    });
    const checkInterAccount = async () => {
      if (!dist?.some(d => d.related_table === "accounts")) return;
      const chart = await Promise.all([
        camt_review_digest ? api.readonly.getAccounts({ fresh: true }) : api.readonly.getAccounts(),
        camt_review_digest ? api.readonly.getAccountDimensions({ fresh: true }) : api.readonly.getAccountDimensions(),
      ]).catch(error => {
        if (!camt_review_digest) throw error;
        return undefined;
      });
      if (!chart) return scanUnavailable();
      const [accounts, accountDimensions] = chart;
      const dimensionErrors = validateTransactionDistributionDimensions(dist, accounts, accountDimensions);
      if (dimensionErrors.length > 0) return toolError({ error: "Account validation failed", details: dimensionErrors });
      // Validation can fill the only dimension of a GL account.
      const interAccountRows = dist.filter(d => d.related_table === "accounts" && typeof d.related_sub_id === "number");
      if (!interAccountRows.length) return;
      let banks: BankAccount[] = [];
      const bankDims = await resolveBankDimensionsSafe({ readonly: {
        getBankAccounts: async () => {
          banks = await api.readonly.getBankAccounts(camt_review_digest ? { fresh: true } : undefined);
          return banks;
        },
        getAccountDimensions: async () => accountDimensions,
      } });
      const ownDimensionIds = new Set(bankDims.dimensions.map(d => d.dimensionId));
      const normalize = (value?: string) => typeof value === "string" ? value.replace(/\s/g, "").toUpperCase() : "";
      camtBankMap = bankDims.dimensions.map(({ dimensionId, accountId }) => {
        const links = banks.filter(bank => bank.accounts_dimensions_id === dimensionId);
        const bank = links[0];
        const accountNo = normalize(bank?.account_no);
        const iban = normalize(bank?.iban_code);
        if (links.length !== 1 || !bank?.id || !Number.isSafeInteger(bank.id) || bank.id < 1 || (!accountNo && !iban)) incomplete = true;
        return { dimensionId, accountId, bankId: bank?.id, accountNo, iban };
      }).sort((a, b) => a.dimensionId - b.dimensionId);
      if (new Set(camtBankMap.map(d => d.bankId)).size !== camtBankMap.length) incomplete = true;
      // In the manual CAMT path an absent link cannot prove that a
      // dimension is not a bank, even when it uses a different GL account.
      incomplete ||= interAccountRows.some(row => !ownDimensionIds.has(row.related_sub_id!));
      if (camt_review_digest && incomplete) return scanUnavailable();
      const transferRows = interAccountRows.filter(d => ownDimensionIds.has(d.related_sub_id!));
      if (!bankDims.scanAvailable) {
        if (camt_review_digest) return scanUnavailable();
        interAccountWarnings.push(bankDims.scanNote ?? "Duplicate scan unavailable.");
        // Any of these may be a bank. A cost, income or equity account never is.
        if (interAccountRows.some(row => !["Kulud", "Tulud", "Omakapital"].includes(accounts.find(account => account.id === row.related_id)?.account_type_est ?? ""))) {
          return scanUnavailable();
        }
      } else if (transferRows.length > 0) {
        repeatedTarget = new Set(transferRows.map(row => row.related_sub_id)).size !== transferRows.length;
        if (camt_review_digest && repeatedTarget) {
          return toolError({
            category: "duplicate_scan_unavailable", error: "Several distributions target the same bank dimension.",
            register_attempted: false, mutation_occurred: false, automatic_retry_forbidden: true,
            next_action: consolidate,
          });
        }
        const existingJournalIds: number[] = [];
        const suspects: DuplicatePostingSuspect[] = [];
        let nearbyJournalIds: number[] = [];
        let bookedJournalIds: number[] = [];
        let directionProven = true;
        let needsCamtReview = false;
        let readFailed = false;
        let exchangeUnresolved = false;
        try {
          // The check gates the confirm: read live, not a cached snapshot, but only the days it compares.
          // No read below is an unfiltered report read, so none of them uses the saved lists kept for reports.
          api.transactions.invalidateListCache({ forPreview: true });
          api.journals.invalidateListCache({ forPreview: true });
          const tx = await api.transactions.get(id);
          directionProven = bankTransactionDirection(tx) !== "unknown";
          // Registration refuses such a row without a digest, and a digest never overrides a duplicate.
          needsCamtReview = snapshotBankTransaction(tx).invalid.some(issue => issue.reason === "unverified_camt_marker");
          const source = camtBankMap.find(d => d.dimensionId === tx.accounts_dimensions_id);
          if (!source || (tx.bank_accounts_id != null && source.bankId !== tx.bank_accounts_id) ||
              (tx.accounts_id != null && source.accountId !== tx.accounts_id)) incomplete = true;
          if (camt_review_digest) {
            if (incomplete || tx.id !== id || !isStrictDate(tx.date) ||
                !Number.isFinite(tx.amount) || tx.amount <= 0 ||
                transferRows.some(row => row.related_sub_id === tx.accounts_dimensions_id ||
                  !Number.isFinite(row.amount) || row.amount <= 0 ||
                  !bankDims.dimensions.some(d => d.dimensionId === row.related_sub_id && d.accountId === row.related_id))) {
              return scanUnavailable();
            }
            camtScanSnapshot = snapshotBankTransaction(tx);
          }
          const range = duplicateScanRange(tx.date);
          let bankRowsRead: Promise<Transaction[]> | undefined;
          const readBankRows = () => bankRowsRead ??= api.transactions.listAll(range);
          const guard = await BookingGuard.load(api, { ownDimensionIds, range });
          for (const row of transferRows) {
            const resolution = guard.resolveInterAccount({
              sourceDim: tx.accounts_dimensions_id,
              targetDim: row.related_sub_id!,
              amount: row.amount,
              date: tx.date,
              maxGapDays: CONFIRM_TRANSACTION_LANE_B_GAP_DAYS,
              reference: tx.bank_ref_number ?? tx.ref_number,
            }, { consume: false });
            if (resolution.status === "matched") existingJournalIds.push(resolution.journal_id);
            if (resolution.status === "ambiguous_refless") incomplete = true;
            // The target bank receives the opposite side of this row's cash leg.
            // When the direction is unknown, both sides are scanned.
            const direction = camt_review_digest ? "unknown" : bankTransactionDirection(tx);
            const sides: Array<"D" | "C"> = direction === "incoming" ? ["C"] : direction === "outgoing" ? ["D"] : ["D", "C"];
            for (const side of sides) {
              const candidate: DuplicatePostingCandidate = {
                accountId: bankDims.dimensions.find(d => d.dimensionId === row.related_sub_id)!.accountId,
                dimensionId: row.related_sub_id!,
                amount: row.amount,
                direction: side,
                date: tx.date,
              };
              const scan = await annotateDistinctSourceReferences(
                await findDuplicateBankPostings(api, candidate, { windowOnly: true }),
                () => transactionSourceReferenceIdentity(tx),
                readBankRows,
              );
              if (!scan.scan_available) {
                incomplete = readFailed = true;
                interAccountWarnings.push(scan.scan_note ?? "Duplicate scan unavailable.");
              } else if (scan.suspects.length > 0) {
                suspects.push(...scan.suspects);
                interAccountWarnings.push(...formatDuplicatePostingWarnings(scan, candidate, t => wrapUntrustedOcr(t) ?? ""));
              }
            }
          }
          // The transfer's other side may be booked at its own amount (a fee was taken on the way).
          // A journal that carries the fee moves another amount on the target account, so the scan
          // above misses it: look for this row's own amount on its own account too.
          const ownAmountCandidates = (registersOwnRow: (journal: Journal) => boolean) => transferRows.flatMap(row =>
            nearbyTransferJournals(guard.journals, tx, row.related_sub_id!, comparableTransactionAmount(tx), registersOwnRow));
          const feeCandidates = (registersOwnRow: (journal: Journal) => boolean) => transferRows.flatMap(row => feeDifferingTransferJournals(guard.journals, {
            dimensionId: tx.accounts_dimensions_id, targetDim: row.related_sub_id!, amountsEur: [comparableTransactionAmount(tx), row.amount],
            date: tx.date, direction: signedBankTransactionDirection(tx), maxGap: CONFIRM_TRANSACTION_LANE_B_GAP_DAYS,
          }, registersOwnRow));
          // The confirm moves the distributed amount (a fee split off), or the row's whole amount is already moved.
          const bookedCandidates = (booksOther: (journal: Journal) => boolean) => [...new Set(transferRows.map(row => row.related_sub_id!))].flatMap(targetDim => {
            const amounts = transferRows.filter(row => row.related_sub_id === targetDim).map(row => row.amount);
            return journalsBookingTransfer(guard.journals, tx, targetDim,
              [...amounts, roundMoney(amounts.reduce((sum, amount) => sum + amount, 0)), comparableTransactionAmount(tx)], CONFIRM_TRANSACTION_LANE_B_GAP_DAYS, booksOther);
          });
          const exchangeCandidates = (isForeign: (journal: Journal) => boolean, registersOwnRow: (journal: Journal) => boolean) => transferRows.flatMap(row =>
            exchangeDifferingTransferJournals(guard.journals, tx, row.related_sub_id!, isForeign, registersOwnRow));
          // The bank rows are read only when a journal is in question.
          if (feeCandidates(() => false).length + ownAmountCandidates(() => false).length + bookedCandidates(() => false).length +
              exchangeCandidates(() => true, () => false).length > 0) {
            // A bank row can only show that a journal books another movement: unread rows release nothing.
            const bankRows = await readBankRows().catch(() => {
              incomplete = true;
              // Only the unread rows could show that one side was in another currency.
              exchangeUnresolved = exchangeCandidates(() => true, () => false).length > 0;
              interAccountWarnings.push("The bank rows could not be read, so the journals found may belong to other rows.");
              return [];
            });
            const registersOwnRow = journalRegistersRowOn(tx.accounts_dimensions_id, bankRows);
            const namesAnotherRow = journalNamesAnotherRowOf(tx, bankRows);
            const ownReference = transactionSourceReferenceIdentity(tx);
            const otherWiseId = (journal: Journal) => differentSourceReference(ownReference, journalSourceReferenceIdentity(journal.document_number, tx.accounts_dimensions_id));
            // A fee row or a second copy can share this row's reference: a label that is also this row's own releases nothing.
            const namesThisRow = (journal: Journal) => journalsClaimingTransferReference([tx], [journal]).length > 0;
            bookedJournalIds = [...new Set(bookedCandidates(journal => registersOwnRow(journal) ||
              (!namesThisRow(journal) && (namesAnotherRow(journal) || otherWiseId(journal)))))].sort((a, b) => a - b);
            feeJournalIds = [...new Set(feeCandidates(registersOwnRow))].sort((a, b) => a - b);
            const listed = new Set([...existingJournalIds, ...suspects.map(s => s.journal_id)]);
            nearbyJournalIds = [...new Set(ownAmountCandidates(registersOwnRow))].filter(id => !listed.has(id));
            exchangeJournalIds = [...new Set(exchangeCandidates(journalRegistersForeignRow(bankRows), registersOwnRow))]
              .filter(id => !listed.has(id) && !bookedJournalIds.includes(id) && !feeJournalIds.includes(id));
          }
        } catch {
          incomplete = readFailed = true;
          interAccountWarnings.push("Inter-account duplicate check unavailable: the transaction or journal snapshot could not be read.");
        }
        conflictingJournalIds = [...new Set([...existingJournalIds, ...suspects.map(s => s.journal_id), ...nearbyJournalIds, ...bookedJournalIds, ...(block_on_duplicate === true ? [...feeJournalIds, ...exchangeJournalIds] : [])])];
        if ((block_on_duplicate === true || camt_review_digest) && conflictingJournalIds.length > 0) {
          return toolError({
            error: "Possible duplicate inter-account booking",
            category: "possible_duplicate_posting",
            conflicting_journal_ids: conflictingJournalIds,
            ...(existingJournalIds.length > 0 ? { existing_inter_account_journal_ids: existingJournalIds } : {}),
            next_action: camt_review_digest
              ? manualDuplicateAdvice
              : `Verify journal(s) ${conflictingJournalIds.join(", ")} before confirming; if the transfer is already booked, delete this PROJECT row instead (after the owner approves). Keep it held while any of them may be the same movement. Retry without block_on_duplicate only when fresh evidence (source document, bank statement) shows every listed journal is a different movement and the owner explicitly approves the separate booking.` +
                (bookedJournalIds.length > 0 ? ` Then also pass acknowledged_duplicate_journal_ids: [${bookedJournalIds.join(", ")}].` : ""),
          });
        }
        if (camt_review_digest ? incomplete : readFailed && !needsCamtReview) return scanUnavailable();
        if (block_on_duplicate === true && exchangeUnresolved) return scanUnavailable();
        if (bookedJournalIds.length > 0 && !needsCamtReview) {
          const acknowledged = new Set(acknowledged_duplicate_journal_ids);
          if (bookedJournalIds.some(journalId => !acknowledged.has(journalId))) {
            return toolError(ownTransferAlreadyBooked(id, bookedJournalIds, directionProven, interAccountWarnings));
          }
          releasedJournalIds = bookedJournalIds;
          interAccountExtra.acknowledged_duplicate_journal_ids = releasedJournalIds;
        }
        if (existingJournalIds.length > 0) {
          interAccountExtra.existing_inter_account_journal_ids = existingJournalIds;
          interAccountWarnings.push(
            `POSSIBLE duplicate: an inter-account journal between these bank accounts for this amount already exists ` +
            `(journal(s) ${existingJournalIds.join(", ")}, ±${CONFIRM_TRANSACTION_LANE_B_GAP_DAYS} days). Confirming may book the transfer twice.`,
          );
        }
        if (nearbyJournalIds.length > 0) {
          interAccountWarnings.push(
            `POSSIBLE duplicate: journal(s) ${nearbyJournalIds.join(", ")} already move this row's amount on this bank account, with the other bank account opposite, within 7 days. ` +
            "If this is the same transfer, confirming books it twice.",
          );
        }
        if (feeJournalIds.length > 0) {
          interAccountExtra.fee_differing_journal_ids = feeJournalIds;
          interAccountWarnings.push(
            `POSSIBLE duplicate: journal(s) ${feeJournalIds.join(", ")} already move a slightly different amount between these bank accounts, ` +
            "as when a fee is taken on the way. If this is the same transfer, confirming books it twice.",
          );
        }
        if (exchangeJournalIds.length > 0) {
          interAccountExtra.exchange_differing_journal_ids = exchangeJournalIds;
          interAccountWarnings.push(
            `POSSIBLE duplicate: journal(s) ${exchangeJournalIds.join(", ")} already move a close EUR amount between these bank accounts, ` +
            "and one side is in another currency, so the two banks can state different EUR values. If this is the same transfer, confirming books it twice: compare both statements. If this row was confirmed, invalidate one of the two rows after the owner approves and keep the EUR row, which carries its own bank's amount.",
          );
        }
        if (suspects.length > 0) {
          interAccountExtra.possible_duplicate_postings = renderDuplicatePostingSuspects(suspects);
        }
      }
    };

    // The reassign path replaces the payer client on the transaction, so record
    // where it started for the audit trail.
    let clientsIdBefore: number | null | undefined;
    let clientsIdAfter: number | null | undefined;
    if (reassign_client_to_invoice === true) {
      clientsIdBefore = (await api.transactions.get(id)).clients_id ?? null;
    }

    const equityWarnings: string[] = [];
    let equityExceptions: string[] = [];
    // replace_client runs its client write, readback, registration and rollback under the
    // transaction's confirm lock, so an overlapping confirm cannot swap the client in between (Astra full2 C1).
    const clientWriteAndConfirm = async () => {
      const refusal = await checkInterAccount();
      if (refusal) return refusal;
      let baseline: ReturnType<typeof clientWriteBaseline> | undefined;
      let requestedInvoiceClient: { baseline: ReturnType<typeof clientWriteBaseline>; id: number } | undefined;
      const clientWriteEvidence = (rollback: "skipped" | "restored" | "unknown" | "failed") =>
        baseline && clients_id && baseline.clients_id !== clients_id ? {
          transaction_id: id, register_attempted: false, mutation_occurred: true, mutation_may_have_occurred: true,
          client_update: { from: baseline.clients_id, to: clients_id, outcome: "updated" }, rollback,
          known_objects: [{ entity_type: "transaction", entity_id: id, outcome: "updated" }],
          automatic_retry_forbidden: true, fresh_preview_required: true,
        } : {};
      const clientConflict = (fresh: Transaction | undefined) => toolError({
        ...clientWriteEvidence("skipped"),
        error: `Transaction ${id} changed or could not be verified after setting its client. No rollback was attempted.`,
        category: "client_conflict", transaction_clients_id: fresh?.clients_id ?? null,
        requested_clients_id: clients_id, automatic_retry_forbidden: true,
        next_action: `Check transaction ${id} and its journal before retrying.`,
      });
      if (clients_id) {
        // The client decides the journal's client: read it live, not from the per-id cache.
        api.transactions.invalidateListCache();
        const tx = await api.transactions.get(id);
        if (tx.clients_id !== clients_id) {
          if (tx.clients_id && replace_client !== true) {
            return toolError({
              error: "Transaction already has a different client",
              category: "client_conflict",
              transaction_clients_id: tx.clients_id,
              requested_clients_id: clients_id,
              next_action: "Show both clients to the owner. To book under clients_id, retry with replace_client: true. " +
                "To keep the current client, retry without clients_id.",
            });
          }
          if (tx.status === "CONFIRMED") {
            return toolError({
              error: `Transaction ${id} is already CONFIRMED; its client was not replaced and nothing was confirmed`,
              category: "client_conflict",
              transaction_clients_id: tx.clients_id,
              requested_clients_id: clients_id,
              next_action: `Freshly read transaction ${id} and its journal before retrying.`,
            });
          }
        }
        // Even a matching client is an explicit requirement for registration.
        try {
          baseline = clientWriteBaseline(id, tx);
        } catch (error) {
          if (error instanceof TransactionMaterialDriftError || error instanceof CamtReviewRequired) return toolError(error);
          throw error;
        }
        // B5: a salary payment to the payroll liability is refused before the client write
        // (TransactionsApi.confirm checks it again at registration).
        if (dist?.some(d => d.related_table === "accounts")) {
          const salary = await salaryBankConfirmCheck(api, await api.readonly.getAccounts({ fresh: true }), tx, dist);
          if (salary.refusal) return toolError(salary.refusal);
        }
        if (dist?.some(d => d.related_table === "sale_invoices" || d.related_table === "purchase_invoices")) {
          // Use the invoice-aware transition inside TransactionsApi.confirm.
          // It verifies payability, amounts and client before the first PATCH
          // and owns any rollback. This wrapper has not made a client write.
          requestedInvoiceClient = { baseline, id: clients_id };
          baseline = undefined;
        } else if (baseline.clients_id !== clients_id) {
          await api.transactions.update(id, { clients_id } as Partial<Transaction>);
          api.transactions.invalidateListCache();
          const fresh = await api.transactions.get(id).catch(() => undefined);
          if (!matchesClientWrite(baseline, clients_id, fresh)) return clientConflict(fresh);
          if (tx.clients_id) {
            clientsIdBefore = tx.clients_id;
            clientsIdAfter = clients_id;
          }
        }
      }

      // Equity approval rides on every confirm with an accounts row: this tool returns the refusal's
      // equity_exception_handle, so the guard issues one only here (Fable A4). Other rows keep the default call shape.
      const passEquityApproval = dist?.some(d => d.related_table === "accounts") ?? false;
      try {
        // Only pass options on the opt-in path so the default call shape stays
        // exactly what it was.
        const confirmed = reassign_client_to_invoice === true || passEquityApproval || baseline !== undefined || requestedInvoiceClient || camt_review_digest || acknowledged_duplicate_journal_ids
          ? await api.transactions.confirm(id, dist, {
            ...(camt_review_digest ? { camtReviewDigest: camt_review_digest } : {}),
            ...(camtScanSnapshot ? { camtScanSnapshot } : {}),
            ...(camtBankMap ? { camtBankMap } : {}),
            ...(feeJournalIds.length + exchangeJournalIds.length > 0
              ? { camtReviewedJournalIds: [...new Set([...feeJournalIds, ...exchangeJournalIds])].sort((a, b) => a - b) } : {}),
            ...(acknowledged_duplicate_journal_ids ? {
              duplicateJournalApproval: {
                ids: acknowledged_duplicate_journal_ids,
                onAccepted: ids => {
                  releasedJournalIds = [...new Set([...releasedJournalIds, ...ids])];
                  interAccountExtra.acknowledged_duplicate_journal_ids = releasedJournalIds;
                },
              },
            } : {}),
            ...(reassign_client_to_invoice === true ? { reassignClientToInvoice: true } : {}),
            ...(requestedInvoiceClient ? { requestedInvoiceClient, reassignClientToInvoice: replace_client === true } : {}),
            // A replaced client is bound: register only while the approved client is still on the row.
            ...(baseline !== undefined ? { expectedClientsId: clients_id, clientWriteBaseline: baseline } : {}),
            ...(passEquityApproval ? {
              equityApproval: {
                shareCapitalChangeConfirmed: share_capital_change_confirmed,
                dividendOverLimitAcknowledged: dividend_over_limit_acknowledged,
                equityReviewAcknowledged: equity_review_acknowledged,
                exceptionHandle: equity_exception_handle,
                onAccepted: accepted => { equityWarnings.push(...accepted.warnings); equityExceptions = accepted.exceptions; },
              },
            } : {}),
          })
          : await api.transactions.confirm(id, dist);
        if (requestedInvoiceClient && requestedInvoiceClient.baseline.clients_id !== requestedInvoiceClient.id) {
          clientsIdBefore = requestedInvoiceClient.baseline.clients_id;
          clientsIdAfter = requestedInvoiceClient.id;
        }
        return { confirmed };
      } catch (error) {
        if (error instanceof CamtReviewRequired) return toolError({
          error: error.message, ...error, ...interAccountExtra,
          ...(interAccountWarnings.length ? { warnings: interAccountWarnings } : {}),
          ...(incomplete ? { camt_review_digest: undefined, next_action: "The duplicate scan was incomplete. Check the linked bank accounts, both statements and registration journals before a fresh review." } : {}),
          ...(conflictingJournalIds.length ? {
            camt_review_digest: undefined,
            conflicting_journal_ids: conflictingJournalIds,
            next_action: manualDuplicateAdvice,
          } : {}),
          ...(repeatedTarget ? { camt_review_digest: undefined, next_action: consolidate } : {}),
        });
        if (error instanceof TransactionMaterialDriftError) return toolError(error);
        // Another writer changed the client after ours: nothing was registered, and the
        // client now on the row is not ours to roll back.
        if (error instanceof TransactionClientChangedError) {
          return toolError({
            ...clientWriteEvidence("skipped"),
            error: error.message,
            category: "client_conflict",
            transaction_clients_id: error.actualClientsId,
            requested_clients_id: clients_id,
            next_action: `Freshly read transaction ${id} before retrying.`,
          });
        }
        // A real register attempt already passed through the API rollback guard.
        // Never repeat (or second-guess) that rollback after another writer's edit.
        if (bankConfirmationPartial(error, id)?.register_attempted) throw error;
        if (baseline && clients_id && baseline.clients_id !== clients_id && !isMutationIndeterminate(error)) {
          api.transactions.invalidateListCache();
          const fresh = await api.transactions.get(id).catch(() => undefined);
          if (!matchesClientWrite(baseline, clients_id, fresh)) return clientConflict(fresh);
          try {
            await api.transactions.update(id, { clients_id: baseline.clients_id } as Partial<Transaction>);
          } catch (cleanupError) {
            const ambiguity = uncertainClientRollback(id, cleanupError);
            if (ambiguity) {
              api.transactions.invalidateTransactionsAfterAmbiguousCleanup();
              throw Object.assign(ambiguity, clientWriteEvidence("unknown"));
            }
            if (cleanupError instanceof Error) Object.assign(cleanupError, clientWriteEvidence("failed"));
            throw cleanupError;
          }
          if (error instanceof Error) Object.assign(error, clientWriteEvidence("restored"));
        }
        // Refused before the register call — no mutation happened, so this is a
        // structured tool error the caller can act on, not a thrown failure.
        if (
          error instanceof LinkedInvoiceClientMismatchError
          || error instanceof LinkedInvoiceClientsAmbiguousError
        ) return toolError(error);
        if (error instanceof ProtectedEquityDistributionError) return toolError({ ...error.refusal, ...clientWriteEvidence("restored") });
        if (error instanceof SalaryPaymentRefusedError) return toolError({ ...error.refusal, ...clientWriteEvidence("restored") });
        throw error;
      }
    };
    const confirmRow = () => clients_id !== undefined || camt_review_digest
      ? api.transactions.withConfirmLock(id, clientWriteAndConfirm)
      : clientWriteAndConfirm();
    // Both legs confirmed at the same time: the second one's check waits for the first one's journal.
    // Any accounts row may be a bank (its only dimension is filled in by the check).
    // A confirm to a purchase invoice takes this lock too: here when the row's own lock comes first, else in confirm() itself.
    const invoiceUnderRowLock = (clients_id !== undefined || camt_review_digest !== undefined) && dist?.some(d => d.related_table === "purchase_invoices");
    const outcome = dist?.some(d => d.related_table === "accounts") || invoiceUnderRowLock
      ? await api.transactions.withConfirmLock("own_transfer", confirmRow)
      : await confirmRow();
    if (!("confirmed" in outcome)) return outcome;
    const result = outcome.confirmed;

    // Post-confirm receipt invariant: the register call returns no journal id,
    // so the only way to know the receipt landed in the right client sub-ledger
    // is to re-read the ledger. Never fails the confirm — the mutation already
    // committed; a check that cannot run becomes a warning.
    const hadInvoiceDistribution = dist?.some(d =>
      (d.related_table === "sale_invoices" || d.related_table === "purchase_invoices") && !!d.related_id) ?? false;
    let ledgerCheck: ReceiptLedgerCheckResult | undefined;
    const warnings: string[] = [...interAccountWarnings, ...equityWarnings, ...((result as ApiResponse | undefined)?.warnings ?? [])];
    if (hadInvoiceDistribution || reassign_client_to_invoice === true) {
      try {
        if (reassign_client_to_invoice === true) {
          clientsIdAfter = (await api.transactions.get(id)).clients_id ?? null;
        }
        if (hadInvoiceDistribution) {
          ledgerCheck = await verifyInvoiceReceiptLedger(api, id);
        }
      } catch {
        // The upstream error text is untrusted and adds nothing actionable here;
        // the transaction id is what the operator needs to follow up on.
        warnings.push(
          `Transaction ${id} IS confirmed, but the post-confirm ledger check could not run. ` +
          `Re-read transaction ${id} and its registration journal to verify the receipt was booked under the ` +
          `linked invoice's client.`
        );
      }
    }
    const clientsIdChanged = clientsIdAfter !== undefined && clientsIdBefore !== clientsIdAfter;
    // Account-only confirms run no ledger check; read the registration journal
    // id back (best effort, exactly one match) so the caller gets it as well.
    let accountJournalId: number | undefined;
    if (!ledgerCheck && dist?.some(d => d.related_table === "accounts")) {
      try {
        const confirmedTx = await api.transactions.get(id);
        const matches = findRegistrationJournal(await api.journals.listAll({ start_date: confirmedTx.date, end_date: confirmedTx.date }), id);
        if (matches.length === 1 && typeof matches[0]!.id === "number") accountJournalId = matches[0]!.id;
      } catch {
        // Informational only: the confirm already committed.
        warnings.push(`Transaction ${id} IS confirmed, but its registration journal id could not be read back. ` +
          "Find it with list_journals on the transaction's date if you need it.");
      }
    }

    logAudit({
      tool: "confirm_transaction", action: "CONFIRMED", entity_type: "transaction", entity_id: id,
      summary: `Confirmed transaction ${id}`,
      details: {
        distributions: dist?.map(d => ({ related_table: d.related_table, related_id: d.related_id, related_sub_id: d.related_sub_id, amount: d.amount })),
        ...(camt_review_digest ? { camt_review_digest } : {}),
        ...(releasedJournalIds.length > 0 ? { acknowledged_duplicate_journal_ids: releasedJournalIds } : {}),
        ...(clientsIdChanged ? { clients_id_before: clientsIdBefore ?? null, clients_id_after: clientsIdAfter } : {}),
        ...(ledgerCheck ? { ledger_check: ledgerCheck.ok ? "ok" : ledgerCheck.code } : {}),
        ...(equityExceptions.length > 0 ? { equity_exception: { categories: equityExceptions, acknowledged: true } } : {}),
      },
    });

    if (ledgerCheck && ledgerCheck.ok === false) {
      const details = ledgerCheck.details;
      return toolError({
        error: `Transaction ${id} IS confirmed, but the resulting ledger entry failed the receipt check ` +
          `(${ledgerCheck.code}). The mutation is committed — reverse it before retrying.`,
        category: ledgerCheck.code,
        mutation_occurred: true,
        automatic_retry_forbidden: true,
        accounting_status: "needs_review",
        transaction_id: id,
        ...(typeof details.journal_id === "number" ? { journal_id: details.journal_id } : {}),
        transaction_clients_id: details.transaction_clients_id,
        invoice_clients_id: details.invoice_clients_id,
        details,
        next_action: ledgerCheck.code === "ledger_client_mismatch" ? `invalidate_transaction ${id}, then confirm_transaction again with reassign_client_to_invoice: true` : `Review transaction ${id}, the bank statement and actual journal direction manually before correction. Do not automatically retry.`,
      });
    }
    if (ledgerCheck?.ok === true) {
      if (ledgerCheck.skipped === "no_invoice_distribution") {
        warnings.push(
          `Transaction ${id} IS confirmed, but the post-confirm ledger check was skipped: the re-read ` +
          `transaction carries no invoice item, so the registration journal's client could not be verified.`
        );
      }
      for (const note of ledgerCheck.unverified ?? []) {
        warnings.push(`Post-confirm ledger check could not verify ${note}.`);
      }
    }

    return toolResponse({
      action: "confirmed",
      entity: "transaction",
      id,
      message: `Confirmed transaction ${id}.`,
      raw: result,
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(clientsIdChanged || (ledgerCheck?.ok === true && ledgerCheck.journal_id !== undefined) || accountJournalId !== undefined
        || (hadInvoiceDistribution && (!ledgerCheck || ledgerCheck.ok && (ledgerCheck.skipped || ledgerCheck.unverified?.length)))
        || Object.keys(interAccountExtra).length > 0
        ? {
          extra: {
            ...interAccountExtra,
            ...(hadInvoiceDistribution && (!ledgerCheck || ledgerCheck.ok && (ledgerCheck.skipped || ledgerCheck.unverified?.length)) ? {accounting_status:"unverified",automatic_retry_forbidden:true,...(ledgerCheck?.ok && ledgerCheck.unverified?{unverified:ledgerCheck.unverified}:{})} : {}),
            ...(clientsIdChanged ? { clients_id_before: clientsIdBefore ?? null, clients_id_after: clientsIdAfter } : {}),
            ...(ledgerCheck?.ok === true && ledgerCheck.journal_id !== undefined
              ? { registration_journal_id: ledgerCheck.journal_id }
              : accountJournalId !== undefined ? { registration_journal_id: accountJournalId } : {}),
          },
        }
        : {}),
    });
  });

  registerTool(server, "update_transaction", "Update transaction metadata fields: counterparty name, description, or payment reference. Importer markers in the stored description are preserved. The bank reference (bank_ref_number) and counterparty account number (bank_account_no) are read-only in the API and are refused. Verify the change with a fresh get_transaction before reporting it as repaired.", {
    id: coerceId.describe("Transaction ID"),
    data: jsonObjectInput.describe("Object with allowed metadata fields only: bank_account_name, description (max 150 chars incl. preserved importer markers), ref_number (canonicalized like create_transaction). bank_ref_number and bank_account_no are read-only and refused."),
  }, { ...mutate, title: "Update Transaction" }, async ({ id, data }) => {
    const parsed = desandboxAllStrings(parseJsonObject(data, "data"));
    const validationErrors = validateTransactionUpdateData(parsed);
    if (validationErrors.length > 0) {
      return toolError({ error: "Transaction metadata validation failed", details: validationErrors });
    }
    // Fresh read: the marker preservation below must see the live description.
    api.transactions.invalidateListCache();
    const stored = await api.transactions.get(id);
    const built = buildTransactionMetadataUpdate(stored, parsed as Record<string, string | null>);
    if (!built.ok) {
      return toolError({ error: built.error, category: built.category, next_action: built.next_action });
    }
    const result = await api.transactions.update(id, built.payload as Partial<Transaction>);
    logAudit({
      tool: "update_transaction", action: "UPDATED", entity_type: "transaction", entity_id: id,
      summary: `Updated transaction ${id}`,
      details: { fields_changed: Object.keys(built.payload) },
    });
    return toolResponse({
      action: "updated",
      entity: "transaction",
      id,
      message: `Updated transaction ${id}.`,
      raw: result,
      ...(built.notes.length > 0 ? { warnings: built.notes } : {}),
    });
  });

  registerTool(server, "invalidate_transaction",
    "Invalidate (unconfirm) a confirmed transaction. Returns it to unconfirmed status for editing or deletion. RPS § 10: corrections must stay traceable — record why and what replaces it.",
    { ...idParam.shape, equity_review_acknowledged: equityReviewParam, equity_exception_handle: z.string().optional() },
    { ...destructive, title: "Invalidate Transaction" }, ({ id, ...flags }) =>
      api.transactions.withConfirmLock(id, () => withEquityLock(api, true, async () => {
        api.journals.invalidateListCache();
        const matches = (await api.journals.listAllWithPostings()).filter(j =>
          j.registered && !j.is_deleted && j.operation_type === "TRANSACTION" && j.operations_id === id);
        if (matches.length !== 1) {
          api.transactions.invalidateItemCache(id);
          const fresh = await api.transactions.get(id).catch(() => undefined);
          if (fresh?.id === id && !fresh.is_deleted && fresh.status === "PROJECT") return toolError({
            category: "transaction_not_confirmed",
            error: `Transaction ${id} is not confirmed (status PROJECT), so there is nothing to invalidate. Nothing was changed. ` +
              (salaryPaymentEvidence(fresh).explicitSalary
                ? "It says it is a salary payment, so keep it: the owner links it to the payroll calculation in e-arveldaja (Personnel → Salary calculation; Estonian: Personal → Väljamaksete " +
                  "arvestus); a duplicate CAMT row is removed only with cleanup_camt_possible_duplicate, any other correction is made in the e-arveldaja UI."
                : "To remove it, use delete_transaction directly (a row that may be a salary payment is kept by that tool)."),
          });
          return toolError({
            category: "transaction_journal_unverified",
            error: "Cannot identify one registered journal for this transaction. Check the linked entries before reversal. Nothing was changed.",
          });
        }
        const equity = await evaluateJournalRemoval(api, matches[0]!, "invalidate_transaction", id, flags, runtime);
        if (!equity.ok) return toolError(equity.refusal);
        return lifecycleHandler("invalidate_transaction", "Invalidated", "transaction",
          key => api.transactions.invalidate(key), equity.exceptions)({ id });
      })));

  // Single and batch deletes share the same fresh read, lock and audit evidence.
  const deleteDraft = (id: number, reason?: string) => api.transactions.withConfirmLock(id, async () => {
    const tool = reason === undefined ? "delete_transaction" : "batch_delete_transactions";
    let existing: Transaction;
    try {
      api.transactions.invalidateItemCache(id);
      existing = await api.transactions.get(id);
    } catch (error) {
      return { status: isNotFoundHttpError(error) ? "skipped_missing" as const : "lookup_failed" as const,
        error: error instanceof Error ? error.message : String(error), cause: error };
    }
    if (existing.id !== id || existing.status !== "PROJECT" || (existing.is_deleted !== undefined && existing.is_deleted !== false)) {
      if (existing.id === id && existing.status === "CONFIRMED") {
        return { status: "skipped_confirmed" as const, error: "Transaction is CONFIRMED. Review the registered entry before any reversal." };
      }
      return { status: "failed" as const, error: "Cannot verify a live PROJECT transaction with the requested ID. Refresh the transaction before continuing." };
    }
    // B5: a salary payment stays for linking to the payroll calculation in e-arveldaja.
    const salary = await salaryDeleteCheck(api, existing);
    if (salary.refusal) return { status: "held_salary_payment" as const, error: String(salary.refusal.error), refusal: salary.refusal };
    const details = { reason, snapshot: existing };
    const auditWarning = (saved: boolean) => saved === false
      ? { audit_warning: "Audit log write failed. Record the transaction ID, reason and outcome manually. Do not retry the deletion based on this warning." }
      : {};
    let raw;
    try {
      raw = await api.transactions.delete(id);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!isMutationIndeterminate(error)) return { status: "failed" as const, error: message, cause: error };
      const saved = logAudit({
        tool, action: "MUTATION_INDETERMINATE", entity_type: "transaction", entity_id: id,
        summary: `Delete of transaction ${id} is indeterminate`,
        details: { ...details, operation: "delete", mutation_may_have_occurred: true, next_action: `Freshly read transaction ${id} before retrying.` },
      });
      return { status: "indeterminate" as const, may_have_occurred: true as const, error: message, ...auditWarning(saved) };
    }
    const saved = logAudit({ tool, action: "DELETED", entity_type: "transaction", entity_id: id,
      summary: `Deleted transaction ${id}`, details });
    return { status: "deleted" as const, raw, ...auditWarning(saved) };
  });

  registerTool(server, "delete_transaction", "Delete a live PROJECT transaction after checking its current status.", idParam.shape,
    { ...destructive, title: "Delete Transaction" }, async ({ id }) => {
      const result = await deleteDraft(id);
      const warning = "audit_warning" in result ? { audit_warning: result.audit_warning } : {};
      if (result.status === "held_salary_payment") return toolError({ ...result.refusal, id, entity: "transaction" });
      if (result.status !== "deleted") {
        const unknown = result.status === "indeterminate";
        return toolError({ error: result.error, id, entity: "transaction", mutation_may_have_occurred: unknown, ...warning,
          ...(unknown ? { category: "mutation_indeterminate", retry: "never", next_action: "Read the transaction again before any further action." } : {}) });
      }
      return toolResponse({ action: "deleted", entity: "transaction", id, message: `Deleted transaction ${id}.`, raw: result.raw, extra: warning });
    });

  registerTool(server, "batch_delete_transactions",
    "Delete multiple PROJECT transactions. IRREVERSIBLE. CONFIRMED rows are skipped; lookup failures and indeterminate outcomes are reported per ID.",
    {
      ids: z.array(z.number().int().positive()).min(1).max(500).describe("Transaction IDs (positive integers, 1-500 entries)"),
      reason: z.string().min(1).max(500).describe("Short audit note for the batch delete. Required, max 500 chars."),
    },
    { ...destructive, title: "Batch Delete Transactions" },
    async ({ ids, reason }) => {
      const unique = [...new Set(ids)];
      const results: Array<{
        id: number;
        status: "deleted" | "skipped_confirmed" | "skipped_missing" | "lookup_failed" | "failed" | "indeterminate" | "held_salary_payment";
        error?: string;
        may_have_occurred?: true;
        audit_warning?: string;
        category?: string;
        next_action?: string;
      }> = [];
      let stoppedEarly: RateLimitBatchStop | undefined;
      for (const [index, id] of unique.entries()) {
        if (stopBeforeNextItem(unique.length - index, "transactions")) break;
        const { cause, ...result } = { cause: undefined, ...await deleteDraft(id, reason) };
        results.push(result.status === "deleted" ? { id, status: "deleted", audit_warning: result.audit_warning }
          : result.status === "held_salary_payment"
            ? { id, status: result.status, error: result.error, category: String(result.refusal.category), next_action: String(result.refusal.next_action) }
            : { id, ...result });
        if (isRateLimitCooldownError(cause)) {
          stoppedEarly = rateLimitBatchStop(cause, unique.slice(index + 1));
          break;
        }
      }
      const deleted = results.filter(r => r.status === "deleted").length;
      const skipped = results.filter(r => r.status === "skipped_confirmed" || r.status === "skipped_missing").length;
      const lookupFailed = results.filter(r => r.status === "lookup_failed").length;
      const failed = results.filter(r => r.status === "failed").length;
      const indeterminate = results.filter(r => r.status === "indeterminate").length;
      const held = results.filter(r => r.status === "held_salary_payment").length;
      return {
        content: [{
          type: "text",
          text: toMcpJson({
            requested: unique.length,
            deleted_count: deleted,
            skipped_count: skipped,
            lookup_failed_count: lookupFailed,
            failed_count: failed,
            indeterminate_count: indeterminate,
            held_count: held,
            reason,
            ...(stoppedEarly ? { stopped_early: stoppedEarly } : {}),
            results,
          }),
        }],
      };
    });
}
