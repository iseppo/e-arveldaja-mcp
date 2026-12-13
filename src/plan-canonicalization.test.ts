import { describe, expect, it } from "vitest";
import { canonicalPlanJson, stripUndefinedDeep } from "./plan-canonicalization.js";

describe("execution plan JSON bytes", () => {
  it.each([
    {
      name: "sorts nested keys and omits undefined properties",
      value: { z: undefined, b: { z: "õ", a: false, c: undefined }, a: [{ y: 1, x: true }] },
      bytes: '{"a":[{"x":true,"y":1}],"b":{"a":false,"z":"õ"}}',
    },
    {
      name: "emits integer indices in numeric order before string keys",
      value: { b: 0, "10": 1, "02": 2, "2": 3, a: 4 },
      bytes: '{"2":3,"10":1,"02":2,"a":4,"b":0}',
    },
    {
      name: "preserves null and replaces undefined array entries with null",
      value: { b: [undefined, null, { a: undefined }], a: null },
      bytes: '{"a":null,"b":[null,null,{}]}',
    },
    {
      name: "converts non-finite numbers to zero",
      value: [NaN, Infinity, -Infinity, -1.25],
      bytes: '[0,0,0,-1.25]',
    },
  ])("$name", ({ value, bytes }) => {
    expect(canonicalPlanJson(value)).toBe(bytes);
    expect(stripUndefinedDeep(value)).toStrictEqual(JSON.parse(bytes));
  });
});
