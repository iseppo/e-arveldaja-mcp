import type { ApiContext } from "./crud-tools.js";
import type { Journal } from "../types/api.js";
import { JOURNAL_TITLE_MAX_LENGTH } from "../api/journals.api.js";
import { logAudit } from "../audit-log.js";
import { BookingGuard, formatDocNumber, parseDocNumber, RecoveredJournalRejectedError } from "../booking-guard.js";
import { CompanySwitchConfirmationRequiredError } from "../connection-safety.js";
import { HttpError } from "../http-client.js";
import { InvocationStoppedError } from "../invocation-stop.js";
import { classifyMutationFailure } from "../mutation-outcome.js";
import { canonicalPlanJson } from "../plan-canonicalization.js";
import type { PlanExecutionReport } from "../plan-execution.js";
import type { PlanData } from "../plan-store.js";
import { rememberBrokerless, beginWrite, endWrite, factsOf, type AccountFact } from "../lightyear/account-facts.js";
import { methodEvidence, planCostMethod, type CostMethodPlan, type MethodDecision, type MethodTrade } from "../lightyear/cost-method.js";
import { savePeriods } from "../lightyear/cost-method-periods.js";
import { brokerJournals, brokerDigest } from "../lightyear/coverage.js";
import { canonicalPoolPostings, checkJournalDetail } from "../lightyear/journal-evidence.js";
import { baseNumber, claimOf, isUnchanged, withDigest } from "../lightyear/numbers.js";
import type { LyPosting } from "../lightyear/projection-types.js";
import type { Run } from "../lightyear/run.js";
import { executeLightyearCommands, type LightyearExecutionCommand } from "./lightyear-plan.js";

export interface JournalCommand { reference: string; date: string; title: string; postings: LyPosting[]; auditSummary: string }
export type CreatedByIndex = Map<number, { journal_id?: number; status: string; upstream_detail?: string; confirmation_blocked?: true; registered?: true }>;
/** The approved plan no longer fits the books. Nothing was saved or booked. */
export class LightyearPlanDrift extends Error {}

// Keep the method and reporting policy used to reconstruct earlier trades.
function journalTitle(title: string): string {
  if (title.length <= JOURNAL_TITLE_MAX_LENGTH) return title;
  const suffix = /(?: \((?:FIFO|kaalutud keskmine)\))?(?: \[efs_\w+\])?$/.exec(title)![0];
  const short = title.slice(0, JOURNAL_TITLE_MAX_LENGTH - suffix.length - 1);
  return short.slice(0, short.lastIndexOf(" ")).trimEnd() + "…" + suffix;
}

/**
 * A 4xx client rejection of the journal create, or the company-switch stop refusing it before sending, means nothing was written:
 * report it as a failed command carrying the upstream detail (already sandbox-wrapped by the HTTP client). A 5xx, 408 timeout, or
 * network error may follow a saved journal, so it stays indeterminate to keep a retry from double-booking.
 */
function definitiveCreateRejection(error: unknown): { status: "failed"; upstream_detail?: string } | null {
  if (error instanceof CompanySwitchConfirmationRequiredError || error instanceof InvocationStoppedError) return { status: "failed" };
  if (!(error instanceof HttpError) || classifyMutationFailure(error) !== "definitive") return null;
  return { status: "failed", ...(error.upstream_detail !== undefined ? { upstream_detail: error.upstream_detail } : {}) };
}

/**
 * Creates the approved journals one by one, under the Lightyear lock that the caller holds since it compared the plan with the
 * books. Before each one the broker account must still hold exactly the journals that the plan was made on, plus those of this run.
 * Each write is noted before it is sent (`unfinished`), and the note goes only when the journal was read back as approved or when
 * e-arveldaja has refused it. While such a note exists, no Lightyear tool writes.
 */
