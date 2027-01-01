// Astra high review 2026-12-16 B1: reconcile registered one leg and deleted the
// mirror of an own transfer that a GENERAL journal labelled with a leg's bank
// reference (BANK:OUT001, IN001, the recommended source-reference form) already
// booked, present at preview or added before execute: the account ended at
// −€200. Invariant: a journal labelled with either leg's bank reference (plain,
// "BANK:"-prefixed or the hashed lookup key) or one moving the transfer under
// another label is never booked beside: zero registers and deletes, in the dry
// run and in execute with the real approved handle, balances unchanged.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMPANY, createWorld, LHV_A, LHV_B, type World } from "../../__fixtures__/bank-scenario-world.js";
import { ScenarioRun } from "../../__fixtures__/bank-scenario-runner.js";
import { parseToolPayload } from "../../__fixtures__/mcp-response.js";
import { buildCamtDescriptionWithMetadata } from "../../camt/duplicate-identity.js";
import { interAccountReflessRecommendation } from "../../tools/accounting-inbox-autopilot-service.js";
import type { ReconInterAccountPayload } from "./presenter.js";

vi.mock("../../audit-log.js", () => ({ logAudit: vi.fn() }));
vi.mock("../../progress.js", () => ({ reportProgress: vi.fn().mockResolvedValue(undefined) }));

let previousAllowed: string | undefined;
beforeEach(() => { previousAllowed = process.env.EARVELDAJA_ALLOWED_PATHS; });
afterEach(() => {
  if (previousAllowed === undefined) delete process.env.EARVELDAJA_ALLOWED_PATHS;
  else process.env.EARVELDAJA_ALLOWED_PATHS = previousAllowed;
});

const DATE = "2026-01-26";
const TEXT = "Oma kontode vahel";
const LONG = { out: `OUTLONG${"Q".repeat(150)}`, in: `INLONG${"R".repeat(150)}` };
type Side = "out" | "in";
type Form = "plain" | "BANK:" | "hashed plain" | "hashed BANK:";

/** Imports the €100 transfer 100 → 110 (out row 1001 OUT001; with `pair`, in row 1002 IN001). */
async function setup(rows: "pair" | "out", hashed?: Side): Promise<World> {
  const world = createWorld([LHV_A, LHV_B]);
  process.env.EARVELDAJA_ALLOWED_PATHS = world.folder;
  const run = new ScenarioRun(world, "b1");
  const range = { from: DATE, to: DATE };
  await run.importStatement(LHV_A, [{ id: 1, bank: LHV_A, date: DATE, amount: -100, bankRef: "OUT001", counterparty: { name: COMPANY, iban: LHV_B.iban }, text: TEXT }], range);
  if (rows === "pair") {
    await run.importStatement(LHV_B, [{ id: 2, bank: LHV_B, date: DATE, amount: 100, bankRef: "IN001", counterparty: { name: COMPANY, iban: LHV_A.iban }, text: TEXT }], range);
  }
  if (hashed !== undefined) {
    // A reference over the marker cap: the row keeps only its hash in the signed marker.
    const id = hashed === "out" ? 1001 : 1002;
    const row = world.ledger.transactions.get(id);
    if (row === undefined) throw new Error(`row ${id} missing`);
    const description = buildCamtDescriptionWithMetadata(TEXT, {
      date: DATE, amount: 100, currency: "EUR", direction: hashed === "out" ? "DBIT" : "CRDT",
      counterparty_name: COMPANY, counterparty_iban: hashed === "out" ? LHV_B.iban : LHV_A.iban,
      bank_reference: LONG[hashed], description: TEXT,
    });
    Object.assign(row, { bank_ref_number: null, bank_account_no: null, description });
  }
  return world;
}

function label(form: Form, side: Side): string {
  const reference = form.startsWith("hashed") ? LONG[side] : side === "out" ? "OUT001" : "IN001";
  return form.endsWith("BANK:") ? `BANK:${reference}` : reference;
}

