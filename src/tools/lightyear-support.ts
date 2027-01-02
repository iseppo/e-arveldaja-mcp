import { accountFacts, evidenceDigest, isOfAccount, type AccountFact } from "../lightyear/account-facts.js";
import { LightyearPlanDrift } from "./lightyear-executor.js";
import { z } from "zod";
import type { ApiContext } from "./crud-tools.js";
import type { Account } from "../types/api.js";
import type { getLightyearBookingFrequencyHistory, saveLightyearBookingFrequency } from "../accounting-rules.js";
import { validatePostingDimensions } from "../account-validation.js";
import { LockBusyError } from "../file-lock.js";
import {
  assertFileInputSnapshotIdentity, captureFileInputSnapshot, capturePlanBoundFileInputSnapshot, describeSourceReReadFailure, FileInputSnapshotError, planBoundFileReference,
  type FileInputSnapshot, type FileInputSource,
} from "../file-input-snapshot.js";
import { FILE_REFERENCE_OPERATIONS } from "../file-reference-store.js";
import type { EcbRateDeps, FrozenFxOutcomes } from "../fx/ecb-rates.js";
import { sandboxExternalText } from "../external-text-renderer.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { canonicalPlanJson, stripUndefinedDeep } from "../plan-canonicalization.js";
import { PlanStoreError, type PlanData, type PlanRecord } from "../plan-store.js";
import type { RuntimeSafetyContext } from "../runtime-safety-context.js";
import { isStrictDate } from "../strict-date.js";
import { toolError } from "../tool-error.js";
import { addUtcDays } from "../date-utils.js";
import { CostBasisError } from "../lightyear/cost-basis.js";
import { closedActivityDigest } from "../lightyear/closed-period.js";
import type { Coverage, GivenAnswer } from "../lightyear/coverage.js";
import type { Replay } from "../lightyear/replay.js";
import { LIGHTYEAR_MAX_CSV_SIZE, parseAccountStatement, parseLightyearDate, unknownLightyearTypes, type AccountStatementRow } from "../lightyear/csv.js";
import { withLightyearLock } from "../lightyear/history-lock.js";
import { openActivity, wholeReading, type ActivityInput, type LightyearActivity } from "../lightyear/mcp-activity.js";
import { fileThrough, neededFrom, type Reading } from "../lightyear/movement-list.js";
import type { LyPosting } from "../lightyear/projection-types.js";
import { openRun, type Run } from "../lightyear/run.js";
import { completeThroughOf, type BookingPeriod } from "../lightyear/settlement.js";
import { outsideNotes, rowName, startOf, type AnyScope } from "../lightyear/start.js";
import { lightyearAccountFromFileName, statementPeriodFromFileName } from "../lightyear/file-names.js";
import { poolConnectionIdentity } from "../lightyear/connection-identity.js";

/** What the Lightyear tools share: reading a statement or an activity, and comparing an approved plan with what is there now. */
type ToolError = ReturnType<typeof toolError>;
export interface LightyearToolDeps {
  /** ECB access for tests; the default reads data-api.ecb.europa.eu. */
  ecb?: EcbRateDeps;
  bookingFrequency?: { history: typeof getLightyearBookingFrequencyHistory; save: typeof saveLightyearBookingFrequency };
}
export interface LightyearToolContext { api: ApiContext; runtimeSafetyContext: RuntimeSafetyContext; deps: LightyearToolDeps; bundleRequirement: string }
export const LIGHTYEAR_ACCOUNT_RE = /^[A-Z0-9]{3,32}$/;

// ---- Arguments of the booking tools ------------------------------------------
export const answerShape = {
  own_entries: z.array(z.object({ journal_id: z.number().int().positive(), question_id: z.string().min(1), books: z.array(z.string().min(1)) }).strict()).min(1).optional()
    .describe("For each entry in needs_decision give journal_id, question_id and every reference the owner says it books, including any deposit or withdrawal. Use an empty list for unrelated entries or when everything it books is already in the start. Wait if it may cover unsettled rows. Identify the deposit and purchase together even if the bank payment preceded the start. For a separate investment correction confirm reconciled lots before selling. For income paid straight to the bank name both income and withdrawal. Identify accrual and collection together even after confirming cash or lots. Include both gross receipt and withholding. Compare corrected times and amounts with vanished rows. If a group changes, identify every entry left and reconcile any missing amount."),
  not_booked: z.array(z.string().min(1)).min(1).optional()
    .describe("Only after lightyear_write_unfinished: the document numbers that the owner has looked for in e-arveldaja and not found."),
  statement_exported_on: z.string().optional()
    .describe("CSV only: the day the owner exported the file (YYYY-MM-DD, never guessed). Without it the last 7 days of the file wait. An export that goes on to today needs no such answer."),
};
export interface AnswerArguments { own_entries?: GivenAnswer[]; not_booked?: string[]; statement_exported_on?: string }

