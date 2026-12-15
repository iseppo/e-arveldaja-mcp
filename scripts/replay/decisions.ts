/**
 * Normalised dry-run decisions of the bank tools: what would be written, what
 * is skipped (with its reason and the records that book it), what is held
 * (with its code and counterpart ids). Plan handles, file references and other
 * per-process values are dropped, so a recorded live dry run, a capture run
 * and a replay of the same books compare equal.
 *
 * Each row is classified once, by its actual status, from one authoritative
 * list of the presenter (the envelope that is the tool's own decision), and
 * keeps the identity that makes the decision: source row, matched transaction
 * and journal ids, and the intended action including which leg of a pair is
 * kept or deleted. A changed duplicate, a changed counterpart or a changed
 * action is a row difference, not only a count difference.
 */
import { CROSS_SOURCE_AMBIGUOUS } from "../../src/camt/day-reconciliation.js";
import { CAMT_HELD_NEW_ROW_CODES } from "../../src/camt/projection.js";

export interface Hold {
  /** Source-row identity; labels.json matches on `row` and `code`. */
  row: string;
  code: string;
  /** Counterpart ids and nested reasons; part of the comparison, not of label matching. */
  detail?: string;
}

export interface Decisions {
  /** Headline numbers as the tool reports them: write actions / skip / hold. */
  counts: { create: number; skip: number; hold: number };
  /** Intended writes: creates, confirmations and planned deletions. */
  creates: string[];
  skips: string[];
  holds: Hold[];
  /** Set when the tool answered with an error instead of a dry run. */
  error?: string;
}

type Obj = Record<string, unknown>;

const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const arr = (value: unknown): Obj[] => Array.isArray(value) ? value.filter(isObj) : [];
/** Exact text: a whitespace-only change is a change (stored descriptions, reasons). */
const str = (value: unknown): string => value === undefined || value === null ? "" : String(value);
const num = (value: unknown): number => typeof value === "number" ? value : 0;
const ids = (value: unknown): string => Array.isArray(value) ? `[${value.map(str).join(",")}]` : "[]";

/** `name=value` pairs of the present values, in the given order. */
function fields(row: Obj, names: string[]): string {
  return names.flatMap(name => {
    const value = row[name];
    if (value === undefined || value === null || value === "") return [];
    const list = Array.isArray(value) && !value.some(item => typeof item === "object" && item !== null);
    return [`${name}=${list ? ids(value) : typeof value === "object" ? JSON.stringify(value) : str(value)}`];
  }).join(" ");
}

/** The merged entry points wrap the delegated tool's payload in `result`. */
export function unwrapPayload(payload: unknown): Obj {
  if (!isObj(payload)) return {};
  if (typeof payload.delegated_tool === "string" && isObj(payload.result)) return payload.result;
  return payload;
}

/** The decision payload a route answers with: the normaliser that reads it. */
type InnerShape = "camt" | "wise" | "inter_account" | "exact_match" | "lightyear_trades" | "lightyear_distributions";

/**
 * What a case's tool and mode must answer with: the merged entry point's
 * wrapper (entry point, mode and delegated tool, as src/tools/camt-import.ts
 * and src/tools/bank-reconciliation.ts emit them), or none for a granular
 * tool, and the inner payload shape. Validation and normalisation both follow
 * the requested route, never the payload's own fields, so a recording of
 * another workflow cannot pass as this one.
 */
interface Route {
  wrapper?: { entry: string; mode: string; delegate: string };
  inner: InnerShape;
}

export function routeOf(tool: string, mode: string | undefined): Route | null {
  switch (tool) {
    case "process_camt053":
      return mode === "dry_run" ? { wrapper: { entry: tool, mode, delegate: "import_camt053" }, inner: "camt" } : null;
    case "reconcile_bank_transactions":
      if (mode === "dry_run_auto_confirm") return { wrapper: { entry: tool, mode, delegate: "auto_confirm_exact_matches" }, inner: "exact_match" };
      if (mode === "inter_account_dry_run") return { wrapper: { entry: tool, mode, delegate: "reconcile_inter_account_transfers" }, inner: "inter_account" };
      return null;
    case "import_camt053": return { inner: "camt" };
    case "import_wise_transactions": return { inner: "wise" };
    case "reconcile_inter_account_transfers": return { inner: "inter_account" };
    case "auto_confirm_exact_matches": return { inner: "exact_match" };
    case "book_lightyear_trades": return { inner: "lightyear_trades" };
    case "book_lightyear_distributions": return { inner: "lightyear_distributions" };
    default: return null;
  }
}

