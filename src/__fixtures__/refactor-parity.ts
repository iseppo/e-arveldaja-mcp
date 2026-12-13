import { expect } from "vitest";

/** Check the entire wrapper against known raw fixture bytes before normalizing a fresh nonce.
 * The body may itself contain arbitrary delimiters. Reused wrappers must be checked separately. */
export function freshOcrLabels() {
  const seen = new Set<string>();
  return (wrapped: string | undefined, raw: string, prefix = "", suffix = "") => {
    const nonce = wrapped?.slice(prefix.length).match(/^<<UNTRUSTED_OCR_START:([a-f0-9]{32})>>/u)?.[1];
    if (!nonce) throw new Error("Missing fresh OCR nonce");
    const frame = (id: string) => `${prefix}<<UNTRUSTED_OCR_START:${id}>>\n${raw}\n<<UNTRUSTED_OCR_END:${id}>>${suffix}`;
    expect(wrapped).toBe(frame(nonce));
    expect(seen.has(nonce), "Reused fresh OCR nonce").toBe(false);
    seen.add(nonce);
    return frame(`fresh-${seen.size}`);
  };
}

/** Retain array order, omitted versus undefined fields and every business value. */
export function expectRefactorParity<T>(before: T, after: T, label: string) {
  expect(after, label).toStrictEqual(before);
}

export function orderedCalls(spies: Record<string, { mock: { invocationCallOrder: readonly number[] } }>) {
  return Object.entries(spies)
    .flatMap(([name, spy]) => spy.mock.invocationCallOrder.map(order => ({ name, order })))
    .sort((a, b) => a.order - b.order).map(call => call.name);
}
