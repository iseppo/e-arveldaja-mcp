// Astra high review 2026-12-16 B2: a Wise fee booked by hand (a fee-only journal
// on the Wise account, or one combined journal of the payment and its fee) up to
// 7 days from the Wise row was booked again by the import: the principal checks
// reach 7 days, the fee check only one day. Invariant: within the 7-day window a
// hand-booked fee holds the row in dry run AND execute (with the real approved
// handle) until acknowledged_journal_holds releases it; a known-distinct fee
// (another amount, another Wise ID's label, an earlier imported Wise fee row)
// stays bookable.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { addDays, COMPANY, createWorld, FEE_ACCOUNT, FEE_DIMENSION, LHV_A, renderWiseCsv, WISE, type Leg, type World } from "../__fixtures__/bank-scenario-world.js";
import { parseToolPayload } from "../__fixtures__/mcp-response.js";
import type { WiseImportFullPayload } from "./presenter.js";

vi.mock("../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../audit-log.js", () => ({ logAudit: vi.fn() }));

let previousAllowed: string | undefined;
beforeEach(() => { previousAllowed = process.env.EARVELDAJA_ALLOWED_PATHS; });
afterEach(() => {
  if (previousAllowed === undefined) delete process.env.EARVELDAJA_ALLOWED_PATHS;
  else process.env.EARVELDAJA_ALLOWED_PATHS = previousAllowed;
});

type RowType = "TRANSFER" | "CARD_TRANSACTION";
type Shape = "fee-only" | "combined";
const MONDAY = "2026-01-26";
const FEE = 0.5;
const PRINCIPAL = 100;

function newWorld(): World {
  const world = createWorld([LHV_A, WISE]);
  process.env.EARVELDAJA_ALLOWED_PATHS = world.folder;
  return world;
}

function wiseLeg(type: RowType, id: number, date: string, fee = FEE): Leg {
  return {
    id, bank: WISE, date, amount: -PRINCIPAL, fee, wisePrefix: type,
    counterparty: { name: type === "TRANSFER" ? COMPANY : "Shop" }, text: "Payment",
  };
}

/** The hand booking: the fee alone, or the payment and its fee in one journal. */
function seedFeeJournal(world: World, type: RowType, shape: Shape, date: string, options: { fee?: number; documentNumber?: string } = {}): number {
  const fee = options.fee ?? FEE;
  const combined = shape === "combined";
  return world.ledger.seedManualJournal({
    date, title: "Wise tasu",
    ...(options.documentNumber !== undefined ? { document_number: options.documentNumber } : {}),
    postings: [
      { accounts_id: FEE_ACCOUNT, accounts_dimensions_id: FEE_DIMENSION, type: "D", amount: fee },
      ...(combined ? [{ accounts_id: type === "TRANSFER" ? 1020 : 5000, accounts_dimensions_id: type === "TRANSFER" ? LHV_A.dimensionId : null, type: "D" as const, amount: PRINCIPAL }] : []),
      { accounts_id: 1020, accounts_dimensions_id: WISE.dimensionId, type: "C", amount: combined ? PRINCIPAL + fee : fee },
    ],
  });
}

const baseArgs = (file_path: string) => ({ file_path, accounts_dimensions_id: WISE.dimensionId, fee_account_dimensions_id: FEE_DIMENSION });

async function dryRun(world: World, args: Record<string, unknown>) {
  const response = await world.wise(args);
  expect(response.isError, response.content[0]!.text.slice(0, 400)).toBeFalsy();
  return parseToolPayload<WiseImportFullPayload>(response.content[0]!.text);
}

async function execute(world: World, args: Record<string, unknown>, plan: WiseImportFullPayload) {
  const response = await world.wise({ ...args, execute: true, approved_command_digest: plan.approved_command_digest, plan_handle: plan.plan_handle });
  expect(response.isError, response.content[0]!.text.slice(0, 400)).toBeFalsy();
  return parseToolPayload<WiseImportFullPayload>(response.content[0]!.text);
}

/** Fee bank rows created (POST of the fee amount) and registrations, from `since` on. */
function feeWrites(world: World, since = 0) {
  const mutations = world.ledger.mutations.slice(since);
  return {
    feePosts: mutations.filter(m => m.method === "POST" && m.path === "/transactions" && (m.body as { amount?: unknown }).amount === FEE).length,
    registers: mutations.filter(m => m.method === "PATCH" && m.path.endsWith("/register")).length,
    all: mutations.length,
  };
}

const TYPES: RowType[] = ["TRANSFER", "CARD_TRANSACTION"];
const SHAPES: Shape[] = ["fee-only", "combined"];
const OFFSETS = [-7, -6, -5, -4, -3, -2, -1, 0, 1, 2, 3, 4, 5, 6, 7];
const sweep = TYPES.flatMap(type => SHAPES.flatMap(shape => OFFSETS.map(offset => [type, shape, offset] as const)));