/** The route's inner payload: the wrapper's `result`, or the payload itself for a granular tool. */
function innerPayload(route: Route, payload: unknown): Obj {
  if (!isObj(payload)) return {};
  if (!route.wrapper) return payload;
  return isObj(payload.result) ? payload.result : {};
}

/** Wrapper problems of a payload against its route (empty = the requested tool, mode and delegate). */
function routeProblems(route: Route, payload: unknown): string[] {
  if (!isObj(payload)) return ["payload is not an object"];
  const wrapper = route.wrapper;
  if (!wrapper) {
    return "delegated_tool" in payload || "recommended_entry_point" in payload
      ? [`a merged entry point's wrapper (${JSON.stringify(payload.recommended_entry_point ?? null)} → ${JSON.stringify(payload.delegated_tool ?? null)}) answered a granular case`]
      : [];
  }
  const problems: string[] = [];
  if (payload.recommended_entry_point !== wrapper.entry) {
    problems.push(`recommended_entry_point is ${JSON.stringify(payload.recommended_entry_point ?? null)}, not ${wrapper.entry}`);
  }
  if (payload.mode !== wrapper.mode) problems.push(`wrapper mode is ${JSON.stringify(payload.mode ?? null)}, not ${wrapper.mode}`);
  if (payload.delegated_tool !== wrapper.delegate) problems.push(`delegated_tool is ${JSON.stringify(payload.delegated_tool ?? null)}, not ${wrapper.delegate}`);
  if (!isObj(payload.result)) problems.push("wrapper result missing");
  return problems;
}

function holdCode(row: Obj, fallback: string): string {
  const parts = [str(row.code), str(row.skip_code), str(row.review_code)].filter(Boolean);
  return [...new Set(parts)].join(":") || fallback;
}

// --- CAMT (process_camt053 / import_camt053) ---------------------------------
//
// Only the full envelope (detail="full") is read: every row not created is in
// execution.skipped with its duplicate and journal ids. The slim envelope drops
// the journal ids of a proven-duplicate skip, so a case must ask for
// detail="full" (dryRunProblem) and a slim payload fails the shape check.
// execution.needs_review is the authoritative hold list: the hold count is its
// length, reconciled per category against the summary counters
// (payloadProblems). A held row is "not created" (skip, as the tool's
// skipped_count counts it) AND held: two decisions.

/** src/camt/presenter.ts isHeldNewRow: a nonquiet held new row (counted in held_new_row_count). */
const isHeldNewRow = (row: Obj): boolean => row.skip_code === CROSS_SOURCE_AMBIGUOUS
  ? row.quiet_cross_source !== true
  : typeof row.skip_code === "string" && CAMT_HELD_NEW_ROW_CODES.includes(row.skip_code);

const camtKey = (row: Obj) => `${str(row.date)} ${str(row.amount)} ${str(row.bank_reference)}`;

function camtSkipCode(row: Obj): string {
  return str(row.skip_code) || str(row.review_code)
    || (row.allocation_unverified === true ? "allocation_unverified" : row.review_note !== undefined ? "camt_partial_legacy_import" : "duplicate");
}

function camtSkip(row: Obj, existing: unknown): string {
  const ack = isObj(row.acknowledgement) ? row.acknowledgement : undefined;
  const detail = [
    `dup=${ids(existing)}`,
    row.journal_ids !== undefined ? `journals=${ids(row.journal_ids)}` : "",
    fields(row, ["movement_identity", "direction"]),
    isObj(row.acknowledged_review) ? `acknowledged=${str(row.acknowledged_review.review_code)}${ids(row.acknowledged_review.journal_ids)}` : "",
    ack ? `ack=${str(ack.review_code)}${ids(ack.journal_ids)}${ack.refused === true ? " refused" : ""}` : "",
    isObj(row.inter_account_transfer) ? `transfer_to=${str(row.inter_account_transfer.counterparty_dimension_id)}` : "",
    row.candidate_client_ids !== undefined ? `clients=${ids(row.candidate_client_ids)}` : "",
  ].filter(Boolean).join(" ");
  return `${camtKey(row)} :: ${camtSkipCode(row)} ${detail}${row.reason !== undefined ? ` :: ${str(row.reason)}` : ""}`;
}

