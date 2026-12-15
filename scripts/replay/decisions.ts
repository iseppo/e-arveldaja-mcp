/**
 * Normalised dry-run decisions of the bank tools: what would be created, what
 * is skipped (with its reason), what is held (with its code). Plan handles,
 * file references and other per-process values are dropped, so a recorded
 * live dry run, a capture run and a replay of the same books compare equal.
 */

export interface Hold {
  row: string;
  code: string;
}

export interface Decisions {
  /** Headline numbers as the tool reports them: create / skip / hold. */
  counts: { create: number; skip: number; hold: number };
  creates: string[];
  skips: string[];
  holds: Hold[];
  /** Set when the tool answered with an error instead of a dry run. */
  error?: string;
}

type Obj = Record<string, unknown>;

const isObj = (value: unknown): value is Obj => typeof value === "object" && value !== null && !Array.isArray(value);
const arr = (value: unknown): Obj[] => Array.isArray(value) ? value.filter(isObj) : [];
const str = (value: unknown): string => value === undefined || value === null ? "" : String(value).trim();
const num = (value: unknown): number => typeof value === "number" ? value : 0;

/** The merged entry points wrap the delegated tool's payload in `result`. */
function unwrap(payload: unknown): Obj {
  if (!isObj(payload)) return {};
  if (typeof payload.delegated_tool === "string" && isObj(payload.result)) return payload.result;
  return payload;
}

function holdCode(row: Obj, fallback: string): string {
  const parts = [str(row.code), str(row.skip_code), str(row.review_code)].filter(Boolean);
  return [...new Set(parts)].join(":") || fallback;
}

function camt(result: Obj): Decisions {
  const execution = isObj(result.execution) ? result.execution : {};
  const summary = isObj(result.summary) ? result.summary : {};
  const key = (row: Obj) => `${str(row.date)} ${str(row.amount)} ${str(row.bank_reference)}`;
  const holds = arr(execution.needs_review).map(row => ({ row: key(row), code: holdCode(row, "needs_review") }));
  return {
    counts: {
      create: num(summary.created_count),
      skip: num(summary.skipped_count),
      hold: num(summary.held_new_row_count) + num(summary.journal_review_count) + num(summary.possible_duplicate_count),
    },
    creates: arr(execution.results).map(key),
    skips: arr(execution.skipped).map(row => `${key(row)} :: ${str(row.skip_code) || str(row.reason)}`),
    holds,
  };
}

function wise(result: Obj): Decisions {
  const execution = isObj(result.execution) ? result.execution : {};
  const summary = isObj(result.summary) ? result.summary : {};
  const skips = [
    ...arr(result.skipped_details).map(group => `${str(group.reason)} ×${num(group.count)}`),
    ...arr(execution.skipped).map(row => `${str(row.wise_id)} :: ${str(row.reason)}`),
    ...arr(execution.already_journalized_rows).map(row => `${str(row.wise_id)} :: journal ${str(row.existing_journal_id)}`),
  ];
  return {
    counts: { create: num(summary.created), skip: num(summary.skipped), hold: num(summary.needs_review) },
    creates: arr(execution.commands).map(command => `${str(command.action)} ${str(command.wise_id)} ${str(command.booked_amount)}`),
    skips,
    holds: arr(execution.needs_review).map(row => ({ row: str(row.wise_id), code: holdCode(row, "needs_review") })),
  };
}

function interAccount(result: Obj): Decisions {
  const rowKey = (row: Obj) => JSON.stringify(Object.fromEntries(Object.entries(row)
    .filter(([name, value]) => /(^|_)id$|ids$|date|amount/.test(name) && (typeof value !== "object" || Array.isArray(value)))
    .sort(([a], [b]) => a.localeCompare(b))));
  const holds: Hold[] = [];
  for (const list of ["ambiguous_pairs", "ambiguous_refless", "cross_currency_review", "errors"]) {
    for (const row of arr(result[list])) holds.push({ row: rowKey(row), code: holdCode(row, list) });
  }
  const creates = [...arr(result.pairs), ...arr(result.one_sided)].map(rowKey);
  return {
    counts: { create: creates.length, skip: arr(result.already_handled).length, hold: holds.length },
    creates,
    skips: arr(result.already_handled).map(rowKey),
    holds,
  };
}

