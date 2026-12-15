import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolHandler } from "../__fixtures__/accounting-workflow.js";
import { COMPANY, createWorld, FEE_DIMENSION, LHV_A, LHV_B, WISE, legAsLhvRow, type Leg, type World } from "../__fixtures__/bank-scenario-world.js";
import { lhvStatement, tallinnInstant } from "../__fixtures__/lhv-statement.js";
import { canaryFieldsSeen, canaryText, canaryToken, findCanaryLeaks, leakPathPattern, type CanaryLeak } from "../__fixtures__/untrusted-canary.js";
import { parseMcpResponse, wrapUntrustedOcr } from "../mcp-json.js";
import { runWithToolProfile, type ToolProfile } from "../tool-profile.js";

vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

// Root-cause report 2026-12-15, fix 3: every external text field of the bank
// inputs (CAMT .08 XML, LHV MCP JSON, Wise CSV) carries its own canary with
// instruction-like content. Every tool output that contains a canary must hold
// it inside an UNTRUSTED_OCR sandbox. The ledger is the in-memory FakeRikLedger,
// so rows the imports create carry the canaries into the reconcile outputs too.

let previousAllowed: string | undefined;
beforeEach(() => { previousAllowed = process.env.EARVELDAJA_ALLOWED_PATHS; });
afterEach(() => {
  if (previousAllowed === undefined) delete process.env.EARVELDAJA_ALLOWED_PATHS;
  else process.env.EARVELDAJA_ALLOWED_PATHS = previousAllowed;
});

const xml = (value: string) => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

function canaryCamtEntry(n: string, amount: string, direction: "DBIT" | "CRDT", date: string, party: { name: string; iban: string }): string {
  const role = direction === "DBIT" ? "Cdtr" : "Dbtr";
  return `
      <Ntry>
        <Amt Ccy="EUR">${amount}</Amt><CdtDbtInd>${direction}</CdtDbtInd><Sts><Cd>BOOK</Cd></Sts>
        <BookgDt><Dt>${date}</Dt></BookgDt><ValDt><DtTm>${tallinnInstant(date, "10:00:00.000")}</DtTm></ValDt>
        <AcctSvcrRef>${xml(canaryToken(`camt_entry_ref_${n}`))}</AcctSvcrRef>
        <AddtlNtryInf>${xml(canaryText(`camt_addtl_ntry_${n}`))}</AddtlNtryInf>
        <NtryDtls><TxDtls>
          <Refs><AcctSvcrRef>${xml(canaryToken(`camt_tx_ref_${n}`))}</AcctSvcrRef><InstrId>${xml(canaryToken(`camt_instr_${n}`))}</InstrId><EndToEndId>${xml(canaryToken(`camt_e2e_${n}`))}</EndToEndId></Refs>
          <AmtDtls><TxAmt><Amt Ccy="EUR">${amount}</Amt></TxAmt></AmtDtls>
          <RltdPties><${role}><Pty><Nm>${xml(party.name)}</Nm></Pty></${role}><${role}Acct><Id><IBAN>${party.iban}</IBAN></Id></${role}Acct></RltdPties>
          <RltdAgts><${role}Agt><FinInstnId><BICFI>${xml(canaryToken(`camt_agent_bic_${n}`))}</BICFI></FinInstnId></${role}Agt></RltdAgts>
          <RmtInf><Ustrd>${xml(canaryText(`camt_ustrd_${n}`))}</Ustrd></RmtInf>
          <AddtlTxInf>${xml(canaryText(`camt_addtl_tx_${n}`))}</AddtlTxInf>
        </TxDtls></NtryDtls>
      </Ntry>`;
}

/** A camt.053.001.08 statement whose every free-text and id field is a canary. */
function canaryCamt(ownIban: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"><BkToCstmrStmt><Stmt>
  <Id>${xml(canaryToken("camt_stmt_id"))}</Id>
  <FrToDt><FrDtTm>2026-01-20T00:00:00</FrDtTm><ToDtTm>2026-01-21T23:59:59</ToDtTm></FrToDt>
  <Acct><Id><IBAN>${xml(ownIban)}</IBAN></Id><Ccy>EUR</Ccy><Svcr><FinInstnId><BIC>${xml(canaryToken("camt_svcr_bic"))}</BIC></FinInstnId></Svcr></Acct>
  ${canaryCamtEntry("1", "24.50", "DBIT", "2026-01-20", { name: canaryText("camt_cdtr_name_1"), iban: "EE221010220000000003" })}
  ${canaryCamtEntry("2", "100.00", "CRDT", "2026-01-20", { name: canaryText("camt_dbtr_name_2"), iban: "EE331010220000000004" })}
  ${canaryCamtEntry("3", "300.00", "DBIT", "2026-01-21", { name: COMPANY, iban: WISE.iban })}
</Stmt></BkToCstmrStmt></Document>`;
}

const WISE_HEADER = ["ID", "Status", "Direction", "Created on", "Finished on", "Source fee amount", "Source fee currency", "Target fee amount", "Target fee currency", "Source name", "Source amount (after fees)", "Source currency", "Target name", "Target amount (after fees)", "Target currency", "Exchange rate", "Reference", "Batch", "Created by", "Category", "Note"].join(",");
const quoted = (value: string) => `"${value.replace(/"/g, '""')}"`;