function camt(result: Obj): Decisions {
  const execution = isObj(result.execution) ? result.execution : {};
  const summary = isObj(result.summary) ? result.summary : {};
  const skips = arr(execution.skipped).map(row => camtSkip(row, row.duplicate_transaction_ids));
  const holds = arr(execution.needs_review).map(row => ({
    row: camtKey(row),
    code: holdCode(row, "needs_review"),
    detail: [
      row.duplicate_transaction_ids !== undefined ? `dup=${ids(row.duplicate_transaction_ids)}` : "",
      row.journal_ids !== undefined ? `journals=${ids(row.journal_ids)}` : "",
      row.existing_transactions !== undefined ? `existing=${ids(arr(row.existing_transactions).map(match => match.id))}` : "",
      row.candidate_client_ids !== undefined ? `clients=${ids(row.candidate_client_ids)}` : "",
      fields(row, ["direction", "type", "source_direction", "movement_identity", "recommended_default_action"]),
    ].filter(Boolean).join(" "),
  }));
  return {
    counts: { create: num(summary.created_count), skip: num(summary.skipped_count), hold: holds.length },
    // What the executor writes: cash side (type / source_direction), client, source identity and the stored text.
    creates: arr(execution.results).map(row => [
      camtKey(row),
      fields(row, ["status", "type", "source_direction", "currency", "ref_number", "counterparty", "clients_id", "client_match"]),
      `stored=${JSON.stringify(str(row.stored_description) || str(row.description))}`,
      isObj(row.inter_account_transfer) ? `transfer_to=${str(row.inter_account_transfer.counterparty_dimension_id)}` : "",
    ].filter(Boolean).join(" ")),
    skips,
    holds,
  };
}

// --- Wise -------------------------------------------------------------------
//
// A dry run lists already-booked rows only in skipped_details groups (per-row
// ledger ids in `records`) and already_journalized_rows; every other skip is
// itemised in execution.skipped. One entry per Wise id, merged from all three.

function wise(result: Obj): Decisions {
  const execution = isObj(result.execution) ? result.execution : {};
  const summary = isObj(result.summary) ? result.summary : {};
  const byId = new Map<string, string[]>();
  const add = (id: string, part: string) => byId.set(id, [...(byId.get(id) ?? []), part]);
  const itemisedReasons = new Map<string, number>();
  for (const row of arr(execution.skipped)) {
    add(str(row.wise_id), `${str(row.reason)}`);
    itemisedReasons.set(str(row.reason), (itemisedReasons.get(str(row.reason)) ?? 0) + 1);
  }
  const groupLeftovers: string[] = [];
  for (const group of arr(result.skipped_details)) {
    const records = arr(group.records);
    for (const record of records) add(str(record.wise_id), `${str(group.reason)} → ${str(record.record_id)}`);
    const itemised = itemisedReasons.get(str(group.reason)) ?? 0;
    const leftover = num(group.count) - records.length - itemised;
    if (leftover !== 0) groupLeftovers.push(`(not itemised) ${str(group.reason)} ×${leftover} sample=${ids(group.sample_ids)}`);
  }
  for (const row of arr(execution.already_journalized_rows)) {
    add(str(row.wise_id), `journal ${str(row.existing_journal_id)} ${fields(row, ["date", "booked_amount", "booked_currency", "source_direction"])}`);
  }
  const skips = [...[...byId].map(([id, parts]) => `${id} :: ${[...new Set(parts)].sort().join(" | ")}`), ...groupLeftovers];
  return {
    counts: { create: num(summary.created), skip: num(summary.skipped), hold: num(summary.needs_review) },
    // Every field the executor writes or confirms with: direction, the counterparty dimension and
    // flow target, the posting account and the confirmation allocations.
    creates: arr(execution.commands).map(command => `${str(command.action)} ${str(command.wise_id)} ${fields(command, [
      "row_key", "date", "transaction_type", "source_direction", "booked_amount", "booked_currency", "wise_dimension_id", "depends_on",
      "counterpart_dimension_id", "flow_source_dimension_id", "flow_target_dimension_id", "posting_account_id", "posting_dimension_id",
      "wise_client_id", "ownership_basis", "client_update", "fx",
    ])}${arr(command.confirmation_distribution).map(item => ` allocate=${fields(item, ["related_table", "related_id", "related_sub_id", "amount"])}`).join("")}${
      isObj(command.create_payload) ? ` create=${fields(command.create_payload, [
        "accounts_dimensions_id", "clients_id", "type", "amount", "cl_currencies_id", "currency_rate", "date", "ref_number", "bank_account_name", "description",
      ])}` : ""}`.trim()),
    skips,
    // WiseTransferReview (src/wise/types.ts): the counterpart evidence, the journals the
    // owner must check or acknowledge, and the fee disposition.
    holds: arr(execution.needs_review).map(row => ({
      row: str(row.wise_id),
      code: holdCode(row, "needs_review"),
      detail: fields(row, [
        "source_verified", "target_verified", "counterpart_candidate_dimension_ids", "evidence_transaction_ids",
        "candidate_journal_ids", "journal_id", "required_acknowledgement_ids", "uncertain_journal_ids", "unacknowledged_journal_ids",
        "ledger_transaction_ids", "fee_held_journal_ids", "fee_leg_journal_ids", "unbooked_fee",
      ]),
    })),
  };
}

