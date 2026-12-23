import { TRANSFER_LEG_WINDOW_CALENDAR_DAYS } from "./ledger-evidence/windows.js";
import type { ApiContext } from "./tools/crud-tools.js";
import type { Journal, ApiResponse } from "./types/api.js";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { withOwnedFileLock } from "./file-lock.js";
import { canonicalPoolPostings, checkJournalDetail, listedJournalConflicts } from "./lightyear/journal-evidence.js";
import { poolConnectionIdentity } from "./lightyear/connection-identity.js";
import { MutationIndeterminateError, classifyMutationFailure } from "./mutation-outcome.js";
import { roundMoney } from "./money.js";
import {
  buildInterAccountJournalIndex,
  interAccountLegKeys,
  findMatchingJournal,
  findMatchingJournalEntry,
  isReflessEntry,
  normalizeReference,
  UNKNOWN_JOURNAL_ID,
  type InterAccountJournalEntry,
} from "./tools/inter-account-utils.js";
import { businessDaysApart, toUtcDay, WIDE_PAIR_MAX_BUSINESS_DAYS } from "./date-utils.js";

/**
 * BookingGuard — an idempotency layer for journal creation.
 *
 * The RIK e-Financials API signs only the request path (not the body), so it
 * offers no server-side idempotency: a retried or re-run POST creates a second
 * journal. Every booking tool therefore has to detect "did I already book
 * this?" against the existing ledger before writing. Historically each tool
 * grew its own scan of `journals.listAll()`, its own `document_number`
 * convention, and its own create/confirm/record dance — with subtle
 * divergences (deleted-journal handling, in-run vs cross-run dedup, sentinel
 * journal ids) that were the dominant source of duplicate-booking bugs.
 *
 * BookingGuard centralises that into one snapshot loaded per run, with two
 * lanes:
 *
 *   Lane A — namespaced `document_number` keys (`FX:{id}`, `LY:{ref}`, …).
 *            Exact-key dedup: one document_number ⇒ at most one live journal.
 *
 *   Lane B — structural inter-account transfers keyed
 *            `sourceDim|targetDim|amount|date` with reference disambiguation.
 *            Delegates to the existing inter-account-utils index/matcher.
 *
 * `createJournalOnce` serializes each connection/key across processes, performs
 * a fresh upstream find, stamps the document number, creates at most once, and
 * verifies ambiguous create/confirm outcomes without retrying a POST.
 */

const DOC_PREFIX = { FX: "FX:", LY: "LY:", "LY-FX": "LY-FX:", DIV: "DIV-", YEC: "YEC:", PKM: "PKM-" } as const;
export type DocNamespace = keyof typeof DOC_PREFIX;
const namespaces = Object.keys(DOC_PREFIX) as DocNamespace[];

export interface DocKey {
  ns: DocNamespace;
  /** The identifier within the namespace — invoice id, Lightyear reference, … */
  id: string;
}

/** "FX:123" / "LY:OR-EVN9C76R7A" */
export function formatDocNumber(key: DocKey): string {
  return DOC_PREFIX[key.ns] + key.id;
}

/**
 * Parse a raw `document_number` into a DocKey, or `undefined` when it does not
 * carry a known namespace prefix (manual journals, legacy entries, …).
 *
 * Only the first ":" is treated as the separator, so a reference that itself
 * contains a colon (unusual, but possible for external ids) round-trips.
 */
export function parseDocNumber(raw: string | null | undefined): DocKey | undefined {
  if (typeof raw !== "string") return undefined;
  for (const ns of namespaces) {
    const prefix = DOC_PREFIX[ns];
    if (raw.startsWith(prefix) && raw.length > prefix.length) return { ns, id: raw.slice(prefix.length) };
  }
  return undefined;
}

export interface ExistingArtifact {
  journal_id: number;
  document_number: string;
  registered: boolean;
  is_deleted: boolean;
}

/**
 * Liveness filter applied at `find` time.
 * - `any`             — every artifact, including deleted/invalidated ones.
 * - `not_deleted`     — exclude deleted/invalidated journals (default). A
 *                       deleted FX/LY journal means the operator invalidated it
 *                       to re-post, so it must NOT block re-booking.
 * - `registered_only` — only confirmed, non-deleted journals.
 */
export type Liveness = "any" | "not_deleted" | "registered_only";

