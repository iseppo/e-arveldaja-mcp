import { plainFailureOutcome as fail, plainSuccessOutcome as ok, type OperationOutcome } from "../operation-outcome.js";
import type { ApiContext } from "../tools/crud-tools.js";
import type { RuntimeSafetyContext } from "../runtime-safety-context.js";
import { echoableSourcePath, type FileInputSource, type FileInputSnapshot } from "../file-input-snapshot.js";
import {
  assertStatementAccountMatchesDimension,
  buildImportProjection,
  camtNormalizedArgs,
  canonicalTransferLegAcknowledgements,
  interAccountSkipNote,
  CamtJournalSnapshotError,
  CamtPreflightRejectedError,
  ensureAccountDimensionExists,
  executeCamtImport,
  issueCamtPlan,
  loadCamt053SnapshotAndPreflight,
  runStatementBalanceCheck,
} from "./executor.js";
import {
  camtPossibleDuplicateRow,
  camtResultRow,
  type CamtImportExecution,
  type CamtImportPreview,
} from "./presenter.js";
import type { CamtParseResult, CamtSkipInterAccountLegs, CamtSkippedRow, CamtTransferLegAcknowledgement } from "./types.js";
import { CROSS_SOURCE_BALANCE_GATE } from "./day-reconciliation.js";
import { toCents } from "../money-cents.js";
import { roundMoney } from "../money.js";
import { LhvStatementRefusedError, type LhvStatementPeriod } from "../lhv/statement-adapter.js";

/**
 * Rows the balance gate held are not in the dry-run comparison: say what the
 * reported difference measures (the books against the closing balance) and
 * what it would be with those rows, so it agrees with the gate's reason.
 */
function balanceGateNote(skipped: readonly CamtSkippedRow[], difference: number | undefined): string | undefined {
  const held = skipped.filter(row => row.skip_code === CROSS_SOURCE_BALANCE_GATE && row.direction !== undefined);
  if (held.length === 0) return undefined;
  const net = held.reduce((sum, row) => sum + (row.direction === "CRDT" ? 1 : -1) * toCents(row.amount), 0) / 100;
  const signed = (value: number) => `${value > 0 ? "+" : ""}${value.toFixed(2)}`;
  return `This comparison is the books against the statement's closing balance. The ${held.length} new row(s) held by the balance gate ` +
    `(net ${signed(net)}) are not in it` +
    (difference !== undefined ? `; with them the difference would be ${signed(roundMoney(difference + net))}.` : ".");
}

/**
 * The statement came inline (a `base64:` / `json:` file_path, no file_ref):
 * it is never echoed, so the suggested arguments lack it (N4).
 */
function isInlineSource(source: FileInputSource): boolean {
  return source.file_ref === undefined && source.file_path !== undefined && echoableSourcePath(source) === undefined;
}

/** The import arguments a dry run of `input` is called with (no plan handle, no execute flag). */
function importWorkflowArgs(input: CamtImportInput): Record<string, unknown> {
  const filePath = echoableSourcePath(input.source);
  const fileRef = input.source.file_ref;
  const skipInterAccountLegs = input.skipInterAccountLegs ?? "none";
  const transferLegAcknowledgements = input.transferLegAcknowledgements ?? [];
  return {
    ...(fileRef !== undefined ? { file_ref: fileRef } : {}),
    ...(fileRef === undefined && filePath !== undefined ? { file_path: filePath } : {}),
    accounts_dimensions_id: input.accountsDimensionsId,
    ...(input.dateFrom ? { date_from: input.dateFrom } : {}),
    ...(input.dateTo ? { date_to: input.dateTo } : {}),
    ...(skipInterAccountLegs !== "none" ? { skip_inter_account_legs: skipInterAccountLegs } : {}),
    ...(transferLegAcknowledgements.length > 0 ? { acknowledged_transfer_legs: canonicalTransferLegAcknowledgements(transferLegAcknowledgements) } : {}),
    ...(input.statementPeriod !== undefined ? {
      statement_period: {
        from: input.statementPeriod.from,
        to: input.statementPeriod.to,
        ...(input.statementPeriod.provisional_row_ids !== undefined ? { provisional_row_ids: [...input.statementPeriod.provisional_row_ids] } : {}),
      },
    } : {}),
  };
}

function periodOption(statementPeriod: LhvStatementPeriod | undefined): { statementPeriod?: LhvStatementPeriod } {
  return statementPeriod !== undefined ? { statementPeriod } : {};
}

