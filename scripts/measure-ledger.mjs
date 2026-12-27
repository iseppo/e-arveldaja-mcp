// Run after npm run build: node scripts/measure-ledger.mjs [path-to-built-baseline]
// Synthetic input only. Alternate run order, discard three warm-ups and
// report median wall time over seven calls, excluding fixture and comparison.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { buildCamtDescriptionWithMetadata } from "../dist/camt/duplicate-identity.js";

async function load(root) {
  const module = path => import(pathToFileURL(resolve(root, "dist", path + ".js")).href);
  const { projectWiseCommands } = await module("wise/projection");
  const { findCrossSourceMatches } = await module("camt/day-reconciliation");
  const { registerAccountBalanceTools } = await module("tools/account-balance");
  return { projectWiseCommands, findCrossSourceMatches, registerAccountBalanceTools };
}
const current = await load(".");
const baseline = process.argv[2] ? await load(process.argv[2]) : undefined;
const list = (n, f) => Array.from({ length: n }, (_, i) => f(i));
const day = i => new Date(Date.UTC(2026, 0, 1 + i % 90)).toISOString().slice(0, 10);
const ledger = n => list(n, i => ({
  id: i + 1, date: day(i), accounts_dimensions_id: 100, type: "C", status: "PROJECT",
  amount: i + 10, cl_currencies_id: "EUR", description: "Payment " + i,
}));

function wise(count, size, tagged) {
  const eligible = list(count, i => ({
    rowIndex: i + 1, id: "CARD_TRANSACTION-" + (i + 1), status: "COMPLETED", direction: "OUT",
    createdOn: day(i) + " 10:00:00", finishedOn: day(i) + " 10:00:01",
    sourceAmount: i + 10, targetAmount: i + 10, sourceCurrency: "EUR", targetCurrency: "EUR",
    sourceFeeAmount: 0, targetFeeAmount: 0, sourceFeeCurrency: "EUR", targetFeeCurrency: "",
    sourceName: "Example", targetName: "Shop", exchangeRate: 1, reference: "", category: "", note: "",
  }));
  const existingTx = ledger(size);
  for (const tx of existingTx) {
    if (tagged) tx.description = "WISE:CARD_TRANSACTION-" + (tx.id % 3 ? tx.id + size : tx.id) + " Shop";
    else tx.amount += size;
  }
  return api => () => api.projectWiseCommands({
    eligible, allRows: eligible, accountsDimensionsId: 100, accountDimensions: [], existingTx,
    transferDecisions: new Map(), postingDimensionsSnapshot: new Map(), bankDimensionIds: new Set(),
    journalSnapshot: [], approvedTransferIds: new Set(), allPurchaseInvoices: [],
    createInterAccountGuard() { throw Error("Unexpected transfer"); },
    findDuplicatePostings() { throw Error("Unexpected posting scan"); },
  });
}

function camt(count, size, repeated, closed = false) {
  const rows = ledger(size);
  if (repeated) for (const row of rows) row.amount = 10;
  const entries = list(count, i => ({
    source: "lhv", date: day(i + 1), direction: "DBIT", currency: "EUR", amount: repeated ? 10 : i + 10,
    description: "Entry " + i, duplicate: false, duplicate_transaction_ids: [], provisional_opt_in: i % 5 === 0,
  }));
  const consumed = new Set();
  if (closed) {
    for (const [i, row] of rows.entries()) {
      if (i % 13 === 0) consumed.add(row.id);
      if (i % 17 === 0) row.date = "2026-04-01";
      if (i % 2) row.description = buildCamtDescriptionWithMetadata(row.description, {
        date: row.date, amount: row.amount, currency: "EUR", direction: "DBIT", bank_reference: String(row.id),
      });
    }
    for (const [i, entry] of entries.entries()) {
      if (i % 13 === 0) Object.assign(entry, { duplicate: true, duplicate_transaction_ids: [i + 1] });
    }
    Object.assign(entries[1], { date: day(1), description: "Payment 1" });
  }
  return api => () => api.findCrossSourceMatches({
    entries, ledger: rows, dimension: 100, consumed,
    ...(closed ? { openingDate: day(0), closingDate: day(89) } : {}),
  });
}

function debt(count, size) {
  const ids = list(count, i => i + 2000);
  const journals = list(size, i => ({
    id: i + 1, effective_date: day(i), clients_id: i % 11, registered: true, is_deleted: false,
    postings: [0, 1].map(side => ({
      accounts_id: ids[(i + side) % count], amount: 0.125 + i % 47, type: side ? "D" : "C", cl_currencies_id: "EUR",
    })),
  }));
  return api => {
    let handler;
    api.registerAccountBalanceTools({
      registerTool(name, config, fn) { if (name === "compute_client_debt") handler = fn; },
    }, {
      journals: { listAllWithPostings: async () => journals },
      readonly: { getAccount: async id => ({ id, name_est: "Account " + id, balance_type: id % 2 ? "D" : "C" }) },
    });
    return () => handler({ clients_id: 1, account_ids: ids.join(",") });
  };
}

// deepStrictEqual alone treats Map and Set order as irrelevant.
function ordered(value) {
  if (value instanceof Map || value instanceof Set) return [...value].map(ordered);
  if (Array.isArray(value)) return value.map(ordered);
  if (value && typeof value === "object") return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, ordered(item)]),
  );
  return value;
}

const median = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)];
for (const [name, make] of [
  ["wise one tagged", wise(1, 10000, true)], ["wise one plain", wise(1, 10000, false)],
  ["camt one", camt(1, 10000, false)], ["debt one", debt(1, 30000)],
  ["wise small", wise(8, 40, true)], ["wise tagged", wise(120, 1200, true)],
  ["wise plain", wise(120, 1200, false)], ["camt small", camt(8, 40, false)],
  ["camt varied", camt(300, 3000, false)], ["camt same amount", camt(60, 600, true)],
  ["camt closed", camt(90, 900, false, true)],
  ["debt small", debt(3, 100)], ["debt three", debt(3, 30000)], ["debt twenty", debt(20, 30000)],
]) {
  const runs = (baseline ? [baseline, current] : [current]).map(api => ({ run: make(api), times: [] }));
  const expected = await runs[0].run();
  if (name.startsWith("wise")) assert(expected.commands.length > 0);
  if (name.startsWith("debt")) assert.match(expected.content[0].text, /account_balance_all_clients/);
  if (name.startsWith("camt")) assert(expected.matches.size + expected.ambiguous.size + expected.residual.size > 0);
  if (name === "camt closed") {
    assert(expected.matches.size > 0);
    assert([...expected.ambiguous.values()].some(row => row.kind === "after_close"));
  }
  const reference = ordered(expected);
  for (let i = 0; i < 10; i++) {
    for (const { run, times } of i % 2 ? [...runs].reverse() : runs) {
      const start = performance.now();
      const result = await run();
      const elapsed = performance.now() - start;
      assert.deepStrictEqual(ordered(result), reference);
      if (i >= 3) times.push(elapsed);
    }
  }
  console.log(name, ...runs.map(r => median(r.times).toFixed(3) + " ms"));
}
