import { existsSync, readFileSync } from "node:fs";
import { parseToolPayload } from "./mcp-response.js";
import { parseMcpResponse } from "../mcp-json.js";
import { desandboxAllStrings } from "../external-text-renderer.js";
import type { ToolHandler } from "./accounting-workflow.js";
import {
  diffSummaries,
  movement,
  type MovementGolden,
  type RowDeclaration,
  movementOutcome,
  summarizeMovements,
  type MovementOutcome,
  type ScenarioRecording,
  type ToolCallRecord,
} from "./scenario-movements.js";
import {
  camtRef,
  legDeltaCents,
  legKey,
  renderStatement,
  wiseId,
  FEE_DIMENSION,
  type Leg,
  type LhvFormat,
  type World,
  type WorldBank,
} from "./bank-scenario-world.js";
import type { CamtPlanErrorPayload, CamtProcessedImportPayload, ProcessCamt053Payload } from "../tools/camt-import.js";
import type { CamtSkippedRow } from "../camt/types.js";
import { CAMT_REVIEW_ACKNOWLEDGED } from "../camt/review-acknowledgement.js";
import { CAMT_TRANSFER_LEG_ACKNOWLEDGED } from "../camt/projection.js";
import type { WiseImportFullPayload } from "../wise/presenter.js";
import type { ReconInterAccountPayload as InterAccountPayload } from "../banking/reconciliation/presenter.js";

// Drives the real import / reconcile tools over a World and checks the four
// scenario invariants (root-cause report 2026-12-15, fix 1):
//  I1 per bank dimension, booked postings == true movements, except what rows
//     reported as held explain;
//  I2 re-importing creates nothing;
//  I3 no row disappears silently (created, skipped with a named reason, or held);
//  I4 the dry-run plan is what execute does.
// Every tool call and fake-ledger write is recorded (evidence-checks plan, S6):
// checkMovements() compares the per-movement outcome with the one the test
// stated in advance (scenario-movements.ts), expectMovements() with the
// material facts a test declares in code.
// Violations are collected (not thrown) so one run reports every broken
// invariant of every scenario.

/** A leg's declared last-import decision; a function receives the leg → name (L1, …) map to name rows and journals. */
export type DeclaredDecision = string[] | ((name: (leg: Leg) => string) => string[]);

type CamtEnvelope = ProcessCamt053Payload<CamtProcessedImportPayload & CamtPlanErrorPayload>;

export interface ImportedSource {
  bank: WorldBank;
  legs: Leg[];
  file: string;
  statementPeriod?: { from: string; to: string };
}

/** The source a call imports as rendered: the statement or CSV file it reads, or the Wise activity it is handed. */
function renderedInput(args: Record<string, unknown>): string | undefined {
  if (typeof args.file_path === "string" && existsSync(args.file_path)) return readFileSync(args.file_path, "utf8");
  return args.wise_activity !== undefined ? JSON.stringify(args.wise_activity) : undefined;
}

/** The code a reported row carries, or `uncoded`. */
const codeOf = (row: unknown): string => (row as { code?: string }).code ?? "uncoded";

export class ScenarioRun {
  readonly violations: string[] = [];
  /** What each dry run decided and the final ledger, one line per step (compared per cell by the gap sweep). */
  readonly decisions: string[] = [];
  readonly sources: ImportedSource[] = [];
  /** Legs the latest import of their source holds for review (key → leg). */
  readonly importHeld = new Map<string, Leg>();
  lastReconDry?: InterAccountPayload;
  reconRuns = 0;
  /** Every tool call through the world's handlers, with its mutation window. */
  readonly calls: ToolCallRecord[] = [];
  private phase = "";
  private phaseCount = 0;
  private directCount = 0;

  /** The material facts per leg the test stated before the run (declare()). */
  private declared: Array<[Leg, RowDeclaration[], DeclaredDecision]> = [];

  constructor(readonly world: World, readonly label: string, readonly options: { golden?: MovementGolden } = {}) {
    world.camt = this.recorded("camt", world.camt, args => String(args.mode ?? "default"));
    world.wise = this.recorded("wise", world.wise, args => args.execute === true ? "execute" : "dry_run");
    world.recon = this.recorded("recon", world.recon, args => args.execute === true ? "execute" : "dry_run");
    world.reconBank = this.recorded("recon-bank", world.reconBank, args => String(args.mode ?? "default"));
  }

