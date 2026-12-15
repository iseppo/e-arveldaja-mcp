// Local-only proof for the description codec (refactor step B1, PLAN §6
// criterion 3): every stored transaction description in the replay snapshots
// round-trips byte for byte, every reader view equals today's reader regex,
// and every parse part agrees with its readers except the recorded findings.
//
//   npx tsx scripts/marker-codec-replay-check.ts [snapshot-dir] [--companies ai,oy]
//
// Layout: <dir>/<company>/<date>/snapshot.json (recorded GET responses) and
// descriptions.json ({id, description} rows). Every transaction row of every
// snapshot is read. Coverage comes from the complete unfiltered list
// (/transactions?page=N), validated on its own with the production pagination
// rules (src/api/pagination.ts): every page 1..total_pages present with status
// 200, current_page equal to the requested page, total_pages stable (RIK's
// empty terminal page after an exact multiple of the page size, which resets
// total_pages to 1, accepted), no record id on two pages, and total_items
// equal to the rows read. RIK sends no total_items; then every page before the
// last must be as long as page 1 and the last no longer. Filtered list queries,
// /transactions/<id> detail reads and descriptions.json add texts but never
// count as coverage. Each distinct stored text of a snapshot is checked once.
// It fails when an expected company or any snapshot is missing, the unfiltered
// list does not validate, nothing is checked, or any check fails. The snapshots are gitignored (default
// .omc/research/replay-snapshots). Only counts and failing check names are
// printed, never a description.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { codecDifferences, parsePartDivergences } from "../src/__fixtures__/marker-descriptions.js";
import { appendPage, PaginationMetadataError, validatePage } from "../src/api/pagination.js";

const problems: string[] = [];
const fail = (message: string) => problems.push(message);

type Row = { id?: unknown; description?: unknown };
type Responses = Record<string, { status?: number; body?: unknown }>;

const UNFILTERED_PAGE = /^GET \S+\/v1\/transactions\?page=(\d+)$/;

/**
 * Rows of the complete unfiltered transactions list in `responses`, validated
 * with the production pagination rules; `problems` lists why the list does
 * not prove coverage (empty = complete).
 */
export function unfilteredTransactionRows(responses: Responses): { rows: Row[]; pages: number; problems: string[] } {
  const bodies = new Map<number, unknown>();
  const out: Row[] = [];
  const listProblems: string[] = [];
  for (const [key, response] of Object.entries(responses)) {
    const match = UNFILTERED_PAGE.exec(key);
    if (!match) continue;
    if (response.status !== 200 || typeof response.body !== "string") {
      listProblems.push(`list page ${match[1]} is not a 200 body`);
      continue;
    }
    // "?page=1" and "?page=01" are one page: two texts for it cannot both be the list.
    if (bodies.has(Number(match[1]))) {
      listProblems.push(`list page ${Number(match[1])} recorded twice`);
      continue;
    }
    try {
      bodies.set(Number(match[1]), JSON.parse(response.body));
    } catch {
      listProblems.push(`list page ${match[1]} is not JSON`);
    }
  }
  if (listProblems.length) return { rows: out, pages: 0, problems: listProblems };
  if (!bodies.has(1)) return { rows: out, pages: 0, problems: ["no unfiltered list page 1"] };
  try {
    const first = validatePage<Row>(bodies.get(1), 1);
    const lastPage = first.total_pages;
    const seenIds = new Set<string>();
    const lengths: number[] = [];
    // The first defined total_items across pages, as src/api/base-resource.ts pins it.
    let pinnedTotalItems = first.total_items;
    for (let page = 1; page <= lastPage; page++) {
      if (!bodies.has(page)) throw new PaginationMetadataError(page, `missing (total_pages ${lastPage})`);
      const response = page === 1 ? first : validatePage<Row>(bodies.get(page), page, lastPage);
      if (response.items.some(item => typeof item?.id !== "number" && typeof item?.id !== "string")) {
        throw new PaginationMetadataError(page, "a row has no id, so repeated rows cannot be detected");
      }
      pinnedTotalItems ??= response.total_items;
      appendPage(response, lastPage, seenIds, out, pinnedTotalItems);
      lengths.push(response.items.length);
    }
    for (const page of bodies.keys()) if (page > lastPage) listProblems.push(`list page ${page} beyond total_pages ${lastPage}`);
    if (pinnedTotalItems === undefined) {
      // No total_items (RIK): reconcile the rows read against the page size page 1 shows.
      const size = lengths[0]!;
      if (lengths.slice(0, -1).some(length => length !== size) || lengths[lengths.length - 1]! > size) {
        listProblems.push(`page lengths ${lengths.join(",")} do not fit one page size: rows may be missing`);
      }
    }
    return { rows: out, pages: lastPage, problems: listProblems };
  } catch (error) {
    return { rows: out, pages: 0, problems: [...listProblems, error instanceof Error ? error.message : String(error)] };
  }
}

