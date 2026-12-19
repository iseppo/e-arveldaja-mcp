import { deepStrictEqual, strictEqual } from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { afterEach } from "vitest";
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
// client:own) so an outcome does not depend on the order tests run in. A leg
// reference keeps its source format ({L1:camt}, {L1:wise}, {L1:lhv}), and one
// the call's own rendered source (or, outside an import, any source of the
// run) never rendered is marked ✗source. A write's operation is its method and
// path together. An object nested in a reported row (an acknowledgement, …)
// belongs to that row's leg and is checked against it. A write no leg claims
// is listed under `unmapped`, which is always a failure.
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
  /** The source the call imported, as rendered (statement or CSV text, Wise activity JSON); none for reconcile. */
  input?: string;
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
  /** Client id → name; the company's own client is `own`. Names need not be distinct: the checker keys clients by id (clientKeys). */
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
  /**
   * Evidence outside every reported row that names a movement identity no row
   * of the run carries (an unused acknowledgement for a movement never seen,
   * …). Present only when non-empty.
   */
  unassigned?: string[];
  /**
   * The decision of every proposed action outside a reported row (an object carrying `approval_required`):
   * `<call> <path>|<path>… <actionFacts>`, whether or not a row sits in it (Astra EV5B MAJOR 7). Present only when non-empty.
   */
  actions?: string[];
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

/** The source formats that name a leg, and the reference each renders for it. */
const SOURCE_KINDS = ["camt", "wise", "lhv"] as const;
type SourceKind = typeof SOURCE_KINDS[number];
const legReferences = (leg: Leg): Record<SourceKind, string> => ({ camt: camtRef(leg), wise: wiseId(leg), lhv: `LHVT${leg.id}` });
/** A reference in text (a Wise ID or LHV id must not run on into more digits). */
const referencePattern = (kind: SourceKind, reference: string) => new RegExp(kind === "camt" ? escapeRe(reference) : `${escapeRe(reference)}(?!\\d)`, "g");
/** A named leg reference: `{L1:wise}`. */
const LEG_TOKEN = /\{(L\d+):(camt|wise|lhv)\}/g;
const legOfToken = /\{(L\d+):(?:camt|wise|lhv)\}/;

/**
 * Literal text escaped so it can never read as a name the checker generates:
 * `\` doubled, `{` followed by `\` (a literal `{L1:wise}` reads `{\L1:wise}`,
 * which LEG_TOKEN does not match), `#h<n>` (a digest name) as `#\h<n>`, and
 * `[camt ` (the rendering of a CAMT marker checked by canonicalDescription) as
 * `[\camt `: a literal `[camt … ✓]` never equals a verified marker (Astra EV5 MAJOR 6).
 */