function passesLiveness(a: ExistingArtifact, liveness: Liveness): boolean {
  switch (liveness) {
    case "any":
      return true;
    case "registered_only":
      return a.registered && !a.is_deleted;
    case "not_deleted":
    default:
      return !a.is_deleted;
  }
}

/**
 * Outcome of {@link BookingGuard.resolveInterAccount}.
 * - `matched`   — a journal already covers this transfer; do NOT book.
 * - `ambiguous_refless` — a ref-less same-key collision that cannot be safely
 *   resolved; surface for operator review rather than booking or skipping.
 * - `none`      — no journal covers this transfer; safe to book.
 */
export type InterAccountResolution =
  | {
    status: "matched"; journal_id: number; matched_on: "reference" | "refless"; pool: "snapshot" | "in_run";
    /**
     * Found only through the transfer-leg window (beyond `maxGapDays`). Never
     * proof that the row is booked: callers hold it for review, neither
     * creating nor skipping it.
     */
    transfer_leg_window?: true;
  }
  | { status: "ambiguous_refless" }
  | { status: "none" };

export interface InterAccountQuery {
  sourceDim: number;
  targetDim: number;
  amount: number;
  date: string;
  /** Optional +/- day window around `date` (default 0 — exact date only). */
  maxGapDays?: number;
  /** Reference number for disambiguating same-amount/date/dims transfers. */
  reference?: string | null;
  /**
   * Also look beyond `maxGapDays` at dates at most
   * {@link WIDE_PAIR_MAX_BUSINESS_DAYS} business days (and ≤ 7 calendar days)
   * away: the transfer-leg window reconcile pairs legs with (Fri → Mon).
   * Consulted only when no candidate lies within `maxGapDays`; a match found
   * there carries `transfer_leg_window: true` (hold for review, never a quiet
   * skip), and candidates on two or more such dates are `ambiguous_refless`.
   */
  transferLegWindow?: boolean;
}

/** A live in-run entry (a journal booked or a ref-less journal consumed this run). */
function hasLiveInRunEntry(candidates: readonly InterAccountJournalEntry[] | undefined): boolean {
  return (candidates ?? []).some(c => !c.consumed && (c.origin ?? "snapshot") === "in_run");
}

/**
 * Whether `candidates` hold an entry the Lane B resolution of `reference`
 * would stop at: a match (a labelled journal answers only its own reference)
 * or a live in-run entry.
 */
function laneBHit(candidates: readonly InterAccountJournalEntry[] | undefined, reference: string | null | undefined): boolean {
  return findMatchingJournalEntry(candidates as InterAccountJournalEntry[] | undefined, reference, { reflessSkipsLabelled: true }) !== undefined ||
    hasLiveInRunEntry(candidates);
}

/**
 * The dates Lane B looks at for `q` in `index`, nearest-first: `q.date`, then
 * ±1 … ±`maxGapDays`; with `transferLegWindow`, also the further dates of the
 * transfer-leg window (`wide`), but only when no date within `maxGapDays`
 * closes it. `closeOn: "hit"` (the resolution): an entry the resolution would
 * stop at — a labelled journal of another reference does not close it.
 * `closeOn: "live"` (naming candidates, other-label checks): any live entry.
 * Shared by {@link BookingGuard} and callers that name a review's candidate
 * journals from their own index.
 */
export function interAccountLaneBDates(
  index: ReadonlyMap<string, readonly InterAccountJournalEntry[]>,
  q: Pick<InterAccountQuery, "sourceDim" | "targetDim" | "amount" | "date" | "maxGapDays" | "transferLegWindow" | "reference">,
  closeOn: "hit" | "live" = "live",
): { inner: string[]; wide: string[] } {
  const { inner, wide } = interAccountDateWindows(q);
  const closes = (date: string) => {
    const candidates = index.get(interAccountKey(q.sourceDim, q.targetDim, q.amount, date));
    return closeOn === "hit" ? laneBHit(candidates, q.reference) : (candidates ?? []).some(c => !c.consumed);
  };
  return { inner, wide: wide.length > 0 && !inner.some(closes) ? wide : [] };
}