// Typed CAMT operations. The interface references NO MCP types — inputs and
// results are plain typed data. Domain failures that need a special MCP
// envelope surface either as an OperationOutcome failure (plan errors) or a
// thrown CamtPreflightRejectedError (rejected fields); the tool/presenter layer
// projects both. Validation errors (account binding) throw through unchanged.

export interface ParseCamtInput {
  readonly source: FileInputSource;
  /** LHV MCP statement only: the fetched range (required for that input). */
  readonly statementPeriod?: LhvStatementPeriod;
}

export interface CamtImportInput {
  readonly source: FileInputSource;
  readonly accountsDimensionsId: number;
  readonly dateFrom: string | undefined;
  readonly dateTo: string | undefined;
  /** #11: leave out own-account transfer legs of this direction (default "none"); bound into the plan. */
  readonly skipInterAccountLegs?: CamtSkipInterAccountLegs;
  /** LHV MCP statement only: the fetched range (required for that input); bound into the plan. */
  readonly statementPeriod?: LhvStatementPeriod;
  /** Owner acknowledgements for this run: held transfer legs that the named journal already books; bound into the plan. */
  readonly transferLegAcknowledgements?: readonly CamtTransferLegAcknowledgement[];
  /** ADDITIVE (bank façade): an immutable snapshot captured ONCE upstream under
   * the unified bank_input operation. When present it is threaded by identity so
   * the op does not read the source a second time. Absent for the granular
   * process_camt053 path, which captures internally under camt_input. */
  readonly snapshot?: FileInputSnapshot;
  /** The file-reference operation `snapshot` was captured under (default camt_input);
   * bound with the reviewed path so an expired `file_ref` can be re-read at execute. */
  readonly sourceOperation?: string;
  /** false = preview only: no consume-once plan handle is minted. For callers
   * that discard the handle (the accounting inbox dry run), so a preview never
   * takes a plan-store slot. Default true. */
  readonly mintPlanHandles?: boolean;
}

export interface CamtExecuteInput extends CamtImportInput {
  readonly planHandle: string | undefined;
}

export interface CamtOperations {
  parse(input: ParseCamtInput): Promise<OperationOutcome<CamtParseResult>>;
  prepareImport(input: CamtImportInput): Promise<OperationOutcome<CamtImportPreview>>;
  executeImport(input: CamtExecuteInput): Promise<OperationOutcome<CamtImportExecution>>;
}

class CamtOperationsImpl implements CamtOperations {
  constructor(
    private readonly api: ApiContext,
    private readonly runtimeSafetyContext: RuntimeSafetyContext,
  ) {}

  async parse(input: ParseCamtInput): Promise<OperationOutcome<CamtParseResult>> {
    // Resolve, read, preflight — and nothing else. No ledger or configuration
    // read happens until the file is known to be well-formed.
    let preflight;
    try {
      ({ preflight } = await loadCamt053SnapshotAndPreflight(input.source, this.runtimeSafetyContext, undefined, undefined, periodOption(input.statementPeriod)));
    } catch (error) {
      if (error instanceof LhvStatementRefusedError) return fail(error.code, error.message, "never");
      throw error;
    }
    if (!preflight.ok) throw new CamtPreflightRejectedError(preflight.source, preflight.rejected_fields);
    return ok(preflight.value);
  }