// --- Inter-account reconciliation --------------------------------------------

function interAccount(result: Obj): Decisions {
  const summary = isObj(result.summary) ? result.summary : {};
  const creates = [
    ...arr(result.pairs).map(row => `pair ${fields(row, ["outgoing_transaction_id", "incoming_transaction_id", "amount", "date_out", "date_in",
      "from_dimension_id", "to_dimension_id", "status", "kept_side", "incoming_action", "outgoing_action", "registration_journal_id"])}`),
    ...arr(result.one_sided).map(row => `one_sided ${fields(row, ["transaction_id", "type", "amount", "currency", "amount_eur", "date",
      "source_dimension_id", "target_dimension_id", "status"])}`),
  ];
  const skips: string[] = [];
  for (const row of arr(result.already_handled)) {
    const proposal = isObj(row.mirror_proposal) ? row.mirror_proposal : undefined;
    const base = fields(row, ["transaction_id", "amount", "date", "currency", "source_dimension_id", "target_dimension_id", "existing_journal_id"]);
    // A proposal without next_action is in this plan (delete_proposed_mirrors): a write.
    if (proposal && row.next_action === undefined) {
      creates.push(`delete_mirror ${base} counterpart=${str(proposal.counterpart_transaction_id)} journal=${str(proposal.journal_id)}`);
    } else {
      skips.push(`${base}${proposal ? ` :: mirror_proposal counterpart=${str(proposal.counterpart_transaction_id)} journal=${str(proposal.journal_id)}` : ""}`);
    }
  }
  const holds: Hold[] = [];
  for (const row of arr(result.ambiguous_pairs)) {
    holds.push({ row: `tx ${str(row.outgoing_transaction_id)} ${str(row.amount)} ${str(row.date_out)}`, code: holdCode(row, "ambiguous_pairs"),
      detail: fields(row, ["from_dimension_id", "candidate_incoming_transaction_ids", "candidate_incoming_dimension_ids"]) });
  }
  for (const [list, names] of [
    ["ambiguous_refless", ["currency", "amount_eur"]],
    ["cross_currency_review", ["amount_out", "amount_in"]],
    ["errors", ["journal_id", "account_number"]],
  ] as const) {
    for (const row of arr(result[list])) {
      holds.push({ row: `tx ${ids(row.transaction_ids)} ${str(row.amount)} ${str(row.date)}`.trim(), code: holdCode(row, list), detail: fields(row, [...names]) });
    }
  }
  return {
    counts: {
      create: num(summary.matched_pairs) + num(summary.matched_one_sided) + num(summary.mirror_deletions_planned),
      skip: num(summary.skipped_already_handled),
      hold: num(summary.skipped_ambiguous) + num(summary.needs_review_ambiguous_refless) + num(summary.needs_review_cross_currency) + num(summary.error_count),
    },
    creates,
    skips,
    holds,
  };
}

