import { beforeEach, vi } from "vitest";
import { movementNames } from "./lightyear-names.js";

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
    monthReference: (...args: Parameters<typeof real.monthReference>) => movementNames.real ? real.monthReference(...args) : `MONTH:${args[0]}:${args[1]}`,
    keyDay: (key: string) => real.isMovementKey(key) ? real.keyDay(key) : movementNames.days.get(key) ?? "",
  };
});
/** For them every movement is also after the start line, unless the pool records of the test hold one. */
vi.mock("../lightyear/start-line.js", async importOriginal => {
  const real = await importOriginal<typeof import("../lightyear/start-line.js")>();
  return {
    ...real,
    startLineOf: (...args: Parameters<typeof real.startLineOf>) => real.startLineOf(...args) ?? (movementNames.real ? undefined : { as_of: "1999-12-31", pool_key: {} }),
  };
});
/** And their statements may start on any day: how early a reading has to start is tested with real keys. */
vi.mock("../lightyear/movement-register.js", async importOriginal => {
  const real = await importOriginal<typeof import("../lightyear/movement-register.js")>();
  return {
    ...real,
    readingStart: async (...args: Parameters<typeof real.readingStart>) => movementNames.real || movementNames.early ? real.readingStart(...args) : { from: "9999-12-31", open: [] },
    recordMovements: (...args: Parameters<typeof real.recordMovements>) => { if (movementNames.real) real.recordMovements(...args); },
    openMovements: (...args: Parameters<typeof real.openMovements>) => movementNames.real ? real.openMovements(...args) : [],
  };
});
beforeEach(() => { movementNames.days.clear(); movementNames.early = false; });