  async prepareImport(input: CamtImportInput): Promise<OperationOutcome<CamtImportPreview>> {
    const { source, accountsDimensionsId, dateFrom, dateTo } = input;
    const skipInterAccountLegs = input.skipInterAccountLegs ?? "none";
    const transferLegAcknowledgements = input.transferLegAcknowledgements ?? [];
    // DRY RUN: preflight, preserve the existing stop gates, project the import,
    // and issue an immutable execution plan the operator reviews.
    let snapshot, preflight;
    try {
      ({ snapshot, preflight } = await loadCamt053SnapshotAndPreflight(
        source, this.runtimeSafetyContext, input.snapshot, undefined, periodOption(input.statementPeriod),
      ));
    } catch (error) {
      if (error instanceof LhvStatementRefusedError) return fail(error.code, error.message, "never");
      throw error;
    }
    if (!preflight.ok) throw new CamtPreflightRejectedError(preflight.source, preflight.rejected_fields);
    const loaded = preflight.value;

    await ensureAccountDimensionExists(this.api, accountsDimensionsId);
    await assertStatementAccountMatchesDimension(this.api, loaded.statement_metadata.iban, accountsDimensionsId);

    let projection;
    try {
      projection = await buildImportProjection(this.api, loaded, accountsDimensionsId, dateFrom, dateTo, false, skipInterAccountLegs, snapshot.identity.digest_sha256, transferLegAcknowledgements);
    } catch (error) {
      if (!(error instanceof CamtJournalSnapshotError)) throw error;
      return fail(error.code, error.message, error.code === "journal_snapshot_unavailable" ? "safe" : "never");
    }
    const closingBalance = loaded.statement_metadata.closing_balance;
    const balanceDate = closingBalance?.date ?? loaded.statement_metadata.period.to;
    // Project the rows this import would create (dated within the balance
    // window) so the dry run can already show a closing-balance mismatch.
    const pendingImportAmount = balanceDate === undefined
      ? undefined
      : projection.descriptors
        .filter(descriptor => descriptor.entry.date <= balanceDate)
        .reduce((sum, descriptor) =>
          sum + (descriptor.entry.direction === "CRDT" ? descriptor.entry.amount : -descriptor.entry.amount), 0);
    const balanceCheck = await runStatementBalanceCheck(
      this.api, loaded.statement_metadata, accountsDimensionsId, false, false, pendingImportAmount,
    );
    const notes = [interAccountSkipNote(projection), balanceGateNote(projection.skipped, balanceCheck?.check?.difference)]
      .filter((note): note is string => note !== undefined);
    const statementBalanceCheck = balanceCheck && notes.length > 0 ? { ...balanceCheck, notes: [...balanceCheck.notes, ...notes] } : balanceCheck;
    const normalizedArgs = camtNormalizedArgs(accountsDimensionsId, dateFrom, dateTo, skipInterAccountLegs, input.statementPeriod, transferLegAcknowledgements);
    // A dry run with nothing to create has nothing to approve: no plan (as Wise).
    const planHandle = input.mintPlanHandles === false || projection.descriptors.length === 0
      ? undefined
      : issueCamtPlan(this.runtimeSafetyContext, snapshot, projection, normalizedArgs, source, input.sourceOperation);
    const results = projection.descriptors.map(descriptor => camtResultRow(descriptor, "would_create"));
    const possibleDuplicates = projection.descriptors
      .filter(descriptor => descriptor.possibleDuplicateMatches.length > 0)
      .map(descriptor => camtPossibleDuplicateRow(descriptor));
    const workflowArgs = {
      ...importWorkflowArgs(input),
      execute: false,
      ...(planHandle !== undefined ? { plan_handle: planHandle } : {}),
    };

    return ok({
      projection,
      results,
      possibleDuplicates,
      createdCount: projection.descriptors.length,
      errorCount: 0,
      workflowArgs,
      ...(isInlineSource(source) ? { inlineSource: true as const } : {}),
      ...(planHandle !== undefined ? { planHandle } : {}),
      ...(statementBalanceCheck ? { statementBalanceCheck } : {}),
    });
  }

  async executeImport(input: CamtExecuteInput): Promise<OperationOutcome<CamtImportExecution>> {
    const result = await executeCamtImport(this.api, this.runtimeSafetyContext, {
      source: input.source,
      accountsDimensionsId: input.accountsDimensionsId,
      dateFrom: input.dateFrom,
      dateTo: input.dateTo,
      planHandle: input.planHandle,
      ...(input.skipInterAccountLegs !== undefined ? { skipInterAccountLegs: input.skipInterAccountLegs } : {}),
      ...(input.statementPeriod !== undefined ? { statementPeriod: input.statementPeriod } : {}),
      ...(input.transferLegAcknowledgements !== undefined ? { transferLegAcknowledgements: input.transferLegAcknowledgements } : {}),
      ...(input.snapshot !== undefined ? { snapshot: input.snapshot } : {}),
    });
    // A run that left rows unwritten points at a fresh dry run of the same input.
    return result.ok
      ? ok((result.execution.unwritten?.length ?? 0) > 0
        ? { ...result.execution, workflowArgs: { ...importWorkflowArgs(input), execute: false }, ...(isInlineSource(input.source) ? { inlineSource: true as const } : {}) }
        : result.execution)
      // A failed company identity lookup or a busy lock refuses before any
      // mutation and keeps the reviewed plan, so the same call is safe to retry.
      : fail(result.code, result.message, result.code === "company_identity_unavailable" || result.code === "execution_lock_busy" ? "safe" : "never",
        result.reason !== undefined ? { reason: result.reason } : undefined);
  }
}

export function createCamtOperations(
  api: ApiContext,
  runtimeSafetyContext: RuntimeSafetyContext,
): CamtOperations {
  return new CamtOperationsImpl(api, runtimeSafetyContext);
}
