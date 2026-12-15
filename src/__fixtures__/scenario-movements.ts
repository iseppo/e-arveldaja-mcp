import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isTrustedCamtDescriptionMetadata } from "../camt/duplicate-identity.js";
import { camtRef, wiseId, type Leg } from "./bank-scenario-world.js";
import type { FakeMutation } from "./fake-rik-ledger.js";

// Per-movement outcome of a bank scenario (evidence-checks plan, step S6).
//
// A scenario's tool calls and fake-ledger writes are recorded as they happen
// (ScenarioRecording). movementOutcome() maps every write and every fact a tool
// reported to the leg (movement) it concerns, through the leg's own identity:
// its CAMT AcctSvcrRef, LHV transaction id or Wise ID in a stored body or a
// reported row, or the transaction the leg's create answered with. Every body
// field of every write is kept; ids become names (tx:L1, J:reg(tx:L1),
// client:own) so an outcome does not depend on the order tests run in. A write
// no leg claims is listed under `unmapped`, which is always a failure.
//
// Two checks compare outcomes:
// - the golden: the whole outcome of each scenario, stated as data before the
//   run (src/scenario/*.movements.json and window-gap-sweep.expected.json;
//   SCENARIO_GOLDEN_UPDATE=1 writes them, the diff is then reviewed);
// - declarations: the material facts a test states in code for its legs
//   (rows booked with distribution, client and state; holds of the last import).
// checkerMutants() changes one recorded fact at a time; every mutant must make
// the comparison fail (step S7).

export interface ToolCallRecord {
  /** Phase and tool, e.g. `import#1 lhvA camt:dry_run`. */
  label: string;
  /** Parsed payload (desandboxed), or `{ error: <first line> }`. */
  response: unknown;
  /** Mutation index window [from, to) of this call. */
  from: number;
  to: number;
}

export interface ScenarioRecording {
  /** Every leg rendered, in rendering order (L1, L2, …). */
  legs: readonly Leg[];
  calls: readonly ToolCallRecord[];
  mutations: readonly FakeMutation[];
  seededJournals: readonly number[];
  seededRows: readonly number[];
  /** Registration journal id → the transaction it books (deleted journals included). */
  registrationJournals: ReadonlyMap<number, number>;
  /** Client id → name; the company's own client is `own`. */
  clients: ReadonlyMap<number, string>;
}

export interface MovementRecord {
  /** The leg as the world states it (bank, date, signed amount, fee). */
  leg: string;
  /** Every reported object that names the leg: `<call> <path> <scalar fields>`. */
  facts: string[];
  /** Every write on the leg's rows: `<call> <op> <tx> <body>`. */
  writes: string[];
}

export interface MovementOutcome {
  movements: Record<string, MovementRecord>;
  /** Writes no leg claims made inside a stated owner action (ScenarioRun.ownerAction), e.g. a hand-entered row. */
  owner: string[];
  /** Writes no leg claims outside an owner action. Always a failure. */
  unmapped: string[];
  /** Tool calls that answered with an error. */
  errors: string[];
}

export const legDescriptor = (leg: Leg): string =>
  `${leg.bank.key} ${leg.date} ${leg.amount.toFixed(2)}${leg.fee !== undefined ? ` fee ${leg.fee.toFixed(2)}` : ""}`;

/** Stable JSON: object keys sorted, arrays in order. */
export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}

const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const ID_KEY = /(^|_)ids?$/;
const CODE_VALUE = /^[^\s]{0,96}$/;

interface Names {
  legNames: string[];
  /** Leg ids named; a digest (16+ hex digits, e.g. movement_identity) becomes `#hN` by first appearance, so equal digests stay equal. */
  replaceLegIds(text: string): string;
  tx: Map<number, string>;
  txLeg: Map<number, string>;
  journal(id: number): string;
  client(id: number): string;
  id(value: number): string | number;
}

