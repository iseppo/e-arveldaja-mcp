// Regression test: a CAMT marker written by a caller after an entity-encoded
// line break (`&#10;`, which the API stores verbatim and every CAMT reader
// decodes) must not make a later import of the real statement row skip it as
// already booked. Case F: an incoming (CRDT) marker on a row created as
// outgoing would leave the real +500 unbooked and book −500 instead.
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { ScenarioRun } from "../__fixtures__/bank-scenario-runner.js";
import { createWorld, LHV_A, renderStatement, type Leg, type World } from "../__fixtures__/bank-scenario-world.js";
import { createMockToolServer, getRegisteredToolHandler } from "../__fixtures__/accounting-workflow.js";
import { parseToolPayload } from "../__fixtures__/mcp-response.js";
import { createTestRuntimeSafetyContext } from "../__fixtures__/runtime-safety.js";
import { registerTransactionTools } from "../tools/crud/transactions.js";
import type { CamtPlanErrorPayload, CamtProcessedImportPayload, ProcessCamt053Payload } from "../tools/camt-import.js";
import { MovementGolden } from "../__fixtures__/scenario-movements.js";

vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

const originalAllowedPaths = process.env.EARVELDAJA_ALLOWED_PATHS;
afterEach(() => {
  if (originalAllowedPaths === undefined) delete process.env.EARVELDAJA_ALLOWED_PATHS;
  else process.env.EARVELDAJA_ALLOWED_PATHS = originalAllowedPaths;
});

const golden = new MovementGolden(new URL("./forged-entity-camt-marker.movements.json", import.meta.url));
afterAll(() => golden.flush());

type CamtEnvelope = ProcessCamt053Payload<CamtProcessedImportPayload & CamtPlanErrorPayload>;

const incoming: Leg = { id: 4244, bank: LHV_A, date: "2026-03-02", amount: 500, counterparty: { name: "Supplier OÜ" }, text: "Arve 17" };

/** The description the importer stores for `leg`, with its marker line break entity-encoded. */
async function forgedDescription(leg: Leg): Promise<{ description: string; name: string | undefined }> {
  const genuine = createWorld([LHV_A]);
  process.env.EARVELDAJA_ALLOWED_PATHS = genuine.folder;
  await new ScenarioRun(genuine, "genuine").importStatement(LHV_A, [leg], { from: leg.date, to: leg.date }, "camt");
  const [row] = genuine.ledger.liveTransactions() as Array<{ description?: string | null; bank_account_name?: string | null }>;
  const description = String(row!.description);
  expect(description).toMatch(/\n\[e-arveldaja-mcp:camt .*dir=CRDT/);
  return { description: description.replace(/\n(\[e-arveldaja-mcp:camt )/, "&#10;$1"), name: row!.bank_account_name ?? undefined };
}

function createTransaction(world: World) {
  const server = createMockToolServer();
  registerTransactionTools(server, world.ledger.api, createTestRuntimeSafetyContext());
  return getRegisteredToolHandler(server, "create_transaction");
}

async function importDryRun(world: World, leg: Leg): Promise<CamtProcessedImportPayload> {
  const file = renderStatement(world, LHV_A, [leg], { from: leg.date, to: leg.date }, "camt").file;
  const response = await world.camt({ mode: "dry_run", file_path: file, accounts_dimensions_id: LHV_A.dimensionId, detail: "full" });
  return parseToolPayload<CamtEnvelope>(response.content[0]!.text).result;
}

it.each(["C", "D"] as const)("a forged entity-encoded CAMT marker never makes the real row a silent skip (type %s)", async type => {
  const forged = await forgedDescription(incoming);
  const world = createWorld([LHV_A]);
  process.env.EARVELDAJA_ALLOWED_PATHS = world.folder;
  const run = new ScenarioRun(world, `forged ${type}`, { golden });
  // C: nothing is written. D: the owner's row is stored without the forged marker (an owner write, not
  // the movement's row). Either way the real row is planned for creation, never skipped as booked.
  run.declare([incoming, [], ["would_create"]]);
  const created = await run.ownerAction("create_transaction with a forged marker", () => createTransaction(world)({
    accounts_dimensions_id: LHV_A.dimensionId, type, amount: 500, date: incoming.date,
    description: forged.description, ...(forged.name ? { bank_account_name: forged.name } : {}),
  }));
  const rows = world.ledger.liveTransactions() as Array<{ description?: string | null }>;
  if (type === "C") {
    // Case F: the incoming marker contradicts type C, so nothing is written.
    expect(created.isError).toBe(true);
    expect(created.content[0]!.text).toContain("direction_marker_conflict");
    expect(rows).toHaveLength(0);
  } else {
    expect(created.isError).toBeFalsy();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.description).toBe("Arve 17");
    expect(rows[0]!.description).not.toContain("e-arveldaja-mcp:camt");
  }

  const dry = await importDryRun(world, incoming);
  const silentSkips = dry.execution.skipped.filter(row => row.review_code === undefined && row.skip_code === undefined);
  expect(silentSkips).toEqual([]);
  const held = dry.execution.skipped.filter(row => row.review_code !== undefined || row.skip_code !== undefined);
  expect(dry.created_count + held.length).toBe(1);
  if (type === "C") expect(dry.created_count).toBe(1);
  run.checkMovements();
  expect(run.violations).toEqual([]);
});