function canaryWiseCsv(): string {
  return [
    WISE_HEADER,
    ["CARD_TRANSACTION-901", "COMPLETED", "OUT", "2026-01-20 10:00:00", "2026-01-20 10:00:00", "0.10", "EUR", "0", "EUR", COMPANY, "9.90", "EUR", quoted(canaryText("wise_target_name")), "9.90", "EUR", "1", quoted(canaryText("wise_reference_out")), quoted(canaryToken("wise_batch")), quoted(canaryText("wise_created_by")), quoted(canaryText("wise_category")), quoted(canaryText("wise_note_out"))].join(","),
    ["TRANSFER-902", "COMPLETED", "IN", "2026-01-21 10:00:00", "2026-01-21 10:00:00", "0", "EUR", "0", "EUR", quoted(canaryText("wise_source_name")), "40", "EUR", COMPANY, "40", "EUR", "1", quoted(canaryText("wise_reference_in")), "", "", "General", quoted(canaryText("wise_note_in"))].join(","),
    ["TRANSFER-903", "COMPLETED", "IN", "2026-01-21 10:00:00", "2026-01-21 10:00:00", "0", "EUR", "0", "EUR", COMPANY, "300", "EUR", COMPANY, "300", "EUR", "1", quoted(canaryText("wise_reference_own")), "", "", "General", ""].join(","),
  ].join("\n") + "\n";
}

class CanaryProbe {
  readonly leaks: CanaryLeak[] = [];
  readonly seen = new Set<string>();
  readonly calls: string[] = [];

  /** Calls a tool, scans its output (or a thrown error's message) for unwrapped canaries. */
  async call(label: string, handler: ToolHandler, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    let text: string;
    try {
      text = (await handler(args)).content[0]!.text;
    } catch (error) {
      text = JSON.stringify({ thrown: error instanceof Error ? error.message : String(error) });
    }
    this.calls.push(label);
    this.leaks.push(...findCanaryLeaks(label, text));
    for (const field of canaryFieldsSeen(text)) this.seen.add(field);
    return safeParse(text);
  }
}