export async function executeLightyearJournals<C extends JournalCommand>(params: {
  api: ApiContext;
  run: Run;
  commands: readonly C[];
  commandId: (index: number) => string;
  category: string;
  tool: "book_lightyear_trades" | "book_lightyear_distributions" | "book_lightyear_fx_revaluation";
  auditDetails: (command: C) => Record<string, unknown>;
  /** The document number without its digest. */
  numberOf?: (command: C) => string;
  /** Saved with the reading and the answers, before the first journal. */
  facts?: readonly AccountFact[];
  /** The owner's approved cost method, saved before the first journal and also when there is none. */
  costMethod?: { plan: CostMethodPlan; decision: MethodDecision; trades: readonly MethodTrade[] };
  /** A last check on the books, before anything is saved and before each journal. */
  stillAllowed?: () => Promise<boolean>;
}): Promise<{ executionReport: PlanExecutionReport; createdByIndex: CreatedByIndex }> {
  const { api, run, costMethod } = params, { scope, isCovered } = run;
  const commands = params.commands.map(command => ({ ...command, title: journalTitle(command.title) }));
  const guard = await BookingGuard.load(api), createdByIndex: CreatedByIndex = new Map();
  const onBroker = async (journals: readonly Journal[]) => { const { journals: read, unread } = await brokerJournals(api, journals, scope, run.start, run.hints); return new Map([...read.map(journal => [journal.id!, journal] as const), ...unread.map(journal => [journal.id!, undefined] as const)]); };
  const known = new Map(run.snapshot);
  const numbers = commands.map(command => withDigest(params.numberOf?.(command) ?? `LY:${command.reference}`, command.date, command.postings, isCovered));
  let isSaved = false;
  /** Throws when it cannot be saved. */
  const save = () => {
    if (isSaved) return;
    run.save(params.facts);
    if (costMethod) { savePeriods(costMethod.plan.periods, new Date().toISOString()); costMethod.decision.saved = true; }
    isSaved = true;
  };
  /** Why this journal must not be created on the books as they are now. */
  const changed = async (journals: readonly Journal[], index: number): Promise<string | undefined> => {
    const now = await onBroker(journals), base = baseNumber(numbers[index] ?? ""), claim = claimOf(base);
    if (factsOf("unfinished").some(write => isSaved || !run.resolvedWrites.has(write.number))) return "lightyear_books_changed";
    if (base) for (const journal of journals) if (!journal.is_deleted && !known.has(journal.id!) && baseNumber(String(journal.document_number ?? "")) === base) return "duplicate_appeared";
    if (now.size !== known.size || [...now].some(([id, journal]) => known.get(id) !== brokerDigest(journal))) {
      const others = [...now.values()].flatMap(journal => journal && known.get(journal.id!) === undefined ? [claimOf(String(journal.document_number ?? ""))] : []);
      return claim?.kind === "month" && others.some(other => other?.kind === "month" && other.month === claim.month) ? "duplicate_appeared" : "lightyear_books_changed";
    }
    if (params.stillAllowed && !await params.stillAllowed().catch(() => false)) return "lightyear_books_changed";
    if (costMethod) {
      const again = planCostMethod(costMethod.trades, methodEvidence(journals), costMethod.decision);
      if ("hold" in again || canonicalPlanJson((isSaved ? again.periods : again) as unknown as PlanData) !==
          canonicalPlanJson((isSaved ? costMethod.plan.periods : costMethod.plan) as unknown as PlanData)) return "lightyear_books_changed";
    }
    return undefined;
  };
  const fresh = () => { api.journals.invalidateListCache(); return api.journals.listAll(); };

  if (!commands.length) {
    if (await changed(await fresh(), 0)) throw new LightyearPlanDrift();
    save();
  }

  const executionReport = await executeLightyearCommands(commands.map((command, index): LightyearExecutionCommand => ({
    id: params.commandId(index), category: params.category, known_object_limit: 1,
    prepare: async () => {
      const code = await changed(await fresh(), index);
      if (code) return { outcome: "drift", error_code: code };
      try { save(); } catch { return { outcome: "drift", error_code: "lightyear_reservation_failed" }; }
      return { outcome: "ready" };
    },
    mutate: async () => {
      const number = numbers[index]!, key = parseDocNumber(number)!, stop = new Error("The Lightyear books changed before the entry was created");
      const failed = (error_code: string, row: { status: "failed"; upstream_detail?: string } = { status: "failed" }) => { createdByIndex.set(index, row); return { outcome: "failed" as const, error_code, mutation_occurred: false as const }; };
      let code: string | undefined, isNoted = false, outcome;
      try {
        outcome = await guard.createJournalOnce(key, { title: command.title, effective_date: command.date, cl_currencies_id: "EUR", postings: command.postings }, {
          confirm: false,
          findLegacyDuplicate: async journals => { code = await changed(journals, index); if (code) throw stop; return undefined; },
          assertCreateAllowed: () => { try { beginWrite(scope, number, command.date, command); isNoted = true; } catch { code = "lightyear_reservation_failed"; throw stop; } },
          // The candidate stays visible even when its first reading fails.
          onRecoveryCandidate: journal_id => { createdByIndex.set(index, { journal_id, status: "indeterminate", confirmation_blocked: true }); },
        });
      } catch (error) {
        if (error === stop) return failed(code!);
        const rejection = definitiveCreateRejection(error);
        if (!rejection) {
          // Nothing was sent when the books could not be read.
          if (!isNoted && !(error instanceof RecoveredJournalRejectedError)) return failed("lightyear_journal_lookup_failed");
          if (!createdByIndex.has(index)) createdByIndex.set(index, { status: "indeterminate", confirmation_blocked: true });
          throw error;
        }
        if (isNoted) endWrite(scope, number);
        return failed("journal_create_rejected", rejection);
      }
      const { journal_id } = outcome;
      if (outcome.status === "duplicate") return failed("duplicate_appeared");
      const objects = [{ entity_type: "journal", entity_id: journal_id, outcome: "created" as const }];
      logAudit({ tool: params.tool, action: "CREATED", entity_type: "journal", entity_id: journal_id, summary: command.auditSummary, details: params.auditDetails(command) });
      try {
        const journal = await api.journals.get(journal_id);
        const expected = { journal_id, document_number: formatDocNumber(key), title: command.title, effective_date: command.date, postings: canonicalPoolPostings(command.postings), broker: null, registration: "either" as const };
        if (!isUnchanged(journal, isCovered) || checkJournalDetail(journal, expected) !== "ok") throw new Error("The entry differs from the approved one.");
        rememberBrokerless(scope, journal);
        known.set(journal_id, brokerDigest(journal));
        endWrite(scope, number);
        createdByIndex.set(index, { journal_id, status: "created", ...(journal.registered && { registered: true }) });
      } catch {
        // The journal is there, but nobody has seen that it is right. The note stays until a later run finds it as approved.
        createdByIndex.set(index, { journal_id, status: "created", confirmation_blocked: true });
        return { outcome: "indeterminate", error_code: "lightyear_entry_unverified", known_objects: objects };
      }
      return { outcome: "completed", known_objects: objects };
    },
  })));
  return { executionReport, createdByIndex };
}

/** What the owner has to do when the bookings stopped. */
export function executionNotes(report: PlanExecutionReport): string[] {
  const code = report.stop_reason?.code;
  if (code === "duplicate_appeared") return ["A live entry has this number. Check it with the owner. If it books another movement, give it its own number in e-arveldaja before repeating the preview."];
  if (code === "lightyear_books_changed") return ["The entries on the Lightyear account changed after the approval, so the rest was not booked. Make a new preview."];
  if (code === "lightyear_reservation_failed") return ["The rules folder of the company could not be written, so nothing more was sent. Check the folder (EARVELDAJA_RULES_DIR), then make a new preview."];
  if (code === "lightyear_entry_unverified") return ["The last entry was created, but reading it back did not show it as approved, so the rest was not booked. Do not confirm it yet. Compare it with the plan (get_journal), then make a new preview."];
  return [];
}
