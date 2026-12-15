// Local-only proof for the description codec (refactor step B1, PLAN §6
// criterion 3): every stored transaction description in the replay snapshots
// round-trips byte for byte, every reader view equals today's reader regex,
// and every parse part agrees with its readers except the recorded findings.
//
//   npx tsx scripts/marker-codec-replay-check.ts [snapshot-dir]
//
// The snapshots are gitignored (default .omc/research/replay-snapshots). When
// the folder is absent the script says so and exits 0. Only counts and the
// failing check names are printed, never a description.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { codecDifferences, parsePartDivergences } from "../src/__fixtures__/marker-descriptions.js";

const root = resolve(process.argv[2] ?? ".omc/research/replay-snapshots");

function jsonFiles(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return jsonFiles(path);
    return name.endsWith(".json") ? [path] : [];
  });
}

/**
 * Every string `description` of an object that has an `accounts_dimensions_id`
 * key (a bank transaction), keyed by id so list pages and detail reads of one
 * row count once. A recorded HTTP `body` holding JSON is read too.
 */
function transactionDescriptions(value: unknown, out: Map<string, string>): void {
  if (Array.isArray(value)) {
    for (const item of value) transactionDescriptions(item, out);
    return;
  }
  if (value === null || typeof value !== "object") return;
  const record = value as Record<string, unknown>;
  if (typeof record.description === "string" && "accounts_dimensions_id" in record) {
    out.set(typeof record.id === "number" ? `id:${record.id}` : `n:${out.size}`, record.description);
  }
  for (const [key, child] of Object.entries(record)) {
    if (key === "body" && typeof child === "string" && /^\s*[[{]/.test(child)) {
      try {
        transactionDescriptions(JSON.parse(child), out);
      } catch {
        // Not JSON after all: nothing to read.
      }
    } else {
      transactionDescriptions(child, out);
    }
  }
}

if (!existsSync(root)) {
  console.log(`No replay snapshots at ${root}; nothing checked.`);
  process.exit(0);
}

// One map per company folder (the first path segment): ids are per company.
const byCompany = new Map<string, Map<string, string>>();
let unreadable = 0;
for (const file of jsonFiles(root)) {
  const company = relative(root, file).split(/[\\/]/)[0]!;
  const descriptions = byCompany.get(company) ?? new Map<string, string>();
  byCompany.set(company, descriptions);
  try {
    transactionDescriptions(JSON.parse(readFileSync(file, "utf8")), descriptions);
  } catch {
    // The parser's message can quote file content: print the path only.
    console.log(`${relative(root, file)}: unreadable JSON`);
    unreadable++;
  }
}

let total = 0;
let failed = 0;
const failedChecks = new Map<string, number>();
const findings = new Map<string, number>();
for (const [company, descriptions] of byCompany) {
  let companyFailed = 0;
  for (const description of descriptions.values()) {
    const parts = parsePartDivergences(description);
    for (const { finding } of new Map(parts.findings.map(item => [item.finding, item])).values()) {
      findings.set(finding, (findings.get(finding) ?? 0) + 1);
    }
    const differences = [...codecDifferences(description), ...parts.unexpected];
    if (differences.length === 0) continue;
    companyFailed++;
    for (const difference of differences) {
      const name = difference.slice(0, difference.indexOf(":"));
      failedChecks.set(name, (failedChecks.get(name) ?? 0) + 1);
    }
  }
  total += descriptions.size;
  failed += companyFailed;
  console.log(`${company}: ${descriptions.size} stored transaction descriptions, ${companyFailed} failing`);
}
console.log(`Total: ${total} stored transaction descriptions, ${failed} failing, ${unreadable} unreadable files.`);
for (const [name, count] of failedChecks) console.log(`  ${name}: ${count}`);
for (const [finding, count] of findings) console.log(`  recorded divergence ${finding}: ${count} descriptions`);
process.exit(failed === 0 && unreadable === 0 ? 0 : 1);