// --- Exact-match confirmation -------------------------------------------------
//
// `results` holds would_confirm rows AND blocked_duplicate_suspect rows (a
// hold); `errors` holds the dry run's skipped rows; third_party_payer_reviews is
// the review list (execution.needs_review repeats it and is not read).

function exactMatch(result: Obj): Decisions {
  const summary = isObj(result.summary) ? result.summary : {};
  const creates: string[] = [];
  const holds: Hold[] = [];
  for (const row of arr(result.results)) {
    const status = str(row.status);
    if (status === "would_confirm" || status === "confirmed") {
      const match = isObj(row.match) ? row.match : {};
      const postings = arr(row.possible_duplicate_postings).map(suspect => str(suspect.journal_id)).filter(Boolean);
      // The presented amount and date (presenter.ts renderExactMatchPayload) are part of the confirmation.
      creates.push(`${str(row.transaction_id)} ${status} ${str(match.type)}:${str(match.id)} ${fields(row, ["amount", "date"])} ${fields(match, ["number", "auto_confirm_rule", "matched_document_reference"])}${
        row.fx_difference !== undefined ? ` fx=${JSON.stringify(row.fx_difference)}` : ""}${postings.length ? ` possible_duplicate_journals=[${postings.join(",")}]` : ""}`.trim());
    } else {
      holds.push({ row: str(row.transaction_id), code: status || "unknown_status", detail: fields(row, ["conflicting_journal_ids"]) });
    }
  }
  for (const row of arr(result.third_party_payer_reviews)) {
    holds.push({
      row: str(row.transaction_id),
      code: `third_party_payer_review:${str(row.reason)}`,
      detail: fields(row, ["invoice_type", "invoice_id", "transaction_clients_id", "invoice_clients_id", "amount", "currency"]),
    });
  }
  const blocked = arr(result.results).filter(row => !["would_confirm", "confirmed"].includes(str(row.status))).length;
  return {
    counts: { create: num(summary.auto_confirmed), skip: num(summary.skipped), hold: num(summary.third_party_payer_reviews) + blocked },
    creates,
    skips: arr(result.errors).map(row => `${str(row.transaction_id)} :: ${fields(row, ["journal_id", "accounting_status"])} ${str(row.reason)}`.trim()),
    holds,
  };
}

// --- Lightyear -----------------------------------------------------------------

function lightyear(tool: string, result: Obj): Decisions {
  const creates: string[] = [];
  const holds: Hold[] = [];
  for (const row of arr(result.results)) {
    const key = `${str(row.reference)} ${str(row.ticker)} ${str(row.type)} ${str(row.date)}`;
    const status = str(row.status);
    if (status === "skipped" || status === "manual_review" || status.includes("review")) {
      const reason = isObj(row.review_reason) ? row.review_reason : undefined;
      const code = reason ? `${status}:${str(reason.code)}`
        : str(row.review_code) || str(row.code) || (/empty Reference/.test(str(row.skip_reason)) ? "reference_missing" : status);
      holds.push({ row: key, code, detail: [fields(row, ["candidate_journal_ids"]), str(row.skip_reason)].filter(Boolean).join(" :: ") });
    } else {
      creates.push(`${key} ${status} ${fields(row, ["eur_amount", "net_eur", "gross_eur", "tax_eur", "cost_basis", "gain_loss"])}`.trim());
    }
  }
  const skips = arr(result.duplicate_refs).map(row => `${str(row.reference)} ${str(row.ticker)} ${str(row.date)} :: duplicate`);
  const trades = tool === "book_lightyear_trades";
  return {
    counts: {
      create: trades ? num(result.created) : num(result.new_entries),
      skip: num(result.duplicates_skipped),
      hold: trades ? num(result.skipped) : num(result.review_required),
    },
    creates,
    skips,
    holds,
  };
}

/** The dry-run tools the normaliser reads; a case naming any other tool is refused before it runs. */
export const NORMALISED_TOOLS: readonly string[] = [
  "process_camt053",
  "import_camt053",
  "import_wise_transactions",
  "reconcile_inter_account_transfers",
  "reconcile_bank_transactions",
  "auto_confirm_exact_matches",
  "book_lightyear_trades",
  "book_lightyear_distributions",
];

