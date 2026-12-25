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

/** A EUR→GBP conversion (both legs) at `time`. */
const conversion = (ref: string, time: string, eur: string, usd: string, rate: string, inverse: string) => [
  [`${SYNTHETIC_DAY} ${time}`, ref, "", "", "Conversion", "0", "EUR", "0", `-${eur}`, rate, "0", `-${eur}`, "0"],
  [`${SYNTHETIC_DAY} ${time}`, ref, "", "", "Conversion", "0", "GBP", "0", usd, inverse, "0", usd, "0"],
];
const gbpBuy = (ref: string, time: string, quantity: string, price: string, gross: string, fee = "0", net = gross) =>
  [`${SYNTHETIC_DAY} ${time}`, ref, "NVDA", "US67066G1040", "Buy", quantity, "GBP", price, gross, "0", fee, net, "0"];

const tradeDecision = (module: TradeExtraction, statement: string[][]) =>
  module.extractTrades(rows(statement)).trades.filter(trade => trade.ccy === "GBP" && !trade.cash_equivalent).map(trade => ({
    reference: trade.reference,
    conversion_ref: trade.conversion_ref ?? null,
    review: trade.fx_review_reason?.code ?? null,
  })).sort((a, b) => a.reference.localeCompare(b.reference));

// --------------------------------------------- statement trade↔conversion pairing
// Two £50 buys at 10:00:00 and 10:05:00 and one €45 → £50 conversion `offset`
// seconds from the first buy (Astra's example): a multi-candidate group.
// Money moves in order: a conversion after the trade (positive offset) can only belong to a sale, so there both are sales, the second at 09:55:00.
const mirrored = (row: string[]) => row.map((value, index) => index === 4 && value === "Buy" ? "Sell" : [8, 11].includes(index) && row[4] === "Conversion" ? (value.startsWith("-") ? value.slice(1) : `-${value}`) : value);
const pairingStatement = (offset: number) => offset > 0 ? [
  ...conversion("CN-SYNPAIR1", clock(TEN + offset), "45.00", "50.00", "1.111111", "0.9"),
  gbpBuy("OR-SYNPAIR01", clock(TEN), "0.25", "200", "50.00"),
  gbpBuy("OR-SYNPAIR02", clock(TEN - 300), "0.25", "200", "50.00"),
].map(mirrored) : [
  ...conversion("CN-SYNPAIR1", clock(TEN + offset), "45.00", "50.00", "1.111111", "0.9"),
  gbpBuy("OR-SYNPAIR01", clock(TEN), "0.25", "200", "50.00"),
  gbpBuy("OR-SYNPAIR02", clock(TEN + 300), "0.25", "200", "50.00"),
];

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
// The 13 July BRK.B sale (tools/lightyear-investments.test.ts) in GBP, because USD sales take their ECB value: 2,067.12 net,
// converted to EUR 1,803.66 plus the EUR 7.23 conversion fee; its one gains row
// carries the exact statement time. The row's proceeds are moved one cent at a time.
const BRK_STATEMENT = [
  ["13/07/2026 13:45:19", "CN-AA464FRNNT", "EUR", "", "Conversion", "", "EUR", "", "1803.66", "1.14206", "", "1803.66", ""],
  ["13/07/2026 13:45:19", "CN-AA464FRNNT", "GBP", "", "Conversion", "", "GBP", "", "-2067.12", "0.87561", "7.23", "-2059.89", ""],
  ["13/07/2026 13:41:07", "OR-FFHJVER7HD", "BRK.B", "US0846707026", "Sell", "4.143531051", "GBP", "499.130000000", "2068.16", "", "1.04", "2067.12", ""],
];
const identityDecision = (module: TradeProjection, cents: number) => {
  const { extractTrades } = tradeExtraction;
  const proceeds = cents / 100;
  const matched = module.matchSellsToCapitalGains(extractTrades(rows(BRK_STATEMENT)).trades, [{
    date: "13/07/2026 13:41:07", ticker: "BRK.B", name: "Berkshire Hathaway", isin: "US0846707026", country: "United States",
    fees_eur: 0, quantity: 4.143531051, cost_basis_eur: 1722.57, proceeds_eur: proceeds, capital_gains_eur: proceeds - 1722.57,
  }]);
  return { matched: matched.has("OR-FFHJVER7HD") };
};

// The stated decisions.
const PAIRED = [
  { reference: "OR-SYNPAIR01", conversion_ref: "CN-SYNPAIR1", review: null },
  { reference: "OR-SYNPAIR02", conversion_ref: null, review: "invalid_conversion_pair" },
];
const AMBIGUOUS = [
  { reference: "OR-SYNPAIR01", conversion_ref: null, review: "invalid_conversion_pair" },
  { reference: "OR-SYNPAIR02", conversion_ref: null, review: "invalid_conversion_pair" },
];
const WITHIN = { within_tolerance: true, warnings: 0 };
const BREACH = { within_tolerance: false, warnings: 1 };

const tradeProbes = (name: string, statement: (offset: number) => string[][], group: "single" | "multi", stated: Record<number, unknown>): Array<ConstantProbe<TradeExtraction>> =>
  Object.entries(stated).map(([offset, expected]) => ({
    id: `${name} ${group} ${Number(offset) > 0 ? "+" : ""}${offset} s`, offset: Number(offset), group, expected,
    run: module => tradeDecision(module, statement(Number(offset))),
  }));

describe("S8 constant boundaries (Astra EV #7)", () => {
  it("lightyear_statement_pairing: a same-amount group pairs only through edges within ±60 s", async () => {
    const reach = await assertConstantBoundary("lightyear_statement_pairing",
      tradeProbes("two £50 trades, one £50 conversion", pairingStatement, "multi", { [-61]: AMBIGUOUS, [-60]: PAIRED, 60: PAIRED, 61: AMBIGUOUS }));
    expect(reach.pairs.map(pair => `${pair.side} ${pair.group}`)).toEqual(["negative multi", "positive multi"]);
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
    const single = (offset: number) => [...conversion("CN-SYNPAIR1", clock(TEN + offset), "45.00", "50.00", "1.111111", "0.9"), gbpBuy("OR-SYNPAIR01", clock(TEN), "0.25", "200", "50.00")];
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