  private recorded(tool: string, handler: ToolHandler, modeOf: (args: Record<string, unknown>) => string): ToolHandler {
    return async (args: Record<string, unknown>) => {
      const from = this.world.ledger.mutations.length;
      const response = await handler(args);
      const text = response.content[0]?.text ?? "";
      let payload: unknown;
      if (response.isError) {
        // The first line and every snake_case code the error names (plan_drift, wise_possible_manual_duplicate, …).
        const clean = desandboxAllStrings(text);
        const codes = [...new Set(clean.match(/\b[a-z]+(?:_[a-z0-9]+)+\b/g) ?? [])].sort();
        payload = { error: `${clean.split("\n")[0] ?? ""} [${codes.join(" ")}]` };
      }
      else {
        try { payload = desandboxAllStrings(parseMcpResponse(text)); } catch { payload = { error: `unparseable ${text.slice(0, 80)}` }; }
      }
      const phase = this.phase || `direct#${++this.directCount}`;
      const input = renderedInput(args);
      this.calls.push({ label: `${phase} ${tool}:${modeOf(args)}`, ...(input !== undefined ? { input } : {}), response: payload, from, to: this.world.ledger.mutations.length });
      return response;
    };
  }

  /**
   * A write the owner makes by hand (create_transaction, the UI) inside a
   * scenario: its writes are listed under the outcome's `owner` writes
   * instead of failing as unclaimed.
   */
  async ownerAction<T>(name: string, body: () => Promise<T>): Promise<T> {
    const from = this.world.ledger.mutations.length;
    try { return await body(); } finally {
      this.calls.push({ label: `owner#${++this.phaseCount} ${name}`, response: {}, from, to: this.world.ledger.mutations.length });
    }
  }

  /** Runs `body` with its tool calls labelled `<name>#<n>`. */
  private async inPhase<T>(name: string, body: () => Promise<T>): Promise<T> {
    const previous = this.phase;
    this.phase = `${name}#${++this.phaseCount}`;
    try { return await body(); } finally { this.phase = previous; }
  }

  /** The recorded calls and writes of this run, with the names the movement check needs. */
  recording(): ScenarioRecording {
    const ledger = this.world.ledger;
    const registrationJournals = new Map<number, number>();
    for (const journal of ledger.journals.values()) {
      if (journal.operation_type === "TRANSACTION" && typeof journal.operations_id === "number") registrationJournals.set(journal.id, journal.operations_id);
    }
    const clients = new Map<number, string>();
    for (const client of ledger.clients.values()) clients.set(client.id, client.id === ledger.companyClientId ? "own" : String(client.name));
    return {
      legs: [...this.world.truth.values()],
      calls: this.calls,
      mutations: ledger.mutations,
      seededJournals: ledger.seeded.journals,
      seededRows: ledger.seeded.rows,
      registrationJournals,
      clients,
    };
  }

  movements(): MovementOutcome {
    return movementOutcome(this.recording());
  }

  /**
   * States, before the tools run, the material facts each leg must end with
   * (rows, their state, distribution and client; the last import's decision).
   * checkMovements() compares them, and every checker mutant must fail them or the golden.
   */
  declare(...entries: Array<[Leg, RowDeclaration[], DeclaredDecision]>): this {
    this.declared.push(...entries);
    return this;
  }

  /** The name (L1, L2, …) of a rendered leg in this run's outcome. */
  legName(leg: Leg): string {
    const index = [...this.world.truth.keys()].indexOf(leg.id);
    if (index < 0) throw new Error(`leg ${leg.id} was never rendered`);
    return `L${index + 1}`;
  }

