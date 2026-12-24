import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockToolServer, getRegisteredToolHandler, type ToolHandler } from "./accounting-workflow.js";
import { FakeRikLedger } from "./fake-rik-ledger.js";
import { camt08Xml, lhvStatement, tallinnInstant, type Camt08FixtureEntry, type LhvFixtureRow } from "./lhv-statement.js";
import { createTestRuntimeSafetyContext } from "./runtime-safety.js";
import { wiseEcbDeps } from "./wise-ecb.js";
import { registerBankReconciliationTools } from "../tools/bank-reconciliation.js";
import { registerCamtImportTools } from "../tools/camt-import.js";
import { registerWiseImportTools } from "../tools/wise-import.js";

// SYNTHETIC "real world" for bank scenario tests: a set of true cash movements
// on two or three own accounts, rendered into the files that would report them
// (CAMT .08, LHV MCP JSON, Wise CSV), imported through the REAL tools against
// one FakeRikLedger. Every name, IBAN, amount and id is made up.

export const COMPANY = "Synthetic Own OÜ";
export const FEE_DIMENSION = 9;
export const FEE_ACCOUNT = 8610;

export type BankKind = "lhv" | "wise";

export interface WorldBank {
  key: string;
  kind: BankKind;
  dimensionId: number;
  iban: string;
  name: string;
}

export const LHV_A: WorldBank = { key: "lhvA", kind: "lhv", dimensionId: 100, iban: "EE997700000000000001", name: "LHV põhikonto" };
export const LHV_B: WorldBank = { key: "lhvB", kind: "lhv", dimensionId: 110, iban: "EE557700000000000002", name: "LHV teine konto" };
export const WISE: WorldBank = { key: "wise", kind: "wise", dimensionId: 200, iban: "BE08905767222113", name: "Wise" };

/** One leg of a true cash movement, as one bank reports it. */
export interface Leg {
  /** Unique id: CAMT AcctSvcrRef / LHV transaction id / Wise ID derive from it. */
  id: number;
  bank: WorldBank;
  date: string;
  /** Signed EUR the account really moved (negative = out), fees excluded. */
  amount: number;
  /** Wise only: the fee (EUR, positive). OUT: debited on top of `amount`; IN: already deducted from `amount`. */
  fee?: number;
  counterparty: { name: string; iban?: string };
  text: string;
  /** Wise ID prefix (default TRANSFER for own transfers). */
  wisePrefix?: string;
  /** CAMT AcctSvcrRef override (default derived from `id`), for a statement a test writes by hand. */
  bankRef?: string;
}

export type LhvFormat = "camt" | "lhv_mcp";

export interface ImportRecord {
  tool: "camt" | "wise";
  file: string;
  bank: WorldBank;
  /** The rendered input legs. */
  legs: Leg[];
  dryText: string;
  executeText?: string;
  dryCreated: number;
  executedCreated: number;
  /** Ledger rows the execute call added. */
  newRows: number;
}

export function legKey(leg: Leg): string {
  return leg.bank.kind === "wise" ? wiseId(leg) : camtRef(leg);
}

export function camtRef(leg: Leg): string {
  if (leg.bankRef !== undefined) return leg.bankRef;
  return `SCN${leg.id.toString(16).toUpperCase().padStart(29, "0")}`;
}

export function wiseId(leg: Leg): string {
  return `${leg.wisePrefix ?? "TRANSFER"}-${leg.id}`;
}

const WISE_HEADER = [
  "ID", "Status", "Direction", "Created on", "Finished on",
  "Source fee amount", "Source fee currency", "Target fee amount", "Target fee currency",
  "Source name", "Source amount (after fees)", "Source currency",
  "Target name", "Target amount (after fees)", "Target currency",
  "Exchange rate", "Reference", "Batch", "Created by", "Category", "Note",
].join(",");

const csvCell = (value: string) => /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;

export function renderWiseCsv(legs: readonly Leg[], options: { reference?: (leg: Leg) => string; note?: (leg: Leg) => string } = {}): string {
  const rows = legs.map(leg => {
    const out = leg.amount < 0;
    const amount = Math.abs(leg.amount).toFixed(2);
    const fee = (leg.fee ?? 0).toFixed(2);
    const own = COMPANY;
    return [
      wiseId(leg), "COMPLETED", out ? "OUT" : "IN", `${leg.date} 10:00:00`, `${leg.date} 10:00:00`,
      out ? fee : "0", "EUR", out ? "0" : fee, "EUR",
      out ? own : leg.counterparty.name, amount, "EUR",
      out ? leg.counterparty.name : own, amount, "EUR",
      "1", options.reference?.(leg) ?? leg.text, "", "", "General", options.note?.(leg) ?? "",
    ].map(csvCell).join(",");
  });
  return `${WISE_HEADER}\n${rows.join("\n")}\n`;
}