/** The real movement entered by hand: C 1020/100, D 1020/110 (or `amount`). */
function seedJournal(world: World, documentNumber: string | null, amount = 100, date = DATE): number {
  const id = world.ledger.seedManualJournal({ date, document_number: documentNumber, postings: [
    { accounts_id: 1020, accounts_dimensions_id: 100, type: "C", amount },
    { accounts_id: 1020, accounts_dimensions_id: 110, type: "D", amount },
  ] });
  world.ledger.api.journals.invalidateListCache();
  return id;
}

const writes = (world: World) => world.ledger.mutations
  .filter(m => m.path.endsWith("/register") || m.method === "DELETE").map(m => `${m.method} ${m.path}`);

async function dryRun(world: World): Promise<ReconInterAccountPayload> {
  const response = await world.recon({});
  expect(response.isError).toBeFalsy();
  return parseToolPayload<ReconInterAccountPayload>(response.content[0]!.text);
}

/** Dry run, then execute with the real handle when one was issued. */
async function reconcileWithHandle(world: World, beforeExecute?: () => void): Promise<ReconInterAccountPayload> {
  const dry = await dryRun(world);
  beforeExecute?.();
  if (dry.plan_handle) await world.recon({ execute: true, plan_handle: dry.plan_handle });
  return dry;
}

describe("B1 sweep: a reference-labelled journal of the transfer is never booked beside", () => {
  const FORMS: Form[] = ["plain", "BANK:", "hashed plain", "hashed BANK:"];
  const cases: Array<{ rows: "pair" | "out"; side: Side; form: Form; timing: "preview" | "before execute" }> = [];
  for (const rows of ["pair", "out"] as const) {
    for (const side of ["out", "in"] as const) {
      for (const form of FORMS) {
        // The in leg's hash needs its row; out-only keeps the in label plain/BANK: (row not imported yet).
        if (rows === "out" && side === "in" && form.startsWith("hashed")) continue;
        for (const timing of ["preview", "before execute"] as const) cases.push({ rows, side, form, timing });
      }
    }
  }

  it.each(cases)("$rows rows, label on $side leg, $form, journal at $timing", async ({ rows, side, form, timing }) => {
    const world = await setup(rows, form.startsWith("hashed") ? side : undefined);
    const document = label(form, side);
    if (timing === "preview") {
      seedJournal(world, document);
      const dry = await reconcileWithHandle(world);
      expect(dry.matched_pairs + dry.matched_one_sided).toBe(0);
    } else {
      const dry = await reconcileWithHandle(world, () => seedJournal(world, document));
      expect(dry.matched_pairs + dry.matched_one_sided).toBe(1);
    }
    expect(writes(world)).toEqual([]);
    expect(world.ledger.bookedCents(100)).toBe(-10000);
    expect(world.ledger.bookedCents(110)).toBe(10000);
  });
});

describe("B1 Astra cases", () => {
  it.each(["BANK:OUT001", "IN001", "OUT001"])("stale.test %s: journal added before execute stops the plan", async document => {
    const world = await setup("pair");
    const dry = await reconcileWithHandle(world, () => seedJournal(world, document));
    expect(dry.matched_pairs).toBe(1);
    expect(writes(world)).toEqual([]);
    expect(world.ledger.bookedCents(100)).toBe(-10000);
  });

  it.each(["BANK:OUT001", "IN001", "OTHER-LABEL"])("journal %s appearing after execute's re-match is caught before the register", async document => {
    const world = await setup("pair");
    const dry = await dryRun(world);
    expect(dry.matched_pairs).toBe(1);
    const journals = world.ledger.api.journals;
    const list = journals.listAllWithPostings.bind(journals);
    let calls = 0;
    // Execute's fresh re-match reads the journals first; the hand journal lands right after it.
    journals.listAllWithPostings = async (...args: Parameters<typeof list>) => {
      const result = await list(...args);
      if (++calls === 1) seedJournal(world, document);
      return result;
    };
    const executed = await world.recon({ execute: true, plan_handle: dry.plan_handle });
    expect(calls).toBeGreaterThan(1);
    expect(executed.content[0]!.text).toContain("transfer_journal_claimed");
    expect(writes(world)).toEqual([]);
    expect(world.ledger.bookedCents(100)).toBe(-10000);
  });

  it.each(["BANK:OUT001", "OUT001", "BANK:IN001", "IN001"])("journal.test pair %s at preview: both legs already journalized", async document => {
    const world = await setup("pair");
    const journalId = seedJournal(world, document);
    const dry = await reconcileWithHandle(world);
    expect(dry.already_handled.map(row => [row.transaction_id, row.existing_journal_id])).toEqual([[1001, journalId], [1002, journalId]]);
    expect(writes(world)).toEqual([]);
  });

  it.each(["BANK:OUT001", "OUT001"])("journal.test out %s at preview: the one row is already journalized", async document => {
    const world = await setup("out");
    const journalId = seedJournal(world, document);
    const dry = await reconcileWithHandle(world);
    expect(dry.already_handled.map(row => [row.transaction_id, row.existing_journal_id])).toEqual([[1001, journalId]]);
    expect(writes(world)).toEqual([]);
  });

  it.each(["BANK:IN001", "IN001"])("journal.test out %s at preview: the other side's label is a review", async document => {
    const world = await setup("out");
    seedJournal(world, document);
    const dry = await reconcileWithHandle(world);
    expect(dry.ambiguous_refless.map(row => row.transaction_ids)).toEqual([[1001]]);
    expect(writes(world)).toEqual([]);
  });

  it.each(["pair", "out"] as const)("control: an unlabelled journal stays already journalized (%s)", async rows => {
    const world = await setup(rows);
    seedJournal(world, null);
    const dry = await reconcileWithHandle(world);
    expect(dry.already_handled).toHaveLength(rows === "pair" ? 2 : 1);
    expect(writes(world)).toEqual([]);
  });
});