function buildNames(rec: ScenarioRecording): Names {
  const legNames = rec.legs.map((_, index) => `L${index + 1}`);
  const patterns = rec.legs.flatMap((leg, index) => [
    [new RegExp(escapeRe(camtRef(leg)), "g"), `{${legNames[index]}}`],
    [new RegExp(`${escapeRe(wiseId(leg))}(?!\\d)`, "g"), `{${legNames[index]}}`],
    [new RegExp(`LHVT${leg.id}(?!\\d)`, "g"), `{${legNames[index]}}`],
  ] as Array<[RegExp, string]>);
  const digests = new Map<string, string>();
  const replaceLegIds = (text: string) => patterns.reduce((out, [pattern, name]) => out.replace(pattern, name), text)
    .replace(/\b[0-9a-f]{16,}\b/g, digest => digests.get(digest) ?? digests.set(digest, `#h${digests.size + 1}`).get(digest)!);
  const tx = new Map<number, string>();
  const txLeg = new Map<number, string>();
  rec.seededRows.forEach((id, index) => tx.set(id, `tx:seed${index + 1}`));
  const perLeg = new Map<string, number>();
  for (const mutation of rec.mutations) {
    if (mutation.method !== "POST" || mutation.path !== "/transactions" || mutation.created_id === undefined) continue;
    const leg = legOfBody(mutation.body, replaceLegIds);
    if (leg === undefined) { tx.set(mutation.created_id, `tx:#${mutation.created_id}`); continue; }
    const fee = /^WISE:FEE:/.test(String((mutation.body as { description?: unknown }).description ?? ""));
    const base = `tx:${leg}${fee ? ".fee" : ""}`;
    const count = (perLeg.get(base) ?? 0) + 1;
    perLeg.set(base, count);
    tx.set(mutation.created_id, count === 1 ? base : `${base}#${count}`);
    txLeg.set(mutation.created_id, leg);
  }
  const seededJournals = new Map(rec.seededJournals.map((id, index) => [id, `J:seed${index + 1}`]));
  const journal = (id: number) => seededJournals.get(id) ??
    (rec.registrationJournals.has(id) ? `J:reg(${tx.get(rec.registrationJournals.get(id)!) ?? `tx:#${rec.registrationJournals.get(id)}`})` : `J:#${id}`);
  const client = (id: number) => rec.clients.has(id) ? `client:${rec.clients.get(id)}` : `client:#${id}`;
  const id = (value: number): string | number => tx.get(value) ??
    (seededJournals.has(value) || rec.registrationJournals.has(value) ? journal(value) : rec.clients.has(value) ? client(value) : value);
  return { legNames, replaceLegIds, tx, txLeg, journal, client, id };
}

function legOfBody(body: unknown, replaceLegIds: (text: string) => string): string | undefined {
  if (body === null || typeof body !== "object") return undefined;
  for (const key of ["bank_ref_number", "description", "ref_number"]) {
    const value = (body as Record<string, unknown>)[key];
    if (typeof value !== "string") continue;
    const match = /\{(L\d+)\}/.exec(replaceLegIds(value));
    if (match) return match[1];
  }
  return undefined;
}

const CAMT_MARKER = /^([\s\S]*?)(\n?)(\[e-arveldaja-mcp:camt ([^\]\n]+)\])$/;

/** A stored description with leg ids named; a CAMT marker's signature becomes ✓ (verifies for this body) or ✗. */
function canonicalDescription(body: Record<string, unknown>, names: Names): string {
  const description = String(body.description);
  const marker = CAMT_MARKER.exec(description);
  if (!marker) return names.replaceLegIds(description);
  const verified = isTrustedCamtDescriptionMetadata(body as unknown as Parameters<typeof isTrustedCamtDescriptionMetadata>[0]);
  const fields = marker[4]!.split(" ").filter(field => !/^(sig|s)=/.test(field)).join(" ");
  return `${names.replaceLegIds(marker[1]!)}${marker[2]}[camt ${names.replaceLegIds(fields)} ${verified ? "✓" : "✗"}]`;
}

function canonicalBody(body: unknown, names: Names): unknown {
  if (Array.isArray(body)) return body.map(item => canonicalBody(item, names));
  if (body === null || typeof body !== "object") return typeof body === "string" ? names.replaceLegIds(body) : body;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body as Record<string, unknown>)) {
    if (key === "description" && typeof value === "string") out[key] = canonicalDescription(body as Record<string, unknown>, names);
    else if (key === "clients_id" && typeof value === "number") out[key] = names.client(value);
    else out[key] = canonicalBody(value, names);
  }
  return out;
}

function writeOf(mutation: FakeMutation, names: Names): { leg?: string; line: string } {
  let match: RegExpExecArray | null;
  const body = mutation.body === undefined ? "" : ` ${stableJson(canonicalBody(mutation.body, names))}`;
  if (mutation.method === "POST" && mutation.path === "/transactions") {
    const tx = mutation.created_id !== undefined ? names.tx.get(mutation.created_id) ?? `tx:#${mutation.created_id}` : "tx:(refused)";
    return { leg: mutation.created_id !== undefined ? names.txLeg.get(mutation.created_id) : legOfBody(mutation.body, names.replaceLegIds), line: `create ${tx}${body}` };
  }
  if ((match = /^\/transactions\/(\d+)(?:\/(register|invalidate))?$/.exec(mutation.path))) {
    const id = Number(match[1]);
    const op = match[2] ?? (mutation.method === "DELETE" ? "delete" : "update");
    return { leg: names.txLeg.get(id), line: `${op} ${names.tx.get(id) ?? `tx:#${id}`}${body}` };
  }
  return { line: `${mutation.method} ${mutation.path}${body}` };
}

/** Scalar fields of a reported object, ids named, leg ids replaced; free text (with spaces) left out. */
function scalarFacts(object: Record<string, unknown>, names: Names): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const scalar = (key: string, value: unknown): unknown => {
    if (typeof value === "number") return ID_KEY.test(key) ? names.id(value) : value;
    if (typeof value === "string") {
      const replaced = names.replaceLegIds(value);
      return CODE_VALUE.test(replaced) ? replaced : undefined;
    }
    if (typeof value === "boolean" || value === null) return value;
    return undefined;
  };
  for (const [key, value] of Object.entries(object)) {
    if (Array.isArray(value)) {
      if (value.every(item => item === null || typeof item !== "object")) out[key] = value.map(item => scalar(key, item) ?? "<text>");
    } else if (value === null || typeof value !== "object") {
      const fact = scalar(key, value);
      if (fact !== undefined) out[key] = fact;
    }
  }
  return out;
}

/** Legs an object names through one of its own scalar fields. */
function legsNamedBy(object: Record<string, unknown>, names: Names): string[] {
  const legs = new Set<string>();
  const visit = (key: string, value: unknown) => {
    if (typeof value === "string") for (const match of names.replaceLegIds(value).matchAll(/\{(L\d+)\}/g)) legs.add(match[1]!);
    if (typeof value === "number" && ID_KEY.test(key)) {
      const leg = names.txLeg.get(value);
      if (leg) legs.add(leg);
    }
  };
  for (const [key, value] of Object.entries(object)) {
    if (Array.isArray(value)) for (const item of value) visit(key, item);
    else visit(key, value);
  }
  return [...legs];
}