/** Throws unless every case names a tool the normaliser reads. */
export function assertNormalisedTools(cases: ReadonlyArray<{ id: string; tool: string }>): void {
  const unknown = cases.filter(item => !NORMALISED_TOOLS.includes(item.tool));
  if (unknown.length) throw new Error(`Cases name tools without a decision normaliser: ${unknown.map(item => `${item.id} (${item.tool})`).join(", ")}`);
}

/**
 * Why a case's arguments are not an explicit dry run, or null when they are.
 * process_camt053 defaults to parse and reconcile_bank_transactions to
 * suggest, so both need the dry-run mode spelled out; the rest must not ask
 * to execute.
 */
export function dryRunProblem(tool: string, args: Record<string, unknown>): string | null {
  switch (tool) {
    case "process_camt053":
      if (args.mode !== "dry_run") return `mode must be "dry_run" (got ${JSON.stringify(args.mode ?? null)})`;
      return camtDetailProblem(args);
    case "reconcile_bank_transactions":
      return args.mode === "dry_run_auto_confirm" || args.mode === "inter_account_dry_run" ? null
        : `mode must be "dry_run_auto_confirm" or "inter_account_dry_run" (got ${JSON.stringify(args.mode ?? null)})`;
    case "import_camt053":
      return args.execute === undefined || args.execute === false ? camtDetailProblem(args) : `execute must be false or absent (got ${JSON.stringify(args.execute)})`;
    case "import_wise_transactions":
    case "reconcile_inter_account_transfers":
    case "auto_confirm_exact_matches":
      return args.execute === undefined || args.execute === false ? null : `execute must be false or absent (got ${JSON.stringify(args.execute)})`;
    case "book_lightyear_trades":
    case "book_lightyear_distributions":
      return args.dry_run === undefined || args.dry_run === true ? null : `dry_run must be true or absent (got ${JSON.stringify(args.dry_run)})`;
    default:
      return `no decision normaliser for ${tool}`;
  }
}

/** The slim CAMT envelope omits the journal ids of skipped rows: a case asks for the full one. */
function camtDetailProblem(args: Record<string, unknown>): string | null {
  return args.detail === "full" ? null
    : `detail must be "full" (got ${JSON.stringify(args.detail ?? null)}): the compact envelope omits the journal ids of skipped rows`;
}

/** Throws unless every case is an explicit dry run of a normalised tool. */
export function assertDryRunCases(cases: ReadonlyArray<{ id: string; tool: string; args: Record<string, unknown> }>): void {
  const problems = cases.flatMap(item => {
    const problem = dryRunProblem(item.tool, item.args);
    return problem ? [`${item.id} (${item.tool}): ${problem}`] : [];
  });
  if (problems.length) throw new Error(`Cases that are not explicit dry runs: ${problems.join("; ")}`);
}

const isNum = (value: unknown) => typeof value === "number" && Number.isFinite(value);

/**
 * Shape problems of a successful dry-run payload (empty = accepted): the dry-run
 * mode, the lists the normaliser reads, and the headline counts against them.
 * An unrelated or truncated answer would otherwise normalise to three zeros.
 */