describe("B1 controls", () => {
  it("no journal: the pair is still booked once (register one leg, delete the mirror)", async () => {
    const world = await setup("pair");
    const dry = await reconcileWithHandle(world);
    expect(dry.matched_pairs).toBe(1);
    expect(writes(world)).toEqual(["PATCH /transactions/1001/register", "DELETE /transactions/1002"]);
    expect(world.ledger.bookedCents(100)).toBe(-10000);
    expect(world.ledger.bookedCents(110)).toBe(10000);
  });

  it("an unrelated labelled journal of another amount and date does not block the pair", async () => {
    const world = await setup("pair");
    seedJournal(world, "BANK:OTHER", 250, "2026-01-12");
    const dry = await reconcileWithHandle(world);
    expect(dry.matched_pairs).toBe(1);
    expect(writes(world)).toEqual(["PATCH /transactions/1001/register", "DELETE /transactions/1002"]);
  });

  it("a journal carrying the reference but booking another amount is a review (partial claim)", async () => {
    const world = await setup("pair");
    const journalId = seedJournal(world, "BANK:OUT001", 50);
    const dry = await reconcileWithHandle(world);
    expect(dry.ambiguous_refless.map(row => row.transaction_ids)).toEqual([[1001, 1002]]);
    expect(dry.ambiguous_refless[0]!.reason).toContain(`#${journalId}`);
    expect(writes(world)).toEqual([]);
  });

  it("two journals claiming the legs' references are a review (competing claims)", async () => {
    const world = await setup("pair");
    seedJournal(world, "BANK:OUT001");
    seedJournal(world, "IN001");
    const dry = await reconcileWithHandle(world);
    expect(dry.ambiguous_refless.map(row => row.transaction_ids)).toEqual([[1001, 1002]]);
    expect(dry.already_handled).toEqual([]);
    expect(writes(world)).toEqual([]);
  });

  it("an unregistered labelled journal is a review, not a booking", async () => {
    const world = await setup("pair");
    const journalId = seedJournal(world, "BANK:OUT001");
    world.ledger.journals.get(journalId)!.registered = false;
    const dry = await reconcileWithHandle(world);
    expect(dry.ambiguous_refless.map(row => row.transaction_ids)).toEqual([[1001, 1002]]);
    expect(writes(world)).toEqual([]);
  });

  it("a deleted labelled journal does not count: the pair is booked", async () => {
    const world = await setup("pair");
    const journalId = seedJournal(world, "BANK:OUT001");
    world.ledger.journals.get(journalId)!.is_deleted = true;
    const dry = await reconcileWithHandle(world);
    expect(dry.matched_pairs).toBe(1);
    expect(writes(world)).toEqual(["PATCH /transactions/1001/register", "DELETE /transactions/1002"]);
  });
});