/** Facts of one call per leg; an object reported identically under several paths is one line naming every path. */
function collectFacts(response: unknown, label: string, names: Names, into: Map<string, string[]>): void {
  const perLeg = new Map<string, Map<string, string[]>>();
  const walk = (value: unknown, path: string): void => {
    if (Array.isArray(value)) { for (const item of value) walk(item, `${path}[]`); return; }
    if (value === null || typeof value !== "object") return;
    const object = value as Record<string, unknown>;
    const legs = legsNamedBy(object, names);
    if (legs.length > 0) {
      const facts = stableJson(scalarFacts(object, names));
      for (const leg of legs) {
        const lines = perLeg.get(leg) ?? perLeg.set(leg, new Map()).get(leg)!;
        (lines.get(facts) ?? lines.set(facts, []).get(facts)!).push(path || ".");
      }
    }
    for (const [key, child] of Object.entries(object)) {
      if (child !== null && typeof child === "object") walk(child, path ? `${path}.${key}` : key);
    }
  };
  walk(response, "");
  for (const [leg, lines] of perLeg) {
    for (const [facts, paths] of lines) into.get(leg)?.push(`${label} ${paths.join("|")} ${facts}`);
  }
}

interface OutcomeParts {
  names: Names;
  base: MovementOutcome;
  /** Per call: leg → its fact lines. */
  callFacts: Array<Map<string, string[]>>;
  calls: readonly ToolCallRecord[];
}

function outcomeParts(rec: ScenarioRecording, reuse?: OutcomeParts): OutcomeParts {
  const fresh = buildNames(rec);
  // Same transaction names as `reuse` (the write mutants that change no create): its facts still hold.
  const names = reuse && sameNaming(fresh, reuse.names) ? reuse.names : fresh;
  const movements: Record<string, MovementRecord> = {};
  rec.legs.forEach((leg, index) => { movements[names.legNames[index]!] = { leg: legDescriptor(leg), facts: [], writes: [] }; });
  const unmapped: string[] = [];
  const owner: string[] = [];
  const errors: string[] = [];
  const callOf = (index: number) => rec.calls.find(call => index >= call.from && index < call.to)?.label ?? "direct";
  rec.mutations.forEach((mutation, index) => {
    const { leg, line } = writeOf(mutation, names);
    const call = callOf(index);
    const entry = `${call} ${line}`;
    if (leg !== undefined && movements[leg]) movements[leg].writes.push(entry);
    else if (call.startsWith("owner#")) owner.push(entry);
    else unmapped.push(entry);
  });
  for (const call of rec.calls) {
    const error = (call.response as { error?: unknown } | null)?.error;
    if (typeof error === "string" && Object.keys(call.response as object).length === 1) errors.push(`${call.label} ${names.replaceLegIds(error)}`);
  }
  const callFacts = names === reuse?.names && sameCalls(rec, reuse) ? reuse.callFacts : rec.calls.map(call => factsOfCall(call, names));
  return { names, base: { movements, owner, unmapped, errors }, callFacts, calls: rec.calls };
}

function sameNaming(left: Names, right: Names): boolean {
  return stableJson([...left.tx]) === stableJson([...right.tx]) && stableJson([...left.txLeg]) === stableJson([...right.txLeg]);
}

function sameCalls(rec: ScenarioRecording, parts: OutcomeParts): boolean {
  // Facts depend only on a call's label and response (a shifted mutation window changes neither).
  return rec.calls.length === parts.calls.length &&
    rec.calls.every((call, index) => call.label === parts.calls[index]!.label && call.response === parts.calls[index]!.response);
}

function factsOfCall(call: ToolCallRecord, names: Names): Map<string, string[]> {
  const into = new Map<string, string[]>(names.legNames.map(name => [name, []]));
  collectFacts(call.response, call.label, names, into);
  return into;
}

function assemble(parts: OutcomeParts, callFacts: ReadonlyArray<Map<string, string[]>>): MovementOutcome {
  const movements: Record<string, MovementRecord> = {};
  for (const [name, record] of Object.entries(parts.base.movements)) {
    movements[name] = { ...record, facts: callFacts.flatMap(facts => facts.get(name) ?? []) };
  }
  return { ...parts.base, movements };
}

export function movementOutcome(rec: ScenarioRecording): MovementOutcome {
  const parts = outcomeParts(rec);
  return assemble(parts, parts.callFacts);
}

/** True when two outcomes are identical (the fast form of diffOutcome(...).length === 0). */
export function sameOutcome(expected: MovementOutcome, actual: MovementOutcome): boolean {
  const same = (left: readonly string[], right: readonly string[]) => left.length === right.length && left.every((line, index) => line === right[index]);
  if (actual.unmapped.length > 0 || !same(expected.unmapped, actual.unmapped) || !same(expected.errors, actual.errors) || !same(expected.owner, actual.owner)) return false;
  const legs = Object.keys(expected.movements);
  if (legs.length !== Object.keys(actual.movements).length) return false;
  return legs.every(leg => {
    const want = expected.movements[leg]!;
    const got = actual.movements[leg];
    return got !== undefined && want.leg === got.leg && same(want.writes, got.writes) && same(want.facts, got.facts);
  });
}