function interAccountDateWindows(q: Pick<InterAccountQuery, "date" | "maxGapDays" | "transferLegWindow">): { inner: string[]; wide: string[] } {
  const gap = Math.max(0, Math.floor(q.maxGapDays ?? 0));
  const baseMs = toUtcDay(q.date); // UTC-midnight epoch millis
  if (!Number.isFinite(baseMs)) return { inner: [q.date], wide: [] };
  const DAY_MS = 86400000;
  const inner = [q.date];
  for (let d = 1; d <= gap; d++) {
    inner.push(msToIso(baseMs - d * DAY_MS));
    inner.push(msToIso(baseMs + d * DAY_MS));
  }
  const wide: string[] = [];
  if (q.transferLegWindow) {
    for (let d = gap + 1; d <= TRANSFER_LEG_WINDOW_CALENDAR_DAYS; d++) {
      for (const date of [msToIso(baseMs - d * DAY_MS), msToIso(baseMs + d * DAY_MS)]) {
        if (businessDaysApart(q.date, date) <= WIDE_PAIR_MAX_BUSINESS_DAYS) wide.push(date);
      }
    }
  }
  return { inner, wide };
}

export interface CreateOnceOptions {
  /** Recheck local evidence synchronously under the business-key lock after
   * the final remote read. Throw to stop before POST. */
  assertCreateAllowed?: () => void;
  /** Check alternative historical identifiers on the locked, fresh pre-create
   * snapshot only. Never adopt a legacy entry as recovery for a new POST. */
  findLegacyDuplicate?: (journals: readonly Journal[]) => Journal | undefined | Promise<Journal | undefined>;
  /** Liveness used for the pre-create dedup check (default `not_deleted`). */
  liveness?: Liveness;
  /** Attempt to confirm/register the created journal (default true). */
  confirm?: boolean;
  /** Persist the observed candidate before its first detail read. Its ID is
   * evidence for reconciliation, not proof that this POST created it. */
  onRecoveryCandidate?: (journalId: number) => void;
  /**
   * Checks a journal recovered after an ambiguous create (found by document
   * number, so not necessarily the payload sent) before it is confirmed.
   * Returns a problem description to refuse: the journal is then NOT
   * confirmed and {@link RecoveredJournalRejectedError} is thrown.
   */
  validateRecovered?: (journal: Journal, listed: Journal) => string | undefined;
}

/** A journal recovered after an ambiguous create failed the caller's `validateRecovered`; it was not confirmed. */
export class RecoveredJournalRejectedError extends Error {
  constructor(readonly journalId: number, readonly businessKey: string, readonly problem: string) {
    super(`Journal ${journalId} (${businessKey}) recovered after an ambiguous create ${problem}; it was not confirmed.`);
    this.name = "RecoveredJournalRejectedError";
  }
}

export type CreateOnceResult =
  | { status: "created"; journal_id: number; registered: boolean; recovered?: boolean; upstream_response?: ApiResponse }
  | { status: "duplicate"; journal_id: number };

export async function withBookingKeyLock<T>(
  connectionFingerprint: string,
  key: DocKey,
  fn: () => Promise<T>,
): Promise<T> {
  const lockDir = process.env.EARVELDAJA_LOCK_DIR ?? resolve(tmpdir(), "e-arveldaja-mcp-locks");
  const digest = createHash("sha256")
    .update(`${connectionFingerprint}\0journal\0${formatDocNumber(key)}`)
    .digest("hex");
  return withOwnedFileLock(resolve(lockDir, `${digest}.lock`), fn, { timeoutMs: 30_000, pollMs: 25 });
}

/**
 * Lock scope for a company-wide check-then-book (dividend § 157 headroom,
 * year-end close). The connection fingerprint hashes the credentials, so two
 * processes using different API keys for the same company would not serialize;
 * the company's tax reference number (or VAT number) plus the API environment
 * is the same for both. When the identity lookup FAILS the execute is refused
 * (thrown, retryable): a per-credential fallback would let a second key race
 * past the lock. Known limitation: a company that genuinely has neither a tax
 * reference number nor a VAT number falls back to the connection fingerprint
 * (serializes per credential only). The lock directory is per OS user / TMPDIR
 * (tmpdir() or EARVELDAJA_LOCK_DIR), so processes under different users or temp
 * dirs still do not serialize.
 */
