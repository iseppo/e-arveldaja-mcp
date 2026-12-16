// Astra high review 2026-12-16 B3: after a Wise write whose answer was lost
// (outcome_unknown), with the API lists lagging, a fresh preview and a new
// approval in the same process booked the movement again. Invariant: until a
// fresh read shows the write's outcome, every later plan of this process holds
// that Wise ID (wise_write_outcome_pending); once the list shows the row the
// ordinary dedup skips it; a read showing the row deleted frees it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMPANY, createWorld, FEE_DIMENSION, LHV_A, renderWiseCsv, WISE, type World } from "../__fixtures__/bank-scenario-world.js";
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

const WISE_ID = "TRANSFER-123456789";
type Lost = "register" | "create";
type Page = { items: Array<{ id?: number; operations_id?: number }> };
type Client = {
  get: (path: string, ...rest: unknown[]) => Promise<unknown>;
  post: (path: string, body: unknown) => Promise<unknown>;
  patch: (path: string, body: unknown) => Promise<unknown>;
};

/**
 * One €100 own transfer out of Wise. The first write of kind `lost` is applied
 * but its answer is dropped. While `lag()` is true the transaction and journal
 * lists omit everything that write produced, and a read of the transaction fails.
 * `deleted()`: a read of the transaction shows it deleted (the owner removed it).
 */
function lossyWorld(lost: Lost, lag: () => boolean, deleted: () => boolean = () => false) {
  const world = createWorld([LHV_A, WISE]);
  process.env.EARVELDAJA_ALLOWED_PATHS = world.folder;
  const file_path = world.writeFile("wise.csv", renderWiseCsv([{
    id: 123456789, bank: WISE, date: "2026-01-26", amount: -100, fee: 0, wisePrefix: "TRANSFER", counterparty: { name: COMPANY }, text: "Payment",
  }]));
  const args = { file_path, accounts_dimensions_id: WISE.dimensionId, fee_account_dimensions_id: FEE_DIMENSION };
  const client = world.ledger.client as unknown as Client;
  const post = client.post.bind(client);
  const patch = client.patch.bind(client);
  const get = client.get.bind(client);
  let droppedId: number | undefined;
  client.post = async (path, body) => {
    const response = await post(path, body);
    if (lost === "create" && droppedId === undefined && path === "/transactions") {
      droppedId = (response as { created_object_id: number }).created_object_id;
      throw new Error("response dropped");
    }
    return response;
  };
  client.patch = async (path, body) => {
    const response = await patch(path, body);
    if (lost === "register" && droppedId === undefined && path.endsWith("/register")) {
      droppedId = Number(path.split("/")[2]);
      throw new Error("response dropped");
    }
    return response;
  };
  client.get = async (path, ...rest) => {
    const response = await get(path, ...rest);
    if (droppedId === undefined) return response;
    const base = path.split("?")[0];
    if (base === `/transactions/${droppedId}`) {
      if (deleted()) return { ...(response as object), is_deleted: true };
      if (lag()) throw new Error("read unavailable");
    }
    if (lag() && (base === "/transactions" || base === "/journals")) {
      const page = response as Page;
      page.items = page.items.filter(item => item.id !== droppedId && item.operations_id !== droppedId);
    }
    return response;
  };
  return { world, args, droppedId: () => droppedId };
}

async function preview(world: World, args: Record<string, unknown>) {
  const response = await world.wise(args);
  expect(response.isError, response.content[0]!.text.slice(0, 400)).toBeFalsy();
  return parseToolPayload<WiseImportFullPayload>(response.content[0]!.text);
}

async function execute(world: World, args: Record<string, unknown>, plan: WiseImportFullPayload) {
  const response = await world.wise({ ...args, execute: true, approved_command_digest: plan.approved_command_digest, plan_handle: plan.plan_handle });
  expect(response.isError, response.content[0]!.text.slice(0, 400)).toBeFalsy();
  return parseToolPayload<WiseImportFullPayload>(response.content[0]!.text);
}

const creates = (world: World) => world.ledger.mutations.filter(m => m.method === "POST" && m.path === "/transactions").length;
const pendingReview = (plan: WiseImportFullPayload) =>
  (plan.ownership_reviews ?? []).find(review => review.wise_id === WISE_ID && review.code === "wise_write_outcome_pending");

describe("B3: a second Wise plan never books an uncertain write again", () => {
  it.each([
    ["register", true], ["register", false], ["create", true], ["create", false],
  ] as Array<[Lost, boolean]>)("lost %s answer, lists lagging: %s", async (lost, lag) => {
    const { world, args, droppedId } = lossyWorld(lost, () => lag);
    const first = await preview(world, args);
    expect(first.created).toBe(1);
    const run = await execute(world, args, first);
    expect(droppedId()).toBeDefined();
    expect(JSON.stringify(run)).toContain("outcome_unknown");
    expect(run.workflow.recommended_next_action.kind).not.toBe("done");

    const second = await preview(world, args);
    expect(second.created).toBe(0);
    if (lag) expect(pendingReview(second), JSON.stringify(second.ownership_reviews)).toBeDefined();
    else expect(pendingReview(second)).toBeUndefined();
    if (second.plan_handle) await execute(world, args, second);

    expect(creates(world)).toBe(1);
    expect(world.ledger.bookedCents(WISE.dimensionId)).toBe(lost === "register" ? -10000 : 0);
  });

  it("the hold clears once the list shows the row: the row is skipped as imported", async () => {
    let lag = true;
    const { world, args } = lossyWorld("register", () => lag);
    await execute(world, args, await preview(world, args));
    expect(pendingReview(await preview(world, args))).toBeDefined();
    lag = false;
    const caughtUp = await preview(world, args);
    expect(pendingReview(caughtUp)).toBeUndefined();
    expect(caughtUp.created).toBe(0);
    expect(creates(world)).toBe(1);
    expect(world.ledger.bookedCents(WISE.dimensionId)).toBe(-10000);
  });

  it("a read showing the transaction deleted frees the Wise ID", async () => {
    let gone = false;
    const { world, args } = lossyWorld("register", () => true, () => gone);
    await execute(world, args, await preview(world, args));
    expect(pendingReview(await preview(world, args))).toBeDefined();
    gone = true;
    const freed = await preview(world, args);
    expect(pendingReview(freed)).toBeUndefined();
    expect(freed.created).toBe(1);
  });
});
