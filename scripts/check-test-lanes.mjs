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
const list = (...args) => JSON.parse(execFileSync(process.execPath,
  [cli, "list", "--filesOnly", "--json", ...args], { encoding: "utf8" }));
const found = list();
const lane = name => found.filter(row => row.projectName === name)
  .map(row => relative(process.cwd(), row.file).split(sep).join("/"));
const fast = lane("fast");
const slow = lane("slow");
ok(fast.length && slow.length && fast.length + slow.length === found.length);
deepStrictEqual([...fast, ...slow].sort(), expected);
console.log(`Test manifest: ${fast.length} fast + ${slow.length} slow = ${expected.length} unit files, each exactly once.`);

// Use the same sequencer as vitest run. Check membership and multiplicity
// across projects as well as shards, without executing the suite again.
const ids = rows => rows.map(row => JSON.stringify([row.projectName, row.file])).sort();
const shards = [1, 2, 3, 4].map(index => list(`--shard=${index}/4`));
ok(shards.every(rows => rows.length > 0), "Empty unit shard");
deepStrictEqual(ids(shards.flat()), ids(found));
console.log(`Four shards: ${shards.map(rows => rows.length).join(" + ")} = ${found.length} project files, each exactly once.`);