export const planErrorResult = (category: string, message: string) => toolError({ error: message, category, retry: "never", mutation_occurred: false });
export const invalidArguments = (error: string) => planErrorResult("invalid_arguments", error);

// ---- Files and activity ------------------------------------------------------
const CSV = { allowedExtensions: [".csv"], maxSize: LIGHTYEAR_MAX_CSV_SIZE } as const;

export const fileInputSource = (filePath: string | undefined, fileRef: string | undefined): FileInputSource => ({
  ...(filePath !== undefined ? { file_path: filePath } : {}), ...(fileRef !== undefined ? { file_ref: fileRef } : {}),
});

/** Reads a Lightyear file. At execute, `binding` (the consumed plan's `source_paths[i]`) lets an expired inbox `file_ref` re-read the reviewed path. */
export const readCsvSnapshot = (source: FileInputSource, operation: string, runtimeSafetyContext: RuntimeSafetyContext, binding?: unknown): Promise<FileInputSnapshot> =>
  capturePlanBoundFileInputSnapshot(source, binding, { runtimeSafetyContext, operation, allowedExtensions: [...CSV.allowedExtensions], maxSize: CSV.maxSize });

/** mcp_activity as given: pages, page files or an activity_ref of this company. A file alone needs no connection. */
export const readActivity = (api: ApiContext, runtimeSafetyContext: RuntimeSafetyContext, raw: unknown) => openActivity(raw, raw === undefined ? "" : String(api.journals?.connectionFingerprint), async path =>
  (await captureFileInputSnapshot({ file_path: path }, { runtimeSafetyContext, operation: FILE_REFERENCE_OPERATIONS.lightyearStatement, allowedExtensions: [".json"], maxSize: LIGHTYEAR_MAX_CSV_SIZE })).text());

/** One statement or activity, as a booking tool got it. */
export interface Source {
  /** All of the file, or the period of the activity without the days that are not complete. */
  rows: AccountStatementRow[];
  /** The days that were asked for. */
  period: BookingPeriod;
  /** The dates of the file's name, or of the activity. */
  named: { from: string; to: string } | null;
  account: string | undefined;
  snapshot?: FileInputSnapshot;
  path?: string;
  bound?: PlanData;
  /** Everything that was read, for the days after a start. */
  reading(since: string | undefined): Reading;
  /** Why the reading leaves something out. After `reading`. */
  notes: string[];
}

/** The day range of the rows, and each one once. */
export const onceByName = (rows: readonly AccountStatementRow[]) => [...new Map(rows.map(row => [row.reference, row] as const)).values()];
const firstDay = (rows: readonly AccountStatementRow[]) => rows.map(row => parseLightyearDate(row.date)).filter(isStrictDate).sort();

