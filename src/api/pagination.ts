import { isDeepStrictEqual } from "node:util";
import type { PaginatedResponse } from "../types/api.js";

export class PaginationMetadataError extends Error {
  constructor(requestedPage: number, detail: string) {
    super(`Pagination page ${String(requestedPage)}: ${detail}`);
  }
}

export class UnstablePageError extends PaginationMetadataError {}

function describeMetadataValue(value: unknown): string {
  if (typeof value === "number" || value === undefined) return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function validateRequestedPage(requestedPage: number): void {
  if (!Number.isInteger(requestedPage) || requestedPage < 1) {
    throw new PaginationMetadataError(
      requestedPage,
      `requested page must be a positive integer; received ${describeMetadataValue(requestedPage)}`,
    );
  }
}

/**
 * `pinnedLastPage` comes from page 1 of a walk or the preceding page of a manual read.
 * When a list holds an exact multiple of the page size, the live API announces
 * one page too many and serves that last page empty with `total_pages: 1`
 * (seen on /journals at 3700 rows: pages 1-37 say 38, page 38 is empty and
 * says 1). Only that shape — the announced last page, beyond page 1, with no
 * items — is accepted, and its total_pages is restored to the pinned value.
 */
export function validatePage<T>(response: unknown, requestedPage: number, pinnedLastPage?: number): PaginatedResponse<T> {
  validateRequestedPage(requestedPage);
  if (response === null || typeof response !== "object" || Array.isArray(response)) {
    throw new PaginationMetadataError(
      requestedPage,
      `response must be a non-null object; received ${describeMetadataValue(response)}`,
    );
  }

  const page = response as Partial<PaginatedResponse<T>>;
  if (!Array.isArray(page.items)) {
    throw new PaginationMetadataError(
      requestedPage,
      `items must be an array; received ${describeMetadataValue(page.items)}`,
    );
  }
  if (page.total_items !== undefined && (!Number.isSafeInteger(page.total_items) ||
    page.total_items < page.items.length || (page.total_pages === 1 && requestedPage === 1 && page.total_items !== page.items.length))) {
    throw new PaginationMetadataError(requestedPage, "invalid or inconsistent total_items");
  }
  if (page.current_page !== requestedPage) {
    throw new PaginationMetadataError(
      requestedPage,
      `current_page must equal requested page ${requestedPage}; received ${describeMetadataValue(page.current_page)}`,
    );
  }
  if (
    pinnedLastPage !== undefined &&
    requestedPage > 1 &&
    requestedPage === pinnedLastPage &&
    page.items.length === 0 &&
    page.total_pages === 1
  ) {
    // RIK's phantom page after an exact multiple of the page size resets
    // total_pages to 1 (live: /journals at 3700 rows). RIK sends no
    // total_items, but a reset count on that page must not read as drift.
    const { total_items: _phantomTotal, ...rest } = page as PaginatedResponse<T>;
    return { ...rest, total_pages: pinnedLastPage } as PaginatedResponse<T>;
  }
  if (
    !Number.isInteger(page.total_pages) ||
    (page.total_pages as number) < requestedPage
  ) {
    const ErrorType = pinnedLastPage !== undefined && Number.isInteger(page.total_pages) && Number(page.total_pages) > 0
      ? UnstablePageError : PaginationMetadataError;
    throw new ErrorType(
      requestedPage,
      `total_pages must be a positive integer at least ${requestedPage}; received ${describeMetadataValue(page.total_pages)}`,
    );
  }
  return page as PaginatedResponse<T>;
}

export function assertSamePageCount(response: PaginatedResponse<unknown>, pinnedTotalPages: number): void {
  if (response.total_pages === pinnedTotalPages) return;
  throw new UnstablePageError(
    response.current_page,
    `total_pages changed from ${pinnedTotalPages} to ${describeMetadataValue(response.total_pages)}`,
  );
}

export function appendPage<T>(
  response: PaginatedResponse<T>, pinnedTotalPages: number, seenIds: Set<string>, allItems: T[],
  pinnedTotalItems = response.total_items,
): void {
  const page = response.current_page;
  const count = allItems.length + response.items.length;
  if (pinnedTotalItems !== undefined && ((response.total_items !== undefined && pinnedTotalItems !== response.total_items) ||
    count > pinnedTotalItems || (page === pinnedTotalPages && count !== pinnedTotalItems))) {
    throw new UnstablePageError(page, "total_items changed or disagrees with returned rows");
  }
  assertSamePageCount(response, pinnedTotalPages);
  // Even an identical repeated row can mean another one shifted out
  // of view. A terminal empty page remains valid for exact multiples.
  if (page < response.total_pages && response.items.length === 0) {
    throw new UnstablePageError(page, "empty non-final page");
  }
  for (const item of response.items) {
    const id = (item as { id?: unknown } | null)?.id;
    if (typeof id === "number" || typeof id === "string") {
      if (seenIds.has(String(id))) throw new UnstablePageError(page, "repeated record ID");
      seenIds.add(String(id));
    }
    allItems.push(item);
  }
}

export async function verifyPageReset<T>(
  observed: readonly PaginatedResponse<T>[], requestedPage: number,
  read: (page: number) => Promise<unknown>, deadline = Infinity,
): Promise<void> {
  for (const previous of observed) {
    if (Date.now() > deadline) throw new PaginationMetadataError(requestedPage, "pagination timed out during terminal page verification");
    const page = previous.current_page;
    const fresh = validatePage<T>(await read(page), page, requestedPage);
    if (fresh.total_pages !== previous.total_pages || fresh.total_items !== previous.total_items || !isDeepStrictEqual(fresh.items, previous.items)) {
      throw new UnstablePageError(requestedPage, `page ${page} changed, restart from page 1`);
    }
  }
}