  /**
   * S6/S7: compares the per-movement outcome with the golden stated for this
   * scenario and with the declarations, then requires every checker mutant of
   * the recording to fail the comparison. Failures become violations.
   */
  checkMovements(): void {
    const rec = this.recording();
    const declared = this.declared.length > 0
      ? Object.fromEntries(this.declared.map(([leg, rows, lastImport]) =>
        [this.legName(leg), movement(leg, this.legName(leg), rows, typeof lastImport === "function" ? lastImport(other => this.legName(other)) : lastImport)]))
      : undefined;
    if (declared) {
      for (const problem of diffSummaries(declared, summarizeMovements(rec))) this.violations.push(`[${this.label}] S6 declared: ${problem}`);
    }
    const golden = this.options.golden;
    if (!golden) {
      if (!declared) this.violations.push(`[${this.label}] S6: no per-movement outcome stated (golden or declarations)`);
      return;
    }
    const extra = declared ? (mutant: ScenarioRecording) => diffSummaries(declared, summarizeMovements(mutant)) : undefined;
    for (const problem of golden.check(this.label, rec, extra)) this.violations.push(`[${this.label}] ${problem}`);
  }

  private fail(invariant: string, message: string): void {
    this.violations.push(`[${this.label}] ${invariant}: ${message}`);
  }

  /** Render and import one statement (dry run, then execute when planned). */
  async importStatement(bank: WorldBank, legs: Leg[], period: { from: string; to: string }, lhvFormat: LhvFormat = "camt"): Promise<ImportedSource> {
    const rendered = renderStatement(this.world, bank, legs, period, lhvFormat);
    const source: ImportedSource = { bank, legs, file: rendered.file, ...(rendered.statementPeriod ? { statementPeriod: rendered.statementPeriod } : {}) };
    this.sources.push(source);
    await this.inPhase(`import ${bank.key}`, () => this.runImport(source, "first"));
    return source;
  }

  /** Trusted bank enrichment for selected drafts. RIK ignores bank_account_no on
   * POST/PATCH (reference_register_no_docnumber). Identify the create by the
   * statement reference, never by amount or by the order of equal payments. */
  seedBankIbans(...legs: Leg[]): void {
    const { ledger } = this.world;
    for (const leg of legs) {
      const creates = ledger.mutations.filter(m => {
        if (m.method !== "POST" || m.path !== "/transactions" || m.created_id === undefined) return false;
        const body = m.body as { accounts_dimensions_id: number; bank_ref_number?: string };
        return body.accounts_dimensions_id === leg.bank.dimensionId &&
          (body.bank_ref_number === camtRef(leg) || body.bank_ref_number === `LHVT${leg.id}`);
      });
      const row = creates.length === 1 ? ledger.transactions.get(creates[0]!.created_id!) : undefined;
      if (row?.status !== "PROJECT" || !leg.counterparty.iban) throw new Error(`Expected one draft and a bank IBAN for leg ${leg.id}`);
      row.bank_account_no = leg.counterparty.iban;
    }
  }

  /** Imports an already rendered source again (I2: nothing new). */
  async reimport(source: ImportedSource, extraArgs: Record<string, unknown> = {}): Promise<void> {
    const before = this.world.ledger.liveTransactions().length;
    const created = await this.inPhase(`re-import ${source.bank.key}`, () => this.runImport(source, "re-import", extraArgs));
    const after = this.world.ledger.liveTransactions().length;
    if (created !== 0 || after !== before) this.fail("I2", `re-import of ${source.bank.key} created ${created} row(s) (ledger ${before} → ${after})`);
  }

  private async runImport(source: ImportedSource, phase: string, extraArgs: Record<string, unknown> = {}): Promise<number> {
    return source.bank.kind === "wise" ? this.runWise(source, phase) : this.runCamt(source, phase, extraArgs);
  }

