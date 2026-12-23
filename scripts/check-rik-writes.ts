import { parse } from "@babel/parser";
import type { Node, ObjectPattern, Statement } from "@babel/types";
import { literal, memberName, unwrap, walk } from "./architecture-ast.js";

const writerOwners = new Set(["api/base-resource.ts", "api/readonly.api.ts"]);
const transportOwners = new Set(["server/create-server.ts", "lightyear/rebuild.ts"]);
const readerMembers = new Set(["get", "assertReadAllowed", "cacheNamespace", "connectionFingerprint", "apiBaseUrl"]);
// The name "client" alone also denotes a customer record. Only apply the
// strict allowlist with transport evidence, even across local aliases.
const transportMethods = new Set(["request", "sendRequest", "post", "patch", "delete"]);
function forbidden(name: string | undefined, transport: boolean) {
  return !name || (transport ? !readerMembers.has(name) : transportMethods.has(name));
}

// Only GetOnlyHttpClient.request may delegate to super.request, after the
// non-GET refusal. Also exercised with real method arguments in rebuild.test.
function getOnlyGuard(body: Statement[]): boolean {
  const [first, second] = body;
  if (body.length !== 3 || first.type !== "VariableDeclaration" || first.declarations.length !== 1 ||
      second.type !== "IfStatement" || second.consequent.type !== "ThrowStatement" || second.alternate) return false;
  const { id, init } = first.declarations[0];
  const test = second.test;
  return id.type === "Identifier" && init?.type === "LogicalExpression" && init.operator === "??" &&
    literal(init.right) === "GET" && init.left.type === "MemberExpression" && memberName(init.left) === "method" &&
    init.left.object.type === "Identifier" && init.left.object.name === "options" &&
    test.type === "BinaryExpression" && test.operator === "!==" && literal(test.right) === "GET" &&
    test.left.type === "Identifier" && test.left.name === id.name;
}

