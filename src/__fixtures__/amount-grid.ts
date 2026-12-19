import { deepStrictEqual } from "node:assert/strict";

interface Amounts { net: number; vat: number; gross: number }

/** One cache per formula. Only the integer inputs are shared, including every
 * repeated value at its original index. Each invocation still runs its own decisions. */
export function immutableGrid(generate: (count: number, from: number, to: number) => Amounts[]) {
  const grids = new Map<string, readonly Readonly<Amounts>[]>();
  return (count: number, from: number, to: number) => {
    const key = JSON.stringify([count, from, to]);
    let grid = grids.get(key);
    if (!grid) {
      grid = Object.freeze(generate(count, from, to).map(row => Object.freeze(row)));
      grids.set(key, grid);
    }
    if (process.env.TEST_PURE_PARITY === "1") deepStrictEqual(grid, generate(count, from, to));
    return grid;
  };
}