export function payloadProblems(tool: string, mode: string | undefined, payload: unknown): string[] {
  const route = routeOf(tool, mode);
  if (!route) return [`no decision normaliser for ${tool}${mode !== undefined ? ` mode ${mode}` : ""}`];
  const problems = routeProblems(route, payload);
  const result = innerPayload(route, payload);
  const need = (ok: boolean, message: string) => { if (!ok) problems.push(message); };
  need(result.mode === "DRY_RUN", `mode is ${JSON.stringify(result.mode ?? null)}, not DRY_RUN`);
  const summary = isObj(result.summary) ? result.summary : undefined;
  const execution = isObj(result.execution) ? result.execution : undefined;
  if (route.inner === "camt") {
    need(summary !== undefined && ["created_count", "skipped_count"].every(name => isNum(summary[name])), "summary counts missing");
    need(execution !== undefined && Array.isArray(execution.results) && Array.isArray(execution.needs_review), "execution lists missing");
    need(execution === undefined || Array.isArray(execution.skipped),
      "execution.skipped missing: the compact envelope omits the journal ids of skipped rows; record the case with detail=\"full\"");
    if (summary && execution && Array.isArray(execution.skipped)) {
      need(execution.skipped.length === summary.skipped_count, `skipped_count ${str(summary.skipped_count)} ≠ ${execution.skipped.length} listed rows`);
      need(!Array.isArray(execution.results) || execution.results.length === summary.created_count, "created_count ≠ listed results");
    }
    if (summary && execution && Array.isArray(execution.needs_review)) {
      // The review list is authoritative; every category the summary counts must match its rows.
      const reviews = arr(execution.needs_review);
      const possible = reviews.filter(row => Array.isArray(row.existing_transactions)).length;
      const journal = reviews.filter(row => row.code === "camt_journal_review").length;
      const held = reviews.filter(row => row.code === "camt_held_row").length;
      need(reviews.length === execution.needs_review.length, "a needs_review entry is not an object");
      need(possible === num(summary.possible_duplicate_count), `possible_duplicate_count ${str(summary.possible_duplicate_count)} ≠ ${possible} listed reviews`);
      need(journal === num(summary.journal_review_count), `journal_review_count ${str(summary.journal_review_count)} ≠ ${journal} listed reviews`);
      if (Array.isArray(execution.skipped)) {
        // held_new_row_count is exactly the nonquiet held subset of the skipped rows
        // (src/camt/presenter.ts isHeldNewRow; the key is absent at zero). The
        // camt_held_row reviews add the quiet cross-source skips that still need
        // review after the balance check, so they lie between the two.
        const skipped = arr(execution.skipped);
        const nonquiet = skipped.filter(isHeldNewRow).length;
        const quiet = skipped.filter(row => row.quiet_cross_source === true).length;
        need(nonquiet === 0 ? summary.held_new_row_count === undefined : summary.held_new_row_count === nonquiet,
          `held_new_row_count ${str(summary.held_new_row_count ?? "absent")} ≠ ${nonquiet} nonquiet held rows in execution.skipped`);
        need(held >= nonquiet && held <= nonquiet + quiet,
          `${held} listed camt_held_row reviews outside ${nonquiet}..${nonquiet + quiet} (nonquiet held rows .. plus quiet cross-source skips)`);
      }
    }
  } else if (route.inner === "wise") {
    need(summary !== undefined && ["created", "skipped", "needs_review"].every(name => isNum(summary[name])), "summary counts missing");
    need(execution !== undefined && Array.isArray(execution.commands) && Array.isArray(execution.needs_review), "execution lists missing");
    need(Array.isArray(result.skipped_details), "skipped_details missing");
    if (summary && execution && Array.isArray(execution.needs_review)) need(execution.needs_review.length === summary.needs_review, "needs_review count ≠ listed rows");
    if (summary && Array.isArray(result.skipped_details)) {
      const grouped = arr(result.skipped_details).reduce((sum, group) => sum + num(group.count), 0);
      need(grouped === summary.skipped, `skipped ${str(summary.skipped)} ≠ ${grouped} grouped rows`);
    }
  } else if (route.inner === "inter_account") {
    const lists: Array<[string, string]> = [["pairs", "matched_pairs"], ["one_sided", "matched_one_sided"], ["ambiguous_pairs", "skipped_ambiguous"],
      ["already_handled", "skipped_already_handled"], ["ambiguous_refless", "needs_review_ambiguous_refless"], ["cross_currency_review", "needs_review_cross_currency"], ["errors", "error_count"]];
    for (const [list, count] of lists) {
      need(Array.isArray(result[list]), `${list} missing`);
      need(summary !== undefined && isNum(summary[count]), `summary.${count} missing`);
      if (summary && Array.isArray(result[list])) need((result[list] as unknown[]).length === summary[count], `${count} ≠ listed ${list}`);
    }
  } else if (route.inner === "exact_match") {
    need(summary !== undefined && ["auto_confirmed", "skipped", "third_party_payer_reviews"].every(name => isNum(summary[name])), "summary counts missing");
    for (const list of ["results", "errors", "third_party_payer_reviews"]) need(Array.isArray(result[list]), `${list} missing`);
    if (summary && Array.isArray(result.results)) {
      need(arr(result.results).filter(row => row.status === "would_confirm").length === summary.auto_confirmed, "auto_confirmed ≠ would_confirm rows");
    }
    if (summary && Array.isArray(result.errors)) need(result.errors.length === summary.skipped, "skipped ≠ listed errors");
    if (summary && Array.isArray(result.third_party_payer_reviews)) need(result.third_party_payer_reviews.length === summary.third_party_payer_reviews, "third_party_payer_reviews count ≠ listed rows");
  } else if (route.inner === "lightyear_trades") {
    for (const name of ["created", "skipped", "duplicates_skipped"]) need(isNum(result[name]), `${name} missing`);
    need(Array.isArray(result.results) && Array.isArray(result.duplicate_refs), "results or duplicate_refs missing");
    if (Array.isArray(result.duplicate_refs)) need(result.duplicate_refs.length === result.duplicates_skipped, "duplicates_skipped ≠ duplicate_refs");
  } else {
    for (const name of ["new_entries", "review_required", "duplicates_skipped"]) need(isNum(result[name]), `${name} missing`);
    need(Array.isArray(result.results), "results missing");
    if (Array.isArray(result.results)) {
      need(arr(result.results).filter(row => row.status === "manual_review").length === result.review_required, "review_required ≠ manual_review rows");
    }
  }
  return problems;
}