export async function companyLedgerLockScope(api: ApiContext): Promise<string> {
  let vatInfo: Awaited<ReturnType<ApiContext["readonly"]["getVatInfo"]>>;
  try {
    vatInfo = await api.readonly.getVatInfo();
  } catch (error) {
    throw new Error("Could not determine company identity for the booking lock; retry.", { cause: error });
  }
  const companyId = vatInfo?.tax_refnumber?.trim() || vatInfo?.vat_number?.trim();
  if (companyId) return `company\0${api.journals.apiBaseUrl}\0${companyId}`;
  return api.journals.connectionFingerprint;
}

function isAmbiguousMutation(error: unknown): boolean {
  return classifyMutationFailure(error) === "indeterminate";
}

function interAccountKey(sourceDim: number, targetDim: number, amount: number, date: string): string {
  return `${sourceDim}|${targetDim}|${roundMoney(amount)}|${date}`;
}

export class BookingGuard {
  /** The raw snapshot, exposed read-only for callers that still scan directly. */
  readonly journals: readonly Journal[];

  private readonly api: ApiContext;

  // Lane A: document_number -> artifacts (arrays, since duplicates can exist).
  private readonly docIndex = new Map<string, ExistingArtifact[]>();

  // Lane B: bidirectional "sourceDim|targetDim|amount|date" -> journal entries.
  private readonly interAccountIndex: Map<string, InterAccountJournalEntry[]>;

  private constructor(api: ApiContext, journals: Journal[], ownDimensionIds: Set<number>) {
    this.api = api;
    this.journals = journals;
    this.interAccountIndex = buildInterAccountJournalIndex(journals, ownDimensionIds);

    for (const j of journals) {
      if (j.id == null) continue;
      const key = parseDocNumber(j.document_number);
      if (!key) continue;
      const dn = formatDocNumber(key);
      const artifact: ExistingArtifact = {
        journal_id: j.id,
        document_number: dn,
        registered: j.registered === true,
        is_deleted: j.is_deleted === true,
      };
      const existing = this.docIndex.get(dn);
      if (existing) existing.push(artifact);
      else this.docIndex.set(dn, [artifact]);
    }
  }

  /**
   * Load one snapshot of all journals (with postings, needed for Lane B) and
   * build both indexes. `ownDimensionIds` is only required for Lane B
   * inter-account matching — Lane A works without it. `reportOnly`: a preview,
   * no write relies on this snapshot (see `BaseResource.listAll`).
   */
  static async load(
    api: ApiContext,
    opts?: { ownDimensionIds?: Set<number>; reportOnly?: boolean },
  ): Promise<BookingGuard> {
    const ownDimensionIds = opts?.ownDimensionIds ?? new Set<number>();
    // Lane B (inter-account) needs postings to find the two bank legs, and it
    // is only meaningful when the caller supplies its own bank dimension ids.
    // Lane A only reads document_number/id/registered/is_deleted, all of which
    // the cheaper list endpoint carries — so a Lane-A-only caller avoids the
    // per-journal posting fetches that listAllWithPostings performs.
    const needsPostings = ownDimensionIds.size > 0;
    const reportOnly = opts?.reportOnly === true;
    const journals = needsPostings
      ? await (reportOnly ? api.journals.listAllWithPostings(undefined, { reportOnly }) : api.journals.listAllWithPostings())
      : await (reportOnly ? api.journals.listAll({ reportOnly }) : api.journals.listAll());
    return new BookingGuard(api, journals, ownDimensionIds);
  }

  /**
   * Build a guard over a journal snapshot the caller already fetched (with
   * postings), so a plan and its execute-time recheck resolve Lane B against
   * exactly the journals they were reviewed / revalidated on.
   */
  static fromSnapshot(api: ApiContext, journals: Journal[], ownDimensionIds: Set<number>): BookingGuard {
    return new BookingGuard(api, journals, ownDimensionIds);
  }

  // ---- Lane A: namespaced document_number keys ---------------------------

  /** First artifact for `key` passing `liveness` (default `not_deleted`). */
  find(key: DocKey, liveness: Liveness = "not_deleted"): ExistingArtifact | undefined {
    const artifacts = this.docIndex.get(formatDocNumber(key));
    if (!artifacts) return undefined;
    return artifacts.find(a => passesLiveness(a, liveness));
  }

  /** Record a freshly-created journal into the in-run Lane A index. */
  record(
    key: DocKey,
    journalId: number,
    meta?: { registered?: boolean; is_deleted?: boolean },
  ): void {
    const dn = formatDocNumber(key);
    const artifact: ExistingArtifact = {
      journal_id: journalId,
      document_number: dn,
      registered: meta?.registered ?? true,
      is_deleted: meta?.is_deleted ?? false,
    };
    const existing = this.docIndex.get(dn);
    if (existing) existing.push(artifact);
    else this.docIndex.set(dn, [artifact]);
  }