export async function readSource(params: {
  runtimeSafetyContext: RuntimeSafetyContext;
  activity?: LightyearActivity; input?: ActivityInput;
  file: FileInputSource; file_path?: string; binding?: unknown;
  lightyear_account?: string; exported_on?: string;
}): Promise<Source | { error: ToolError }> {
  const { activity, input, exported_on } = params, given = params.lightyear_account?.trim().toUpperCase(), notes: string[] = [], today = new Date().toISOString().slice(0, 10);
  if (exported_on !== undefined && (activity || !isStrictDate(exported_on) || exported_on > today)) return { error: invalidArguments("statement_exported_on is the day (YYYY-MM-DD) on which the owner exported the CSV file, today at the latest.") };
  if (activity && input) {
    const through = completeThroughOf(activity.evidence.booked_through);
    const { from, to } = activity.period;
    const earlier = new Set(activity.perTradeRows.filter(row => parseLightyearDate(row.date) < from).map(row => row.reference));
    return {
      rows: activity.perTradeRows, period: { from, to, earlier }, named: activity.period, account: given, notes,
      reading: since => {
        const read = (day: string) => wholeReading(activity, input, day);
        let rows: AccountStatementRow[];
        try { rows = read(since === undefined ? activity.readFrom : neededFrom(since)); }
        catch (error) {
          if (!(error instanceof CostBasisError) || since === undefined) throw error;
          // What lies before the start is history, also when it cannot be read. After the start everything has to be readable.
          rows = read(addUtcDays(since, 1));
          notes.push(`Something up to the start line cannot be read, so movements that appear late before it are not noticed: ${error.message}`);
        }
        // The saved evidence, proposed lots and save guard share this one
        // reading. Never reuse these digests across invocations.
        const digests = new Map<string, string>();
        // A cached page may predate a correction seen later on the same UTC day.
        return { rows, from: activity.readFrom, through, observedOn: input.booked_through, readOn: today, accountDigest: activity.evidence.account_digest,
          closedActivityDigest: asOf => {
            if (!digests.has(asOf)) digests.set(asOf, closedActivityDigest(activity, input, asOf));
            return digests.get(asOf)!;
          },
          currentActivity: !activity.cached && activity.reconciled && activity.evidence.current_coverage };
      },
    };
  }
  const snapshot = await readCsvSnapshot(params.file, FILE_REFERENCE_OPERATIONS.lightyearStatement, params.runtimeSafetyContext, params.binding);
  const path = snapshot.canonicalPath() ?? (params.file_path !== undefined && !params.file_path.toLowerCase().startsWith("base64:") ? params.file_path : undefined);
  const named = statementPeriodFromFileName(path), fromName = lightyearAccountFromFileName(path);
  if (fromName !== null && given !== undefined && given !== fromName) return { error: invalidArguments(`lightyear_account ${given} does not match the statement file name's account ${fromName}.`) };
  const rows = parseAccountStatement(snapshot.text()), days = firstDay(rows);
  const from = named?.from ?? days[0] ?? "9999-12-31", to = named?.to ?? days.at(-1) ?? "0000-01-01";
  return {
    rows, period: { from, to }, named, account: fromName ?? given, snapshot, ...(path === undefined ? {} : { path }), notes,
    bound: planBoundFileReference(params.file, snapshot, FILE_REFERENCE_OPERATIONS.lightyearStatement) as PlanData,
    reading: () => ({ rows, from, through: isStrictDate(to) ? fileThrough(to, exported_on) : to, observedOn: exported_on, readOn: today,
      ...(!exported_on ? { undatedUntil: today, ...(isStrictDate(to) && to <= today ? { observedFrom: to } : {}) } : {}) }),
  };
}

/** The account in the books. A broker account with one dimension is the same target whether the dimension was passed or not. */
export async function scopeOf(api: ApiContext, account: string | undefined, broker_account: number, broker_dimension_id: number | undefined): Promise<AnyScope> {
  return { lightyear_account: account, broker_account, broker_dimension_id: await resolvedDimension(api, broker_account, broker_dimension_id) };
}

/** The run of a booking tool, or why nothing can be booked. */
export async function runOf(params: { api: ApiContext; source: Source | undefined; scope: AnyScope; answers: AnswerArguments; monthly?: boolean; reconciliation?: Parameters<typeof openRun>[0]["reconciliation"]; frozen?: FrozenFxOutcomes; ecb?: EcbRateDeps; valuation?: string }): Promise<Run | { error: ToolError; code?: string }> {
  const { api, source, scope, answers } = params;
  let start;
  try { start = startOf(scope); }
  catch { return { error: planErrorResult("lightyear_history_unavailable", "The saved Lightyear account facts cannot be read. Restore the company’s rules folder (EARVELDAJA_RULES_DIR or the .data folder beside EARVELDAJA_RULES_FILE) before booking.") }; }
  const reading = source?.reading(start?.as_of);
  const run = await openRun({
    api, scope, monthly: params.monthly === true, reconciliation: params.reconciliation, ...(reading ? { reading } : {}), isFile: source?.snapshot !== undefined,
    ...(answers.own_entries ? { given: answers.own_entries } : {}), ...(answers.not_booked ? { not_booked: answers.not_booked } : {}),
    ...(params.frozen ? { frozen: params.frozen } : {}), ...(params.ecb ? { ecb: params.ecb } : {}), ...(params.valuation ? { valuation: params.valuation } : {}),
  });
  if ("code" in run) return { error: planErrorResult(run.code, run.message), code: run.code };
  if (run.coverage.issue) return { error: planErrorResult("lightyear_own_entries", run.coverage.issue + " Remove the invalid answer and make a new preview.") };
  return run;
}