function exactMatch(result: Obj): Decisions {
  const execution = isObj(result.execution) ? result.execution : {};
  const creates = arr(result.results).map(row => {
    const match = isObj(row.match) ? row.match : {};
    return `${str(row.transaction_id)} ${str(row.status)} ${str(match.type)}:${str(match.id)} ${str(match.auto_confirm_rule)}`;
  });
  const holds = [
    ...arr(result.third_party_payer_reviews).map(row => ({ row: str(row.transaction_id), code: holdCode(row, "third_party_payer_review") })),
    ...arr(execution.needs_review).map(row => ({ row: str(row.transaction_id), code: holdCode(row, "needs_review") })),
  ];
  const skipped = arr(execution.skipped).map(row => `${str(row.transaction_id)} :: ${str(row.reason)}`);
  return { counts: { create: creates.length, skip: num(result.skipped), hold: holds.length }, creates, skips: skipped, holds };
}

function lightyear(result: Obj): Decisions {
  const creates: string[] = [];
  const holds: Hold[] = [];
  for (const row of arr(result.results)) {
    const key = `${str(row.reference)} ${str(row.ticker)} ${str(row.type)} ${str(row.date)}`;
    const status = str(row.status);
    if (status === "skipped" || status.includes("review") || row.skip_reason !== undefined) {
      const code = str(row.review_code) || str(row.code) || (/empty Reference/.test(str(row.skip_reason)) ? "reference_missing" : status);
      holds.push({ row: key, code });
    } else creates.push(`${key} ${status}`);
  }
  const skips = arr(result.duplicate_refs).map(row => `${str(row.reference)} ${str(row.ticker)} ${str(row.date)} :: duplicate`);
  return {
    counts: { create: creates.length, skip: num(result.duplicates_skipped), hold: holds.length + num(result.review_required) },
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

export function normalizeDecisions(tool: string, mode: string | undefined, isError: boolean, payload: unknown): Decisions {
  const result = unwrap(payload);
  if (isError) {
    const code = str(result.error_code) || str(result.code) || str(result.error) || "error";
    return { counts: { create: 0, skip: 0, hold: 0 }, creates: [], skips: [], holds: [], error: code };
  }
  if (tool === "process_camt053" || tool === "import_camt053") return camt(result);
  if (tool === "import_wise_transactions") return wise(result);
  if (tool === "reconcile_inter_account_transfers" || (tool === "reconcile_bank_transactions" && mode === "inter_account_dry_run")) {
    return interAccount(result);
  }
  if (tool === "reconcile_bank_transactions" || tool === "auto_confirm_exact_matches") return exactMatch(result);
  if (tool === "book_lightyear_trades" || tool === "book_lightyear_distributions") return lightyear(result);
  throw new Error(`No decision normaliser for ${tool}`);
}

/** Row-level differences between two decision sets (empty = identical). */
export function diffDecisions(expected: Decisions, actual: Decisions): string[] {
  const out: string[] = [];
  if (expected.error !== actual.error) out.push(`error: ${expected.error ?? "none"} → ${actual.error ?? "none"}`);
  for (const field of ["create", "skip", "hold"] as const) {
    if (expected.counts[field] !== actual.counts[field]) out.push(`count ${field}: ${expected.counts[field]} → ${actual.counts[field]}`);
  }
  const lists: Array<[string, string[], string[]]> = [
    ["create", expected.creates, actual.creates],
    ["skip", expected.skips, actual.skips],
    ["hold", expected.holds.map(h => `${h.row} [${h.code}]`), actual.holds.map(h => `${h.row} [${h.code}]`)],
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

export function holdsByCode(decisions: Decisions): Map<string, number> {
  const counts = new Map<string, number>();
  for (const hold of decisions.holds) counts.set(hold.code, (counts.get(hold.code) ?? 0) + 1);
  return counts;
}
