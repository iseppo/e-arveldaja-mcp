import { parseToolPayload } from "./mcp-response.js";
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
// Violations are collected (not thrown) so one run reports every broken
// invariant of every scenario.

type CamtEnvelope = ProcessCamt053Payload<CamtProcessedImportPayload & CamtPlanErrorPayload>;

export interface ImportedSource {
  bank: WorldBank;
  legs: Leg[];
  file: string;
  statementPeriod?: { from: string; to: string };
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

  constructor(readonly world: World, readonly label: string) {}

  private fail(invariant: string, message: string): void {
    this.violations.push(`[${this.label}] ${invariant}: ${message}`);
  }

  /** Render and import one statement (dry run, then execute when planned). */
  async importStatement(bank: WorldBank, legs: Leg[], period: { from: string; to: string }, lhvFormat: LhvFormat = "camt"): Promise<ImportedSource> {
    const rendered = renderStatement(this.world, bank, legs, period, lhvFormat);
    const source: ImportedSource = { bank, legs, file: rendered.file, ...(rendered.statementPeriod ? { statementPeriod: rendered.statementPeriod } : {}) };
    this.sources.push(source);
    await this.runImport(source, "first");
    return source;
  }

  /** Imports an already rendered source again (I2: nothing new). */
  async reimport(source: ImportedSource, extraArgs: Record<string, unknown> = {}): Promise<void> {
    const before = this.world.ledger.liveTransactions().length;
    const created = await this.runImport(source, "re-import", extraArgs);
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
      const dryResponse = await this.world.recon(args);
      const dryText = dryResponse.content[0]!.text;
      if (dryResponse.isError) {
        this.fail("I3", `reconcile dry run failed: ${dryText.slice(0, 400)}`);
        return;
      }
      const dry = parseToolPayload<InterAccountPayload>(dryText);
      this.lastReconDry = dry;
      const planned = dry.matched_pairs + dry.matched_one_sided;
      this.decisions.push(`reconcile: pairs ${dry.matched_pairs}, one-sided ${dry.matched_one_sided}, ambiguous [${dry.ambiguous_pairs.map(codeOf).join(", ")}], ` +
        `refless [${dry.ambiguous_refless.map(codeOf).join(", ")}], cross-currency ${dry.cross_currency_review.length}, handled ${dry.already_handled.length}`);
      if (planned === 0) return;
      this.reconRuns++;
      const registersBefore = this.registerCount();
      const deletesBefore = this.deleteCount();
      const executed = await this.world.recon({ ...args, execute: true, plan_handle: dry.plan_handle });
      const execText = executed.content[0]!.text;
      const registered = this.registerCount() - registersBefore;
      const deleted = this.deleteCount() - deletesBefore;
      if (executed.isError) {
        this.fail("I4", `reconcile execute failed after its dry run: ${execText.slice(0, 400)}`);
        return;
      }
      // Each matched pair confirms one leg and deletes its mirror.
      const plannedDeletes = dry.matched_pairs + (dry.summary.mirror_deletions_planned ?? 0);
      if (registered !== planned) this.fail("I4", `reconcile dry run planned ${planned} confirm(s) (${dry.matched_pairs} pair(s) + ${dry.matched_one_sided} one-sided), execute registered ${registered}: ${execText.slice(0, 300)}`);
      if (deleted !== plannedDeletes) this.fail("I4", `reconcile dry run planned ${plannedDeletes} mirror deletion(s), execute deleted ${deleted}`);
    }
    this.fail("I4", "reconcile still plans work after 3 execute rounds");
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
    for (const row of project) {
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