describe("B2: a hand-booked Wise fee within 7 days holds the row (dry run and execute)", () => {
  it.each(sweep)("%s %s, journal at day %i", async (type, shape, offset) => {
    const world = newWorld();
    seedFeeJournal(world, type, shape, addDays(MONDAY, offset));
    const args = baseArgs(world.writeFile("wise.csv", renderWiseCsv([wiseLeg(type, 123456789, MONDAY)])));
    const plan = await dryRun(world, args);
    // Held for review, or (a same-day transfer journal of both accounts) skipped as already journalized.
    const review = (plan.ownership_reviews ?? []).find(candidate => candidate.wise_id === `${type}-123456789`);
    const skipped = (plan.skipped_details ?? []).some(group => group.sample_ids.includes(`${type}-123456789`));
    expect(review !== undefined || skipped, JSON.stringify(plan.ownership_reviews)).toBe(true);
    if (review !== undefined) expect(review.required_acknowledgement_ids?.length ?? 0).toBeGreaterThan(0);
    expect(plan.created).toBe(0);
    if (plan.plan_handle) await execute(world, args, plan);
    expect(feeWrites(world)).toEqual({ feePosts: 0, registers: 0, all: 0 });
  });
});

describe("B2 exit: acknowledged_journal_holds books the held row once", () => {
  it.each(TYPES.flatMap(type => SHAPES.map(shape => [type, shape] as const)))("%s %s, journal on the Friday before", async (type, shape) => {
    const world = newWorld();
    seedFeeJournal(world, type, shape, "2026-01-23");
    const args = baseArgs(world.writeFile("wise.csv", renderWiseCsv([wiseLeg(type, 123456789, MONDAY)])));
    const held = await dryRun(world, args);
    const review = (held.ownership_reviews ?? []).find(candidate => candidate.wise_id === `${type}-123456789`)!;
    const released = { ...args, acknowledged_journal_holds: [{ wise_id: review.wise_id, journal_ids: review.required_acknowledgement_ids! }] };
    const plan = await dryRun(world, released);
    expect((plan.ownership_reviews ?? []).some(candidate => candidate.wise_id === review.wise_id)).toBe(false);
    await execute(world, released, plan);
    expect(feeWrites(world).feePosts).toBe(1);
  });
});

describe("B2 controls: a known-distinct fee stays bookable", () => {
  it.each(TYPES)("%s: a fee journal of another amount 3 days before", async type => {
    const world = newWorld();
    seedFeeJournal(world, type, "fee-only", "2026-01-23", { fee: 0.6 });
    const args = baseArgs(world.writeFile("wise.csv", renderWiseCsv([wiseLeg(type, 123456789, MONDAY)])));
    const plan = await dryRun(world, args);
    expect(plan.ownership_reviews ?? []).toEqual([]);
    await execute(world, args, plan);
    expect(feeWrites(world).feePosts).toBe(1);
  });

  it.each(TYPES)("%s: a fee journal labelled with another Wise ID 3 days before", async type => {
    const world = newWorld();
    seedFeeJournal(world, type, "fee-only", "2026-01-23", { documentNumber: `WISE:FEE:${type}-999` });
    const csv = renderWiseCsv([wiseLeg(type, 123456789, MONDAY)]);
    const args = baseArgs(world.writeFile("wise.csv", csv));
    const plan = await dryRun(world, args);
    expect(plan.ownership_reviews ?? []).toEqual([]);
    await execute(world, args, plan);
    expect(feeWrites(world).feePosts).toBe(1);
  });

  it.each(TYPES)("%s: the same fee of an earlier imported Wise row 3 days before", async type => {
    const world = newWorld();
    const first = baseArgs(world.writeFile("first.csv", renderWiseCsv([wiseLeg(type, 111, "2026-01-23")])));
    await execute(world, first, await dryRun(world, first));
    expect(feeWrites(world).feePosts).toBe(1);
    const since = world.ledger.mutations.length;
    const second = baseArgs(world.writeFile("second.csv", renderWiseCsv([wiseLeg(type, 222, MONDAY)])));
    const plan = await dryRun(world, second);
    expect(plan.ownership_reviews ?? []).toEqual([]);
    await execute(world, second, plan);
    expect(feeWrites(world, since).feePosts).toBe(1);
  });
});

describe("B2 execute recheck: a fee journal entered while the import runs stops the fee", () => {
  it.each(TYPES.flatMap(type => SHAPES.map(shape => [type, shape] as const)))("%s %s, 3 days before", async (type, shape) => {
    const world = newWorld();
    const args = baseArgs(world.writeFile("wise.csv", renderWiseCsv([wiseLeg(type, 123456789, MONDAY)])));
    const plan = await dryRun(world, args);
    expect(plan.ownership_reviews ?? []).toEqual([]);
    // The hand journal lands right after the payment row is created, before its fee is written.
    const client = world.ledger.client as unknown as { post: (path: string, body: unknown) => Promise<unknown> };
    const post = client.post.bind(client);
    let seeded = false;
    client.post = async (path, body) => {
      const result = await post(path, body);
      if (!seeded && path === "/transactions") {
        seeded = true;
        seedFeeJournal(world, type, shape, "2026-01-23");
      }
      return result;
    };
    await world.wise({ ...args, execute: true, approved_command_digest: plan.approved_command_digest, plan_handle: plan.plan_handle });
    expect(seeded).toBe(true);
    expect(feeWrites(world).feePosts).toBe(0);
  });
});
