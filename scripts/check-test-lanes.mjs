// Compare Vitest's resolved projects to the original src/**/*.test.ts discovery.
// Compare arrays, not sets: an extra copy in either lane must also fail.
import { deepStrictEqual, ok } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const expected = readdirSync("src", { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile() && entry.name.endsWith(".test.ts"))
  .map(entry => [...entry.parentPath.split(sep), entry.name].join("/"))
  .filter(file => !file.startsWith("src/__integration__/"))
  .sort();
const cli = fileURLToPath(new URL("../node_modules/vitest/vitest.mjs", import.meta.url));
const found = JSON.parse(execFileSync(process.execPath, [cli, "list", "--filesOnly", "--json"], { encoding: "utf8" }));
const lane = name => found.filter(row => row.projectName === name)
  .map(row => relative(process.cwd(), row.file).split(sep).join("/"));
const fast = lane("fast");
const slow = lane("slow");
ok(fast.length && slow.length && fast.length + slow.length === found.length);
deepStrictEqual([...fast, ...slow].sort(), expected);
console.log(`Test manifest: ${fast.length} fast + ${slow.length} slow = ${expected.length} unit files, each exactly once.`);
