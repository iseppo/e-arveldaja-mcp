/**
 * Full structural comparison of two validated answers of one route: every
 * leaf of the wrapper and the inner payload is compared, and each difference
 * is reported by its JSON path. Strings are compared exactly (no trim, no
 * case-fold); the only transformation is the sandbox nonce removal
 * (desandboxAllStrings) applied when an answer is loaded. Arrays are ordered:
 * order and multiplicity both count, unless the array is listed `unordered`.
 *
 * Nothing is exempt unless it is in exemptions.ts, with a reason. A volatile
 * or display exemption ignores one leaf (its value and its presence) while
 * both sides hold a primitive there; a notice exemption ignores one optional
 * notice list; an unordered exemption compares one array as a multiset.
 */
import { EXEMPTIONS, type Exemption } from "./exemptions.js";
import type { ReplayRoute } from "./routes.js";
import { matchesPattern, patternOf } from "./schema-walk.js";

type Path = Array<string | number>;

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A path as text: `result.execution.skipped[3].journal_ids[0]`. */
export function pathText(path: Path): string {
  let out = "";
  for (const part of path) out += typeof part === "number" ? `[${part}]` : out ? `.${part}` : part;
  return out || "(root)";
}

/** The exemptions that apply to one route. */
export function exemptionsFor(route: ReplayRoute, list: readonly Exemption[] = EXEMPTIONS): Exemption[] {
  return list.filter(entry => entry.routes.includes(route.id));
}

/** A value with every exempt leaf removed, as canonical text (object keys sorted): the multiset key of an unordered element. */
function canonical(value: unknown, path: Path, ignored: (path: Path, a: unknown, b: unknown) => boolean): string {
  if (Array.isArray(value)) return `[${value.map((item, index) => canonical(item, [...path, index], ignored)).join(",")}]`;
  if (isPlainObject(value)) {
    const keys = Object.keys(value).sort().filter(key => !ignored([...path, key], value[key], value[key]));
    return `{${keys.map(key => `${JSON.stringify(key)}:${canonical(value[key], [...path, key], ignored)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Every difference between two validated answers of `route` (empty =
 * identical). Each line names the path; values are JSON (real data: print
 * them only where row output is allowed).
 */
export function comparePayloads(route: ReplayRoute, expected: unknown, actual: unknown, list: readonly Exemption[] = EXEMPTIONS): string[] {
  const exemptions = exemptionsFor(route, list);
  const leafExempt = exemptions.filter(entry => entry.kind === "volatile" || entry.kind === "display");
  const notices = exemptions.filter(entry => entry.kind === "notice");
  const unordered = exemptions.filter(entry => entry.kind === "unordered");
  const isPrimitive = (value: unknown) => value === undefined || value === null || typeof value !== "object";
  /** An exempt leaf (only while both sides are primitives: a subtree is never exempt) or a notice list. */
  const ignored = (path: Path, a?: unknown, b?: unknown) => {
    const pattern = patternOf(path);
    if (notices.some(entry => pattern === entry.path)) return true;
    return isPrimitive(a) && isPrimitive(b) && leafExempt.some(entry => matchesPattern(pattern, entry.path));
  };
  const isUnordered = (path: Path) => {
    const pattern = patternOf(path);
    return unordered.some(entry => matchesPattern(pattern, entry.path));
  };
  const out: string[] = [];
  const show = (value: unknown) => value === undefined ? "absent" : JSON.stringify(value);

  const walk = (a: unknown, b: unknown, path: Path): void => {
    if (path.length && ignored(path, a, b)) return;
    if (Array.isArray(a) && Array.isArray(b)) {
      if (isUnordered(path)) {
        const left = new Map<string, number>();
        for (const [index, item] of b.entries()) {
          const key = canonical(item, [...path, index], ignored);
          left.set(key, (left.get(key) ?? 0) + 1);
        }
        for (const [index, item] of a.entries()) {
          const key = canonical(item, [...path, index], ignored);
          const count = left.get(key) ?? 0;
          if (count > 0) left.set(key, count - 1);
          else out.push(`${pathText(path)}[]: - ${key}`);
        }
        for (const [key, count] of left) for (let i = 0; i < count; i++) out.push(`${pathText(path)}[]: + ${key}`);
        return;
      }
      for (let index = 0; index < Math.max(a.length, b.length); index++) walk(a[index], b[index], [...path, index]);
      return;
    }
    if (isPlainObject(a) && isPlainObject(b)) {
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) walk(a[key], b[key], [...path, key]);
      return;
    }
    if (a === b) return;
    if (typeof a === "number" && typeof b === "number" && Number.isNaN(a) && Number.isNaN(b)) return;
    out.push(`${pathText(path)}: ${show(a)} → ${show(b)}`);
  };
  walk(expected, actual, []);
  return out;
}
