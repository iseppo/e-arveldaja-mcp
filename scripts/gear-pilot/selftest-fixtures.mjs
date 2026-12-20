// Run with node --import tsx. Never load product modules before isolation.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "gear-builders-"));
for (const k of Object.keys(process.env)) if (/^(EARVELDAJA_|WISE_|LHV_)/.test(k)) delete process.env[k];
process.chdir(root);
Object.assign(process.env, {
  HOME: root, XDG_CONFIG_HOME: root, EARVELDAJA_CONFIG_DIR: root,
  EARVELDAJA_ALLOWED_PATHS: root, EARVELDAJA_SERVER: "demo",
});
globalThis.fetch = () => { throw new Error("unexpected fetch in fixture setup"); };
const { buildCase, ledgerState } = await import("./fixtures.ts");
const cases = readFileSync(new URL("./BOOKKEEPING-CASES.jsonl", import.meta.url), "utf8").trim().split("\n").map(line => JSON.parse(line));
for (const { id } of cases) {
  const dir = join(root, id);
  process.env.EARVELDAJA_RULES_DIR = join(dir, "rules");
  mkdirSync(process.env.EARVELDAJA_RULES_DIR, { recursive: true });
  const { companies } = await buildCase(id, join(dir, "work"), join(dir, "setup"));
  assert.ok(companies.length, id);
  for (const { name, ledger } of companies) {
    assert.equal(ledgerState(ledger).company, name);
    for (const table of ["transactions", "journals"]) {
      const page = await ledger.client.get("/" + table);
      assert.ok(Array.isArray(page.items), id + " " + table);
    }
  }
  console.log("ok", id);
}
process.chdir(tmpdir());
rmSync(root, { recursive: true, force: true });
