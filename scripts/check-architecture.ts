import { readFileSync } from "node:fs";
import { join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";
import { literal, memberName, moduleFiles, walk } from "./architecture-ast.js";
import { rikWriteViolations } from "./check-rik-writes.js";
import { ratchetSnapshot, ratchetViolations, readSource, registeredHoldCodes } from "./check-literal-ratchets.js";

type Graph = Map<string, Set<string>>;
type Snapshot = {
  cycles: { members: string[]; edges: string[] }[];
  registrars: Record<string, string[]>;
};

const roots = [
  "receipts/batch-operations.ts", "receipts/classification-operations.ts",
  "documents/operations.ts", "documents/reading-operations.ts",
  "lightyear/rebuild.ts", "lightyear/trade-planner.ts", "lightyear/distribution-planner.ts",
  "wise/projection.ts", "wise/invoice-decisions.ts",
];

// These own tool registration through delegation. Other registrars are
// identified by actual calls, including root-level and guided modules.
const owners = new Set(["tools/crud-tools.ts", "server/register-domain-tools.ts", "server/create-server.ts"]);

function emptyGraph(files: string[]): Graph {
  return new Map(files.map(file => [file, new Set<string>()]));
}

export function readGraph(files: string[], dist: string) {
  const emitted = new Set(moduleFiles(dist, ".js"));
  const expected = new Map(files.map(file => [file.replace(/\.ts$/, ".js"), file]));
  const errors: string[] = [];
  for (const file of emitted) if (!expected.has(file)) errors.push(`Orphaned JS: ${file}`);
  const runtime = emptyGraph(files);
  const reachability = emptyGraph(files);
  const registrars = new Set<string>();
  for (const [js, file] of expected) {
    if (!emitted.has(js)) {
      errors.push(`Missing emitted module: ${js}`);
      continue;
    }
    const { program } = parse(readFileSync(join(dist, js), "utf8"), {
      sourceType: "module", sourceFilename: js, createImportExpressions: true,
    });
    if (owners.has(file)) registrars.add(file);
    const registrationCalls = new Set(["registerTool"]);
    for (const item of program.body) {
      if (item.type !== "ImportDeclaration") continue;
      for (const spec of item.specifiers) {
        if (spec.type === "ImportSpecifier" && spec.imported.type === "Identifier" && spec.imported.name === "registerTool") {
          registrationCalls.add(spec.local.name);
        }
      }
    }
    walk(program, node => {
      if (node.type === "CallExpression" || node.type === "OptionalCallExpression") {
        const name = node.callee.type === "Identifier" ? node.callee.name : memberName(node.callee);
        // mcp-compat adapts the SDK for all callers and owns no tool itself.
        if (file !== "mcp-compat.ts" && name && (registrationCalls.has(name) || /^register\w+Tools?$/.test(name) || name === "tool")) {
          registrars.add(file);
        }
      }
      if (node.type !== "ImportDeclaration" && node.type !== "ExportNamedDeclaration" &&
          node.type !== "ExportAllDeclaration" && node.type !== "ImportExpression") return;
      if (!node.source) return;
      const location = `${js}:${node.loc!.start.line}:${node.loc!.start.column + 1}`;
      const specifier = literal(node.source);
      if (specifier === undefined) {
        errors.push(`${location} computed import requires explicit resolution`);
        return;
      }
      if (!specifier.startsWith(".") && !specifier.startsWith("/") && !specifier.startsWith("file:") && !specifier.startsWith("#")) return;
      const target = expected.get(posix.join(posix.dirname(js), specifier));
      if (!target || !specifier.startsWith(".")) {
        errors.push(`${location} unresolved local import: ${specifier}`);
        return;
      }
      if (node.type !== "ImportExpression") runtime.get(file)!.add(target);
      reachability.get(file)!.add(target);
    });
  }
  if (errors.length) throw new Error(errors.join("\n"));
  return { runtime, reachability, registrars };
}

// Kosaraju: visit in decreasing finish order on the transposed graph.
function cyclicGroups(graph: Graph): Snapshot["cycles"] {
  const reverse = emptyGraph([...graph.keys()]);
  const order: string[] = [];
  const seen = new Set<string>();
  function visit(edges: Graph, file: string, result: string[]) {
    if (seen.has(file)) return;
    seen.add(file);
    for (const target of edges.get(file)!) visit(edges, target, result);
    result.push(file);
  }
  for (const [file, targets] of graph) {
    for (const target of targets) reverse.get(target)!.add(file);
    visit(graph, file, order);
  }
  seen.clear();
  const cycles: Snapshot["cycles"] = [];
  for (const file of order.reverse()) {
    if (seen.has(file)) continue;
    const members: string[] = [];
    visit(reverse, file, members);
    if (members.length === 1 && !graph.get(file)!.has(file)) continue;
    members.sort();
    const edges = members.flatMap(from => [...graph.get(from)!]
      .filter(to => members.includes(to)).map(to => `${from} -> ${to}`)).sort();
    cycles.push({ members, edges });
  }
  return cycles.sort((a, b) => a.members[0] < b.members[0] ? -1 : 1);
}

function shortestPaths(graph: Graph, root: string) {
  if (!graph.has(root)) throw new Error(`Missing reachability root: ${root}`);
  const paths = new Map([[root, [root]]]);
  for (const [file, path] of paths) {
    for (const target of graph.get(file)!) if (!paths.has(target)) paths.set(target, [...path, target]);
  }
  return paths;
}

export function inspect(graph: ReturnType<typeof readGraph>, checkedRoots = roots) {
  const snapshot: Snapshot = { cycles: cyclicGroups(graph.runtime), registrars: {} };
  const paths: string[][] = [];
  for (const root of checkedRoots) {
    const reachable = shortestPaths(graph.reachability, root);
    snapshot.registrars[root] = [...reachable.keys()].filter(file => graph.registrars.has(file)).sort();
    for (const file of snapshot.registrars[root]) paths.push(reachable.get(file)!);
  }
  return { snapshot, paths };
}

export function violations(result: ReturnType<typeof inspect>, baseline: Snapshot): string[] {
  const errors: string[] = [];
  if (JSON.stringify(result.snapshot.cycles) !== JSON.stringify(baseline.cycles)) {
    errors.push("Static cycle members or internal edges changed:\n" + JSON.stringify(result.snapshot.cycles, null, 2));
  }
  for (const path of result.paths) {
    if (!baseline.registrars[path[0]]?.includes(path[path.length - 1])) errors.push("New registrar path: " + path.join(" -> "));
  }
  if (JSON.stringify(result.snapshot.registrars) !== JSON.stringify(baseline.registrars)) {
    errors.push("Registrar sets changed. Remove retired exceptions:\n" + JSON.stringify(result.snapshot.registrars, null, 2));
  }
  return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const files = moduleFiles("src", ".ts");
  const graph = readGraph(files, "dist");
  const result = inspect(graph);
  const edges = [...graph.runtime.values()].reduce((total, targets) => total + targets.size, 0);
  console.log(`${graph.runtime.size} modules, ${edges} static edges, ${result.snapshot.cycles.length} cyclic groups`);
  const baseline = JSON.parse(readFileSync(new URL("./architecture-baseline.json", import.meta.url), "utf8"));
  const errors = violations(result, baseline);
  for (const file of files) errors.push(...rikWriteViolations(file, readFileSync(join("src", file), "utf8")));
  errors.push(...ratchetViolations(ratchetSnapshot(files, readSource, await registeredHoldCodes()), baseline.ratchets));
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  }
}