/** Every difference between two outcomes, per movement. Empty = identical. */
export function diffOutcome(expected: MovementOutcome, actual: MovementOutcome): string[] {
  const problems: string[] = [];
  const list = (kind: string, want: readonly string[], got: readonly string[]) => {
    if (JSON.stringify(want) === JSON.stringify(got)) return;
    const missing = multisetMinus(want, got);
    const extra = multisetMinus(got, want);
    const detail = missing.length + extra.length === 0 ? "same lines, other order" :
      [...missing.map(line => `- ${line}`), ...extra.map(line => `+ ${line}`)].join("\n    ");
    problems.push(`${kind}:\n    ${detail}`);
  };
  const legs = new Set([...Object.keys(expected.movements), ...Object.keys(actual.movements)]);
  for (const leg of legs) {
    const want = expected.movements[leg];
    const got = actual.movements[leg];
    if (!want || !got) { problems.push(`${leg}: ${want ? "missing from the run" : "not declared"}`); continue; }
    if (want.leg !== got.leg) problems.push(`${leg}: declared as ${want.leg}, the run has ${got.leg}`);
    list(`${leg} (${got.leg}) writes`, want.writes, got.writes);
    list(`${leg} (${got.leg}) reported facts`, want.facts, got.facts);
  }
  list("errors", expected.errors, actual.errors);
  list("owner writes", expected.owner, actual.owner);
  if (actual.unmapped.length > 0) problems.push(`writes no movement claims:\n    ${actual.unmapped.join("\n    ")}`);
  else list("unmapped writes", expected.unmapped, actual.unmapped);
  return problems;
}

function multisetMinus(left: readonly string[], right: readonly string[]): string[] {
  const counts = new Map<string, number>();
  for (const line of right) counts.set(line, (counts.get(line) ?? 0) + 1);
  return left.filter(line => {
    const count = counts.get(line) ?? 0;
    if (count === 0) return true;
    counts.set(line, count - 1);
    return false;
  });
}

// ------------------------------------------------------------- declarations

export interface RowSummary {
  tx: string;
  state: "project" | "confirmed" | "deleted";
  /** Bank dimension, direction (D = in) and EUR amount of the stored row. */
  dimension: number;
  type: string;
  amount: number;
  /** Client of the row when it was confirmed (or last set). */
  client: string | null;
  /** The registration's distribution: `<account>/<dimension or -> <amount>`. */
  distribution: string[];
}

export interface MovementSummary {
  rows: RowSummary[];
  /**
   * What the last dry run of the leg's own import (CAMT/LHV or Wise) said
   * about it: every code, status and action of the rows naming it (a
   * review_code as `hold:<code>`, a skip_code as `skip:<code>`),
   * `skipped` when one sits in a skipped list,
   * and `<key> <tx|J>` for each transaction or journal they name
   * (duplicate_transaction_ids, journal_ids, record_id, …). [] when none named it.
   */
  lastImport: string[];
}

/** A row a leg's import stores, as a test declares it (see movement()). */
export interface RowDeclaration {
  state: RowSummary["state"];
  /** `<account>/<dimension>` the registration books the row against (confirmed rows). */
  counter?: string;
  client: string | null;
  /** The Wise fee row of the leg (amount = leg.fee). */
  fee?: true;
}

/** Confirmed against `<account>/<dimension>` (default: the own bank account 1020) with `client`. */
export const booked = (dimension: number, client = "own", account = 1020): RowDeclaration =>
  ({ state: "confirmed", counter: `${account}/${dimension}`, client: `client:${client}` });
/** Created and left unconfirmed. */
export const draft = (client: string | null = null): RowDeclaration => ({ state: "project", client: client === null ? null : `client:${client}` });
/** Created, then deleted as the mirror of the other leg's confirmation. */
export const deletedMirror = (client: string | null = null): RowDeclaration => ({ state: "deleted", client: client === null ? null : `client:${client}` });
/** The Wise fee row, confirmed against the fee account. */
export const wiseFee = (account: number, dimension: number): RowDeclaration => ({ state: "confirmed", counter: `${account}/${dimension}`, client: "client:Wise", fee: true });

/** A leg's declared outcome: its rows (in creation order) and its last import decision. */
export function movement(leg: Leg, name: string, rows: RowDeclaration[], lastImport: string[]): MovementSummary {
  return {
    rows: rows.map((row, index) => {
      const amount = row.fee ? leg.fee ?? 0 : Math.abs(leg.amount);
      const sameKind = rows.slice(0, index).filter(other => (other.fee === true) === (row.fee === true)).length;
      const tx = `tx:${name}${row.fee ? ".fee" : ""}${sameKind > 0 ? `#${sameKind + 1}` : ""}`;
      return {
        tx, state: row.state, dimension: leg.bank.dimensionId, type: leg.amount < 0 ? "C" : "D", amount, client: row.client,
        distribution: row.counter ? [`${row.counter} ${amount}`] : [],
      };
    }),
    lastImport: [...lastImport].sort(),
  };
}

const DECISION_KEYS = ["review_code", "skip_code", "code", "refused", "status", "action"];