  /**
   * Guarded journal write. Returns `duplicate` (with the existing journal id)
   * when a live artifact already carries this key; otherwise creates the
   * journal with the document_number stamped, confirms it (unless
   * `confirm:false`), records only a proven outcome, and returns `created`.
   *
   * The caller's `payload.document_number` is ignored — the guard stamps it
   * from `key` so the key and the stored document_number can never diverge.
   */
  async createJournalOnce(
    key: DocKey,
    payload: Omit<Partial<Journal>, "document_number">,
    opts?: CreateOnceOptions,
  ): Promise<CreateOnceResult> {
    const fingerprint = this.api.journals.connectionFingerprint;
    // Ordinary LY commands need the same cross-key exclusion as pool commands,
    // including commands with no pool lock at all.
    const scope = key.ns === "LY" || key.ns === "LY-FX" ? poolConnectionIdentity(fingerprint) : fingerprint;
    return withBookingKeyLock(scope, key, async () => {
      const liveness = opts?.liveness ?? "not_deleted";
      const wantConfirm = opts?.confirm !== false;
      const businessKey = formatDocNumber(key);
      this.api.journals.invalidateListCache();
      const journals = await this.api.journals.listAll();
      const existing = BookingGuard.findKeyInJournals(journals, key, liveness);
      if (existing) return { status: "duplicate", journal_id: existing.journal_id };
      const legacy = await opts?.findLegacyDuplicate?.(journals);
      if (legacy) {
        if (legacy.id == null) throw new Error("Cannot verify a matching legacy journal without an ID.");
        return { status: "duplicate", journal_id: legacy.id };
      }

      opts?.assertCreateAllowed?.();
      const stamped: Partial<Journal> = { ...payload, document_number: businessKey };
      let created: ApiResponse | undefined;
      let journalId: number | undefined;
      let registered = false;
      let recoveredFrom: Journal | undefined;
      let recovered = false;
      let createAmbiguity: unknown;
      try {
        created = await this.api.journals.create(stamped);
        journalId = created.created_object_id;
        if (journalId == null || !Number.isSafeInteger(journalId) || journalId <= 0) {
          createAmbiguity = new Error("Create response did not contain a valid created_object_id.");
        }
      } catch (error) {
        if (!isAmbiguousMutation(error)) throw error;
        createAmbiguity = error;
      }

      if (createAmbiguity !== undefined) {
        try {
          this.api.journals.invalidateListCache();
          const found = BookingGuard.findKeyInJournals(
            await this.api.journals.listAll(), key, liveness, true,
          );
          if (!found) {
            throw BookingGuard.indeterminate("create", businessKey, createAmbiguity);
          }
          journalId = found.journal_id;
          registered = found.registered;
          recoveredFrom = found.listed;
          recovered = true;
        } catch (verificationError) {
          if (verificationError instanceof MutationIndeterminateError && verificationError.businessKey === businessKey) {
            throw verificationError;
          }
          throw BookingGuard.indeterminate("create", businessKey, verificationError);
        }
      }

      if (journalId == null || !Number.isSafeInteger(journalId) || journalId <= 0) {
        throw BookingGuard.indeterminate("create", businessKey, createAmbiguity);
      }
      const expectedId = journalId;
      const matchesWrite = (detail: Journal, registration: "registered" | "draft", listed?: Journal) => {
        if (!stamped.postings?.length) {
          return detail?.id === expectedId && !detail.is_deleted && detail.document_number === businessKey &&
            detail.effective_date === stamped.effective_date && detail.registered === (registration === "registered") &&
            detail.postings?.length === 0;
        }
        const expected = {
          journal_id: expectedId, document_number: businessKey, title: stamped.title, effective_date: stamped.effective_date,
          postings: canonicalPoolPostings(stamped.postings, stamped), registration, broker: null,
        };
        return (!listed || !listedJournalConflicts(listed, expected)) && checkJournalDetail(detail, expected) === "ok";
      };
      if (recoveredFrom) {
        opts?.onRecoveryCandidate?.(journalId);
        let detail = recoveredFrom;
        try {
          if (stamped.postings?.length || opts?.validateRecovered) {
            this.api.journals.invalidateListCache();
            detail = await this.api.journals.get(journalId);
          }
        } catch (error) {
          // A failed readback, even a 404, is not a definitive POST rejection.
          throw BookingGuard.indeterminate("create", businessKey, error, journalId);
        }
        const problem = detail?.id !== journalId ? "journal_id_changed" : opts?.validateRecovered?.(detail, recoveredFrom);
        if (problem !== undefined) throw new RecoveredJournalRejectedError(journalId, businessKey, problem);
        if (!matchesWrite(detail, registered ? "registered" : "draft", recoveredFrom)) {
          throw new RecoveredJournalRejectedError(journalId, businessKey, "Recovered journal differs from the reviewed entry.");
        }
      }

      if (!registered && wantConfirm) {
        try {
          await this.api.journals.confirm(journalId);
          registered = true;
        } catch (error) {
          if (!isAmbiguousMutation(error)) {
            BookingGuard.attachCreatedJournalId(error, journalId);
            throw error;
          }
          try {
            this.api.journals.invalidateListCache();
            const verified = await this.api.journals.get(journalId);
            if (!matchesWrite(verified, "registered")) {
              throw BookingGuard.indeterminate("confirm", businessKey, error, journalId);
            }
            registered = true;
            recovered = true;
          } catch (verificationError) {
            if (verificationError instanceof MutationIndeterminateError && verificationError.businessKey === businessKey) {
              throw verificationError;
            }
            throw BookingGuard.indeterminate("confirm", businessKey, verificationError, journalId);
          }
        }
      }

      this.record(key, journalId, { registered, is_deleted: false });
      return {
        status: "created",
        journal_id: journalId,
        registered,
        ...(recovered ? { recovered: true } : {}),
        ...(created?.created_object_id != null ? { upstream_response: created } : {}),
      };
    });
  }

