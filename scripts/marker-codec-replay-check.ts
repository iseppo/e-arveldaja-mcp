// Local-only proof for the description codec (refactor step B1, PLAN §6
// criterion 3): every stored transaction description in the replay snapshots
// round-trips byte for byte, every reader view equals today's reader regex,
// and every parse part agrees with its readers except the recorded findings.
//
//   npx tsx scripts/marker-codec-replay-check.ts [snapshot-dir] [--companies ai,oy]
//
// Layout: <dir>/<company>/<date>/snapshot.json (recorded GET responses) and
// descriptions.json ({id, description} rows). Every transaction row of every
// snapshot is read: the /transactions list pages (all of 1..total_pages must be
// present with status 200) and /transactions/<id> detail reads. Each distinct
// stored text of a snapshot is checked once; the script reconciles that every
// row text is among the checked ones. It fails when an expected company or any
// snapshot is missing, a transaction response is incomplete, nothing is
// checked, or any check fails. The snapshots are gitignored (default
// .omc/research/replay-snapshots). Only counts and failing check names are
// printed, never a description.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { codecDifferences, parsePartDivergences } from "../src/__fixtures__/marker-descriptions.js";

const args = process.argv.slice(2);
const companiesFlag = args.indexOf("--companies");
const expectedCompanies = (companiesFlag >= 0 ? args[companiesFlag + 1] ?? "" : "ai,oy").split(",").filter(Boolean);
const root = resolve(args.find((arg, index) => !arg.startsWith("--") && args[index - 1] !== "--companies") ?? ".omc/research/replay-snapshots");

const problems: string[] = [];
const fail = (message: string) => problems.push(message);

type Row = { id?: unknown; description?: unknown };

/** Rows of one snapshot: list pages, detail reads and descriptions.json. */
function snapshotRows(dir: string, label: string): Row[] {
  const rows: Row[] = [];
  const snapshotFile = join(dir, "snapshot.json");
  if (!existsSync(snapshotFile)) {
    fail(`${label}: snapshot.json missing`);
    return rows;
  }
  let responses: Record<string, { status?: number; body?: unknown }>;
  try {
    responses = (JSON.parse(readFileSync(snapshotFile, "utf8")) as { responses: typeof responses }).responses;
  } catch {
    fail(`${label}: snapshot.json unreadable`);
    return rows;
  }
  const pages = new Map<number, number>();
  let listTotal: number | undefined;
  for (const [key, response] of Object.entries(responses)) {
    const list = /^GET \S+\/v1\/transactions\?(?:.*&)?page=(\d+)(?:&.*)?$/.exec(key);
    const detail = /^GET \S+\/v1\/transactions\/(\d+)$/.exec(key);
    if (!list && !detail) {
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
    const page = body as { current_page?: number; total_pages?: number; items?: Row[] };
    if (!Array.isArray(page.items) || typeof page.total_pages !== "number") {
      fail(`${label}: a transactions page has no items/total_pages`);
      continue;
    }
    if (listTotal !== undefined && listTotal !== page.total_pages) fail(`${label}: transactions pages disagree on total_pages`);
    listTotal = page.total_pages;
    pages.set(Number(list![1]), page.items.length);
    rows.push(...page.items);
  }
  if (listTotal === undefined) fail(`${label}: no transactions list pages`);
  else for (let page = 1; page <= listTotal; page++) if (!pages.has(page)) fail(`${label}: transactions page ${page} of ${listTotal} missing`);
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
    console.log(`${label}: ${rows.length} rows retrieved (${ids} distinct ids, ${withText} with a description), ${checked} distinct texts checked, ${snapshotFailed} failing`);
  }
}
if (totalTexts === 0) fail("no descriptions checked");
console.log(`Total: ${totalRows} rows, ${totalTexts} distinct texts checked, ${failed} failing, ${problems.length} coverage problems.`);
for (const problem of problems) console.log(`  coverage: ${problem}`);
for (const [name, count] of failedChecks) console.log(`  ${name}: ${count}`);
for (const [finding, count] of findings) console.log(`  recorded divergence ${finding}: ${count} descriptions`);
process.exit(failed === 0 && problems.length === 0 ? 0 : 1);
