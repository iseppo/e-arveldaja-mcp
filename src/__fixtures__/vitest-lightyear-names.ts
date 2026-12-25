import { beforeEach, vi } from "vitest";
import { coveredThrough, neededFrom } from "../lightyear/movement-list.js";
import { completeThroughOf } from "../lightyear/settlement.js";
import { startOf } from "../lightyear/start.js";
import { anyStart, movementNames } from "./lightyear-names.js";

/**
 * Most Lightyear tests name their movements with short broker references (OR-A1) in the statement, the journals and the
 * expected answers. For them the broker's reference stands for the key. Tests that call `useMovementKeys()`, and everything
 * read through Lightyear MCP, use the real keys (src/lightyear/movement-key.ts).
 */
vi.mock("../lightyear/movement-key.js", async importOriginal => {
  const real = await importOriginal<typeof import("../lightyear/movement-key.js")>();
  const isBroker = (reference: string) => /^(?:OR|CN|IN|RW|DD|DT|WL)-/.test(reference);
  /** The temporary name of an item of listActivity (mcp-activity.ts). */
  const isReading = (reference: string) => /^[A-Z]{2}-[0-9a-f]{32}-\d+$/.test(reference);
  return {
    ...real,
    keyed: (rows: Parameters<typeof real.keyed>[0]) => {
      if (movementNames.real || rows.some(row => isReading(row.reference))) return real.keyed(rows);
      for (const row of rows) movementNames.days.set(row.reference, `${row.date.slice(6, 10)}-${row.date.slice(3, 5)}-${row.date.slice(0, 2)}`);
      return [...rows];
    },
    isMovementKey: (reference: string) => real.isMovementKey(reference) || (!movementNames.real && isBroker(reference)),
    keyDay: (key: string) => real.isMovementKey(key) ? real.keyDay(key) : movementNames.days.get(key) ?? "",
  };
});
/** For them a journal's number needs no digest, and the entry counts as unchanged. */
vi.mock("../lightyear/numbers.js", async importOriginal => {
  const real = await importOriginal<typeof import("../lightyear/numbers.js")>();
  return {
    ...real,
    withDigest: (...args: Parameters<typeof real.withDigest>) => movementNames.real ? real.withDigest(...args) : args[0],
    isUnchanged: (...args: Parameters<typeof real.isUnchanged>) => real.isUnchanged(...args) || (!movementNames.real && real.numberDigest(String(args[0].document_number ?? "")) === undefined),
  };
});
/** Every movement is also after the start, unless the test confirms one. */
vi.mock("../lightyear/start.js", async importOriginal => {
  const real = await importOriginal<typeof import("../lightyear/start.js")>();
  return {
    ...real,
    startOf: (...args: Parameters<typeof real.startOf>) => real.startOf(...args) ?? (movementNames.real || movementNames.noStart ? undefined : anyStart(args[0])),
  };
});
/** A file is complete to its last day. */
vi.mock("../lightyear/movement-list.js", async importOriginal => {
  const real = await importOriginal<typeof import("../lightyear/movement-list.js")>();
  return {
    ...real,
    fileThrough: (last: string, exported_on?: string) => {
      const complete = completeThroughOf(new Date().toISOString().slice(0, 10));
      return movementNames.real || exported_on !== undefined ? real.fileThrough(last, exported_on) : complete < last ? complete : last;
    },
  };
});
/** And a reading may start on any day: how early it has to start is tested with real keys. */
vi.mock("../lightyear/run.js", async importOriginal => {
  const real = await importOriginal<typeof import("../lightyear/run.js")>();
  return {
    ...real,
    openRun: (input: Parameters<typeof real.openRun>[0]) => {
      const start = input.start ?? startOf(input.scope), reading = input.reading;
      if (movementNames.real || movementNames.early || !start || !reading) return real.openRun(input);
      const needed = neededFrom(coveredThrough(start, start.as_of));
      return real.openRun({ ...input, reading: { ...reading, from: reading.from < needed ? reading.from : needed } });
    },
  };
});
beforeEach(() => { movementNames.days.clear(); movementNames.early = false; movementNames.noStart = false; });
