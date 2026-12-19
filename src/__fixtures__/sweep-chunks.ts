import { strictEqual } from "node:assert";

/** Slice the original grid, preserving even equal values at distinct indices.
 * The manifest at collection checks a contiguous, ordered partition [start, end).
 */
export function sweepChunks<T>(values: readonly T[], size: number) {
  if (!values.length || !Number.isSafeInteger(size) || size < 1) throw new RangeError("Invalid sweep");
  const chunks = Array.from({ length: Math.ceil(values.length / size) }, (_, i) => {
    const start = i * size;
    const end = Math.min(start + size, values.length);
    return { start, end, values: values.slice(start, end) };
  });
  let index = 0;
  for (const chunk of chunks) {
    strictEqual(chunk.start, index);
    for (const value of chunk.values) strictEqual(value, values[index++]);
    strictEqual(chunk.end, index);
  }
  strictEqual(index, values.length);
  return chunks;
}