function safeParse(text: string): Record<string, unknown> {
  try {
    const parsed = parseMcpResponse(text);
    return parsed !== null && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

async function runAllSources(world: World, probe: CanaryProbe, profile: ToolProfile): Promise<void> {
  const tag = `${profile} `;
  const camt = { file_path: world.writeFile("canary.xml", canaryCamt(LHV_A.iban)), accounts_dimensions_id: LHV_A.dimensionId };
  const lhvLegs: Leg[] = [
    { id: 41, bank: LHV_B, date: "2026-01-20", amount: -12.3, counterparty: { name: canaryText("lhv_counterparty_1"), iban: "EE221010220000000003" }, text: canaryText("lhv_description_1") },
    { id: 42, bank: LHV_B, date: "2026-01-21", amount: 55, counterparty: { name: canaryText("lhv_counterparty_2"), iban: "EE331010220000000004" }, text: canaryText("lhv_description_2") },
  ];
  const lhvJson = lhvStatement({
    iban: LHV_B.iban, from: "2026-01-20", to: "2026-01-21", opening: 0,
    rows: lhvLegs.map(leg => ({ ...legAsLhvRow(leg), customerReference: canaryToken(`lhv_customer_ref_${leg.id}`) })),
  });
  const lhv = { file_path: world.writeFile("canary.json", JSON.stringify(lhvJson)), accounts_dimensions_id: LHV_B.dimensionId, statement_period: { from: "2026-01-20", to: "2026-01-21" } };
  const wise = { file_path: world.writeFile("canary.csv", canaryWiseCsv()), accounts_dimensions_id: WISE.dimensionId, fee_account_dimensions_id: FEE_DIMENSION, inter_account_dimension_id: LHV_A.dimensionId };

  await runWithToolProfile(profile, async () => {
    for (const [name, base] of [["camt", camt], ["lhv", lhv]] as const) {
      await probe.call(`${tag}${name} parse`, world.camt, { mode: "parse", ...base });
      await probe.call(`${tag}${name} dry_run`, world.camt, { mode: "dry_run", ...base });
      const dry = await probe.call(`${tag}${name} dry_run full`, world.camt, { mode: "dry_run", ...base, detail: "full" });
      const handle = (dry.result as { plan_handle?: string } | undefined)?.plan_handle;
      if (handle) await probe.call(`${tag}${name} execute`, world.camt, { mode: "execute", ...base, detail: "full", plan_handle: handle });
    }
    const wiseDry = await probe.call(`${tag}wise dry_run`, world.wise, wise);
    if (typeof wiseDry.plan_handle === "string") {
      await probe.call(`${tag}wise execute`, world.wise, { ...wise, execute: true, approved_command_digest: wiseDry.approved_command_digest, plan_handle: wiseDry.plan_handle });
    }
    for (const mode of ["suggest", "dry_run_auto_confirm", "inter_account_dry_run"]) {
      await probe.call(`${tag}reconcile_bank_transactions ${mode}`, world.reconBank, { mode });
    }
    if (profile !== "guided") {
      const recon = await probe.call(`${tag}reconcile_inter_account_transfers dry_run`, world.recon, {});
      if (typeof recon.plan_handle === "string") await probe.call(`${tag}reconcile_inter_account_transfers execute`, world.recon, { execute: true, plan_handle: recon.plan_handle });
    }
  });

  // Refusal paths echo the offending value: it must be sandboxed there too.
  await probe.call(`${tag}camt own IBAN refused`, world.camt, { mode: "dry_run", file_path: world.writeFile("bad.xml", canaryCamt(canaryToken("camt_own_iban"))), accounts_dimensions_id: LHV_A.dimensionId });
  await probe.call(`${tag}wise amount refused`, world.wise, { ...wise, file_path: world.writeFile("bad.csv", canaryWiseCsv().replace("9.90,EUR,1", `${canaryToken("wise_amount")},EUR,1`)) });
}

describe("canary checker", () => {
  it("accepts a canary inside a sandbox", () => {
    expect(findCanaryLeaks("t", JSON.stringify({ a: wrapUntrustedOcr(canaryText("x1")) }))).toEqual([]);
  });

  it("flags a canary outside a sandbox, naming the field", () => {
    const leaks = findCanaryLeaks("t", JSON.stringify({ rows: [{ reason: `Row ${canaryText("x2")} held` }] }));
    expect(leaks.map(leakPathPattern)).toEqual(["t :: rows[].reason"]);
    expect(leaks[0]!.fields).toEqual(["x2"]);
  });

  it("flags a canary next to (not inside) a sandbox, and one between mismatched nonces", () => {
    const wrapped = wrapUntrustedOcr("benign")!;
    const mismatched = `<<UNTRUSTED_OCR_START:aaaa>>\n${canaryText("x4")}\n<<UNTRUSTED_OCR_END:bbbb>>`;
    const leaks = findCanaryLeaks("t", JSON.stringify({ a: `${wrapped} ${canaryText("x3")}`, b: mismatched }));
    expect(leaks.flatMap(leak => leak.fields)).toEqual(["x3", "x4"]);
  });
});

describe("untrusted bank text reaches tool output only inside the sandbox", () => {
  it.each(["standard", "guided"] as const)("CAMT, LHV MCP and Wise canaries in every %s-profile import and reconcile output", async profile => {
    const world = createWorld([LHV_A, LHV_B, WISE]);
    process.env.EARVELDAJA_ALLOWED_PATHS = world.folder;
    const probe = new CanaryProbe();
    await runAllSources(world, probe, profile);

    expect(probe.leaks.map(leak => `${leakPathPattern(leak)} [${leak.fields.join(", ")}]`)).toEqual([]);
    // Not vacuous: canaries from every source reached the outputs (wrapped).
    expect([...probe.seen]).toEqual(expect.arrayContaining([
      "camt_stmt_id", "camt_svcr_bic", "camt_cdtr_name_1", "camt_dbtr_name_2", "camt_ustrd_1", "camt_tx_ref_1", "camt_e2e_1", "camt_instr_1", "camt_own_iban",
      "lhv_counterparty_1", "lhv_description_1", "lhv_customer_ref_41",
      "wise_target_name", "wise_source_name", "wise_reference_out", "wise_reference_in",
    ]));
  });
});
