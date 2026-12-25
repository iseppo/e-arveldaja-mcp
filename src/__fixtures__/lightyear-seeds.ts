import { expect } from "vitest";
import type { Row } from "./lightyear-moves.js";

const only = process.env.LY_SEED;
export const seeds = only ? [Number(only)] : Array.from({ length: Number(process.env.LY_SEEDS ?? 60) }, (_, index) => index + Number(process.env.LY_FROM ?? 1));
const report = (rows: readonly Row[]) => rows.map(row => `  ${row.at} ${row.kind} USD ${row.usd} EUR ${row.eur} settled ${row.twin.item.bookedTime.slice(0, 10)}`).join("\n");
/** Checks every seed and shows the histories that fail. LY_SEEDS=<count> runs more, LY_FROM=<n> starts at that seed, LY_SEED=<n> runs only one. */
export async function over(check: (seed: number) => Promise<{ rows: Row[]; found: string[] } | undefined>): Promise<void> {
  const failures: string[] = [], counts = new Map<string, number>();
  let used = 0;
  for (const seed of seeds) {
    const result = await check(seed);
    if (!result) continue;
    used++;
    for (const name of result.found) counts.set(name, (counts.get(name) ?? 0) + 1);
    if (result.found.length) failures.push(`seed ${seed}: ${result.found.join(", ")}\n${report(result.rows)}`);
  }
  expect(failures, `${failures.length} of ${used} histories: ${JSON.stringify([...counts].sort())}\n${failures.slice(0, 5).join("\n")}`).toEqual([]);
}