  private async runCamt(source: ImportedSource, phase: string, extraArgs: Record<string, unknown> = {}): Promise<number> {
    const args = {
      file_path: source.file, accounts_dimensions_id: source.bank.dimensionId, detail: "full",
      ...(source.statementPeriod ? { statement_period: source.statementPeriod } : {}),
      ...extraArgs,
    };
    const dryResponse = await this.world.camt({ mode: "dry_run", ...args });
    const dryText = dryResponse.content[0]!.text;
    const dry = parseToolPayload<CamtEnvelope>(dryText).result;
    if (dryResponse.isError || dry.error !== undefined) {
      this.fail("I3", `${phase} CAMT dry run of ${source.bank.key} failed: ${dryText.slice(0, 400)}`);
      return 0;
    }
    this.checkCamtRows(source, dry, `${phase} dry run`);
    const skipCodes = dry.execution.skipped.map(row => row.review_code ?? row.skip_code ??
      (row.duplicate_transaction_ids.length > 0 ? "duplicate" : (row.journal_ids?.length ?? 0) > 0 ? "journal" : "uncoded"));
    this.decisions.push(`${phase} ${source.bank.key}: create ${dry.created_count}, skip [${skipCodes.join(", ")}], errors ${dry.error_count}`);
    if (dry.plan_handle === undefined) return 0;
    const before = this.world.ledger.liveTransactions().length;
    const executed = await this.world.camt({ mode: "execute", ...args, plan_handle: dry.plan_handle });
    const execText = executed.content[0]!.text;
    const result = parseToolPayload<CamtEnvelope>(execText).result;
    const added = this.world.ledger.liveTransactions().length - before;
    if (executed.isError || result.error !== undefined) {
      this.fail("I4", `${phase} CAMT execute of ${source.bank.key} failed after a clean dry run: ${execText.slice(0, 400)}`);
      return added;
    }
    if (result.created_count !== dry.created_count || added !== dry.created_count) {
      this.fail("I4", `${phase} CAMT ${source.bank.key}: dry run planned ${dry.created_count} create(s), execute reported ${result.created_count}, ledger gained ${added}`);
    }
    return added;
  }

  private checkCamtRows(source: ImportedSource, result: CamtProcessedImportPayload, phase: string): void {
    const skipped: CamtSkippedRow[] = result.execution.skipped;
    const accounted = result.created_count + result.skipped_count + result.error_count;
    if (accounted !== result.eligible_entries) {
      this.fail("I3", `${phase} CAMT ${source.bank.key}: ${result.eligible_entries} eligible entries but created ${result.created_count} + skipped ${result.skipped_count} + errors ${result.error_count}`);
    }
    for (const leg of source.legs) this.importHeld.delete(legKey(leg));
    for (const row of skipped) {
      const named = row.duplicate_transaction_ids.length > 0 || (row.journal_ids?.length ?? 0) > 0 || row.skip_code !== undefined || row.review_code !== undefined;
      if (!named) this.fail("I3", `${phase} CAMT ${source.bank.key}: skipped row ${row.date} ${row.amount} has no named counterpart or code (${row.reason.slice(0, 120)})`);
      // A coded skip that names only journals (cross_source_ambiguous, a journal conflict) is a hold, not
      // proof the row is booked; only an owner acknowledgement counts the named journal as the booking.
      const acknowledged = row.skip_code === CAMT_REVIEW_ACKNOWLEDGED || row.skip_code === CAMT_TRANSFER_LEG_ACKNOWLEDGED;
      const held = row.review_code !== undefined || (row.skip_code !== undefined && row.duplicate_transaction_ids.length === 0 &&
        ((row.journal_ids?.length ?? 0) === 0 || !acknowledged));
      if (!held) continue;
      // CAMT rows carry the AcctSvcrRef; LHV MCP rows the bank reference `LHVT<id>`.
      const leg = source.legs.find(candidate => row.bank_reference?.includes(camtRef(candidate)) ||
        new RegExp(`\\bLHVT${candidate.id}\\b`).test(row.bank_reference ?? ""));
      if (leg) this.importHeld.set(legKey(leg), leg);
    }
  }