// Check the source, including extracted method references. TypeScript also
// limits the resource view to reads. This is intentionally a regression test
// for conventional code, not a whole-program alias or dynamic-code analysis.
export function rikWriteViolations(file: string, source: string): string[] {
  const { program } = parse(source, {
    sourceType: "module", sourceFilename: file, plugins: ["typescript"], createImportExpressions: true,
  });
  const errors: string[] = [];
  function report(node: Node, problem: string) {
    errors.push(`${file}:${node.loc!.start.line}:${node.loc!.start.column + 1} ${problem}`);
  }
  const types = new Set(["HttpClient"]);
  const typeAliases = new Map<string, Node>();
  const clients = new Set(["httpClient"]);
  const possible = new Set(file.startsWith("api/") ? ["client"] : []);
  const aliases: [string, Node][] = [];
  const clientPatterns = new Map<ObjectPattern, boolean>();
  const reads = new Set<Node>();
  for (const statement of program.body) {
    const node = statement.type === "ExportNamedDeclaration" ? statement.declaration : statement;
    if (node?.type === "TSTypeAliasDeclaration") typeAliases.set(node.id.name, node.typeAnnotation);
  }
  function isClientType(type: Node, seen = new Set<string>()): boolean {
    if (type.type === "TSUnionType" || type.type === "TSIntersectionType") return type.types.some(t => isClientType(t, seen));
    if (type.type === "TSParenthesizedType") return isClientType(type.typeAnnotation, seen);
    if (type.type !== "TSTypeReference") return false;
    if (type.typeArguments?.params.some(t => isClientType(t, seen))) return true;
    if (type.typeName.type !== "Identifier") return false;
    const name = type.typeName.name;
    if (types.has(name)) return true;
    const alias = typeAliases.get(name);
    if (!alias || seen.has(name)) return false;
    seen.add(name);
    return isClientType(alias, seen);
  }
  const localName = (node: Node) => node.type === "Identifier" ? node.name :
    (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") &&
      node.object.type === "ThisExpression" ? memberName(node) : undefined;
  const access = (value: Node) => {
    if ((value.type === "TSAsExpression" || value.type === "TSTypeAssertion") && isClientType(value.typeAnnotation)) return true;
    const node = unwrap(value);
    const name = localName(node);
    if (name && clients.has(name)) return true;
    if (node.type === "NewExpression" && node.callee.type === "Identifier" && types.has(node.callee.name)) return true;
    if (memberName(node) === "httpClient" ||
        (file === "lightyear/rebuild.ts" && (node.type === "Super" || node.type === "ThisExpression"))) return true;
    if (memberName(node) === "client" || (name && possible.has(name))) return false;
    return undefined;
  };
  walk(program, node => {
    if (node.type === "ImportDeclaration" || node.type === "ExportNamedDeclaration" ||
        node.type === "ExportAllDeclaration" || node.type === "ImportExpression" ||
        (node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === "require")) {
      const target = node.type === "CallExpression" ? node.arguments[0] : node.source;
      const path = target && literal(target)?.replace(/\.[jt]s$/, "").split("/").at(-1);
      if (path === "rik-write" && !(writerOwners.has(file) && node.type === "ImportDeclaration")) {
        report(node, "RIK writer belongs to the two resource adapters");
      }
      if (path !== "http-client") return;
      if (node.type !== "ImportDeclaration") return report(node, "Do not re-export or dynamically load the transport");
      for (const spec of node.specifiers) {
        if (spec.type !== "ImportSpecifier") {
          report(spec, "Use named transport imports");
          continue;
        }
        const name = spec.imported.type === "Identifier" ? spec.imported.name : spec.imported.value;
        if (name !== "HttpClient") continue;
        types.add(spec.local.name);
        if (!transportOwners.has(file) && node.importKind !== "type" && spec.importKind !== "type") {
          report(spec, "Only server wiring and the read-only rebuild may import the transport constructor");
        }
      }
    }
    if ((node.type === "Identifier" || node.type === "ClassProperty") &&
        node.typeAnnotation?.type === "TSTypeAnnotation" && isClientType(node.typeAnnotation.typeAnnotation)) {
      const name = localName(node.type === "ClassProperty" ? node.key : node);
      if (name) clients.add(name);
    }
    if (node.type === "VariableDeclarator" && node.id.type === "Identifier" && node.init) aliases.push([node.id.name, node.init]);
    if (node.type === "AssignmentExpression") {
      const name = localName(node.left);
      if (name) aliases.push([name, node.right]);
    }
    if (node.type === "ObjectPattern") {
      if (node.typeAnnotation?.type === "TSTypeAnnotation" && isClientType(node.typeAnnotation.typeAnnotation)) {
        clientPatterns.set(node, true);
      }
      for (const prop of node.properties) {
        if (prop.type === "RestElement") continue;
        const key = !prop.computed && prop.key.type === "Identifier" ? prop.key.name : literal(prop.key);
        if (key !== "client" && key !== "httpClient") continue;
        if (prop.value.type === "Identifier") (key === "httpClient" ? clients : possible).add(prop.value.name);
        if (prop.value.type === "ObjectPattern") clientPatterns.set(prop.value, key === "httpClient");
      }
    }
    if (file === "lightyear/rebuild.ts" && node.type === "ClassDeclaration" && node.id?.name === "GetOnlyHttpClient") {
      for (const method of node.body.body) {
        if (method.type !== "ClassMethod" || method.key.type !== "Identifier" ||
            method.key.name !== "request" || !getOnlyGuard(method.body.body)) continue;
        const last = method.body.body.at(-1);
        if (last?.type !== "ReturnStatement" || last.argument?.type !== "CallExpression") continue;
        const { callee, arguments: args } = last.argument;
        if (callee.type === "MemberExpression" && callee.object.type === "Super" && memberName(callee) === "request" &&
            args.length === 2 && args[0].type === "Identifier" && args[0].name === "path" &&
            args[1].type === "Identifier" && args[1].name === "options") reads.add(callee);
      }
    }
  });
  if (file === "http-client.ts" || file === "api/rik-write.ts") return errors;
  let count;
  do {
    count = clients.size + possible.size;
    for (const [name, value] of aliases) {
      const transport = access(value);
      if (transport !== undefined) (transport ? clients : possible).add(name);
    }
  } while (clients.size + possible.size > count);
  walk(program, node => {
    if (node.type === "NewExpression" && node.callee.type === "Identifier" && types.has(node.callee.name) &&
        file !== "server/create-server.ts") report(node, "Create HttpClient only in server wiring");
    if ((node.type === "MemberExpression" || node.type === "OptionalMemberExpression") && !reads.has(node)) {
      const name = memberName(node);
      const transport = access(node.object);
      if (transport !== undefined && forbidden(name, transport)) report(node, "Use the RIK writer for transport mutations");
    }
    if (node.type === "VariableDeclarator" || node.type === "AssignmentExpression") {
      const pattern = node.type === "VariableDeclarator" ? node.id : node.left;
      const value = node.type === "VariableDeclarator" ? node.init : node.right;
      const transport = value ? access(value) : undefined;
      if (pattern.type === "ObjectPattern" && transport !== undefined && !clientPatterns.get(pattern)) {
        clientPatterns.set(pattern, transport);
      }
    }
  });
  for (const [pattern, transport] of clientPatterns) {
    for (const prop of pattern.properties) {
      if (prop.type === "RestElement") {
        if (transport) report(prop, "Do not extract the remaining transport members");
        continue;
      }
      const name = !prop.computed && prop.key.type === "Identifier" ? prop.key.name : literal(prop.key);
      if (forbidden(name, transport)) report(prop, "Do not extract raw RIK mutation methods");
    }
  }
  return errors;
}