export function legAsCamtEntry(leg: Leg): Camt08FixtureEntry {
  return {
    date: leg.date,
    dtime: tallinnInstant(leg.date, "10:00:00.000"),
    amount: Math.abs(leg.amount).toFixed(2),
    direction: leg.amount < 0 ? "DBIT" : "CRDT",
    ref: camtRef(leg),
    counterparty: { name: leg.counterparty.name, ...(leg.counterparty.iban ? { iban: leg.counterparty.iban } : {}) },
    text: leg.text,
  };
}

export function legAsLhvRow(leg: Leg): LhvFixtureRow {
  return {
    id: leg.id,
    dtime: tallinnInstant(leg.date, "10:00:00.000"),
    amount: leg.amount,
    description: leg.text,
    customerReference: null,
    counterparty: { name: leg.counterparty.name, ...(leg.counterparty.iban ? { accountNo: leg.counterparty.iban } : {}) },
  };
}

export interface World {
  ledger: FakeRikLedger;
  banks: WorldBank[];
  camt: ToolHandler;
  wise: ToolHandler;
  recon: ToolHandler;
  /** reconcile_bank_transactions (merged entry point; the only one on guided profiles). */
  reconBank: ToolHandler;
  folder: string;
  writeFile(name: string, content: string): string;
  /** Every leg ever rendered (the bank's own record). */
  truth: Map<number, Leg>;
}

let fileCounter = 0;

export function createWorld(banks: WorldBank[], companyName = COMPANY): World {
  const ledger = new FakeRikLedger({
    companyName,
    bankAccounts: banks.map(bank => ({ dimensionId: bank.dimensionId, accountsId: 1020, iban: bank.iban, name: bank.name })),
    accounts: [{ id: FEE_ACCOUNT, name: "Muud finantskulud", dimensions: [{ id: FEE_DIMENSION, title: "Wise tasud" }] }],
    clients: [{ id: 77, name: "Wise" }],
  });
  const server = createMockToolServer();
  const context = createTestRuntimeSafetyContext();
  registerCamtImportTools(server, ledger.api, context);
  registerWiseImportTools(server, ledger.api, context, { ecb: wiseEcbDeps() });
  registerBankReconciliationTools(server, ledger.api, context);
  const folder = realpathSync(mkdtempSync(join(tmpdir(), "bank-scenario-")));
  return {
    ledger,
    banks,
    camt: getRegisteredToolHandler(server, "process_camt053"),
    wise: getRegisteredToolHandler(server, "import_wise_transactions"),
    recon: getRegisteredToolHandler(server, "reconcile_inter_account_transfers"),
    reconBank: getRegisteredToolHandler(server, "reconcile_bank_transactions"),
    folder,
    writeFile(name, content) {
      const path = join(folder, `${++fileCounter}-${name}`);
      writeFileSync(path, content);
      return path;
    },
    truth: new Map(),
  };
}

/** Closing balance of a bank from the truth up to `to` (opening 0). */
export function truthBalance(world: World, bank: WorldBank, to: string): number {
  let cents = 0;
  for (const leg of world.truth.values()) {
    if (leg.bank.key !== bank.key || leg.date > to) continue;
    cents += legDeltaCents(leg);
  }
  return cents / 100;
}

/**
 * What a leg really moved on its account, in cents. A Wise OUT fee is debited
 * on top of the sent amount; a Wise IN "amount (after fees)" is already net.
 */
export function legDeltaCents(leg: Leg): number {
  return Math.round(leg.amount * 100) - (leg.amount < 0 ? Math.round((leg.fee ?? 0) * 100) : 0);
}

/** Renders the legs of one bank into a statement file (period from..to). */
export function renderStatement(
  world: World,
  bank: WorldBank,
  legs: readonly Leg[],
  period: { from: string; to: string },
  lhvFormat: LhvFormat = "camt",
): { file: string; statementPeriod?: { from: string; to: string } } {
  for (const leg of legs) world.truth.set(leg.id, leg);
  if (bank.kind === "wise") return { file: world.writeFile("wise.csv", renderWiseCsv(legs)) };
  if (lhvFormat === "lhv_mcp") {
    const opening = truthBalance(world, bank, dayBefore(period.from));
    const json = lhvStatement({ iban: bank.iban, from: period.from, to: period.to, rows: legs.map(legAsLhvRow), opening, wrapped: true });
    return { file: world.writeFile("lhv.json", JSON.stringify(json)), statementPeriod: period };
  }
  const xml = camt08Xml({ iban: bank.iban, from: period.from, to: period.to, entries: legs.map(legAsCamtEntry), closing: truthBalance(world, bank, period.to) });
  return { file: world.writeFile("statement.xml", xml) };
}

export function dayBefore(date: string): string {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() - 1);
  return day.toISOString().slice(0, 10);
}

export function addDays(date: string, days: number): string {
  const day = new Date(`${date}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() + days);
  return day.toISOString().slice(0, 10);
}