  private async runWise(source: ImportedSource, phase: string): Promise<number> {
    const args = { file_path: source.file, accounts_dimensions_id: source.bank.dimensionId, fee_account_dimensions_id: FEE_DIMENSION };
    const dryResponse = await this.world.wise(args);
    const dryText = dryResponse.content[0]!.text;
    if (dryResponse.isError) {
      this.fail("I3", `${phase} Wise dry run failed: ${dryText.slice(0, 400)}`);
      return 0;
    }
    const dry = parseToolPayload<WiseImportFullPayload>(dryText);
    this.decisions.push(`${phase} ${source.bank.key}: create ${dry.created}, skip ${dry.skipped}, review [${(dry.ownership_reviews ?? []).map(codeOf).join(", ")}]`);
    for (const leg of source.legs) {
      this.importHeld.delete(legKey(leg));
      if (!dryText.includes(wiseId(leg))) this.fail("I3", `${phase} Wise dry run does not name row ${wiseId(leg)}`);
    }
    const reviewText = JSON.stringify([dry.execution.needs_review, dry.ownership_reviews ?? []]);
    for (const leg of source.legs) if (reviewText.includes(wiseId(leg))) this.importHeld.set(legKey(leg), leg);
    if (dry.plan_handle === undefined || dry.approved_command_digest === undefined) return 0;
    const before = this.world.ledger.liveTransactions().length;
    const registersBefore = this.registerCount();
    const executed = await this.world.wise({ ...args, execute: true, approved_command_digest: dry.approved_command_digest, plan_handle: dry.plan_handle });
    const execText = executed.content[0]!.text;
    const added = this.world.ledger.liveTransactions().length - before;
    if (executed.isError) {
      this.fail("I4", `${phase} Wise execute failed after a clean dry run: ${execText.slice(0, 400)}`);
      return added;
    }
    const result = parseToolPayload<WiseImportFullPayload>(execText);
    if (result.created !== dry.created || result.skipped !== dry.skipped) {
      this.fail("I4", `${phase} Wise: dry run planned created ${dry.created} / skipped ${dry.skipped}, execute reported ${result.created} / ${result.skipped}`);
    }
    const plannedCreates = dry.execution.commands?.filter(command => /create/.test(String(command.action))).length;
    if (plannedCreates !== undefined && plannedCreates !== added) {
      this.fail("I4", `${phase} Wise: dry run listed ${plannedCreates} create command(s), the ledger gained ${added} row(s)`);
    }
    const plannedConfirms = dry.execution.commands?.filter(command => /confirm|inter_account/.test(String(command.action))).length;
    const registered = this.registerCount() - registersBefore;
    if (plannedConfirms !== undefined && plannedConfirms !== registered) {
      this.fail("I4", `${phase} Wise: dry run listed ${plannedConfirms} confirm command(s), execute registered ${registered}`);
    }
    return added;
  }

  private registerCount(): number {
    return this.world.ledger.mutations.filter(mutation => mutation.method === "PATCH" && mutation.path.endsWith("/register")).length;
  }

  private deleteCount(): number {
    return this.world.ledger.mutations.filter(mutation => mutation.method === "DELETE").length;
  }

  /** reconcile_inter_account_transfers dry run → execute, until it plans nothing (max 3 rounds). */
  async reconcile(options: { maxDateGap?: number } = {}): Promise<void> {
    const args = options.maxDateGap !== undefined ? { max_date_gap: options.maxDateGap } : {};
    for (let round = 0; round < 3; round++) {
      if (await this.inPhase("reconcile", () => this.reconcileRound(args))) return;
    }
    this.fail("I4", "reconcile still plans work after 3 execute rounds");
  }

  /** One reconcile dry run (and execute when it plans work); true when it planned nothing or failed. */
  private async reconcileRound(args: Record<string, unknown>): Promise<boolean> {
    {
      const dryResponse = await this.world.recon(args);
      const dryText = dryResponse.content[0]!.text;
      if (dryResponse.isError) {
        this.fail("I3", `reconcile dry run failed: ${dryText.slice(0, 400)}`);
        return true;
      }
      const dry = parseToolPayload<InterAccountPayload>(dryText);
      this.lastReconDry = dry;
      const planned = dry.matched_pairs + dry.matched_one_sided;
      this.decisions.push(`reconcile: pairs ${dry.matched_pairs}, one-sided ${dry.matched_one_sided}, ambiguous [${dry.ambiguous_pairs.map(codeOf).join(", ")}], ` +
        `refless [${dry.ambiguous_refless.map(codeOf).join(", ")}], cross-currency ${dry.cross_currency_review.length}, handled ${dry.already_handled.length}`);
      if (planned === 0) return true;
      this.reconRuns++;
      const registersBefore = this.registerCount();
      const deletesBefore = this.deleteCount();
      const executed = await this.world.recon({ ...args, execute: true, plan_handle: dry.plan_handle });
      const execText = executed.content[0]!.text;
      const registered = this.registerCount() - registersBefore;
      const deleted = this.deleteCount() - deletesBefore;
      if (executed.isError) {
        this.fail("I4", `reconcile execute failed after its dry run: ${execText.slice(0, 400)}`);
        return true;
      }
      // Each matched pair confirms one leg and deletes its mirror.
      const plannedDeletes = dry.matched_pairs + (dry.summary.mirror_deletions_planned ?? 0);
      if (registered !== planned) this.fail("I4", `reconcile dry run planned ${planned} confirm(s) (${dry.matched_pairs} pair(s) + ${dry.matched_one_sided} one-sided), execute registered ${registered}: ${execText.slice(0, 300)}`);
      if (deleted !== plannedDeletes) this.fail("I4", `reconcile dry run planned ${plannedDeletes} mirror deletion(s), execute deleted ${deleted}`);
      return false;
    }
  }