/** Normalised decisions; an error answer keeps its code in `error` (callers treat it as failed evidence). */
export function normalizeDecisions(tool: string, mode: string | undefined, isError: boolean, payload: unknown): Decisions {
  if (isError) {
    const result = unwrapPayload(payload);
    const code = str(result.error_code) || str(result.code) || str(result.category) || str(result.error) || "error";
    return { counts: { create: 0, skip: 0, hold: 0 }, creates: [], skips: [], holds: [], error: code };
  }
  const route = routeOf(tool, mode);
  if (!route) throw new Error(`No decision normaliser for ${tool}${mode !== undefined ? ` mode ${mode}` : ""}`);
  const result = innerPayload(route, payload);
  switch (route.inner) {
    case "camt": return camt(result);
    case "wise": return wise(result);
    case "inter_account": return interAccount(result);
    case "exact_match": return exactMatch(result);
    case "lightyear_trades": return lightyear("book_lightyear_trades", result);
    case "lightyear_distributions": return lightyear("book_lightyear_distributions", result);
  }
}

const holdText = (hold: Hold) => `${hold.row} [${hold.code}]${hold.detail ? ` ${hold.detail}` : ""}`;

/** Row-level differences between two decision sets (empty = identical). */
export function diffDecisions(expected: Decisions, actual: Decisions): string[] {
  const out: string[] = [];
  out.push(...diffCounts(expected, actual));
  const lists: Array<[string, string[], string[]]> = [
    ["create", expected.creates, actual.creates],
    ["skip", expected.skips, actual.skips],
    ["hold", expected.holds.map(holdText), actual.holds.map(holdText)],
  ];
  for (const [label, before, after] of lists) {
    const remaining = new Map<string, number>();
    for (const item of after) remaining.set(item, (remaining.get(item) ?? 0) + 1);
    for (const item of before) {
      const left = remaining.get(item) ?? 0;
      if (left > 0) remaining.set(item, left - 1);
      else out.push(`- ${label} ${item}`);
    }
    for (const [item, left] of remaining) for (let i = 0; i < left; i++) out.push(`+ ${label} ${item}`);
  }
  return out;
}

/**
 * Headline-count differences (counts-only evidence such as an inbox summary),
 * plus the error status: an error answer is never equal to recorded counts.
 */
export function diffCounts(expected: Decisions, actual: Decisions): string[] {
  const out = expected.error !== actual.error ? [`error: ${expected.error ?? "none"} → ${actual.error ?? "none"}`] : [];
  return [...out, ...(["create", "skip", "hold"] as const)
    .filter(field => expected.counts[field] !== actual.counts[field])
    .map(field => `count ${field}: ${expected.counts[field]} → ${actual.counts[field]}`)];
}

export function holdsByCode(decisions: Decisions): Map<string, number> {
  const counts = new Map<string, number>();
  for (const hold of decisions.holds) counts.set(hold.code, (counts.get(hold.code) ?? 0) + 1);
  return counts;
}