/** The material per-movement facts of an outcome, for declarations stated in code. */
export function summarizeMovements(rec: ScenarioRecording): Record<string, MovementSummary> {
  const names = buildNames(rec);
  const out: Record<string, MovementSummary> = {};
  rec.legs.forEach((_, index) => { out[names.legNames[index]!] = { rows: [], lastImport: [] }; });
  const rows = new Map<number, RowSummary>();
  for (const mutation of rec.mutations) {
    const body = mutation.body as Record<string, unknown> | Array<Record<string, unknown>> | undefined;
    if (mutation.method === "POST" && mutation.path === "/transactions" && mutation.created_id !== undefined && !Array.isArray(body) && body) {
      const leg = names.txLeg.get(mutation.created_id);
      const row: RowSummary = {
        tx: names.tx.get(mutation.created_id)!, state: "project", dimension: Number(body.accounts_dimensions_id), type: String(body.type),
        amount: Number(body.amount), client: typeof body.clients_id === "number" ? names.client(body.clients_id) : null, distribution: [],
      };
      rows.set(mutation.created_id, row);
      if (leg && out[leg]) out[leg].rows.push(row);
      continue;
    }
    const match = /^\/transactions\/(\d+)(?:\/(register|invalidate))?$/.exec(mutation.path);
    const row = match ? rows.get(Number(match[1])) : undefined;
    if (!row || !match) continue;
    if (mutation.method === "DELETE") row.state = "deleted";
    else if (match[2] === "register" && Array.isArray(body)) {
      row.state = "confirmed";
      row.distribution = body.map(item => `${String(item.related_id)}/${item.related_sub_id === undefined ? "-" : String(item.related_sub_id)} ${String(item.amount)}`);
    } else if (match[2] === "invalidate") { row.state = "project"; row.distribution = []; }
    else if (!Array.isArray(body) && body && typeof body.clients_id === "number") row.client = names.client(body.clients_id);
  }
  // Only the leg's own source decides: the CAMT/LHV import for a bank leg, the Wise import for a Wise leg.
  for (const call of rec.calls) {
    const tool = / (camt|wise):dry_run$/.exec(call.label)?.[1];
    if (!tool) continue;
    const named = new Map<string, Set<string>>();
    collectDecisions(call.response, names, named, false);
    for (const [leg, codes] of named) {
      const own = rec.legs[Number(leg.slice(1)) - 1];
      if (out[leg] && own && (own.bank.kind === "wise") === (tool === "wise")) out[leg].lastImport = [...codes].sort();
    }
  }
  return out;
}

function collectDecisions(value: unknown, names: Names, into: Map<string, Set<string>>, underSkipped: boolean): void {
  if (Array.isArray(value)) { for (const item of value) collectDecisions(item, names, into, underSkipped); return; }
  if (value === null || typeof value !== "object") return;
  const object = value as Record<string, unknown>;
  const legs = legsNamedBy(object, names);
  // A hold and a skip with the same code are different decisions: review_code reads `hold:<code>`, skip_code `skip:<code>`.
  const decisions = DECISION_KEYS.filter(key => typeof object[key] === "string")
    .map(key => key === "review_code" ? `hold:${String(object[key])}` : key === "skip_code" ? `skip:${String(object[key])}` : String(object[key]));
  if (underSkipped) decisions.push("skipped");
  // Every transaction or journal the row names (duplicate_transaction_ids, journal_ids, record_id, …).
  for (const [key, field] of Object.entries(object)) {
    if (!ID_KEY.test(key)) continue;
    for (const id of Array.isArray(field) ? field : [field]) {
      const named = typeof id === "number" ? names.id(id) : undefined;
      if (typeof named === "string" && /^(tx|J):/.test(named)) decisions.push(`${key} ${named}`);
    }
  }
  for (const leg of legs) {
    const set = into.get(leg) ?? into.set(leg, new Set()).get(leg)!;
    for (const decision of decisions) set.add(decision);
  }
  for (const [key, child] of Object.entries(object)) {
    if (child !== null && typeof child === "object") collectDecisions(child, names, into, underSkipped || /skipped/.test(key));
  }
}

/** Differences between declared and actual material facts, per movement. */
export function diffSummaries(declared: Record<string, MovementSummary>, actual: Record<string, MovementSummary>): string[] {
  const problems: string[] = [];
  for (const leg of new Set([...Object.keys(declared), ...Object.keys(actual)])) {
    const want = declared[leg];
    const got = actual[leg];
    if (!want) { problems.push(`${leg}: not declared (${stableJson(got)})`); continue; }
    if (!got) { problems.push(`${leg}: declared but the run has no such movement`); continue; }
    if (stableJson(want.rows) !== stableJson(got.rows)) problems.push(`${leg} rows: declared ${stableJson(want.rows)}, the run has ${stableJson(got.rows)}`);
    if (stableJson(want.lastImport) !== stableJson(got.lastImport)) problems.push(`${leg} last import: declared ${stableJson(want.lastImport)}, the run has ${stableJson(got.lastImport)}`);
  }
  return problems;
}

// ------------------------------------------------------------------- golden

const UPDATE = process.env.SCENARIO_GOLDEN_UPDATE === "1";

/**
 * The whole per-movement outcome of each scenario in one test file, stated as
 * data before the runs (`<name>.movements.json` next to the test). A scenario
 * missing from the file fails. SCENARIO_GOLDEN_UPDATE=1 rewrites the file
 * from the runs (review the diff before committing).
 */
export class MovementGolden {
  private readonly expected: Record<string, MovementOutcome>;
  private readonly seen = new Map<string, MovementOutcome>();

