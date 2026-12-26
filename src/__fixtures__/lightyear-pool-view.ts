import { parseLightyearRowsForTest } from "./lightyear-rows.js";
import { poolJournal, type PoolToolEnv } from "./lightyear-pool-harness.js";
import { keyed } from "../lightyear/movement-key.js";
import { parseLightyearDate } from "../lightyear/csv.js";
import { withDigest } from "../lightyear/numbers.js";
import { factsOf } from "../lightyear/account-facts.js";
import { openRun } from "../lightyear/run.js";
import type { ApiContext } from "../tools/crud-tools.js";

/** Find a test row's real movement key from its broker reference. */
export function refOf(rows: readonly string[][], broker: string) {
  const row = keyed(parseLightyearRowsForTest(rows)).find(row => row.broker_reference === broker || row.reference === broker);
  if (!row) throw new Error(`Missing row for ${broker}`);
  return row.reference;
}

export function bookedIncome(rows: readonly string[][], id: number, ref: string, cents: number, account = 8320) {
  const journal = poolJournal(id, ref, cents, account);
  journal.effective_date = parseLightyearDate(rows.find(row => row[1] === ref)![0]!);
  journal.document_number = withDigest("LY:" + refOf(rows, ref), journal.effective_date, journal.postings!, () => true);
  return journal;
}

/** Reopen the saved list against the test ledger without supplying any rows or new rates. */
export async function savedRun({ api }: Pick<PoolToolEnv<unknown>, "api">) {
  const start = factsOf("start")[0]!;
  const run = await openRun({ api: api as unknown as ApiContext, scope: start, ecb: { fetch: async () => { throw new Error("Missing stored rate"); } } });
  if ("code" in run) throw new Error(run.message);
  return run;
}

export async function poolEnd(env: Pick<PoolToolEnv<unknown>, "api">) {
  const run = await savedRun(env);
  const at = run.replay(new Set()).at(run.covered);
  if (at.open) throw new Error(at.open.reason.message);
  return { usd: at.usd_cents, eur: at.eur_cents };
}