/** Rows of an older reading that a newer one shows differently or not at all. */
export const outdatedNotes = (rows: readonly AccountStatementRow[]) => rows.length ? [`This reading is older than one already saved. ${rows.length} row(s) in it were left out because the newer reading shows them with another time or amount, or not at all. Check these rows with Lightyear: ${rows.slice(0, 20).map(rowName).join("; ")}${rows.length > 20 ? ` and ${rows.length - 20} more` : ""}. If Lightyear still shows them, read the period again through today.`] : [];
/** What the owner has to know about the reading, before what is in it. `shown`: the rows of the call. */
export function readingNotes(run: Run, source: Source, shown: readonly AccountStatementRow[], through = run.covered): string[] {
  const names = new Map(run.rows.map(row => [row.reference, row])), added = run.added.flatMap(key => { const row = names.get(key); return row && parseLightyearDate(row.date) > run.since ? [row] : []; });
  return [...source.notes, ...outsideNotes(shown, run.since, through), ...(added.length ? [`${added.length} movement(s) appeared on days that were read before: ${added.slice(0, 20).map(rowName).join("; ")}${added.length > 20 ? ` and ${added.length - 20} more` : ""}.`] : []),
    ...outdatedNotes(run.outdated)];
}
/** A correction can change the evidence behind confirmed lots without changing the proposed sale. */
export const approvedEvidence = ({ scope, snapshot, coverage }: Pick<Run, "scope" | "snapshot" | "coverage">, proposed?: readonly AccountFact[]): PlanRecord => {
  const saved = accountFacts.read()?.filter(row => isOfAccount(row, scope) && row.kind !== "rate" && row.kind !== "reading");
  const disputes = [...coverage.movements.keys()].filter(key => coverage.of(key).state === "disputed").sort();
  return { evidence_sha256: evidenceDigest([[...snapshot], saved, proposed, coverage.answers, coverage.questions.map(q => q.question_id), disputes]) };
};

/** With no new bookings replay can still settle an exchange with no fee or exchange result. */
export function needsBooking(coverage: Coverage, replay: Replay, key: string) {
  const row = coverage.movements.get(key);
  if (!row || row.is_cash_fund) return false;
  const { state } = replay.state(key);
  return state === "disputed" || (state === "open" && !replay.of(key)?.ok);
}

export function outstanding(run: Run, replay: Replay) {
  return [...run.coverage.movements.values()].filter(row => row.date <= run.covered && needsBooking(run.coverage, replay, row.reference));
}

/** Movements after the start that are not booked, and that this run neither books nor lists. */
export function stillOpen(run: Run, replay: Replay, shown: ReadonlySet<string>): string[] {
  const open = outstanding(run, replay).filter(row => !shown.has(row.reference)).sort((a, b) => a.date.localeCompare(b.date));
  const name = ({ reference, date, title }: (typeof open)[number]) => { const state = run.coverage.of(reference); return `${wrapUntrustedOcr(reference)} (${date}${title ? " " + wrapUntrustedOcr(title) : ""}${state.state === "disputed" ? state.asked ? ", waits for an answer" : ", held" : ""})`; };
  return open.length ? [`${open.length} other movement(s) of this account are not booked yet: ${open.slice(0, 20).map(name).join("; ")}${open.length > 20 ? ` and ${open.length - 20} more` : ""}. ` +
    "Trades and conversions are booked with book_lightyear_trades, income with book_lightyear_distributions."] : [];
}

/** Tool-output warning for statement rows that neither booking tool handles because their type is unknown. */
export function unknownTypesWarning(rows: readonly AccountStatementRow[]): string[] {
  const { count, types } = unknownLightyearTypes(rows);
  return count ? [`${count} statement row(s) have a type that neither book_lightyear_trades nor book_lightyear_distributions handles, so they are not booked: ${types.map(type => sandboxExternalText(type) ?? '""').join(", ")}. ` +
    "Types are case-sensitive (Buy, Sell, Conversion, Deposit, Withdrawal, Distribution, Dividend, Interest, Reward). Check these rows in the original export; book any that move money by hand."] : [];
}

// ---- Postings ----------------------------------------------------------------
/**
 * Run the journal API's dimension rules over every projected posting before a plan is issued or executed, so the dry run never
 * promises an entry that the API will reject. A dimensioned account with exactly one dimension is filled in place.
 */
export async function validateProjectedPostings(api: ApiContext, accounts: Account[], commands: ReadonlyArray<{ reference: string; postings: LyPosting[] }>): Promise<string[]> {
  if (commands.length === 0) return [];
  const accountDimensions = await api.readonly.getAccountDimensions();
  return commands.flatMap(command => validatePostingDimensions(command.postings, accounts, accountDimensions).map(message => `${wrapUntrustedOcr(command.reference) ?? ""}: ${message}`));
}