  /** Transaction ids the last reconcile dry run names for review / as already handled. */
  reconNamedIds(): Set<number> {
    const ids = new Set<number>();
    const dry = this.lastReconDry;
    if (!dry) return ids;
    const sections = [dry.ambiguous_pairs, dry.ambiguous_refless, dry.already_handled, dry.cross_currency_review, dry.errors];
    const walk = (value: unknown, key = ""): void => {
      if (Array.isArray(value)) { for (const item of value) walk(item, key); return; }
      if (value !== null && typeof value === "object") { for (const [k, v] of Object.entries(value)) walk(v, k); return; }
      if (typeof value === "number" && /transaction_id/.test(key)) ids.add(value);
    };
    walk(sections);
    return ids;
  }

  /** I1 + I3 after the flow: balances explained by held rows; every PROJECT row named. */
  checkLedger(): void {
    const ledger = this.world.ledger;
    const named = this.reconNamedIds();
    const project = ledger.liveTransactions().filter(row => row.status === "PROJECT");
    const ownIbans = new Set(this.world.banks.map(bank => bank.iban));
    for (const row of project) {
      // Reconcile handles own transfers only: a draft paid to or by a third party waits for invoice matching.
      if (typeof row.bank_account_no === "string" && !ownIbans.has(row.bank_account_no)) continue;
      if (!named.has(row.id)) this.fail("I3", `PROJECT row ${row.id} (${String(row.date)} ${String(row.amount)} on dim ${String(row.accounts_dimensions_id)}) is left unbooked but the reconcile dry run does not name it`);
    }
    for (const bank of this.world.banks) {
      this.decisions.push(`ledger ${bank.key}: booked ${ledger.bookedCents(bank.dimensionId) / 100}, project ${project.filter(row => row.accounts_dimensions_id === bank.dimensionId).length}`);
      const truth = [...this.world.truth.values()].filter(leg => leg.bank.key === bank.key).reduce((sum, leg) => sum + legDeltaCents(leg), 0);
      const booked = ledger.bookedCents(bank.dimensionId);
      const diff = booked - truth;
      if (diff === 0) continue;
      const explainers = [
        ...project.filter(row => row.accounts_dimensions_id === bank.dimensionId).map(row => ledger.signedCents(row)),
        ...[...this.importHeld.values()].filter(leg => leg.bank.key === bank.key).map(legDeltaCents),
      ];
      if (!subsetSums(explainers).has(-diff)) {
        this.fail("I1", `${bank.key}: booked ${booked / 100} EUR, true movements ${truth / 100} EUR (difference ${diff / 100}); held rows [${explainers.map(cents => cents / 100).join(", ")}] cannot explain it`);
      }
    }
  }

  /** Full closing pass: reconcile, re-import every source twice, reconcile again, check the ledger. */
  async finish(options: { maxDateGap?: number } = {}): Promise<void> {
    await this.reconcile(options);
    const ledgerAfterRecon = this.world.ledger.writeCount();
    for (const source of this.sources) await this.reimport(source);
    for (const source of this.sources) await this.reimport(source);
    await this.reconcile(options);
    if (this.world.ledger.writeCount() !== ledgerAfterRecon) {
      const extra = this.world.ledger.mutations.slice(ledgerAfterRecon).map(mutation => `${mutation.method} ${mutation.path}`);
      this.fail("I2", `re-importing every source and reconciling again wrote ${extra.length} time(s): ${extra.join(", ")}`);
    }
    this.checkLedger();
    this.checkMovements();
  }
}

function subsetSums(values: readonly number[]): Set<number> {
  let sums = new Set<number>([0]);
  for (const value of values.slice(0, 16)) {
    const next = new Set(sums);
    for (const sum of sums) next.add(sum + value);
    sums = next;
  }
  return sums;
}