  private static indeterminate(
    operation: "create" | "confirm",
    businessKey: string,
    cause: unknown,
    entityId?: number,
  ): MutationIndeterminateError {
    return new MutationIndeterminateError({
      operation,
      entity: "journal",
      entityId,
      businessKey,
      affectedCaches: ["/journals"],
      cause,
      nextAction: `List journals and verify ${businessKey} before retrying.`,
    });
  }

  private static attachCreatedJournalId(error: unknown, journalId: number): void {
    if ((typeof error === "object" && error !== null) || typeof error === "function") {
      if (!("createdJournalId" in error)) {
        Object.defineProperty(error, "createdJournalId", {
          value: journalId, enumerable: true, configurable: true,
        });
      }
    }
  }

  /**
   * Scan a raw journal array for the first journal carrying
   * `key`'s document_number. Used by the verify-then-retry path against a
   * freshly-fetched snapshot, applying the requested liveness without
   * disturbing the in-memory index. Recovery requires a unique live match.
   */
  private static findKeyInJournals(
    journals: readonly Journal[],
    key: DocKey,
    liveness: Liveness = "not_deleted",
    recovering = false,
  ): (ExistingArtifact & { listed: Journal }) | undefined {
    const target = formatDocNumber(key);
    const lightyear = key.ns === "LY" || key.ns === "LY-FX";
    const unique = lightyear || recovering || key.ns === "PKM";
    let found: (ExistingArtifact & { listed: Journal }) | undefined;
    for (const j of journals) {
      const k = parseDocNumber(unique ? j.document_number?.trim() : j.document_number);
      if (!k || formatDocNumber(k) !== target) continue;
      if (j.id == null || !Number.isSafeInteger(j.id) || j.id <= 0) {
        if (!j.is_deleted) throw new Error(lightyear ? "Cannot verify a matching Lightyear journal without an ID." : "Cannot verify a matching journal without a valid ID.");
        continue;
      }
      const artifact = {
        listed: j,
        journal_id: j.id,
        document_number: target,
        registered: j.registered === true,
        is_deleted: j.is_deleted === true,
      };
      if (!passesLiveness(artifact, liveness)) continue;
      if (!unique) return artifact;
      if (found) throw new Error(lightyear ? "Multiple live Lightyear journals claim this document number." : "Multiple live journals claim this document number.");
      found = artifact;
    }
    return found;
  }

  // ---- Lane B: structural inter-account transfers ------------------------

