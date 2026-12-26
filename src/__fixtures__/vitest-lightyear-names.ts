import { beforeEach, vi } from "vitest";
import { movementNames } from "./lightyear-names.js";

/**
 * Real names, digests and readings are the default. Only isolated calculations opt in to short names.
 */
vi.mock("../lightyear/movement-key.js", async importOriginal => {
  const real = await importOriginal<typeof import("../lightyear/movement-key.js")>();
  /** The temporary name of an item of listActivity (mcp-activity.ts). */
  const isReading = (reference: string) => /^[A-Z]{2}-[0-9a-f]{32}-\d+$/.test(reference);
  return {
    ...real,
    keyed: (rows: Parameters<typeof real.keyed>[0]) => {
      if (movementNames.real || rows.some(row => isReading(row.reference))) return real.keyed(rows);
      for (const row of rows) movementNames.days.set(row.reference, `${row.date.slice(6, 10)}-${row.date.slice(3, 5)}-${row.date.slice(0, 2)}`);
      return [...rows];
    },
    isMovementKey: (reference: string) => real.isMovementKey(reference) || (!movementNames.real && reference.trim() !== ""),
    keyDay: (key: string) => real.isMovementKey(key) ? real.keyDay(key) : movementNames.days.get(key) ?? "",
  };
});
beforeEach(() => { movementNames.days.clear(); });
