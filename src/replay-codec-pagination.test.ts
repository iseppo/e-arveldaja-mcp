import { describe, expect, it } from "vitest";
import { unfilteredTransactionRows } from "../scripts/marker-codec-replay-check.js";

// The codec check's coverage proof (M5): the unfiltered transactions list must
// validate with the production pagination rules. SYNTHETIC data only.

const BASE = "GET https://rmp-api.rik.ee/v1/transactions";
const page = (body: unknown) => ({ status: 200, body: JSON.stringify(body) });
const rows = (from: number, count: number) => Array.from({ length: count }, (_, i) => ({ id: from + i, description: `text ${from + i}` }));

describe("codec check: unfiltered transactions list coverage (M5)", () => {
  it("accepts a complete list and reads every row", () => {
    const result = unfilteredTransactionRows({
      [`${BASE}?page=1`]: page({ current_page: 1, total_pages: 2, items: rows(1, 3) }),
      [`${BASE}?page=2`]: page({ current_page: 2, total_pages: 2, items: rows(4, 1) }),
    });
    expect(result.problems).toEqual([]);
    expect(result.rows.map(row => row.id)).toEqual([1, 2, 3, 4]);
  });

  it("rejects page 2 answering as page 1 with the same row", () => {
    const result = unfilteredTransactionRows({
      [`${BASE}?page=1`]: page({ current_page: 1, total_pages: 2, items: rows(44, 1) }),
      [`${BASE}?page=2`]: page({ current_page: 1, total_pages: 2, items: rows(44, 1) }),
    });
    expect(result.problems).toEqual([expect.stringMatching(/current_page must equal requested page 2/)]);
  });

  it("rejects duplicate page content under the right page number", () => {
    const result = unfilteredTransactionRows({
      [`${BASE}?page=1`]: page({ current_page: 1, total_pages: 2, items: rows(44, 1) }),
      [`${BASE}?page=2`]: page({ current_page: 2, total_pages: 2, items: rows(44, 1) }),
    });
    expect(result.problems).toEqual([expect.stringMatching(/repeated record ID/)]);
  });

  it("rejects a single page that claims more items than it has", () => {
    const result = unfilteredTransactionRows({ [`${BASE}?page=1`]: page({ current_page: 1, total_pages: 1, total_items: 4, items: rows(1, 1) }) });
    expect(result.problems).toEqual([expect.stringMatching(/total_items/)]);
  });

  it("reconciles total_items to the rows read across pages", () => {
    const result = unfilteredTransactionRows({
      [`${BASE}?page=1`]: page({ current_page: 1, total_pages: 2, total_items: 5, items: rows(1, 3) }),
      [`${BASE}?page=2`]: page({ current_page: 2, total_pages: 2, total_items: 5, items: rows(4, 1) }),
    });
    expect(result.problems).toEqual([expect.stringMatching(/total_items changed or disagrees with returned rows/)]);
  });

  it("without total_items, a short page before the last means rows may be missing", () => {
    const result = unfilteredTransactionRows({
      [`${BASE}?page=1`]: page({ current_page: 1, total_pages: 3, items: rows(1, 3) }),
      [`${BASE}?page=2`]: page({ current_page: 2, total_pages: 3, items: rows(4, 2) }),
      [`${BASE}?page=3`]: page({ current_page: 3, total_pages: 3, items: rows(6, 1) }),
    });
    expect(result.problems).toEqual([expect.stringMatching(/page lengths 3,2,1/)]);
  });

  it("rejects a missing page and a page beyond total_pages", () => {
    expect(unfilteredTransactionRows({
      [`${BASE}?page=1`]: page({ current_page: 1, total_pages: 2, items: rows(1, 3) }),
    }).problems).toEqual([expect.stringMatching(/page 2: missing/)]);
    expect(unfilteredTransactionRows({
      [`${BASE}?page=1`]: page({ current_page: 1, total_pages: 1, items: rows(1, 3) }),
      [`${BASE}?page=2`]: page({ current_page: 2, total_pages: 2, items: rows(4, 1) }),
    }).problems).toEqual(["list page 2 beyond total_pages 1"]);
  });

  it("accepts RIK's empty terminal page that resets total_pages to 1 after a full page", () => {
    const result = unfilteredTransactionRows({
      [`${BASE}?page=1`]: page({ current_page: 1, total_pages: 2, items: rows(1, 3) }),
      [`${BASE}?page=2`]: page({ current_page: 2, total_pages: 1, items: [] }),
    });
    expect(result.problems).toEqual([]);
    expect(result.rows).toHaveLength(3);
  });

  it("ignores filtered queries and detail reads for coverage", () => {
    const result = unfilteredTransactionRows({
      [`${BASE}?page=1&start_date=2026-01-01`]: page({ current_page: 1, total_pages: 1, items: rows(1, 3) }),
      [`${BASE}/1`]: page(rows(1, 1)[0]),
    });
    expect(result.problems).toEqual(["no unfiltered list page 1"]);
  });

  it("pins the first defined total_items across pages, as production does (Astra round 3)", () => {
    // Three one-row pages, total_items absent / 4 / absent: page 2 pins 4, the last page has 3.
    const late = unfilteredTransactionRows({
      [`${BASE}?page=1`]: page({ current_page: 1, total_pages: 3, items: rows(1, 1) }),
      [`${BASE}?page=2`]: page({ current_page: 2, total_pages: 3, total_items: 4, items: rows(2, 1) }),
      [`${BASE}?page=3`]: page({ current_page: 3, total_pages: 3, items: rows(3, 1) }),
    });
    expect(late.problems).toEqual([expect.stringMatching(/total_items changed or disagrees with returned rows/)]);
    const agreeing = unfilteredTransactionRows({
      [`${BASE}?page=1`]: page({ current_page: 1, total_pages: 3, items: rows(1, 1) }),
      [`${BASE}?page=2`]: page({ current_page: 2, total_pages: 3, total_items: 3, items: rows(2, 1) }),
      [`${BASE}?page=3`]: page({ current_page: 3, total_pages: 3, items: rows(3, 1) }),
    });
    expect(agreeing.problems).toEqual([]);
  });

  it("rejects the same page recorded under two spellings", () => {
    const result = unfilteredTransactionRows({
      [`${BASE}?page=1`]: page({ current_page: 1, total_pages: 1, items: rows(1, 1) }),
      [`${BASE}?page=01`]: page({ current_page: 1, total_pages: 1, items: rows(2, 1) }),
    });
    expect(result.problems).toEqual(["list page 1 recorded twice"]);
  });
});