  constructor(private readonly url: URL) {
    this.expected = existsSync(url) ? JSON.parse(readFileSync(url, "utf8")) as Record<string, MovementOutcome> : {};
  }

  /** Differences of `id`'s recorded outcome from the golden, plus every checker mutant that survives the comparison. */
  check(id: string, rec: ScenarioRecording, extraCheck?: (mutant: ScenarioRecording) => string[]): string[] {
    const actual = movementOutcome(rec);
    if (this.seen.has(id)) return [`S6: scenario id ${id} is used twice`];
    this.seen.set(id, actual);
    if (UPDATE) return actual.unmapped.length > 0 ? [`S6: writes no movement claims: ${actual.unmapped.join("; ")}`] : [];
    const expected = this.expected[id];
    if (!expected) return [`S6: no stated per-movement outcome for ${id} in ${this.url.pathname} (SCENARIO_GOLDEN_UPDATE=1 writes it; review the diff)`];
    const problems = diffOutcome(expected, actual).map(problem => `S6 ${id}: ${problem}`);
    if (problems.length > 0) return problems;
    return survivingMutants(rec, expected, extraCheck).map(name => `S7 ${id}: checker mutant survived: ${name}`);
  }

  /** The stated outcome of `id` (undefined when none is stated). */
  expectedOutcome(id: string): MovementOutcome | undefined {
    return this.expected[id];
  }

  /** In update mode, writes the outcomes seen (call from afterAll). */
  flush(): void {
    if (!UPDATE || this.seen.size === 0) return;
    const merged = { ...this.expected, ...Object.fromEntries(this.seen) };
    const sorted = Object.fromEntries(Object.keys(merged).sort().map(key => [key, merged[key]]));
    writeFileSync(this.url, `${JSON.stringify(sorted, null, 1)}\n`);
  }
}

// ----------------------------------------------------------- checker mutants

export interface CheckerMutant {
  name: string;
  /** The S7 class this mutant belongs to. */
  kind: "client-swap" | "other-mirror" | "body-field" | "drop-write" | "extra-write" | "drop-hold" | "hold-to-skip" | "fact-field";
  /** The mutated recording (built on demand). */
  rec(): ScenarioRecording;
  /** Response mutants only: the call whose response changes, and the change made in place (returns its undo). */
  callIndex?: number;
  applyInPlace?(response: unknown): () => void;
}

const clone = <T>(value: T): T => structuredClone(value);

function withMutations(rec: ScenarioRecording, mutations: FakeMutation[]): ScenarioRecording {
  return { ...rec, mutations };
}

/** One-value variants of a scalar (S5 operators). */
function scalarVariants(value: unknown): unknown[] {
  if (typeof value === "number") return [value + 1, value - 1, value * 10, Math.round(value * 100 + 1) / 100];
  if (typeof value === "string") return [`${value} `, ` ${value}`, value.toUpperCase() === value ? value.toLowerCase() : value.toUpperCase(), "replaced"];
  if (typeof value === "boolean") return [!value];
  if (value === null) return ["value"];
  return [];
}

/** Every one-fact change of a write body: each scalar leaf by each operator, each key removed, one unknown key added. */
function bodyVariants(body: unknown): Array<{ name: string; body: unknown }> {
  const out: Array<{ name: string; body: unknown }> = [];
  const visit = (value: unknown, path: Array<string | number>) => {
    if (Array.isArray(value)) { value.forEach((item, index) => visit(item, [...path, index])); return; }
    if (value !== null && typeof value === "object") {
      for (const key of Object.keys(value)) {
        visit((value as Record<string, unknown>)[key], [...path, key]);
        const removed = clone(body);
        delete (lookup(removed, path) as Record<string, unknown>)[key];
        out.push({ name: `remove ${[...path, key].join(".")}`, body: removed });
      }
      const added = clone(body);
      (lookup(added, path) as Record<string, unknown>).unknown_key = 1;
      out.push({ name: `add ${[...path, "unknown_key"].join(".")}`, body: added });
      return;
    }
    for (const variant of scalarVariants(value)) {
      if (variant === value) continue;
      const changed = clone(body);
      const parent = lookup(changed, path.slice(0, -1)) as Record<string | number, unknown>;
      parent[path[path.length - 1]!] = variant;
      out.push({ name: `${path.join(".")} ${JSON.stringify(value)} → ${JSON.stringify(variant)}`, body: changed });
    }
  };
  visit(body, []);
  return out;
}

function lookup(root: unknown, path: ReadonlyArray<string | number>): unknown {
  return path.reduce<unknown>((node, key) => (node as Record<string | number, unknown>)[key], root);
}

const isRegister = (mutation: FakeMutation) => mutation.method === "PATCH" && /\/register$/.test(mutation.path);
const txOfPath = (path: string) => Number(/^\/transactions\/(\d+)/.exec(path)?.[1]);

/**
 * Every one-fact change of a recording (step S7): each body field of each write
 * by the S5 operators; the clients of two registrations swapped; a DELETE or a
 * registration pointed at another row of the run; a write dropped; a write
 * repeated in a later call (an extra write on a re-import); a reported object
 * that names a leg dropped, its review_code turned into a skip_code, or one of
 * its scalar fields changed.
 */
