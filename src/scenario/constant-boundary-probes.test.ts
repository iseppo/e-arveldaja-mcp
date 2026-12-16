import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { moduleFiles } from "../../scripts/architecture-ast.js";
import { assertConstantBoundary, CONSTANT_BOUNDARIES, movedSite, rewrittenModuleSource, type ConstantBoundary, type ConstantProbe } from "../__fixtures__/boundary-mutation.js";
import { createWorld, LHV_A } from "../__fixtures__/bank-scenario-world.js";
import type { AccountStatementRow } from "../lightyear/csv.js";
import * as tradeExtraction from "../lightyear/trade-extraction.js";

type TradeExtraction = typeof import("../lightyear/trade-extraction.js");
type McpActivity = typeof import("../lightyear/mcp-activity.js");
type BalanceCheck = typeof import("../statement-balance-check.js");
type TradeProjection = typeof import("../lightyear/trade-projection.js");

// Astra EV #7 (S8): the ±60 s Lightyear trade↔conversion boundaries and the
// EUR 0.10 statement closing-balance tolerance are module constants, not
// windows of the table. Each is registered in CONSTANT_BOUNDARIES
// (__fixtures__/boundary-mutation.ts) and checked here by
// assertConstantBoundary: inside (±value) and outside (±value + one unit)
// probes per side and candidate group decide as stated and differently, and
// copies of the module with the registered comparison one unit wider and
// narrower each change a decision of every pair. The decisions below are the
// stated outcome at today's value.