/** Rows of one snapshot: list pages, detail reads and descriptions.json. */
function snapshotRows(dir: string, label: string): Row[] {
  const rows: Row[] = [];
  const snapshotFile = join(dir, "snapshot.json");
  if (!existsSync(snapshotFile)) {
    fail(`${label}: snapshot.json missing`);
    return rows;
  }
  let responses: Responses;
  try {
    responses = (JSON.parse(readFileSync(snapshotFile, "utf8")) as { responses: Responses }).responses;
  } catch {
    fail(`${label}: snapshot.json unreadable`);
    return rows;
  }
  const list = unfilteredTransactionRows(responses);
  for (const problem of list.problems) fail(`${label}: unfiltered transactions list: ${problem}`);
  rows.push(...list.rows);
  for (const [key, response] of Object.entries(responses)) {
    if (UNFILTERED_PAGE.test(key)) continue;
    const filtered = /^GET \S+\/v1\/transactions\?(?:.*&)?page=(\d+)(?:&.*)?$/.exec(key);
    const detail = /^GET \S+\/v1\/transactions\/(\d+)$/.exec(key);
    if (!filtered && !detail) {
      if (/^GET \S+\/v1\/transactions(?:[?/]|$)/.test(key)) fail(`${label}: unrecognised transactions request shape`);
      continue;
    }
    if (response.status !== 200 || typeof response.body !== "string") {
      fail(`${label}: a transactions response is not a 200 body`);
      continue;
    }
    let body: unknown;
    try {
      body = JSON.parse(response.body);
    } catch {
      fail(`${label}: a transactions body is not JSON`);
      continue;
    }
    if (detail) {
      rows.push(body as Row);
      continue;
    }
    // A filtered list query: its texts are checked too, but it is not coverage.
    const page = body as { items?: Row[] };
    if (!Array.isArray(page.items)) {
      fail(`${label}: a filtered transactions page has no items`);
      continue;
    }
    rows.push(...page.items);
  }
  listRows.set(label, list);
  const descriptionsFile = join(dir, "descriptions.json");
  if (existsSync(descriptionsFile)) {
    try {
      const stored = JSON.parse(readFileSync(descriptionsFile, "utf8")) as unknown;
      if (!Array.isArray(stored)) fail(`${label}: descriptions.json is not a list`);
      else rows.push(...(stored as Row[]));
    } catch {
      fail(`${label}: descriptions.json unreadable`);
    }
  }
  return rows;
}

const listRows = new Map<string, ReturnType<typeof unfilteredTransactionRows>>();

function main(): void {
  const args = process.argv.slice(2);
  const companiesFlag = args.indexOf("--companies");
  const expectedCompanies = (companiesFlag >= 0 ? args[companiesFlag + 1] ?? "" : "ai,oy").split(",").filter(Boolean);
  const root = resolve(args.find((arg, index) => !arg.startsWith("--") && args[index - 1] !== "--companies") ?? ".omc/research/replay-snapshots");
  if (!existsSync(root)) {
    console.log(`No replay snapshots at ${root}; nothing checked.`);
    process.exit(1);
  }
  const companies = readdirSync(root).filter(name => statSync(join(root, name)).isDirectory()).sort();
  for (const company of expectedCompanies) if (!companies.includes(company)) fail(`expected company ${company} missing`);

  let totalRows = 0;
  let totalTexts = 0;
  let failed = 0;
  const failedChecks = new Map<string, number>();
  const findings = new Map<string, number>();
  for (const company of companies) {
    const dates = readdirSync(join(root, company)).filter(name => statSync(join(root, company, name)).isDirectory()).sort();
    if (dates.length === 0) fail(`${company}: no snapshots`);
    for (const date of dates) {
      const label = `${company}/${date}`;
      const rows = snapshotRows(join(root, company, date), label);
      const texts = new Set<string>();
      let withText = 0;
      for (const row of rows) {
        if (typeof row.description === "string") {
          withText++;
          texts.add(row.description);
        } else if (row.description !== null && row.description !== undefined) {
          fail(`${label}: a row has a non-string description`);
        }
      }
      let snapshotFailed = 0;
      let checked = 0;
      for (const description of texts) {
        checked++;
        const parts = parsePartDivergences(description);
        for (const { finding } of new Map(parts.findings.map(item => [item.finding, item])).values()) {
          findings.set(finding, (findings.get(finding) ?? 0) + 1);
        }
        const differences = [...codecDifferences(description), ...parts.unexpected];
        if (differences.length === 0) continue;
        snapshotFailed++;
        for (const difference of differences) {
          const name = difference.slice(0, difference.indexOf(":"));
          failedChecks.set(name, (failedChecks.get(name) ?? 0) + 1);
        }
      }
      // Reconciliation: every row text was checked, and nothing else was.
      if (checked !== texts.size || rows.some(row => typeof row.description === "string" && !texts.has(row.description))) {
        fail(`${label}: checked texts do not reconcile with the rows retrieved`);
      }
      if (rows.length === 0) fail(`${label}: no transaction rows`);
      totalRows += rows.length;
      totalTexts += checked;
      failed += snapshotFailed;
      const ids = new Set(rows.map(row => row.id).filter(id => id !== undefined)).size;
      const list = listRows.get(label);
      console.log(`${label}: unfiltered list ${list?.rows.length ?? 0} rows on ${list?.pages ?? 0} page(s)${list?.problems.length ? " (INVALID)" : ""}; ` +
        `${rows.length} rows retrieved in all (${ids} distinct ids, ${withText} with a description), ${checked} distinct texts checked, ${snapshotFailed} failing`);
    }
  }
  if (totalTexts === 0) fail("no descriptions checked");
  console.log(`Total: ${totalRows} rows, ${totalTexts} distinct texts checked, ${failed} failing, ${problems.length} coverage problems.`);
  for (const problem of problems) console.log(`  coverage: ${problem}`);
  for (const [name, count] of failedChecks) console.log(`  ${name}: ${count}`);
  for (const [finding, count] of findings) console.log(`  recorded divergence ${finding}: ${count} descriptions`);
  process.exit(failed === 0 && problems.length === 0 ? 0 : 1);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) main();