/** The dimension the journals actually post to: the passed id, or the account's only dimension. */
export async function resolvedDimension(api: ApiContext, account: number, dimensionId: number | undefined): Promise<number | null> {
  const posting: LyPosting = { accounts_id: account, ...(dimensionId !== undefined ? { accounts_dimensions_id: dimensionId } : {}), type: "D", amount: 0 };
  const [accounts, dimensions] = await Promise.all([api.readonly.getAccounts(), api.readonly.getAccountDimensions()]);
  validatePostingDimensions([posting], accounts, dimensions);
  return posting.accounts_dimensions_id ?? null;
}

// ---- Plans -------------------------------------------------------------------
export const sourceIdentityRecord = (snapshot: FileInputSnapshot): PlanRecord => stripUndefinedDeep({ ...snapshot.identity }) as PlanRecord;

/** plan_drift for an execute-time source re-read failure, naming the reason. */
function sourceReReadDrift(error: FileInputSnapshotError) {
  const { reason, message } = describeSourceReReadFailure(error.code);
  return toolError({ error: `The reviewed Lightyear source could not be re-read to match the plan: ${message}.`, category: "plan_drift", reason, retry: "never", mutation_occurred: false });
}

function sourceDrift(snapshot: FileInputSnapshot, storedIdentity: unknown) {
  try {
    assertFileInputSnapshotIdentity(snapshot, storedIdentity, { allowedExtensions: [...CSV.allowedExtensions], maxSize: CSV.maxSize });
    return undefined;
  } catch (error) {
    if (!(error instanceof FileInputSnapshotError)) throw error;
    return toolError({
      error: error.code === "file_input_changed" ? "The reviewed Lightyear file (bytes or location) changed since the plan was reviewed." : "The Lightyear file identity stored in the reviewed plan is invalid.",
      category: "plan_drift", reason: describeSourceReReadFailure(error.code).reason, retry: "never", mutation_occurred: false,
    });
  }
}

export interface StoredPlan { sourceIdentities: readonly unknown[]; normalizedArgs: PlanData; privatePayload: PlanData }
/** Uses up the approved plan. */
export function consumePlan(runtimeSafetyContext: RuntimeSafetyContext, domain: string, plan_handle: unknown, args: PlanRecord): { plan: StoredPlan; error?: undefined } | { error: ToolError; plan?: undefined } {
  if (typeof plan_handle !== "string" || !plan_handle) return { error: planErrorResult("plan_handle_required", "Pass the plan_handle of the reviewed dry run. Without it nothing is written.") };
  try {
    const plan = runtimeSafetyContext.planStore.consume(plan_handle, domain) as unknown as StoredPlan;
    return canonicalPlanJson(plan.normalizedArgs) === canonicalPlanJson(args) ? { plan } : { error: planErrorResult("plan_drift", "The arguments changed since the plan was reviewed.") };
  } catch (error) {
    if (error instanceof PlanStoreError) return { error: planErrorResult(error.code, error.message) };
    throw error;
  }
}

/** Whether the re-read files and the plan that they lead to are the approved ones. */
export function planDrift(plan: StoredPlan, snapshots: readonly FileInputSnapshot[], fingerprint: string): ToolError | undefined {
  if (snapshots.length !== plan.sourceIdentities.length) return planErrorResult("plan_drift", "The set of Lightyear source files changed since the plan was reviewed.");
  for (const [index, snapshot] of snapshots.entries()) { const drift = sourceDrift(snapshot, plan.sourceIdentities[index]); if (drift) return drift; }
  const { privatePayload: payload } = plan, stored = payload !== null && typeof payload === "object" && !Array.isArray(payload) ? (payload as { readonly [key: string]: PlanData }).fingerprint : undefined;
  return stored === fingerprint ? undefined : planErrorResult("plan_drift", "The reviewed Lightyear plan no longer matches the ledger, the source and the saved records. Make a new preview.");
}

/** Executes an approved plan as the only Lightyear booking of the company, on journals that are read now. */
export async function executeLocked(api: ApiContext, run: () => Promise<ToolError>): Promise<ToolError> {
  let started = false;
  try {
    return await withLightyearLock(poolConnectionIdentity(api.journals.connectionFingerprint), () => { started = true; api.journals.invalidateListCache(); return run(); });
  } catch (error) {
    if (error instanceof LightyearPlanDrift) return planErrorResult("plan_drift", "The books or financial year changed since the plan was reviewed. Nothing was saved or booked. Run a fresh preview.");
    if (!started && error instanceof LockBusyError) return planErrorResult("lock_busy", "Another Lightyear booking is running. The plan was consumed. Wait for the other one to finish, then obtain a fresh preview and approval.");
    if (error instanceof FileInputSnapshotError) return sourceReReadDrift(error);
    if (error instanceof CostBasisError) return planErrorResult("plan_drift", error.message + " Make a new preview.");
    throw error;
  }
}