const SYNTHETIC_DAY = "19/10/2026";
const clock = (seconds: number) => [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
  .map(part => String(part).padStart(2, "0")).join(":");
const TEN = 10 * 3600;

function rows(fields: string[][]): AccountStatementRow[] {
  const numeric = (value: string | undefined): number => value?.trim() ? Number.parseFloat(value) : 0;
  return fields.map((field, row_index) => ({
    row_index, date: field[0]!, reference: field[1]!, ticker: field[2]!, isin: field[3]!, type: field[4]! as AccountStatementRow["type"],
    quantity: numeric(field[5]), ccy: field[6]!, price_per_share: numeric(field[7]), gross_amount: numeric(field[8]),
    fx_rate: numeric(field[9]), fee: numeric(field[10]), net_amount: numeric(field[11]), tax_amount: numeric(field[12]),
  }));
}

/** A EUR→USD conversion (both legs) at `time`. */
const conversion = (ref: string, time: string, eur: string, usd: string, rate: string, inverse: string) => [
  [`${SYNTHETIC_DAY} ${time}`, ref, "", "", "Conversion", "0", "EUR", "0", `-${eur}`, rate, "0", `-${eur}`, "0"],
  [`${SYNTHETIC_DAY} ${time}`, ref, "", "", "Conversion", "0", "USD", "0", usd, inverse, "0", usd, "0"],
];
const usdBuy = (ref: string, time: string, quantity: string, price: string, gross: string, fee = "0", net = gross) =>
  [`${SYNTHETIC_DAY} ${time}`, ref, "NVDA", "US67066G1040", "Buy", quantity, "USD", price, gross, "0", fee, net, "0"];

const tradeDecision = (module: TradeExtraction, statement: string[][], options: Parameters<TradeExtraction["extractTrades"]>[1] = {}) =>
  module.extractTrades(rows(statement), options).trades.filter(trade => trade.ccy === "USD" && !trade.cash_equivalent).map(trade => ({
    reference: trade.reference,
    conversion_ref: trade.conversion_ref ?? null,
    pool: trade.pool ? { kind: trade.pool.kind, conversion_ref: trade.pool.conversion_ref } : null,
    review: trade.fx_review_reason?.code ?? null,
  }));

// --------------------------------------------- statement trade↔conversion pairing
// Two $50 buys at 10:00:00 and 10:05:00 and one €45 → $50 conversion `offset`
// seconds from the first buy (Astra's example): a multi-candidate group.
const pairingStatement = (offset: number) => [
  ...conversion("CN-SYNPAIR1", clock(TEN + offset), "45.00", "50.00", "1.111111", "0.9"),
  usdBuy("OR-SYNPAIR01", clock(TEN), "0.25", "200", "50.00"),
  usdBuy("OR-SYNPAIR02", clock(TEN + 300), "0.25", "200", "50.00"),
];

// ------------------------------------------------- smaller conversion (pool relief)
// The worked funded buy (lightyear-funded-trades.test.ts): a $9.05 sweep sell, a
// €349.91 → $390.95 conversion at 14:43:48 and a $400 buy `−offset` seconds
// later; multi adds a second such conversion 30 s after the first.
const FUNDING_SELL = [`${SYNTHETIC_DAY} 14:43:15`, "OR-SYNSWEEP1", "ICSUSSDP", "IE00B44QSF52", "Sell", "9.05", "USD", "1", "9.05", "0", "0", "9.05", "0"];
const FUNDING = 14 * 3600 + 43 * 60 + 48;
const fundingConversion = (ref: string, seconds: number) => [
  [`${SYNTHETIC_DAY} ${clock(seconds)}`, ref, "", "", "Conversion", "0", "EUR", "0", "-349.91", "1.121196", "1.22", "-348.69", "0"],
  [`${SYNTHETIC_DAY} ${clock(seconds)}`, ref, "", "", "Conversion", "0", "USD", "0", "390.95", "0.891904", "0", "390.95", "0"],
];
const fundedStatement = (offset: number, group: "single" | "multi") => [
  FUNDING_SELL,
  ...fundingConversion("CN-SYNFUND1", FUNDING),
  ...(group === "multi" ? fundingConversion("CN-SYNFUND2", FUNDING + 30) : []),
  usdBuy("OR-SYNBUY001", clock(FUNDING - offset), "2", "199.80", "400.00", "0.40", "399.60"),
];
const FUNDING_TICKERS = { fundingTickers: new Set(["ICSUSSDP"]) };

// ------------------------------------------------------------ MCP eligibility
// listActivity items (tools/lightyear-mcp.test.ts shapes): a USD fill at
// 17:00:00 with its one exact conversion `offset` seconds away; multi adds a
// second fill of another amount at 17:10:00 with its exact conversion.
const money = (amount: number, currency = "EUR") => ({ amount, currency });
const fill = (time: string, booked: string, price: number, fee: number) => ({
  type: "ORDER", state: "COMPLETE", time, bookedTime: booked, instrumentId: "asset", amount: money(-(price + fee), "USD"),
  details: { side: "BUY", filledQuantity: 1, fillTime: time, averagePrice: money(price, "USD"), totalCostOrProceeds: money(price + fee, "USD"),
    valueExcludingFees: money(price, "USD"), fees: { EXECUTION_FEE: money(fee, "USD") }, conversions: [] },
});
const exchange = (time: string, booked: string, eur: number, fee: number, usd: number) => ({
  type: "CONVERSION", state: "COMPLETE", time, bookedTime: booked, amount: money(usd, "USD"),
  details: { fromAmount: money(eur), toAmount: money(usd, "USD"), rate: 1.25, fee: money(fee) },
});
const at = (seconds: number) => `2026-02-28T${clock(seconds)}Z`;
const SEVENTEEN = 17 * 3600;
function mcpActivity(offset: number, group: "single" | "multi") {
  const items = [
    fill(`2026-02-28T17:00:00.123Z`, "2026-03-02T07:00:00Z", 100, 1),
    ...(group === "multi" ? [fill(at(SEVENTEEN + 600), "2026-03-02T06:00:00Z", 200, 2)] : []),
    exchange(at(SEVENTEEN + offset), "2026-03-01T10:00:00Z", 81, 0.2, 101),
    ...(group === "multi" ? [exchange(at(SEVENTEEN + 600), "2026-03-01T09:00:00Z", 162, 0.4, 202)] : []),
  ];
  return { account_id: "acct-example", month: "2026-02", booked_through: new Date().toISOString().slice(0, 10), reconciled: true,
    pages: [{ page: 0, response: { hasMore: false, items, instruments: { asset: { type: "COMMON_STOCK", currency: "USD", symbol: "AMD", isin: "US0079031078" } } } }] };
}
const mcpDecision = (module: McpActivity, offset: number, group: "single" | "multi") => {
  const parsed = module.parseActivity(mcpActivity(offset, group));
  return parsed === undefined ? null : { eligible_for_mixed_draft: parsed.evidence.eligible_for_mixed_draft, per_trade_held: parsed.evidence.per_trade_held };
};

// ------------------------------------------------- closing-balance tolerance
// One bank dimension with EUR 170.00 booked; the statement closes `offset` away.
async function balanceDecision(module: BalanceCheck, offset: number) {
  const world = createWorld([LHV_A]);
  world.ledger.seedManualJournal({ date: "2026-02-10", postings: [
    { accounts_id: 1020, accounts_dimensions_id: LHV_A.dimensionId, type: "D", amount: 170 },
    { accounts_id: 5000, accounts_dimensions_id: null, type: "C", amount: 170 },
  ] });
  const rulesDir = mkdtempSync(join(tmpdir(), "constant-boundary-balance-"));
  const previous = process.env.EARVELDAJA_RULES_DIR;
  process.env.EARVELDAJA_RULES_DIR = rulesDir;
  try {
    const check = await module.checkStatementClosingBalance(world.ledger.api, {
      dimensionId: LHV_A.dimensionId, accountId: 1020, fallbackDate: "2026-02-28",
      closing: { amount: Math.round((170 + offset) * 100) / 100, direction: "CRDT", date: "2026-02-28", currency: "EUR" },
    });
    return { within_tolerance: check.within_tolerance, warnings: check.warnings.length };
  } finally {
    if (previous === undefined) delete process.env.EARVELDAJA_RULES_DIR;
    else process.env.EARVELDAJA_RULES_DIR = previous;
    rmSync(rulesDir, { recursive: true, force: true });
  }
}

// ------------------------------------------- exact-identity proceeds bound (1 %)
// The real 13 July BRK.B sale (tools/lightyear-investments.test.ts): $2,067.12 net,
// converted to EUR 1,803.66 plus the EUR 7.23 conversion fee; its one gains row
// carries the exact statement time. The row's proceeds are moved one cent at a time.
const BRK_STATEMENT = [
  ["13/07/2026 13:45:19", "CN-ANZLU3KFE8", "EUR", "", "Conversion", "", "EUR", "", "1803.66", "1.14206", "", "1803.66", ""],
  ["13/07/2026 13:45:19", "CN-ANZLU3KFE8", "USD", "", "Conversion", "", "USD", "", "-2067.12", "0.87561", "7.23", "-2059.89", ""],
  ["13/07/2026 13:41:07", "OR-FA2LM3FYJQ", "BRK.B", "US0846707026", "Sell", "4.143531051", "USD", "499.130000000", "2068.16", "", "1.04", "2067.12", ""],
];
const identityDecision = (module: TradeProjection, cents: number) => {
  const { extractTrades } = tradeExtraction;
  const proceeds = cents / 100;
  const matched = module.matchSellsToCapitalGains(extractTrades(rows(BRK_STATEMENT)).trades, [{
    date: "13/07/2026 13:41:07", ticker: "BRK.B", name: "Berkshire Hathaway", isin: "US0846707026", country: "United States",
    fees_eur: 0, quantity: 4.143531051, cost_basis_eur: 1722.57, proceeds_eur: proceeds, capital_gains_eur: proceeds - 1722.57,
  }]);
  return { matched: matched.has("OR-FA2LM3FYJQ") };
};

// The stated decisions.
const PAIRED = [
  { reference: "OR-SYNPAIR01", conversion_ref: "CN-SYNPAIR1", pool: null, review: null },
  { reference: "OR-SYNPAIR02", conversion_ref: null, pool: null, review: "invalid_conversion_pair" },
];
const AMBIGUOUS = [
  { reference: "OR-SYNPAIR01", conversion_ref: null, pool: null, review: "invalid_conversion_pair" },
  { reference: "OR-SYNPAIR02", conversion_ref: null, pool: null, review: "invalid_conversion_pair" },
];
const relief = (conversion: string | null) => [{ reference: "OR-SYNBUY001", conversion_ref: conversion, pool: { kind: "buy_relief", conversion_ref: conversion }, review: "usd_pool_funded" }];
const FUNDED_AMBIGUOUS = [{ reference: "OR-SYNBUY001", conversion_ref: null, pool: null, review: "invalid_conversion_pair" }];
const ELIGIBLE = { eligible_for_mixed_draft: true, per_trade_held: 0 };
const HELD = { eligible_for_mixed_draft: false, per_trade_held: 2 };
const WITHIN = { within_tolerance: true, warnings: 0 };
const BREACH = { within_tolerance: false, warnings: 1 };

const tradeProbes = (name: string, statement: (offset: number) => string[][], group: "single" | "multi", stated: Record<number, unknown>, options: Parameters<TradeExtraction["extractTrades"]>[1] = {}): Array<ConstantProbe<TradeExtraction>> =>
  Object.entries(stated).map(([offset, expected]) => ({
    id: `${name} ${group} ${Number(offset) > 0 ? "+" : ""}${offset} s`, offset: Number(offset), group, expected,
    run: module => tradeDecision(module, statement(Number(offset)), options),
  }));

describe("S8 constant boundaries (Astra EV #7)", () => {
  it("lightyear_statement_pairing: a same-amount group pairs only through edges within ±60 s", async () => {
    const reach = await assertConstantBoundary("lightyear_statement_pairing",
      tradeProbes("two $50 buys, one $50 conversion", pairingStatement, "multi", { [-61]: AMBIGUOUS, [-60]: PAIRED, 60: PAIRED, 61: AMBIGUOUS }));
    expect(reach.pairs.map(pair => `${pair.side} ${pair.group}`)).toEqual(["negative multi", "positive multi"]);
  });

  it("lightyear_smaller_conversion: a buy links the one smaller conversion of [buy − 60 s, buy]", async () => {
    const reach = await assertConstantBoundary("lightyear_smaller_conversion", [
      // The one-sided upper bound (conversion after the buy) is stated too: outside at +1 s.
      ...tradeProbes("funded buy", offset => fundedStatement(offset, "single"), "single",
        { [-61]: relief(null), [-60]: relief("CN-SYNFUND1"), 0: relief("CN-SYNFUND1"), 1: relief(null) }, FUNDING_TICKERS),
      ...tradeProbes("funded buy, a second conversion 30 s later", offset => fundedStatement(offset, "multi"), "multi",
        { [-61]: relief("CN-SYNFUND2"), [-60]: FUNDED_AMBIGUOUS, 0: relief("CN-SYNFUND1"), 1: relief(null) }, FUNDING_TICKERS),
    ]);
    expect(reach.pairs.map(pair => `${pair.side} ${pair.group}`)).toEqual(["negative single", "negative multi"]);
  });

  it("lightyear_mcp_eligibility: a USD fill is drafted only with its exact conversion within ±60 s", async () => {
    const probes: Array<ConstantProbe<McpActivity>> = (["single", "multi"] as const).flatMap(group =>
      [[-61, HELD], [-60, ELIGIBLE], [60, ELIGIBLE], [61, HELD]].map(([offset, expected]) => ({
        id: `USD fill ${group} conversion ${offset} s`, offset: offset as number, group, expected,
        run: (module: McpActivity) => mcpDecision(module, offset as number, group),
      })));
    const reach = await assertConstantBoundary("lightyear_mcp_eligibility", probes);
    expect(reach.pairs).toHaveLength(4);
  });

  it("lightyear_identity_proceeds: an FX sell takes its exact-identity gains row only within 1 % of the row's proceeds (Astra EV2 D)", async () => {
    // Gains proceeds below the EUR received (negative side) and above it (positive side), at the adjacent cents
    // where the 1 % bound decides: EUR 1,792.97 / 1,792.98 and EUR 1,829.19 / 1,829.20.
    const probes: Array<ConstantProbe<TradeProjection>> = ([[179297, -1, "outside", false], [179298, -1, "inside", true], [182919, 1, "inside", true], [182920, 1, "outside", false]] as const)
      .map(([cents, sign, edge, matched]) => ({
        id: `gains proceeds EUR ${(cents / 100).toFixed(2)}`, offset: sign * 0.01, group: "single", edge, cents, expected: { matched },
        run: (module: TradeProjection) => identityDecision(module, cents),
      }));
    const reach = await assertConstantBoundary("lightyear_identity_proceeds", probes);
    expect(reach.pairs.map(pair => `${pair.side} ${pair.group}`)).toEqual(["negative single", "positive single"]);
  });

  it("statement_balance_tolerance: a closing within ±EUR 0.10 of the ledger is within tolerance", async () => {
    const probes: Array<ConstantProbe<BalanceCheck>> = [[-0.11, BREACH], [-0.1, WITHIN], [0.1, WITHIN], [0.11, BREACH]].map(([offset, expected]) => ({
      id: `closing ${offset} EUR`, offset: offset as number, group: "single", expected,
      run: (module: BalanceCheck) => balanceDecision(module, offset as number),
    }));
    const reach = await assertConstantBoundary("statement_balance_tolerance", probes);
    expect(reach.pairs.map(pair => `${pair.side} ${pair.group}`)).toEqual(["negative single", "positive single"]);
  });

  // The harness itself, mutation-checked: probes that do not pin the comparison fail it.
  it("assertConstantBoundary fails when the probes do not straddle the value, or a rewritten site leaves them unchanged", async () => {
    // Only inside probes: no pair.
    await expect(assertConstantBoundary("lightyear_statement_pairing",
      tradeProbes("inside only", pairingStatement, "multi", { [-60]: PAIRED, 60: PAIRED }))).rejects.toThrow(/no multi probe pair at -60 and -61/);
    // A wrong stated decision.
    await expect(assertConstantBoundary("lightyear_statement_pairing",
      tradeProbes("misstated", pairingStatement, "multi", { [-61]: PAIRED, [-60]: PAIRED, 60: PAIRED, 61: AMBIGUOUS }))).rejects.toThrow(/stated/);
    // Probes that never reach the site (a one-trade group pairs at any distance): the rewritten site changes nothing.
    const single = (offset: number) => [...conversion("CN-SYNPAIR1", clock(TEN + offset), "45.00", "50.00", "1.111111", "0.9"), usdBuy("OR-SYNPAIR01", clock(TEN), "0.25", "200", "50.00")];
    const unreached: Array<ConstantProbe<TradeExtraction>> = [
      ...tradeProbes("inside", pairingStatement, "multi", { [-60]: PAIRED, 60: PAIRED }),
      ...[-61, 61].map(offset => ({ id: `one trade ${offset}`, offset, group: "multi" as const, expected: "outside",
        run: (module: TradeExtraction) => tradeDecision(module, single(offset)).length === 1 ? "outside" : "other" })),
    ];
    await expect(assertConstantBoundary("lightyear_statement_pairing", unreached)).rejects.toThrow(/does not change one trade -61/);
  });
});

describe("S8 constant boundary registry", () => {
  const SRC = new URL("../", import.meta.url);
  const sourceOf = (file: string) => readFileSync(new URL(file, SRC), "utf8");
  const boundaries: Array<[string, ConstantBoundary]> = Object.entries(CONSTANT_BOUNDARIES);

  it.each(boundaries)("%s: its site occurs once, its value is the constant's, and its harness runs it", (name, boundary) => {
    expect(sourceOf(boundary.module).split(boundary.site)).toHaveLength(2);
    // A literal, or a product of literals (`7 * 86_400_000`).
    const definition = new RegExp(`^(?:export )?const ${boundary.constant} = ([\\d._e-]+(?: \\* [\\d._e-]+)*);`, "m");
    const defined = definition.exec(sourceOf(boundary.definedIn ?? boundary.module))?.[1];
    const literal = defined?.split(" * ").reduce((product, factor) => product * Number(factor.replace(/_/g, "")), 1);
    expect(literal, `${boundary.constant} is not defined as ${boundary.value}`).toBe(boundary.value);
    expect(sourceOf(boundary.harness)).toContain(`assertConstantBoundary("${name}"`);
    if (boundary.sides.length < 2 || boundary.groups.length < 2) expect(boundary.scope?.length ?? 0, `${name} needs a scope reason`).toBeGreaterThan(40);
    // The rewritten copies differ from the module only at the site (imports aside).
    for (const move of ["widen", "narrow"] as const) {
      const rewritten = rewrittenModuleSource(boundary, move);
      expect(rewritten).toContain(movedSite(boundary, move));
      expect(rewritten).not.toContain(boundary.site);
    }
  });

  // Every production line naming a registered constant is a registered site, its definition, an import,
  // prose quoting the value (only inside a template interpolation, no comparison on the line), or a read
  // listed below with the reason it decides nothing; a new comparison must be registered.
  const NOT_A_DECISION: Record<string, string> = {
    "ref-number.ts: value: trimmed.slice(0, REF_NUMBER_MAX_LENGTH),":
      "the length a cut reference keeps; whether the reference is cut at all is the registered comparison two lines above (ref_number_wire_cap)",
    "banking/reconciliation/executor.ts: confidence: SPLIT_SUGGESTION_CONFIDENCE,":
      "the score reported on the split suggestion; whether the split is suggested is the registered comparison with the caller's min_confidence (split_suggestion_confidence)",
    "tools/receipt-inbox-booking.ts: } else if (matchedCandidate && !crossCurrencyMatch && !bankLinkApproved && matchedCandidate.confidence >= EXACT_MATCH_THRESHOLD) {":
      "picks the explanatory note for a candidate that is not linked (link not approved); whether it links is canAutoLink's decision (receipt_exact_auto_link), already made",
    "tools/receipt-inbox-booking.ts: } else if (matchedCandidate && !crossCurrencyMatch && matchedCandidate.confidence < EXACT_MATCH_THRESHOLD) {":
      "picks the explanatory note (score below the auto-link threshold) for a candidate canAutoLink already refused (receipt_exact_auto_link); it changes no booking or link",
  };
  const constants = [...new Set(boundaries.map(([, boundary]) => boundary.constant))];
  it.each(constants)("every production read of %s is a registered site", constant => {
    const sites = boundaries.map(([, boundary]) => boundary).filter(boundary => boundary.constant === constant);
    const named = new RegExp(`\\b${constant}\\b`);
    const quoted = new RegExp(`\\$\\{${constant}\\b[^}]*\\}`, "g");
    const reads: string[] = [];
    const unregistered: string[] = [];
    for (const file of moduleFiles(fileURLToPath(SRC), ".ts")) {
      const lines = sourceOf(file).split("\n");
      const importsEnd = lines.findIndex(line => /^(?!import\b|\s|\}|$|\/\/|\/\*|\*)/.test(line));
      lines.forEach((line, index) => {
        // A definition, an import (one line, or specifiers on their own line of a multi-line one), or a comment.
        if (!named.test(line) || new RegExp(`^(?:export )?const ${constant} = `).test(line) || /^import /.test(line) || (index < importsEnd && /^\s*[\w$]+(?:\s*,\s*[\w$]+)*,?$/.test(line)) || /^\s*(\*|\/\/|\/\*)/.test(line)) return;
        if (!named.test(line.replace(quoted, "")) && !/[<>]/.test(line.replace(/=>/g, ""))) return;
        if (Object.entries(NOT_A_DECISION).some(([read]) => `${file}: ${line.trim()}`.startsWith(read))) return;
        reads.push(file);
        if (!sites.some(boundary => boundary.module === file && line.includes(boundary.site.split("\n").find(part => part.includes(constant))!.trim()))) unregistered.push(`${file}:${index + 1} ${line.trim()}`);
      });
    }
    expect(unregistered).toEqual([]);
    // Every registered site is one of these reads.
    expect(reads.length).toBe(sites.length);
  });

  it("every exemption from the read check names a real line and says why it decides nothing", () => {
    for (const [read, reason] of Object.entries(NOT_A_DECISION)) {
      const [file, line] = read.split(": ");
      expect(sourceOf(file!).split("\n").some(text => text.trim().startsWith(line!)), read).toBe(true);
      expect(reason.length).toBeGreaterThan(40);
    }
  });
});
