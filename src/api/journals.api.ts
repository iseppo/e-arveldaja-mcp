import type { HttpClient } from "../http-client.js";
import type { Journal, ApiResponse } from "../types/api.js";
import type { CreateJournalRequest, UpdateJournalRequest } from "../types/mutations.js";
import { BaseResource, cache } from "./base-resource.js";
import { HttpError, type HttpMethod } from "../http-client.js";
import { cachedJournalWithPostings, rememberJournalWithPostings } from "./journal-postings-cache.js";

/** Backend limit: POST/PATCH /journals answers 409 for a longer title. */
export const JOURNAL_TITLE_MAX_LENGTH = 100;

export class JournalDetailLimitError extends Error {
  constructor(readonly needed: number, readonly limit: number) {
    super(`Journal details required: ${needed}, limit: ${limit}.`);
  }
}

/** The over-long-title message, or undefined when `title` fits. */
export function journalTitleLengthMessage(title: unknown): string | undefined {
  if (typeof title !== "string" || title.length <= JOURNAL_TITLE_MAX_LENGTH) return undefined;
  return `Journal title is ${title.length} characters; e-arveldaja accepts at most ${JOURNAL_TITLE_MAX_LENGTH}. Refused before sending; nothing was written.`;
}

/**
 * Refuse an over-long title before sending, for every journal creator (CRUD
 * tools and the Lightyear/dividend/year-end/import flows alike). Raised as a
 * 4xx HttpError so mutation-outcome classification reads it as definitive:
 * nothing was written.
 */
function assertJournalTitleLength(title: unknown, method: HttpMethod, path: string): void {
  const message = journalTitleLengthMessage(title);
  if (message === undefined) return;
  throw new HttpError(
    message,
    400,
    method,
    path,
    { recovery_hint: "Shorten the journal title and retry; put longer explanations in the attached source document." },
  );
}

export class JournalsApi extends BaseResource<Journal> {
  constructor(client: HttpClient) {
    super(client, "/journals");
  }

  // Narrow the create/update boundary from `Partial<Journal>` to request types
  // that omit server-managed fields (id, number, registered, register_date,
  // operations_id, operation_type, …). Delegates to the shared write layer.
  override async create(data: CreateJournalRequest): Promise<ApiResponse> {
    assertJournalTitleLength(data.title, "POST", this.basePath);
    return super.create(data);
  }

  override async update(id: number, data: UpdateJournalRequest): Promise<ApiResponse> {
    assertJournalTitleLength(data.title, "PATCH", `${this.basePath}/${id}`);
    return super.update(id, data);
  }

  /**
   * Load all journals with postings guaranteed to be populated.
   * The list endpoint may omit postings; this method fetches individual
   * journals as needed and caches the enriched result for 120s. A journal
   * fetched earlier is reused while its list row is unchanged
   * (`journal-postings-cache.ts`): after a write the list is read again, but
   * only new or changed journals are fetched one by one.
   * `range`: only journals whose effective_date lies in it (filtered
   * server-side by `/journals`); callers filter again by date.
   * `fresh`: re-read the list and GET every journal without postings, past both
   * caches. A draft's postings can be edited outside this process without
   * changing its list row, so draft-reading checks ask for this; the fetched
   * journals still refresh the postings store.
   * `reportOnly`: as for `listAll`, never for a read that a write relies on;
   * without `range` only, and `fresh` overrides it.
   */
  async listAllWithPostings(
    range?: { start_date: string; end_date: string },
    options: { fresh?: boolean; reportOnly?: boolean; maxDetailReads?: number } = {},
  ): Promise<Journal[]> {
    const fullKey = this.cacheKey(range === undefined
      ? `${this.basePath}:allWithPostings`
      : `${this.basePath}:allWithPostings:${range.start_date}:${range.end_date}`);
    if (options.fresh) this.invalidateListCache();
    const reportOnly = options.reportOnly === true && range === undefined && !options.fresh;
    const refreshedKey = this.cacheKey(`${this.basePath}:refreshedWithPostings`);
    const cached = cache.get<Journal[]>(fullKey) ?? (reportOnly ? cache.get<Journal[]>(refreshedKey) : undefined);
    if (cached) return cached;
    const cacheKey = reportOnly ? refreshedKey : fullKey;
    // A fresh read has just started a new cache generation, so it joins no older read.
    const limit = options.maxDetailReads;
    return this.shareRead(limit == null ? cacheKey : cacheKey + ":limit:" + limit,
      () => this.readAllWithPostings(cacheKey, range, options.fresh === true, reportOnly, limit));
  }

  private async readAllWithPostings(
    cacheKey: string, range: { start_date: string; end_date: string } | undefined, fresh: boolean, reportOnly: boolean,
    limit?: number,
  ): Promise<Journal[]> {
    const gen = cache.generation;
    const all = await this.listAll(reportOnly ? { reportOnly } : range);
    const namespace = this.client.cacheNamespace;

    // Identify which journals need individual fetch (missing postings, not fetched for this list row before)
    const fetchIndices: number[] = [];
    for (let i = 0; i < all.length; i++) {
      const journal = all[i]!;
      if (!journal.postings || journal.postings.length === 0) {
        if (journal.id == null) continue;
        const known = fresh ? undefined : cachedJournalWithPostings(namespace, journal);
        if (known) all[i] = known;
        else fetchIndices.push(i);
      }
    }

    // A partial ledger must never reach either the caller or the list cache.
    if (limit != null && fetchIndices.length > limit) throw new JournalDetailLimitError(fetchIndices.length, limit);
    // Fetch in parallel batches of 5 to limit concurrent API calls
    const batchSize = 5;
    for (let i = 0; i < fetchIndices.length; i += batchSize) {
      const batch = fetchIndices.slice(i, i + batchSize);
      const batchGen = cache.generation;
      const results = await Promise.all(batch.map(idx => this.get(all[idx]!.id!)));
      for (let j = 0; j < batch.length; j++) {
        rememberJournalWithPostings(namespace, all[batch[j]!]!, results[j]!, batchGen);
        all[batch[j]!] = results[j]!;
      }
    }

    cache.setIfSameGeneration(cacheKey, all, gen, 120);
    return all;
  }

  async confirm(id: number): Promise<ApiResponse> {
    // If this journal is linked to a transaction (operation_type=TRANSACTION),
    // the transaction's displayed status changes too — bust the transaction
    // cache so list_transactions doesn't serve stale status.
    return this.writer.write({
      action: "register", id,
      nextAction: `Re-read journal ${id} and check whether it is already registered before retrying.`,
    });
  }

  async invalidate(id: number): Promise<ApiResponse> {
    return this.writer.write({
      action: "invalidate", id,
      nextAction: `Re-read journal ${id} and check whether it is already invalidated before retrying.`,
    });
  }

}