  /**
   * Find an existing inter-account journal for the given transfer, or
   * `undefined`. Delegates candidate selection to `findMatchingJournal`
   * (reference disambiguation). When `maxGapDays > 0`, scans the exact date
   * first, then outward day-by-day within the window.
   */
  findInterAccount(q: InterAccountQuery): number | undefined {
    // A transfer-leg-window match is never an answer here (it proves nothing).
    const { inner } = interAccountDateWindows(q);
    for (const date of inner) {
      const key = interAccountKey(q.sourceDim, q.targetDim, q.amount, date);
      const match = findMatchingJournal(this.interAccountIndex.get(key), q.reference);
      if (match !== undefined) return match;
    }
    return undefined;
  }

  /**
   * Resolve a transfer against the Lane B index with cardinality awareness.
   *
   * `findInterAccount` answers a boolean "does a journal exist for this key?",
   * which lets a single journal suppress unlimited same-key transfers. That is
   * fine when references disambiguate, but natively-confirmed inter-account
   * journals carry NO document_number (verified against the API), so two
   * distinct ref-less same-day/same-amount transfers collide. This method
   * disambiguates by consuming matched journals and by the entry's origin:
   *
   * - `reference` match → `matched` (never consumed: a same-ref re-import must
   *   keep being suppressed).
   * - ref-less match on a ref-less `snapshot` journal → `matched`, and the entry
   *   is consumed (default) AND a ref-less in-run marker is dropped on the key.
   *   One inter-account journal spans TWO bank legs, so the next same-key ref-less
   *   row (the mirror leg, or a genuine second transfer — structurally identical)
   *   hits that marker and resolves to `ambiguous_refless` rather than silently
   *   booking a duplicate. So one prior-run journal suppresses exactly one leg and
   *   turns any further same-key rows into review items.
   * - ref-less query against a labelled `snapshot` journal (e.g. an `FX:`
   *   conversion) → not matched at all: a labelled journal is identity-only,
   *   suppressed only by its own exact reference (`reflessSkipsLabelled`), so it
   *   never masks a genuine ref-less journal or marker behind it.
   * - any match on an `in_run` journal via the ref-less catch-all → `ambiguous_refless`:
   *   we cannot tell a genuine second transfer from a duplicate re-import of the
   *   first, so the caller must surface it for review rather than guess.
   * - no direct match, but a live `in_run` journal exists on this exact key with
   *   a *different* reference → `ambiguous_refless`: the two legs of one transfer
   *   legitimately carry different bank refs, so a differing-ref same-run
   *   collision is indistinguishable from a genuine second transfer.
   * - no live candidate (or only differing-ref / labelled `snapshot` journals,
   *   which are distinct prior-run identities) → `none` (safe to book).
   */
  resolveInterAccount(
    q: InterAccountQuery,
    opts?: { consume?: boolean },
  ): InterAccountResolution {
    const consume = opts?.consume !== false;
    const { inner, wide } = interAccountLaneBDates(this.interAccountIndex, q, "hit");
    // Beyond maxGapDays (the transfer-leg window, consulted only when no
    // candidate lies inside it) a match is flagged `transfer_leg_window` and
    // only when it is the one date holding any: two dates → ambiguous_refless.
    const wideHits = wide.filter(date => laneBHit(this.interAccountIndex.get(interAccountKey(q.sourceDim, q.targetDim, q.amount, date)), q.reference));
    if (wideHits.length > 1) return { status: "ambiguous_refless" };
    for (const date of [...inner, ...wideHits]) {
      const wideMark = inner.includes(date) ? {} : { transfer_leg_window: true as const };
      const key = interAccountKey(q.sourceDim, q.targetDim, q.amount, date);
      const candidates = this.interAccountIndex.get(key);
      const match = findMatchingJournalEntry(candidates, q.reference, { reflessSkipsLabelled: true });
      if (!match) {
        // No reference/ref-less match. If a same-key journal was booked THIS
        // run (an in_run entry that a differing ref caused us to reject), the
        // input is an indistinguishable mirror-vs-distinct case → review.
        // A differing-ref *snapshot* journal is a distinct prior-run identity,
        // so it does not block: keep scanning the remaining candidate dates.
        if (hasLiveInRunEntry(candidates)) return { status: "ambiguous_refless" };
        continue;
      }
      const pool = match.entry.origin ?? "snapshot";
      if (match.matchedOn === "reference") {
        return { status: "matched", journal_id: match.entry.journal_id, matched_on: "reference", pool, ...wideMark };
      }
      // ref-less catch-all match
      if (pool === "in_run") {
        // The matched same-key journal was created THIS run; a ref-less
        // collision here is indistinguishable from a duplicate re-import.
        return { status: "ambiguous_refless" };
      }
      // A ref-less snapshot journal covers this leg. Consume it (a ref-less
      // journal answers exactly one leg) AND drop a ref-less in-run marker on
      // the SAME key so the NEXT same-key ref-less row — which may be this
      // transfer's mirror leg (one journal spans two bank legs) or a genuine
      // second transfer, structurally indistinguishable — resolves to
      // ambiguous_refless (review) instead of silently booking a duplicate.
      // The marker is anchored to `date` (where the journal was actually found,
      // which under maxGapDays may differ from q.date), so the mirror leg's own
      // nearest-first window finds it exactly where this leg found the journal.
      if (consume && isReflessEntry(match.entry)) {
        match.entry.consumed = true;
        // Cover both legs of the journal, each at its own amount (fee-deducted legs differ).
        this.recordConsumedMarker(
          match.entry.legs ?? [
            { dimension: q.sourceDim, amount: q.amount },
            { dimension: q.targetDim, amount: q.amount },
          ],
          date,
        );
      }
      return { status: "matched", journal_id: match.entry.journal_id, matched_on: "refless", pool, ...wideMark };
    }
    return { status: "none" };
  }