export function checkerMutants(rec: ScenarioRecording): CheckerMutant[] {
  const out: CheckerMutant[] = [];
  const mutations = rec.mutations;
  const createdIds = mutations.flatMap(mutation => mutation.created_id !== undefined ? [mutation.created_id] : []);
  mutations.forEach((mutation, index) => {
    const replace = (next: FakeMutation | undefined) => {
      const copy = mutations.map(item => clone(item));
      if (next) copy[index] = next; else copy.splice(index, 1);
      return withMutations(rec, copy);
    };
    const label = `write ${index} ${mutation.method} ${mutation.path}`;
    for (const variant of mutation.body === undefined ? [] : bodyVariants(mutation.body)) {
      out.push({ kind: "body-field", name: `${label}: ${variant.name}`, rec: () => replace({ ...clone(mutation), body: variant.body }) });
    }
    out.push({ kind: "drop-write", name: `${label}: dropped`, rec: () => replace(undefined) });
    const target = txOfPath(mutation.path);
    if (Number.isFinite(target)) {
      for (const other of createdIds) {
        if (other === target) continue;
        out.push({
          kind: mutation.method === "DELETE" ? "other-mirror" : "body-field",
          name: `${label}: pointed at transaction ${other}`,
          rec: () => replace({ ...clone(mutation), path: mutation.path.replace(/^\/transactions\/\d+/, `/transactions/${other}`) }),
        });
      }
    }
    // An extra copy of this write inside every later call (a re-import or reconcile writing again).
    for (const call of rec.calls) {
      if (call.from <= index) continue;
      out.push({ kind: "extra-write", name: `${label}: repeated in ${call.label}`, rec: () => {
        const copy = mutations.map(item => clone(item));
        copy.splice(call.from, 0, clone(mutation));
        const shifted = rec.calls.map(other => other.from >= call.from ? { ...other, from: other.from + 1, to: other.to + 1 } : other.to > call.from ? { ...other, to: other.to + 1 } : other);
        return { ...withMutations(rec, copy), calls: shifted };
      } });
    }
  });
  // Swap the clients of two registrations (or of two rows' client writes).
  const clientWrites = mutations.map((mutation, index) => ({ index, client: clientOf(mutation) })).filter(entry => entry.client !== undefined);
  for (let left = 0; left < clientWrites.length; left++) {
    for (let right = left + 1; right < clientWrites.length; right++) {
      const a = clientWrites[left]!;
      const b = clientWrites[right]!;
      if (a.client === b.client) continue;
      out.push({ kind: "client-swap", name: `clients of write ${a.index} and ${b.index} swapped`, rec: () => {
        const copy = mutations.map(item => clone(item));
        setClient(copy[a.index]!, b.client!);
        setClient(copy[b.index]!, a.client!);
        return withMutations(rec, copy);
      } });
    }
  }
  // Two registrations' distributions swapped (equal amounts on other accounts or dimensions).
  const registers = mutations.map((mutation, index) => ({ mutation, index })).filter(entry => isRegister(entry.mutation));
  for (let left = 0; left < registers.length; left++) {
    for (let right = left + 1; right < registers.length; right++) {
      const a = registers[left]!;
      const b = registers[right]!;
      if (stableJson(a.mutation.body) === stableJson(b.mutation.body)) continue;
      out.push({ kind: "body-field", name: `distributions of write ${a.index} and ${b.index} swapped`, rec: () => {
        const copy = mutations.map(item => clone(item));
        copy[a.index] = { ...copy[a.index]!, body: clone(b.mutation.body) };
        copy[b.index] = { ...copy[b.index]!, body: clone(a.mutation.body) };
        return withMutations(rec, copy);
      } });
    }
  }
  out.push(...factMutants(rec));
  return out;
}

function clientOf(mutation: FakeMutation): number | undefined {
  const body = mutation.body as { clients_id?: unknown } | undefined;
  return mutation.method !== "DELETE" && body && !Array.isArray(body) && typeof body.clients_id === "number" ? body.clients_id : undefined;
}

function setClient(mutation: FakeMutation, client: number): void {
  (mutation.body as { clients_id: number }).clients_id = client;
}

