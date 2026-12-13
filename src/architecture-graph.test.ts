import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { moduleFiles } from "../scripts/architecture-ast.js";
import { inspect, readGraph, violations } from "../scripts/check-architecture.js";

function fixture(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "architecture-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  }
  return dir;
}

function graph(files: Record<string, string>) {
  return readGraph(Object.keys(files).map(file => file.replace(/\.js$/, ".ts")), fixture(files));
}

it("checks exact SCC members and internal edges, including re-exports, splits and self-loops", () => {
  const files = {
    "a.js": 'export * from "./b.js"; import "./b.js";',
    "b.js": 'export { c } from "./c.js";',
    "c.js": 'import "./a.js";',
    "d.js": 'import "./d.js";',
  };
  const measure = (input: typeof files) => inspect(graph(input), []);
  const { snapshot } = measure(files);
  expect(snapshot.cycles).toEqual([
    { members: ["a.ts", "b.ts", "c.ts"], edges: ["a.ts -> b.ts", "b.ts -> c.ts", "c.ts -> a.ts"] },
    { members: ["d.ts"], edges: ["d.ts -> d.ts"] },
  ]);
  expect(violations(measure(files), snapshot)).toEqual([]);
  for (const change of [
    { "a.js": files["a.js"] + 'import "./c.js";' },
    { "b.js": 'import "./a.js";' },
    { "c.js": 'import "./d.js";', "d.js": 'import "./a.js";' },
    { "d.js": "" },
  ]) expect(violations(measure({ ...files, ...change }), snapshot)).not.toEqual([]);
});

it("follows lazy imports at every hop and reports the shortest full registrar path", () => {
  const result = inspect(graph({
    "a.js": 'import("./b.js"); import "./long.js"; import "external";',
    "long.js": 'import "./b.js";',
    "b.js": 'export * from "./limited-vat.js";',
    "limited-vat.js": 'import("./tools/limited-vat.js");',
    "tools/limited-vat.js": 'import "../a.js"; server.registerTool("test");',
  }), ["a.ts"]);
  expect(result.snapshot.cycles).toEqual([]);
  expect(result.snapshot.registrars).toEqual({ "a.ts": ["tools/limited-vat.ts"] });
  expect(violations(result, { cycles: [], registrars: { "a.ts": [] } })[0])
    .toContain("a.ts -> b.ts -> limited-vat.ts -> tools/limited-vat.ts");
});

it("fails on missing, stale, invalid, unresolved and computed modules", () => {
  expect(() => readGraph(["a.ts"], fixture({ "b.js": "" }))).toThrow(/Orphaned JS: b.js\nMissing emitted module: a.js/);
  expect(() => graph({ "a.js": "const =" })).toThrow();
  expect(() => graph({ "a.js": 'import "./missing.js";' })).toThrow(/a.js:1:1 unresolved/);
  expect(() => graph({ "a.js": '\nimport("./missing.js");' })).toThrow(/a.js:2:1 unresolved/);
  expect(() => graph({ "a.js": "import(computed);" })).toThrow(/a.js:1:1 computed/);
});

it("ignores erased type-only edges in compiled output and excludes tests and fixtures", async () => {
  const root = fixture({
    "a.ts": 'import type { B } from "./b.js"; export type A = B;',
    "b.ts": 'import "./a.js"; export type B = string;',
    "skip.test.ts": "", "__integration__/skip.ts": "", "__fixtures__/skip.ts": "",
  });
  const files = moduleFiles(root, ".ts");
  expect(files).toEqual(["a.ts", "b.ts"]);
  await promisify(execFile)(process.execPath, [resolve("node_modules/typescript/bin/tsc"), "--module", "esnext",
    "--skipLibCheck", "--outDir", "out", ...files], { cwd: root });
  const compiled = readGraph(files, join(root, "out"));
  expect([...compiled.runtime.get("a.ts")!]).toEqual([]);
  expect([...compiled.runtime.get("b.ts")!]).toEqual(["a.ts"]);
});