// Review 2026-12-16 of the B1 fix: the new reviews reused the "does not move …
// so it is not this row's booking … confirm the row inline" reason, false when
// the journal does move the transfer (or is its registered booking) and
// following it double-books. Each uncovered kind has its own reason naming
// every claimant; only the genuine non-moving journal keeps the old text.
describe("B1 review reasons by uncovered kind", () => {
  const OLD_TEXT = "not this row's booking";
  const DO_NOT_CONFIRM = "Do not confirm the row: if one of them is this movement, nothing is left to book";
  const SEPARATE_ONLY = "Only if the owner confirms it is a separate transfer, confirm one row of it inline, never both legs.";

  async function heldReason(world: World, rows: number[]): Promise<string> {
    const dry = await reconcileWithHandle(world);
    expect(dry.ambiguous_refless.map(row => row.transaction_ids)).toEqual([rows]);
    expect(dry.already_handled).toEqual([]);
    expect(writes(world)).toEqual([]);
    return dry.ambiguous_refless[0]!.reason;
  }

  it.each(["IN001", "OTHER-LABEL"])("moves_transfer_other_label (%s, one leg imported): the journal already moves it", async document => {
    const world = await setup("out");
    const journalId = seedJournal(world, document);
    const reason = await heldReason(world, [1001]);
    expect(reason).toContain(`Journal(s) #${journalId} already move 100 EUR between`);
    expect(reason).toContain(DO_NOT_CONFIRM);
    expect(reason).toContain("delete the PROJECT row(s) after the owner approves");
    expect(reason).toContain(SEPARATE_ONLY);
    expect(reason).not.toContain(OLD_TEXT);
  });

  it("moves_transfer_other_label: every journal moving the transfer is listed", async () => {
    const world = await setup("out");
    const first = seedJournal(world, "OTHER-LABEL");
    const second = seedJournal(world, "ANOTHER-LABEL");
    const reason = await heldReason(world, [1001]);
    expect(reason).toContain(`Journal(s) #${first}, #${second} already move`);
    expect(reason).not.toContain(OLD_TEXT);
  });

  it("competing_claims: two labelled journals are both named", async () => {
    const world = await setup("pair");
    const first = seedJournal(world, "BANK:OUT001");
    const second = seedJournal(world, "IN001");
    const reason = await heldReason(world, [1001, 1002]);
    expect(reason).toContain(`Journal(s) #${first}, #${second} carry this transfer's bank reference`);
    expect(reason).toContain(DO_NOT_CONFIRM);
    expect(reason).toContain(SEPARATE_ONLY);
    expect(reason).not.toContain(OLD_TEXT);
  });

  it("competing_claims: a lone draft claimant is named, to be registered rather than booked beside", async () => {
    const world = await setup("pair");
    const journalId = seedJournal(world, "BANK:OUT001");
    world.ledger.journals.get(journalId)!.registered = false;
    const reason = await heldReason(world, [1001, 1002]);
    expect(reason).toContain(`Journal(s) #${journalId} carry this transfer's bank reference`);
    expect(reason).toContain("register it if it is still a draft");
    expect(reason).not.toContain(OLD_TEXT);
  });

  it("does_not_move: a labelled journal booking another amount keeps the old reason", async () => {
    const world = await setup("pair");
    const journalId = seedJournal(world, "BANK:OUT001", 50);
    const reason = await heldReason(world, [1001, 1002]);
    expect(reason).toContain(`Journal #${journalId} matches this transfer's reference or key, but it does not move 100 EUR`);
    expect(reason).toContain(OLD_TEXT);
    expect(reason).toContain("correct the journal or confirm one row of the transfer inline, never both legs");
    expect(reason).not.toContain(DO_NOT_CONFIRM);
  });

  it("the inbox next step for these rows never recommends confirming", () => {
    const step = interAccountReflessRecommendation("ambiguous_refless");
    expect(step).toContain("resolve these rows with the owner");
    expect(step).toContain("only after explicit approval");
    expect(step).not.toMatch(/confirm (the|this) row inline/i);
  });
});