/** Reported objects that name a leg: dropped, review_code → skip_code, each scalar changed. */
function factMutants(rec: ScenarioRecording): CheckerMutant[] {
  const names = buildNames(rec);
  const out: CheckerMutant[] = [];
  rec.calls.forEach((call, callIndex) => {
    const sites: Array<Array<string | number>> = [];
    const walk = (value: unknown, path: Array<string | number>) => {
      if (Array.isArray(value)) { value.forEach((item, index) => walk(item, [...path, index])); return; }
      if (value === null || typeof value !== "object") return;
      if (legsNamedBy(value as Record<string, unknown>, names).length > 0) sites.push(path);
      for (const [key, child] of Object.entries(value)) if (child !== null && typeof child === "object") walk(child, [...path, key]);
    };
    walk(call.response, []);
    // A hold reported as a tool error: its text changed, or its codes dropped (the hold lost).
    const error = (call.response as { error?: unknown } | null)?.error;
    if (typeof error === "string") {
      const withError = (text: string) => ({ ...rec, calls: rec.calls.map((other, index) => index === callIndex ? { ...other, response: { ...(other.response as object), error: text } } : other) });
      out.push({ kind: "fact-field", name: `${call.label} error text changed`, rec: () => withError(`${error} `) });
      out.push({ kind: "drop-hold", name: `${call.label} error codes dropped`, rec: () => withError(error.replace(/\[[^\]]*\]$/, "[]")) });
    }
    const mutant = (kind: CheckerMutant["kind"], name: string, applyInPlace: (response: unknown) => () => void): CheckerMutant => ({
      kind, name, callIndex, applyInPlace,
      rec: () => {
        const response = clone(call.response);
        applyInPlace(response);
        return { ...rec, calls: rec.calls.map((other, index) => index === callIndex ? { ...other, response } : other) };
      },
    });
    // Every report of one leg dropped from this answer (its hold or skip lost entirely).
    for (const leg of names.legNames) {
      const listed = sites.filter(path => typeof path[path.length - 1] === "number" &&
        legsNamedBy(lookup(call.response, path) as Record<string, unknown>, names).includes(leg));
      if (listed.length < 2) continue;
      out.push(mutant("drop-hold", `${call.label}: every report of ${leg} dropped`, response => {
        const removed: Array<{ list: unknown[]; at: number; item: unknown }> = [];
        // Deepest and last first, so earlier indices stay valid; nested sites inside a removed one are skipped.
        for (const path of [...listed].reverse()) {
          const list = lookup(response, path.slice(0, -1)) as unknown[] | undefined;
          const at = path[path.length - 1] as number;
          if (!Array.isArray(list) || at >= list.length) continue;
          removed.push({ list, at, item: list.splice(at, 1)[0] });
        }
        return () => { for (const { list, at, item } of removed.reverse()) list.splice(at, 0, item); };
      }));
    }
    for (const path of sites) {
      const site = lookup(call.response, path) as Record<string, unknown>;
      const where = `${call.label} ${path.join(".")}`;
      const parentPath = path.slice(0, -1);
      const last = path[path.length - 1];
      if (typeof last === "number") {
        out.push(mutant("drop-hold", `${where}: dropped`, response => {
          const list = lookup(response, parentPath) as unknown[];
          const [removed] = list.splice(last, 1);
          return () => { list.splice(last, 0, removed); };
        }));
      }
      if (typeof site.review_code === "string") {
        out.push(mutant("hold-to-skip", `${where}: review_code ${String(site.review_code)} → skip_code`, response => {
          const target = lookup(response, path) as Record<string, unknown>;
          const saved = { ...target };
          target.skip_code = target.review_code;
          delete target.review_code;
          return () => { for (const key of Object.keys(target)) delete target[key]; Object.assign(target, saved); };
        }));
      }
      for (const [key, value] of Object.entries(site)) {
        const facts = scalarFacts({ [key]: value }, names);
        if (!(key in facts)) continue; // free text: not a fact (left out of the comparison)
        const variants = Array.isArray(value) ? arrayVariants(value) : factVariants(value);
        for (const variant of variants) {
          if (stableJson(scalarFacts({ [key]: variant }, names)) === stableJson(facts)) continue; // a variant the projection cannot tell apart is free text
          out.push(mutant("fact-field", `${where}.${key}: ${JSON.stringify(value)} → ${JSON.stringify(variant)}`, response => {
            const target = lookup(response, path) as Record<string, unknown>;
            const saved = target[key];
            target[key] = variant;
            return () => { target[key] = saved; };
          }));
        }
      }
    }
  });
  return out;
}

/**
 * Variants of a reported scalar. The fact projection compares values
 * literally, so one change per normalisation a comparison could hide is
 * enough: a cent (rounding), a trailing space (trim), the case (case fold).
 */
function factVariants(value: unknown): unknown[] {
  if (typeof value === "number") return [Math.round(value * 100 + 1) / 100];
  if (typeof value === "string") return [`${value} `, value.toUpperCase() === value ? value.toLowerCase() : value.toUpperCase()];
  return scalarVariants(value);
}

function arrayVariants(value: unknown[]): unknown[][] {
  const out: unknown[][] = [];
  if (value.length > 0) out.push(value.slice(1), [...value, value[0]]);
  if (value.length > 1) out.push([value[1], value[0], ...value.slice(2)]);
  value.forEach((item, index) => {
    for (const variant of factVariants(item)) out.push(value.map((other, at) => at === index ? variant : other));
  });
  return out;
}

/**
 * Names of the mutants the comparison does not reject. `expected` is the
 * stated outcome; `extra` an optional further check (declarations).
 */
export function survivingMutants(rec: ScenarioRecording, expected: MovementOutcome, extra?: (mutant: ScenarioRecording) => string[]): string[] {
  const parts = outcomeParts(rec);
  // Response mutants change a private copy of the responses in place and undo it.
  const own: ScenarioRecording = { ...rec, calls: rec.calls.map(call => ({ ...call, response: clone(call.response) })) };
  const survivors: string[] = [];
  for (const mutant of checkerMutants(rec)) {
    if (mutant.callIndex !== undefined && mutant.applyInPlace) {
      const index = mutant.callIndex;
      const undo = mutant.applyInPlace(own.calls[index]!.response);
      try {
        const outcome = assemble(parts, parts.callFacts.map((facts, at) => at === index ? factsOfCall(own.calls[at]!, parts.names) : facts));
        if (sameOutcome(expected, outcome) && (extra?.(own).length ?? 0) === 0) survivors.push(mutant.name);
      } finally { undo(); }
      continue;
    }
    const mutated = mutant.rec();
    const mutatedParts = outcomeParts(mutated, parts);
    if (sameOutcome(expected, assemble(mutatedParts, mutatedParts.callFacts)) && (extra?.(mutated).length ?? 0) === 0) survivors.push(mutant.name);
  }
  return survivors;
}
