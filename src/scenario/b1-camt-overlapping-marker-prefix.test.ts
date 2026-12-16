// Regression test for Astra review B1 (refactor M1, 2026-12-15): a stored
// description ending in an upper-case marker-shaped line before the real CAMT
// marker. Through the real process_camt053 handler and FakeRikLedger, the
// re-import must keep the stored row (master behaviour): no second draft.
// The short AcctSvcrRef "AB" leaves 95 characters of text, so the cut ends on
// the upper-case line; read-back then drops the payer and bank fields, so the
// marker no longer verifies and the stored-text check has to find it.
import { afterAll, expect, it, vi } from "vitest";
import { ScenarioRun } from "../__fixtures__/bank-scenario-runner.js";
import { createWorld, LHV_A, type Leg } from "../__fixtures__/bank-scenario-world.js";
import { draft, MovementGolden } from "../__fixtures__/scenario-movements.js";

vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

const xml = (iban: string, remittance: string) => `<?xml version="1.0" encoding="UTF-8"?>
<Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.02"><BkToCstmrStmt><Stmt><Id>s</Id>
<Acct><Id><IBAN>${iban}</IBAN></Id><Ccy>EUR</Ccy></Acct>
<Ntry><Amt Ccy="EUR">12</Amt><CdtDbtInd>DBIT</CdtDbtInd>
<BookgDt><Dt>2026-01-02</Dt></BookgDt><AcctSvcrRef>AB</AcctSvcrRef>
<NtryDtls><TxDtls><RltdPties><Cdtr><Nm>Shop</Nm></Cdtr></RltdPties>
<RmtInf><Ustrd>${remittance}</Ustrd></RmtInf></TxDtls></NtryDtls></Ntry></Stmt></BkToCstmrStmt></Document>`;

const golden = new MovementGolden(new URL("./b1-camt-overlapping-marker-prefix.movements.json", import.meta.url));
afterAll(() => golden.flush());

const REMITTANCE = "A".repeat(73) + "\n[E-ARVELDAJA-MCP:CAMT and more text";
/** The statement's one entry, as the movement check knows it (the XML above is written by hand). */
const shopPayment: Leg = { id: 1, bank: { ...LHV_A, dimensionId: 7 }, date: "2026-01-02", amount: -12, counterparty: { name: "Shop" }, text: REMITTANCE, bankRef: "AB" };

it("re-importing a CAMT draft whose text ends in an upper-case marker line keeps the draft when read-back drops the payer", async () => {
  const world = createWorld([{ ...LHV_A, dimensionId: 7 }]);
  process.env.EARVELDAJA_ALLOWED_PATHS = world.folder;
  world.truth.set(shopPayment.id, shopPayment);
  const run = new ScenarioRun(world, "B1", { golden });
  // One draft, kept on re-import (a duplicate of itself), never a second draft.
  run.declare([shopPayment, [draft()], name => [`duplicate_transaction_ids tx:${name(shopPayment)}`, "skipped"]]);
  const file = world.writeFile("b1.xml", xml(LHV_A.iban, REMITTANCE));
  const args = { file_path: file, accounts_dimensions_id: 7, detail: "full" };
  const importOnce = async (): Promise<number> => {
    const dry = JSON.parse((await world.camt({ mode: "dry_run", ...args })).content[0]!.text).result;
    if (dry.plan_handle === undefined) return 0;
    const done = JSON.parse((await world.camt({ mode: "execute", ...args, plan_handle: dry.plan_handle })).content[0]!.text).result;
    return done.created_count as number;
  };

  expect(await importOnce()).toBe(1);
  const [row] = world.ledger.liveTransactions();
  expect(row!.description).toContain("[E-ARVELDAJA-MCP:CAMT\n[e-arveldaja-mcp:camt br=AB ");
  expect(row!.status).toBe("PROJECT");
  Object.assign(row!, { bank_account_name: null, bank_account_no: null, bank_ref_number: null });

  expect(await importOnce()).toBe(0);
  expect(world.ledger.liveTransactions().map(live => live.id)).toEqual([row!.id]);
  run.checkMovements();
  expect(run.violations).toEqual([]);
});