const escapeLiteral = (text: string) => text.replace(/\\/g, "\\\\").replace(/\{/g, "{\\").replace(/#(?=h\d)/g, "#\\").replace(/\[(?=camt )/g, "[\\");

/**
 * Distinct, stable keys for entities whose label may repeat: in ascending id
 * order the first keeps the label, each later one with the same label gets
 * `#2`, `#3`, … (the first free). An entity added later (a higher id) never
 * renames an earlier one, and no two ids share a key.
 */
function distinctKeys(entries: ReadonlyArray<readonly [number, string]>): Map<number, string> {
  const keys = new Map<number, string>();
  const used = new Set<string>();
  for (const [id, label] of [...entries].sort(([left], [right]) => left - right)) {
    let key = label;
    for (let suffix = 2; used.has(key); suffix++) key = `${label}#${suffix}`;
    used.add(key);
    keys.set(id, key);
  }
  return keys;
}

/** Client id → its key (clientKeys of the recording): `own`, a name, or a name with `#<n>` when another client has it too. */
export function clientKeys(clients: ReadonlyMap<number, string>): Map<number, string> {
  // A name is literal text: escaped, and one starting with `#` cannot read as an unknown id (`client:#7004`).
  return distinctKeys([...clients].map(([id, name]) => [id, escapeLiteral(name).replace(/^#/, "\\#")] as const));
}

/** `L<n>:<kind>` of every leg reference `input` renders: the CAMT entry ref, the Wise ID, the LHV MCP transaction id. */
function renderedReferences(input: string, legs: readonly Leg[]): Set<string> {
  const out = new Set<string>();
  legs.forEach((leg, index) => {
    const references = legReferences(leg);
    if (input.includes(references.camt)) out.add(`L${index + 1}:camt`);
    if (referencePattern("wise", references.wise).test(input)) out.add(`L${index + 1}:wise`);
    if (new RegExp(`"accountsTransactionId":${leg.id}(?!\\d)`).test(input)) out.add(`L${index + 1}:lhv`);
  });
  return out;
}

interface Names {
  legNames: string[];
  /**
   * Leg references named with their source format. A digest becomes `#hN` by first appearance (equal digests stay
   * equal), but only where it is known to be one: the whole value of a digest field (DIGEST_KEY, given as `key`), a
   * digest field's value in text (DIGEST_SPAN) or a source marker's signature (SOURCE_MARKER). Other digit runs (a
   * payment reference, a ref_number, `s=1234…` outside a marker) stay literal.
   */
  replaceLegIds(text: string, key?: string): string;
  /** Leg references some call's input rendered (`L1:camt`, …). */
  rendered: Set<string>;
  /** The references one call's input rendered (undefined: the call imported no source). */
  renderedBy(call: ToolCallRecord | undefined): Set<string> | undefined;
  tx: Map<number, string>;
  txLeg: Map<number, string>;
  journal(id: number): string;
  client(id: number): string;
  id(value: number): string | number;
  /** Movement identity (raw digest) → the legs of the rows reporting it anywhere in the run. */
  identityLegs: Map<string, string[]>;
  /** The client and journal keys, so two namings can be compared. */
  entities: string;
  /** Digest → its `#hN` name, in naming order (grows as text is named). */
  digests: Map<string, string>;
}

/** Fields whose value is a digest (16+ hex digits): the movement identity, a Wise identity hash, a statement digest. */
const DIGEST_KEY = /^(?:movement_identity|identity_hash|[a-z_]*_digest)$/;
const DIGEST_VALUE = /^[0-9a-f]{16,}$/;
/**
 * A digest field's value inside text (embedded JSON, an owner-exit example such as `{ "movement_identity": "…" }`).
 * Group 1 is the prefix kept, group 2 the digest.
 */
const DIGEST_SPAN = /(\b(?:movement_identity|identity_hash|[a-z_]*_digest)"?\s*[:=]\s*"?)([0-9a-f]{16,})\b/g;
/**
 * The importer's source marker (`[e-arveldaja-mcp:camt … sig=…]`, description-codec.ts) and, inside it only, its
 * signature field (`sig=`/`s=`). The same text elsewhere (a payment reference `s=1234…`, a ref_number) stays literal
 * (Astra EV4 E2).
 */
const SOURCE_MARKER = /\[e-arveldaja-mcp:camt [^\]\n]*\]/g;
const MARKER_SIGNATURE = /(\s(?:sig|s)=)([0-9a-f]{16,})(?=[\s\]])/g;
const DIGEST_TEXT = new RegExp(`(${SOURCE_MARKER.source})|${DIGEST_SPAN.source}`, "g");

// Only the baseline recording fills these tables. Never store a numbered digest
// or a mutant's response. Each private copy gets its own, short-lived tables.
interface IdentityScan {
  response: unknown;
  digests: Set<string>;
  identities: Array<[string, string[]]>;
}

function namingCache(rec: ScenarioRecording) {
  return {
    references: JSON.stringify(rec.legs.map(legReferences)),
    literals: new Map<string, string>(),
    inputs: new Map<string, Set<string>>(),
    txLeg: undefined as string | undefined,
    scans: new Map<number, IdentityScan>(),
  };
}
type NamingCache = ReturnType<typeof namingCache>;

function buildNames(rec: ScenarioRecording, cache?: NamingCache, changedCall?: number): Names {
  const fill = cache?.txLeg === undefined ? cache : undefined;
  if (cache && !fill && cache.references !== JSON.stringify(rec.legs.map(legReferences))) cache = undefined;
  const legNames = rec.legs.map((_, index) => `L${index + 1}`);
  const patterns = rec.legs.flatMap((leg, index) => {
    const references = legReferences(leg);
    return SOURCE_KINDS.map(kind => [referencePattern(kind, references[kind]), `{${legNames[index]}:${kind}}`] as [RegExp, string]);
  });
  const byCall = fill?.inputs ?? new Map<string, Set<string>>();
  const renderedBy = (call: ToolCallRecord | undefined) => {
    if (call?.input === undefined) return undefined;
    return cache?.inputs.get(call.input) ?? byCall.get(call.input) ??
      byCall.set(call.input, renderedReferences(call.input, rec.legs)).get(call.input)!;
  };
  const rendered = new Set(rec.calls.flatMap(call => [...renderedBy(call) ?? []]));
  const digests = new Map<string, string>();
  let scan: IdentityScan | undefined;
  const digestName = (digest: string) => {
    // Include even earlier calls' digests. A mutant can remove their first visit.
    scan?.digests.add(digest);
    return digests.get(digest) ?? digests.set(digest, `#h${digests.size + 1}`).get(digest)!;
  };
  const literal = (text: string) => {
    const saved = cache?.literals.get(text);
    if (saved !== undefined) return saved;
    const result = patterns.reduce((out, [pattern, name]) => out.replace(pattern, name), escapeLiteral(text));
    fill?.literals.set(text, result);
    return result;
  };
  const replaceLegIds = (text: string, key?: string) => key !== undefined && DIGEST_KEY.test(key) && DIGEST_VALUE.test(text) ? digestName(text)
    : literal(text)
      // One left-to-right pass, so digests are named in order of appearance.
      .replace(DIGEST_TEXT, (_: string, marker: string | undefined, prefix: string | undefined, digest: string | undefined) => marker !== undefined
        ? marker.replace(MARKER_SIGNATURE, (_, key: string, signature: string) => `${key}${digestName(signature)}`)
        : `${prefix!}${digestName(digest!)}`);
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
  // Several registration journals of one row (registered, invalidated, registered again) stay distinct: J:reg(tx:L1), J:reg(tx:L1)#2.
  const registrations = distinctKeys([...rec.registrationJournals].filter(([id]) => !seededJournals.has(id))
    .map(([id, row]) => [id, `J:reg(${tx.get(row) ?? `tx:#${row}`})`] as const));
  const journal = (id: number) => seededJournals.get(id) ?? registrations.get(id) ?? `J:#${id}`;
  // Clients by id, never by name alone: two clients named alike keep distinct keys (Astra EV2 A).
  const clientKey = clientKeys(rec.clients);
  const client = (id: number) => clientKey.has(id) ? `client:${clientKey.get(id)}` : `client:#${id}`;
  const id = (value: number): string | number => tx.get(value) ??
    (seededJournals.has(value) || registrations.has(value) ? journal(value) : clientKey.has(value) ? client(value) : value);
  const names: Names = { legNames, replaceLegIds, rendered, renderedBy, tx, txLeg, journal, client, id, identityLegs: new Map(), entities: stableJson([[...clientKey], [...registrations]]), digests };
  // Movement identities the run's rows report: evidence outside a row that names one belongs to that row's legs.
  const addIdentity = (identity: string, legs: string[]) => {
    const known = names.identityLegs.get(identity) ?? [];
    names.identityLegs.set(identity, [...new Set([...known, ...legs])].sort());
  };
  // legsNamedBy only reads the ordered references, txLeg and response scalars.
  // Rebuild both maps in call order. Check in-place AND replacement edits.
  const rows = cache && JSON.stringify([...txLeg]);
  if (fill) fill.txLeg = rows;
  for (const [index, call] of rec.calls.entries()) {
    const saved = cache && rows === cache.txLeg && index !== changedCall ? cache.scans.get(index) : undefined;
    if (saved && saved.response === call.response) {
      for (const digest of saved.digests) digestName(digest);
      for (const [identity, legs] of saved.identities) addIdentity(identity, legs);
      continue;
    }
    if (fill) scan = { response: call.response, digests: new Set(), identities: [] };
    const visit = (value: unknown): void => {
      if (Array.isArray(value)) { value.forEach(visit); return; }
      if (value === null || typeof value !== "object") return;
      const object = value as Record<string, unknown>;
      const legs = legsNamedBy(object, names);
      if (legs.length > 0 && typeof object.movement_identity === "string") {
        scan?.identities.push([object.movement_identity, legs]);
        addIdentity(object.movement_identity, legs);
      }
      Object.values(object).forEach(visit);
    };
    visit(call.response);
    if (scan) fill!.scans.set(index, scan);
    scan = undefined;
  }
  return names;
}

/** `line` with every leg reference `rendered` does not hold marked: the reference names the leg in a format its source never rendered. */
function sourceChecked(line: string, rendered: ReadonlySet<string>): string {
  const foreign = [...new Set([...line.matchAll(LEG_TOKEN)].map(match => `${match[1]}:${match[2]}`))].filter(token => !rendered.has(token));
  return foreign.length === 0 ? line : `${line} ✗source{${foreign.join(",")}}`;
}

function legOfBody(body: unknown, replaceLegIds: (text: string) => string): string | undefined {
  if (body === null || typeof body !== "object") return undefined;
  for (const key of ["bank_ref_number", "description", "ref_number"]) {
    const value = (body as Record<string, unknown>)[key];
    if (typeof value !== "string") continue;
    const match = legOfToken.exec(replaceLegIds(value));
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

function canonicalBody(body: unknown, names: Names, key?: string): unknown {
  if (Array.isArray(body)) return body.map(item => canonicalBody(item, names, key));
  if (body === null || typeof body !== "object") return typeof body === "string" ? names.replaceLegIds(body, key) : body;
  const out: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(body as Record<string, unknown>)) {
    if (field === "description" && typeof value === "string") out[field] = canonicalDescription(body as Record<string, unknown>, names);
    else if (field === "clients_id" && typeof value === "number") out[field] = names.client(value);
    else out[field] = canonicalBody(value, names, field);
  }
  return out;
}

/** The operation a write on one transaction performs: its path's action with the method it needs; another method is named. */
function transactionOperation(method: string, action: string | undefined): string {
  const op = action ?? (method === "DELETE" ? "delete" : "update");
  const expected = op === "delete" ? "DELETE" : "PATCH";
  return method === expected ? op : `${op} via ${method}`;
}

function writeOf(mutation: FakeMutation, names: Names, call?: ToolCallRecord): { leg?: string; line: string } {
  const rendered = names.renderedBy(call) ?? names.rendered;
  let match: RegExpExecArray | null;
  const body = mutation.body === undefined ? "" : ` ${stableJson(canonicalBody(mutation.body, names))}`;
  if (mutation.method === "POST" && mutation.path === "/transactions") {
    const tx = mutation.created_id !== undefined ? names.tx.get(mutation.created_id) ?? `tx:#${mutation.created_id}` : "tx:(refused)";
    return { leg: mutation.created_id !== undefined ? names.txLeg.get(mutation.created_id) : legOfBody(mutation.body, names.replaceLegIds), line: sourceChecked(`create ${tx}${body}`, rendered) };
  }
  if ((match = /^\/transactions\/(\d+)(?:\/(register|invalidate))?$/.exec(mutation.path))) {
    const id = Number(match[1]);
    return { leg: names.txLeg.get(id), line: sourceChecked(`${transactionOperation(mutation.method, match[2])} ${names.tx.get(id) ?? `tx:#${id}`}${body}`, rendered) };
  }
  return { line: sourceChecked(`${mutation.method} ${mutation.path}${body}`, rendered) };
}

/**
 * Scalar fields of a reported object, ids named, leg ids replaced. Free text
 * is kept too: every leaf of a reported row is a fact, so a change the
 * checker mutants make anywhere in the row must show.
 */
function scalarFacts(object: Record<string, unknown>, names: Names): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const scalar = (key: string, value: unknown): unknown => {
    if (typeof value === "number") return ID_KEY.test(key) ? names.id(value) : value;
    if (typeof value === "string") return names.replaceLegIds(value, key);
    if (typeof value === "boolean" || value === null) return value;
    return undefined;
  };
  for (const [key, value] of Object.entries(object)) {
    if (Array.isArray(value)) {
      if (value.every(item => item === null || typeof item !== "object")) out[key] = value.map(item => scalar(key, item) ?? "<text>");
      // An array of objects: each element is its own (nested) fact; its length is a fact here.
      else out[key] = `[${value.length}]`;
    } else if (value === null || typeof value !== "object") {
      const fact = scalar(key, value);
      if (fact !== undefined) out[key] = fact;
    } else out[key] = "{}";
  }
  return out;
}

/**
 * Keys of an enclosing object left out of its facts: bound to the run (a plan handle, a file path) or a digest
 * of facts compared anyway (approved_command_digest digests the commands, each a row fact).
 */
const VOLATILE_ENCLOSING_KEY = /^(?:plan_handle|file_path|source_file|source_documents|[a-z_]*_digest)$/;

/**
 * The decision of the proposed action a row sits in (Astra EV5 MAJOR 7): a row a tool names only inside an action's
 * arguments (an acknowledgement in `recommended_next_action.args`, `approval_previews[].execute_args`) belongs to
 * that action, so whether it needs approval and what it executes against are facts of the row. The action is the
 * nearest enclosing object carrying `approval_required`; its facts and those of every object between it and the row
 * (the args) are listed outermost first (enclosingFacts). Undefined outside an action.
 */
function actionOf(ancestors: ReadonlyArray<Record<string, unknown>>, names: Names): Array<Record<string, unknown>> | undefined {
  let at = ancestors.length - 1;
  while (at >= 0 && !Object.hasOwn(ancestors[at]!, "approval_required")) at--;
  return at < 0 ? undefined : ancestors.slice(at).map(ancestor => enclosingFacts(ancestor, names));
}

/** An enclosing object's scalar fields and lists of scalars, ids named, volatile keys (VOLATILE_ENCLOSING_KEY) left out. */
function enclosingFacts(object: Record<string, unknown>, names: Names): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(object)) {
    if (VOLATILE_ENCLOSING_KEY.test(key)) continue;
    if (Array.isArray(value) ? value.some(item => item !== null && typeof item === "object") : value !== null && typeof value === "object") continue;
    const fact = scalarFacts({ [key]: value }, names)[key];
    if (fact !== undefined) out[key] = fact;
  }
  return out;
}

/** A proposed action: an object carrying `approval_required`. */
const isAction = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, "approval_required");

/** Plain objects (not lists) under an action's keys: its args, execute_args, … (each a part of its decision). */
const isActionPart = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) && !isAction(value);

/**
 * An action's decision at call level (Astra EV5B MAJOR 7): its enclosingFacts and, under their key, those of each
 * plain object below it (args, execute_args, … recursively; lists and nested actions left out, a nested action is
 * listed on its own). Independent of rows, so an action naming no leg keeps its approval flag and execute target.
 */
function actionFacts(action: Record<string, unknown>, names: Names): Record<string, unknown> {
  const out = enclosingFacts(action, names);
  for (const [key, child] of Object.entries(action)) if (isActionPart(child)) out[key] = actionFacts(child, names);
  return out;
}

/**
 * How a nested object's evidence agrees with the row it sits in (the nearest
 * ancestor naming a leg): for each of its scalar fields that the row also
 * carries, `=` / `≠`; for one whose plural the row lists (journal_id vs the
 * row's journal_ids), `∈` / `∉`. Empty when the row carries none of them.
 */
function agreementWithRow(nested: Record<string, unknown>, row: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(nested)) {
    if (value !== null && typeof value === "object") continue;
    if (Object.hasOwn(row, key) && (row[key] === null || typeof row[key] !== "object")) out[key] = row[key] === value ? "=" : "≠";
    else if (Array.isArray(row[`${key}s`])) out[key] = (row[`${key}s`] as unknown[]).includes(value) ? `∈${key}s` : `∉${key}s`;
  }
  return out;
}

/** Legs an object names through one of its own scalar fields. */
// Changing what this reads (or buildNames) can make the S7 scan cache drift from the uncached path:
// rerun `npm run test:movement-parity` after any such change.
function legsNamedBy(object: Record<string, unknown>, names: Names): string[] {
  const legs = new Set<string>();
  const visit = (key: string, value: unknown) => {
    if (typeof value === "string") for (const match of names.replaceLegIds(value, key).matchAll(LEG_TOKEN)) legs.add(match[1]!);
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

/** The row (nearest object naming a leg) above a nested object, and that row's legs. */
interface RowContext { readonly legs: readonly string[]; readonly row: Record<string, unknown> }

/** Key under which a call's facts list the standalone evidence no leg claims (MovementOutcome.unassigned). */
const UNASSIGNED = "@unassigned";
/** Key under which a call's facts list its proposed actions (MovementOutcome.actions). */
const ACTIONS = "@actions";

/**
 * Standalone evidence: an object outside every row that carries a movement
 * identity (an unused acknowledgement, …). It belongs to the legs whose rows
 * report that identity anywhere in the run, otherwise to `unassigned`.
 */
function standaloneLegs(object: Record<string, unknown>, names: Names): string[] | undefined {
  if (typeof object.movement_identity !== "string") return undefined;
  return names.identityLegs.get(object.movement_identity) ?? [UNASSIGNED];
}

/**
 * Facts of one call per leg; an object reported identically under several
 * paths is one line naming every path. An object that names no leg itself but
 * sits in a row that does (a hold's transfer_leg_acknowledgement, …) belongs to
 * that row's legs, with its agreement with the row (agreementWithRow) under `@row`.
 */
function collectFacts(response: unknown, label: string, names: Names, into: Map<string, string[]>): void {
  const perLeg = new Map<string, Map<string, string[]>>();
  /** Proposed actions by their facts: one listed identically under several paths is one line naming every path. */
  const actions = new Map<string, string[]>();
  /** `ancestors`: the objects above `value`, the answer's root left out, while no row encloses it. */
  const walk = (value: unknown, path: string, context: RowContext | undefined, ancestors: ReadonlyArray<Record<string, unknown>>): void => {
    if (Array.isArray(value)) { for (const item of value) walk(item, `${path}[]`, context, ancestors); return; }
    if (value === null || typeof value !== "object") return;
    const object = value as Record<string, unknown>;
    const own = legsNamedBy(object, names);
    const standalone = own.length === 0 && context === undefined ? standaloneLegs(object, names) : undefined;
    const here = own.length > 0 ? { legs: own, row: object } : standalone ? { legs: standalone, row: object } : context;
    if (here !== undefined) {
      const fields = scalarFacts(object, names);
      if (own.length === 0 && standalone === undefined) {
        const agreement = agreementWithRow(object, here.row);
        if (Object.keys(agreement).length > 0) fields["@row"] = agreement;
      }
      // A row no other row encloses, inside a proposed action: the action's decision (Astra EV5 MAJOR 7).
      const action = context === undefined ? actionOf(ancestors, names) : undefined;
      if (action !== undefined) fields["@action"] = action;
      const facts = sourceChecked(stableJson(fields), names.rendered);
      for (const leg of here.legs) {
        const lines = perLeg.get(leg) ?? perLeg.set(leg, new Map()).get(leg)!;
        (lines.get(facts) ?? lines.set(facts, []).get(facts)!).push(path || ".");
      }
    }
    // A proposed action outside every row: its decision at call level (a row's own subtree is all facts already).
    if (here === undefined && isAction(object)) {
      const facts = sourceChecked(stableJson(actionFacts(object, names)), names.rendered);
      (actions.get(facts) ?? actions.set(facts, []).get(facts)!).push(path || ".");
    }
    const below = here === undefined && path !== "" ? [...ancestors, object] : ancestors;
    for (const [key, child] of Object.entries(object)) {
      if (child !== null && typeof child === "object") walk(child, path ? `${path}.${key}` : key, here, below);
    }
  };
  walk(response, "", undefined, []);
  for (const [leg, lines] of perLeg) {
    for (const [facts, paths] of lines) (into.get(leg) ?? (leg === UNASSIGNED ? into.set(leg, []).get(leg) : undefined))?.push(`${label} ${paths.join("|")} ${facts}`);
  }
  if (actions.size > 0) into.set(ACTIONS, [...actions].map(([facts, paths]) => `${label} ${paths.join("|")} ${facts}`));
}

interface OutcomeParts {
  names: Names;
  base: MovementOutcome;
  /** Per call: leg → its fact lines. */
  callFacts: Array<Map<string, string[]>>;
  calls: readonly ToolCallRecord[];
  /** Everything but the digests that a call's facts depend on. */
  context: string;
  /** Per call: how many digests were named before its facts (the last entry: after all of them). */
  digestsBefore: number[];
}

/**
 * The parts of `rec`'s outcome, always named afresh as for a new recording. A call's facts are taken over from
 * `reuse` only when they cannot differ from a fresh computation: same call (not `changedCall`), same naming context
 * and the very same digests named, in the same order, before it (a digest's `#hN` depends on what was named first).
 */
function outcomeParts(rec: ScenarioRecording, reuse?: OutcomeParts, changedCall?: number, cache?: NamingCache): OutcomeParts {
  const names = buildNames(rec, cache, changedCall);
  const movements: Record<string, MovementRecord> = {};
  rec.legs.forEach((leg, index) => { movements[names.legNames[index]!] = { leg: legDescriptor(leg), facts: [], writes: [] }; });
  const unmapped: string[] = [];
  const owner: string[] = [];
  const errors: string[] = [];
  const callAt = (index: number) => rec.calls.find(call => index >= call.from && index < call.to);
  rec.mutations.forEach((mutation, index) => {
    const at = callAt(index);
    const { leg, line } = writeOf(mutation, names, at);
    const call = at?.label ?? "direct";
    const entry = `${call} ${line}`;
    if (leg !== undefined && movements[leg]) movements[leg].writes.push(entry);
    else if (call.startsWith("owner#")) owner.push(entry);
    else unmapped.push(entry);
  });
  for (const call of rec.calls) {
    const error = (call.response as { error?: unknown } | null)?.error;
    if (typeof error === "string" && Object.keys(call.response as object).length === 1) errors.push(`${call.label} ${names.replaceLegIds(error)}`);
  }
  const context = stableJson([names.entities, [...names.tx], [...names.txLeg], [...names.identityLegs], [...names.rendered]]);
  const reusable = reuse !== undefined && reuse.context === context && rec.calls.length === reuse.calls.length;
  const reuseOrder = reusable ? [...reuse.names.digests.keys()] : [];
  // inStep: the fresh digests are a prefix of reuse's, in order (checked again after each call computed afresh).
  let inStep = reusable && sameDigests(names.digests, reuseOrder);
  const digestsBefore: number[] = [];
  const callFacts = rec.calls.map((call, index) => {
    digestsBefore.push(names.digests.size);
    const before = reuse?.digestsBefore[index];
    const other = reuse?.calls[index];
    if (inStep && index !== changedCall && other !== undefined && before === names.digests.size &&
      call.label === other.label && call.input === other.input && call.response === other.response) {
      for (const digest of reuseOrder.slice(before, reuse!.digestsBefore[index + 1])) names.digests.set(digest, reuse!.names.digests.get(digest)!);
      return reuse!.callFacts[index]!;
    }
    const facts = factsOfCall(call, names);
    inStep = reusable && sameDigests(names.digests, reuseOrder);
    return facts;
  });
  digestsBefore.push(names.digests.size);
  return { names, base: { movements, owner, unmapped, errors }, callFacts, calls: rec.calls, context, digestsBefore };
}

/** `digests` names exactly the first `digests.size` digests of `order`, in that order. */
function sameDigests(digests: ReadonlyMap<string, string>, order: readonly string[]): boolean {
  let index = 0;
  for (const digest of digests.keys()) if (order[index++] !== digest) return false;
  return true;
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
  const unassigned = callFacts.flatMap(facts => facts.get(UNASSIGNED) ?? []);
  const actions = callFacts.flatMap(facts => facts.get(ACTIONS) ?? []);
  // `actions` first: the golden files' existing keys keep their lines.
  return { ...(actions.length > 0 ? { actions } : {}), ...parts.base, movements, ...(unassigned.length > 0 ? { unassigned } : {}) };
}

export function movementOutcome(rec: ScenarioRecording): MovementOutcome {
  const parts = outcomeParts(rec);
  return assemble(parts, parts.callFacts);
}

/** True when two outcomes are identical (the fast form of diffOutcome(...).length === 0). */
export function sameOutcome(expected: MovementOutcome, actual: MovementOutcome): boolean {
  const same = (left: readonly string[], right: readonly string[]) => left.length === right.length && left.every((line, index) => line === right[index]);
  if (actual.unmapped.length > 0 || !same(expected.unmapped, actual.unmapped) || !same(expected.errors, actual.errors) || !same(expected.owner, actual.owner)) return false;
  if (!same(expected.unassigned ?? [], actual.unassigned ?? []) || !same(expected.actions ?? [], actual.actions ?? [])) return false;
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
  list("unassigned evidence", expected.unassigned ?? [], actual.unassigned ?? []);
  list("proposed actions", expected.actions ?? [], actual.actions ?? []);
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
    // The method and the path together are the operation; any other pair is no operation a row declares.
    const operation = transactionOperation(mutation.method, match[2]);
    if (operation.includes(" via ")) row.distribution.push(`✗ ${operation}`);
    else if (operation === "delete") row.state = "deleted";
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
  // Evidence nested in the row (a hold's transfer_leg_acknowledgement, …) must agree with it: its movement
  // identity the row's, its journal one the row names. A disagreeing field is a decision the declarations lack.
  for (const [key, child] of Object.entries(object)) {
    if (legs.length === 0 || child === null || typeof child !== "object" || Array.isArray(child)) continue;
    if (legsNamedBy(child as Record<string, unknown>, names).length > 0) continue;
    for (const [field, verdict] of Object.entries(agreementWithRow(child as Record<string, unknown>, object))) {
      if (verdict === "≠" || verdict.startsWith("∉")) for (const leg of legs) (into.get(leg) ?? into.set(leg, new Set()).get(leg)!).add(`✗ ${key}.${field} ${verdict}`);
    }
  }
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
    return survivingMutants(rec, expected, extraCheck, [basename(this.url.pathname), id]).map(name => `S7 ${id}: checker mutant survived: ${name}`);
  }

  /** The stated outcome of `id` (undefined when none is stated). */
  expectedOutcome(id: string): MovementOutcome | undefined {
    return this.expected[id];
  }

  /**
   * In update mode, writes the outcomes seen (call from afterAll). Merges into the file as it is now: test files that
   * share one golden file (bank-transfer-*, window-gap-sweep-*) each write their own scenarios.
   */
  flush(): void {
    if (!UPDATE || this.seen.size === 0) return;
    const current = existsSync(this.url) ? JSON.parse(readFileSync(this.url, "utf8")) as Record<string, MovementOutcome> : this.expected;
    const merged = { ...current, ...Object.fromEntries(this.seen) };
    const sorted = Object.fromEntries(Object.keys(merged).sort().map(key => [key, merged[key]]));
    writeFileSync(this.url, `${JSON.stringify(sorted, null, 1)}\n`);
  }
}

// ----------------------------------------------------------- checker mutants

export interface CheckerMutant {
  name: string;
  /** The S7 class this mutant belongs to. */
  kind: "client-swap" | "id-substitute" | "other-mirror" | "body-field" | "operation" | "source-swap" | "drop-write" | "extra-write" | "drop-hold" | "hold-to-skip" | "fact-field" | "fact-removed";
  /** The mutated recording (built on demand). */
  rec(): ScenarioRecording;
  /** Response mutants only: the call whose response changes, and the change made in place (returns its undo). */
  callIndex?: number;
  applyInPlace?(response: unknown): () => void;
  /** extra-write only: the copy's index in the mutated recording and the call it is advertised in. */
  inserted?: { index: number; call: string };
}

const clone = <T>(value: T): T => structuredClone(value);

function withMutations(rec: ScenarioRecording, mutations: FakeMutation[]): ScenarioRecording {
  return { ...rec, mutations };
}

/**
 * One-value variants of a scalar (S5 operators). A string holding a digit also gets its last digit changed, length
 * kept (a payment reference one digit off must show, Astra EV3 E2: an all-digit reference read as a digest did not).
 */
function scalarVariants(value: unknown): unknown[] {
  if (typeof value === "number") return [value + 1, value - 1, value * 10, Math.round(value * 100 + 1) / 100];
  if (typeof value === "string") {
    const variants = [`${value} `, ` ${value}`, value.toUpperCase() === value ? value.toLowerCase() : value.toUpperCase(), "replaced"];
    if (/\d/.test(value)) variants.push(value.replace(/\d(?=\D*$)/, digit => String((Number(digit) + 7) % 10)));
    return variants;
  }
  if (typeof value === "boolean") return [!value];
  if (value === null) return ["value"];
  return [];
}

/**
 * `text` with one leg reference written as another source format renders the
 * same leg (WISE:TRANSFER-2 → WISE:LHVT2): the leg number and the text around
 * it stay, so the source format is the only change.
 */
function sourceSwaps(text: string, legs: readonly Leg[]): Array<{ name: string; text: string }> {
  const out: Array<{ name: string; text: string }> = [];
  for (const leg of legs) {
    const references = legReferences(leg);
    for (const kind of SOURCE_KINDS) {
      for (const match of text.matchAll(referencePattern(kind, references[kind]))) {
        for (const other of SOURCE_KINDS) {
          if (other === kind || references[other] === references[kind]) continue;
          out.push({ name: `${references[kind]} → ${references[other]}`, text: `${text.slice(0, match.index)}${references[other]}${text.slice(match.index + match[0].length)}` });
        }
        // The checker's own name for the reference written literally (WISE:{L1:wise}): it must not read as the reference.
        const token = `{L${legs.indexOf(leg) + 1}:${kind}}`;
        out.push({ name: `${references[kind]} → literal ${token}`, text: `${text.slice(0, match.index)}${token}${text.slice(match.index + match[0].length)}` });
      }
    }
  }
  return out;
}

/** Every one-fact change of a write body: each scalar leaf by each operator, each leg reference in another source format, each key removed, one unknown key added. */
function bodyVariants(body: unknown, legs: readonly Leg[]): Array<{ kind: "body-field" | "source-swap"; name: string; body: unknown }> {
  const out: Array<{ kind: "body-field" | "source-swap"; name: string; body: unknown }> = [];
  const visit = (value: unknown, path: Array<string | number>) => {
    if (Array.isArray(value)) { value.forEach((item, index) => visit(item, [...path, index])); return; }
    if (value !== null && typeof value === "object") {
      for (const key of Object.keys(value)) {
        visit((value as Record<string, unknown>)[key], [...path, key]);
        const removed = clone(body);
        delete (lookup(removed, path) as Record<string, unknown>)[key];
        out.push({ kind: "body-field", name: `remove ${[...path, key].join(".")}`, body: removed });
      }
      const added = clone(body);
      (lookup(added, path) as Record<string, unknown>).unknown_key = 1;
      out.push({ kind: "body-field", name: `add ${[...path, "unknown_key"].join(".")}`, body: added });
      return;
    }
    const replaced = (variant: unknown) => {
      const changed = clone(body);
      const parent = lookup(changed, path.slice(0, -1)) as Record<string | number, unknown>;
      parent[path[path.length - 1]!] = variant;
      return changed;
    };
    for (const variant of scalarVariants(value)) {
      if (variant === value) continue;
      out.push({ kind: "body-field", name: `${path.join(".")} ${JSON.stringify(value)} → ${JSON.stringify(variant)}`, body: replaced(variant) });
    }
    if (typeof value === "string") {
      for (const swap of sourceSwaps(value, legs)) out.push({ kind: "source-swap", name: `${path.join(".")} ${swap.name}`, body: replaced(swap.text) });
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
const WRITE_METHODS: ReadonlyArray<FakeMutation["method"]> = ["POST", "PATCH", "DELETE"];
const TRANSACTION_ACTIONS = ["", "/register", "/invalidate"];

/**
 * `rec` with a copy of `write` appended to the end of call `callIndex`'s own
 * window: that call is extended by one, every later call shifted by one, so
 * the copy belongs to the call it is advertised in (an extra write on a re-import).
 */
function withExtraWrite(rec: ScenarioRecording, write: FakeMutation, callIndex: number): { rec: ScenarioRecording; index: number } {
  const at = rec.calls[callIndex]!.to;
  const mutations = rec.mutations.map(item => clone(item));
  mutations.splice(at, 0, clone(write));
  const calls = rec.calls.map((call, index) => {
    if (index === callIndex) return { ...call, to: call.to + 1 };
    // A call after it (or enclosing it) at the insertion point moves on; one before it ends there or earlier.
    const later = index > callIndex;
    const shift = (position: number) => position > at || (later && position === at) ? position + 1 : position;
    return { ...call, from: shift(call.from), to: shift(call.to) };
  });
  return { rec: { ...rec, mutations, calls }, index: at };
}

/**
 * Every one-fact change of a recording (step S7): each body field of each write
 * by the S5 operators, each leg reference in it written in another source
 * format; each write's method or action changed; the clients of two
 * registrations swapped; a DELETE or a registration pointed at another row of
 * the run; a write dropped; a write repeated inside a later call (an extra
 * write on a re-import); and in each answer, every leaf and every key of every
 * reported row and of the evidence nested in it changed or removed
 * (factMutants), a row dropped, or its review_code turned into a skip_code.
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
    for (const variant of mutation.body === undefined ? [] : bodyVariants(mutation.body, rec.legs)) {
      out.push({ kind: variant.kind, name: `${label}: ${variant.name}`, rec: () => replace({ ...clone(mutation), body: variant.body }) });
    }
    out.push({ kind: "drop-write", name: `${label}: dropped`, rec: () => replace(undefined) });
    // The operation is the method and the path together: each changed alone.
    for (const method of WRITE_METHODS) {
      if (method !== mutation.method) out.push({ kind: "operation", name: `${label}: method → ${method}`, rec: () => replace({ ...clone(mutation), method }) });
    }
    const action = /^(\/transactions\/\d+)(\/register|\/invalidate)?$/.exec(mutation.path);
    for (const suffix of action ? TRANSACTION_ACTIONS : []) {
      if (suffix !== (action![2] ?? "")) out.push({ kind: "operation", name: `${label}: path → ${action![1]}${suffix}`, rec: () => replace({ ...clone(mutation), path: `${action![1]}${suffix}` }) });
    }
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
    rec.calls.forEach((call, callIndex) => {
      if (call.from <= index) return;
      out.push({
        kind: "extra-write", name: `${label}: repeated in ${call.label}`,
        inserted: { index: call.to, call: call.label },
        rec: () => withExtraWrite(rec, mutation, callIndex).rec,
      });
    });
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
  // Astra EV2 A: each client write pointed at every other client the ledger knows (written or not, named
  // alike or not), and at a twin: a client added with the same name that nothing wrote.
  for (const { index, client } of clientWrites) {
    const pointed = (other: number, clients = rec.clients) => {
      const copy = mutations.map(item => clone(item));
      setClient(copy[index]!, other);
      return { ...withMutations(rec, copy), clients };
    };
    for (const other of rec.clients.keys()) {
      if (other !== client) out.push({ kind: "id-substitute", name: `write ${index} clients_id ${client!} → client ${other}`, rec: () => pointed(other) });
    }
    out.push({ kind: "id-substitute", name: `write ${index} clients_id ${client!} → a same-name twin`, rec: () => {
      const twin = twinClient(rec, client!);
      return pointed(twin.id, twin.clients);
    } });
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

/** A client added to the recording with `of`'s name and a new id (written nowhere). */
function twinClient(rec: ScenarioRecording, of: number): { id: number; clients: Map<number, string> } {
  const id = Math.max(0, ...rec.clients.keys()) + 1;
  return { id, clients: new Map([...rec.clients, [id, rec.clients.get(of) ?? "twin"]]) };
}

/** A registration journal added to the recording for `of`'s row, with a new id. */
function twinJournal(rec: ScenarioRecording, of: number): { id: number; registrationJournals: Map<number, number> } {
  const id = Math.max(0, ...rec.registrationJournals.keys(), ...rec.seededJournals) + 1;
  return { id, registrationJournals: new Map([...rec.registrationJournals, [id, rec.registrationJournals.get(of)!]]) };
}

/** Every other known id of `value`'s kind (client, journal, transaction), so a fact naming one entity is pointed at each other one. */
function knownOthers(rec: ScenarioRecording, value: number): number[] {
  const journals = [...new Set([...rec.seededJournals, ...rec.registrationJournals.keys()])];
  const rows = [...new Set([...rec.seededRows, ...rec.mutations.flatMap(mutation => mutation.created_id !== undefined ? [mutation.created_id] : [])])];
  const kind = [[...rec.clients.keys()], journals, rows].find(ids => ids.includes(value)) ?? [];
  return kind.filter(other => other !== value);
}

function setClient(mutation: FakeMutation, client: number): void {
  (mutation.body as { clients_id: number }).clients_id = client;
}

/** Restores `target` to `saved` keeping its key order (the fact walk follows it). */
function restore(target: Record<string, unknown>, saved: Record<string, unknown>): void {
  for (const key of Object.keys(target)) delete target[key];
  Object.assign(target, saved);
}

/**
 * Response mutants, generated from the raw answer, not from what the fact
 * projection keeps: in every reported row (an object naming a leg) and every
 * object nested in it, each key removed and each scalar leaf changed (each leg
 * reference also in another source format); a nested element dropped; a row
 * dropped, every report of one leg dropped, or its review_code turned into a
 * skip_code. A tool error's text changed or its codes dropped.
 */
function factMutants(rec: ScenarioRecording): CheckerMutant[] {
  const names = buildNames(rec);
  const out: CheckerMutant[] = [];
  rec.calls.forEach((call, callIndex) => {
    /** Rows: objects naming a leg themselves. */
    const sites: Array<Array<string | number>> = [];
    /** Every object inside a row's subtree, the row included. */
    const nodes: Array<Array<string | number>> = [];
    /**
     * Objects of a proposed action a row sits in (actionOf), and of every action outside a row with its plain parts
     * (actionFacts, independent of rows; a part that is a row is mutated as a row), by path.
     */
    const actionNodes = new Map<string, Array<string | number>>();
    const walk = (value: unknown, path: Array<string | number>, inRow: boolean, ancestors: ReadonlyArray<Array<string | number>>) => {
      if (Array.isArray(value)) { value.forEach((item, index) => walk(item, [...path, index], inRow, ancestors)); return; }
      if (value === null || typeof value !== "object") return;
      const row = legsNamedBy(value as Record<string, unknown>, names).length > 0 || (!inRow && standaloneLegs(value as Record<string, unknown>, names) !== undefined);
      if (row) sites.push(path);
      if (row || inRow) nodes.push(path);
      if (!row && !inRow && isAction(value)) {
        const parts = (node: Record<string, unknown>, at: Array<string | number>): void => {
          actionNodes.set(at.join("\u0000"), at);
          for (const [key, child] of Object.entries(node)) {
            if (isActionPart(child) && legsNamedBy(child, names).length === 0 && standaloneLegs(child, names) === undefined) parts(child, [...at, key]);
          }
        };
        parts(value as Record<string, unknown>, path);
      }
      if (row && !inRow) {
        let at = ancestors.length - 1;
        while (at >= 0 && !Object.hasOwn(lookup(call.response, ancestors[at]!) as object, "approval_required")) at--;
        for (const ancestor of at < 0 ? [] : ancestors.slice(at)) actionNodes.set(ancestor.join("\u0000"), ancestor);
      }
      const below = row || inRow || path.length === 0 ? ancestors : [...ancestors, path];
      for (const [key, child] of Object.entries(value)) if (child !== null && typeof child === "object") walk(child, [...path, key], row || inRow, below);
    };
    walk(call.response, [], false, []);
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
    const dropElement = (kind: CheckerMutant["kind"], name: string, path: Array<string | number>) => {
      const parentPath = path.slice(0, -1);
      const last = path[path.length - 1] as number;
      out.push(mutant(kind, name, response => {
        const list = lookup(response, parentPath) as unknown[];
        const [removed] = list.splice(last, 1);
        return () => { list.splice(last, 0, removed); };
      }));
    };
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
      if (typeof path[path.length - 1] === "number") dropElement("drop-hold", `${where}: dropped`, path);
      if (typeof site.review_code === "string") {
        out.push(mutant("hold-to-skip", `${where}: review_code ${String(site.review_code)} → skip_code`, response => {
          const target = lookup(response, path) as Record<string, unknown>;
          const saved = { ...target };
          target.skip_code = target.review_code;
          delete target.review_code;
          return () => restore(target, saved);
        }));
      }
    }
    // The action's decision (enclosingFacts: scalars and lists of scalars, volatile keys left out): each removed or changed.
    for (const path of actionNodes.values()) {
      const node = lookup(call.response, path) as Record<string, unknown>;
      const where = `${call.label} ${path.join(".")}`;
      for (const [key, value] of Object.entries(node)) {
        if (VOLATILE_ENCLOSING_KEY.test(key)) continue;
        if (Array.isArray(value) ? value.some(item => item !== null && typeof item === "object") : value !== null && typeof value === "object") continue;
        out.push(mutant("fact-removed", `${where}.${key}: removed`, response => {
          const target = lookup(response, path) as Record<string, unknown>;
          const saved = { ...target };
          delete target[key];
          return () => restore(target, saved);
        }));
        for (const variant of Array.isArray(value) ? arrayVariants(value) : factVariants(value)) {
          if (stableJson(variant) === stableJson(value)) continue;
          out.push(mutant("fact-field", `${where}.${key}: ${JSON.stringify(value)} → ${JSON.stringify(variant)}`, response => {
            const target = lookup(response, path) as Record<string, unknown>;
            const saved = target[key];
            target[key] = variant;
            return () => { target[key] = saved; };
          }));
        }
      }
    }
    const isSite = new Set(sites.map(path => path.join("\u0000")));
    for (const path of nodes) {
      const node = lookup(call.response, path) as Record<string, unknown>;
      const where = `${call.label} ${path.join(".")}`;
      // An object nested in a row, in a list: dropped (rows are dropped above).
      if (!isSite.has(path.join("\u0000")) && typeof path[path.length - 1] === "number") dropElement("fact-removed", `${where}: dropped`, path);
      for (const [key, value] of Object.entries(node)) {
        out.push(mutant("fact-removed", `${where}.${key}: removed`, response => {
          const target = lookup(response, path) as Record<string, unknown>;
          const saved = { ...target };
          delete target[key];
          return () => restore(target, saved);
        }));
        // A nested object, or a list of them, is its own node.
        if (value !== null && typeof value === "object" && (!Array.isArray(value) || value.some(item => item !== null && typeof item === "object"))) continue;
        const set = (kind: CheckerMutant["kind"], name: string, variant: unknown) => out.push(mutant(kind, `${where}.${key}: ${name}`, response => {
          const target = lookup(response, path) as Record<string, unknown>;
          const saved = target[key];
          target[key] = variant;
          return () => { target[key] = saved; };
        }));
        // An id also moves to its neighbour (journal 50001 → 50002), which names another record, and (Astra EV2 A)
        // to every other known client, journal or row of its kind; in a list, each element alike.
        const others = (id: unknown) => typeof id === "number" && ID_KEY.test(key) ? knownOthers(rec, id) : [];
        const variants = Array.isArray(value)
          ? [...arrayVariants(value), ...value.flatMap((item, index) => others(item).map(other => value.map((element, at) => at === index ? other : element)))]
          : [...factVariants(value), ...(typeof value === "number" && ID_KEY.test(key) ? [value + 1, ...others(value)] : [])];
        for (const variant of variants) {
          if (stableJson(variant) !== stableJson(value)) set("fact-field", `${JSON.stringify(value)} → ${JSON.stringify(variant)}`, variant);
        }
        // A same-name twin client, or a second registration journal of the same row, that nothing else names.
        const ids = Array.isArray(value) ? value.map((item, index) => [item, index] as const) : [[value, -1] as const];
        for (const [item, index] of ID_KEY.test(key) ? ids : []) {
          if (typeof item !== "number") continue;
          const twin = rec.clients.has(item) ? twinClient(rec, item) : rec.registrationJournals.has(item) ? twinJournal(rec, item) : undefined;
          if (!twin) continue;
          out.push({ kind: "id-substitute", name: `${where}.${key}: ${item} → a twin of it`, rec: () => {
            const response = clone(call.response);
            const target = lookup(response, path) as Record<string, unknown>;
            target[key] = index < 0 ? twin.id : (value as unknown[]).map((other, at) => at === index ? twin.id : other);
            const changed = "clients" in twin ? { clients: twin.clients } : { registrationJournals: twin.registrationJournals };
            return { ...rec, ...changed, calls: rec.calls.map((other, at) => at === callIndex ? { ...other, response } : other) };
          } });
        }
        const strings = Array.isArray(value) ? value.map((item, index) => [item, index] as const) : [[value, -1] as const];
        for (const [item, index] of strings) {
          if (typeof item !== "string") continue;
          for (const swap of sourceSwaps(item, rec.legs)) {
            set("source-swap", swap.name, index < 0 ? swap.text : (value as unknown[]).map((other, at) => at === index ? swap.text : other));
          }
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

type ExtraCheck = (mutant: ScenarioRecording) => string[];

/**
 * Names of the mutants the comparison does not reject. `expected` is the
 * stated outcome; `extra` an optional further check (declarations). Each
 * mutant is named afresh, as a new recording would be: a naming state reused
 * from the original keeps a changed digest's own ordinal and so rejects a
 * change a fresh comparison accepts (Astra EV4 E2).
 */
export function survivingMutants(rec: ScenarioRecording, expected: MovementOutcome, extra?: ExtraCheck, source?: [string, string]): string[] {
  const survivors: string[] = [];
  for (const result of comparisons(rec, expected, extra, true)) if (result.survives) survivors.push(result.name);
  if (parityLog) {
    const snapshot = structuredClone(rec);
    pending.push(() => verifyParity(snapshot, expected, extra, survivors, source));
  }
  return survivors;
}

// Keep only one mutant outcome live per checker, including in the oracle.
function* comparisons(rec: ScenarioRecording, expected: MovementOutcome, extra: ExtraCheck | undefined, optimized: boolean) {
  // Response mutants change a private copy of the responses in place and undo it.
  const own: ScenarioRecording = { ...rec, calls: rec.calls.map(call => ({ ...call, response: clone(call.response) })) };
  const baseline = (recording: ScenarioRecording) => {
    const cache = optimized ? namingCache(recording) : undefined;
    const parts = outcomeParts(recording, undefined, undefined, cache);
    if (parityLog) deepStrictEqual(assemble(parts, parts.callFacts), movementOutcome(recording));
    return { parts, cache };
  };
  const ownBase = baseline(own);
  const base = baseline(rec);
  const compare = (mutant: CheckerMutant, mutated: ScenarioRecording, reuse: typeof base, changedCall?: number) => {
    const parts = outcomeParts(mutated, reuse.parts, changedCall, reuse.cache);
    const outcome = assemble(parts, parts.callFacts);
    const survives = sameOutcome(expected, outcome) && (extra?.(mutated).length ?? 0) === 0;
    return { name: mutant.name, kind: mutant.kind, outcome, survives };
  };
  for (const mutant of checkerMutants(rec)) {
    if (mutant.callIndex !== undefined && mutant.applyInPlace) {
      const index = mutant.callIndex;
      const undo = mutant.applyInPlace(own.calls[index]!.response);
      try {
        yield compare(mutant, own, ownBase, index);
      } finally { undo(); }
      continue;
    }
    yield compare(mutant, mutant.rec(), base);
  }
}

// The opt-in oracle has a separate hook budget. Normal tests, including their
// timeouts and checks on the live recording above, run unchanged.
const parityLog = process.env.MOVEMENT_PARITY_LOG;
const pending: Array<() => void> = [];
if (parityLog) afterEach(() => {
  for (const check of pending.splice(0)) check();
}, 600_000);

function verifyParity(rec: ScenarioRecording, expected: MovementOutcome, extra: ExtraCheck | undefined,
  survivors: string[], source?: [string, string]) {
  const old = comparisons(rec, expected, extra, false);
  const candidate = comparisons(rec, expected, extra, true);
  const counts: Record<string, number> = {};
  const reference: string[] = [];
  const mutants = checkerMutants(rec);
  for (const mutant of mutants) {
    const before = old.next();
    const after = candidate.next();
    strictEqual(before.done, false);
    deepStrictEqual(after, before, mutant.name);
    strictEqual(before.value.kind, mutant.kind);
    strictEqual(before.value.name, mutant.name);
    // Independent of both the in-place edits and the pre-existing call-fact reuse.
    deepStrictEqual(before.value.outcome, movementOutcome(mutant.rec()), mutant.name);
    if (before.value.survives) reference.push(mutant.name);
    counts[mutant.kind] = (counts[mutant.kind] ?? 0) + 1;
  }
  strictEqual(old.next().done, true);
  strictEqual(candidate.next().done, true);
  deepStrictEqual(survivors, reference);
  appendFileSync(parityLog!, JSON.stringify({ source, counts, mutants: mutants.length, survivors: reference.length }) + "\n");
}