  /**
   * True when a live LABELLED journal whose reference differs from
   * `q.reference` sits on this transfer's key within the ±`maxGapDays` window
   * (or, when that is empty, the transfer-leg window).
   * {@link resolveInterAccount} treats such a journal as a distinct identity
   * and answers `none`; a caller that cannot prove the difference (the journal
   * may be this very transfer booked from the other side under its own label)
   * uses this to route the row to review instead of booking it again.
   */
  hasOtherLabelledInterAccount(q: InterAccountQuery): boolean {
    const ref = normalizeReference(q.reference);
    const { inner, wide } = interAccountLaneBDates(this.interAccountIndex, q);
    return [...inner, ...wide].some(date =>
      (this.interAccountIndex.get(interAccountKey(q.sourceDim, q.targetDim, q.amount, date)) ?? []).some(c =>
        !c.consumed && !isReflessEntry(c) && normalizeReference(c.document_number) !== ref
      )
    );
  }


  /**
   * Drop a ref-less in-run "tripwire" marker under both directional keys (each leg at its own amount) for
   * `date`, recorded when a ref-less snapshot journal is consumed. It carries no
   * reference (so any subsequent same-key row hits the in_run → ambiguous_refless
   * branch regardless of that row's reference) and the sentinel journal id (so no
   * real journal id is ever surfaced from it and it is never itself consumed).
   */
  private recordConsumedMarker(legs: ReadonlyArray<{ dimension: number; amount: number }>, date: string): void {
    const marker: InterAccountJournalEntry = {
      journal_id: UNKNOWN_JOURNAL_ID,
      document_number: null,
      origin: "in_run",
    };
    for (const key of interAccountLegKeys(legs, date)) {
      const existing = this.interAccountIndex.get(key);
      if (existing) existing.push(marker);
      else this.interAccountIndex.set(key, [marker]);
    }
  }

  /** Record a freshly-created inter-account journal into the Lane B index. */
  recordInterAccount(
    q: Pick<InterAccountQuery, "sourceDim" | "targetDim" | "amount" | "date" | "reference">,
    journalId: number | undefined,
  ): void {
    const entry: InterAccountJournalEntry = {
      journal_id: journalId ?? UNKNOWN_JOURNAL_ID,
      document_number: q.reference ?? null,
      origin: "in_run",
    };
    const amount = roundMoney(q.amount);
    const key1 = `${q.sourceDim}|${q.targetDim}|${amount}|${q.date}`;
    const key2 = `${q.targetDim}|${q.sourceDim}|${amount}|${q.date}`;
    for (const key of [key1, key2]) {
      const existing = this.interAccountIndex.get(key);
      if (existing) existing.push(entry);
      else this.interAccountIndex.set(key, [entry]);
    }
  }
}

/** Epoch millis at UTC midnight -> "YYYY-MM-DD". */
function msToIso(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}
