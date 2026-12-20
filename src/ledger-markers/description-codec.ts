/**
 * Codec for the in-band markers a bank transaction `description` carries
 * (refactor PLAN §1.5, step B1). The description is the only field that
 * travels with a RIK row, so provenance and identity live inside it:
 *
 *   WISE:[FEE:]<id> [wise_reviewed] fx=<CCY>:<amount> <narrative> [source_direction=IN|OUT]
 *   <narrative>\n[e-arveldaja-mcp:camt <field>=<value> … sig=<hex>]
 *
 * Threat model: text from files, CSV, OCR and tool arguments must not be able
 * to form or alter a marker. Hand edits in the e-arveldaja UI and concurrent
 * server processes are out of scope (as CLAUDE.md states for CAMT).
 *
 * `parseDescription` splits a description into its parts without losing a
 * byte: `renderDescription(parseDescription(d)) === d` for every string. Each
 * part keeps its spelling (case, field names, field order) and the whitespace
 * that joins it to its neighbours, so a stored marker is never rewritten.
 * CAMT field semantics stay in `camt/marker-identity.ts` (delegated unchanged).
 *
 * The "reader views" below reproduce, byte for byte, what each existing
 * reader regex decides today, including where readers are more lenient than
 * the writers (case, encoded line breaks, glued tokens). They are the
 * migration target of step B2; differential tests pin each one against the
 * regex it replaces. Step B2 moved the reader sites onto these views
 * (.omc/research/root-cause-2026-12-15/b2-report.md).
 */
import {
  extractCamtDescriptionMetadata,
  normalizeCamtDescriptionLineBreaks,
  type CamtDescriptionMetadata,
} from "../camt/marker-identity.js";

// --- Grammar ------------------------------------------------------------------

/** The CAMT marker line at the end of the description (line-anchored). */
const CAMT_TRAILER = /(^|\n)(\[e-arveldaja-mcp:camt)(\s+[^\]\r\n]+)\](\s*)$/i;
/**
 * The same line, lower-case prefix only. A case-exact reader must search with
 * it: `\s+` can cross a line break and the body can hold `[`, so the `/i` match
 * can start on an earlier upper-case line and swallow the real marker (Astra B1).
 */
const CAMT_TRAILER_EXACT = /(^|\n)\[e-arveldaja-mcp:camt\s+[^\]\r\n]+\]\s*$/;
/** The Wise signed-direction marker at the end of the description. */
const DIRECTION_TRAILER = /(\s*)\[(source_direction)=(IN|OUT)\](\s*)$/i;
/** The leading Wise identity tag. */
const WISE_TAG = /^(WISE:)(FEE:)?(\S+)/i;
/** The owner-reviewed marker, right after the Wise tag (whitespace or the end must follow it in the whole text). */
const REVIEWED = /^\[wise_reviewed\]/i;
/** The reviewed foreign amount token, right after the reviewed marker. */
const REVIEWED_FX = /^fx=\S+/;
const REVIEWED_FX_VALUE = /^fx=([A-Z]{3}):((?:0|[1-9]\d*)\.\d{2})$/;
/** CAMT field names `extractCamtDescriptionMetadata` reads (CAMT_MARKER_FIELD). */
const CAMT_FIELD_KEYS = new Set([
  "bank_ref_number", "bank_ref_hash", "bank_account_no", "entry_sig", "source_direction",
  "instr", "src", "br", "brh", "iban", "sig", "dir", "b", "h", "i", "s", "d", "x", "t", "l", "r",
]);

// --- Parts ----------------------------------------------------------------------

export interface WiseTagPart {
  /** `WISE:` as written. */
  readonly prefix: string;
  /** `FEE:` as written, or "". */
  readonly fee: string;
  /** Everything up to the next whitespace (a split leg keeps its `:CCY[-n]`). */
  readonly id: string;
  /** Whitespace after the tag. */
  readonly separator: string;
  /** Derived: `prefix + fee + id`. Not read by render. */
  readonly tag: string;
  /** Derived from `fee`. Not read by render. */
  readonly leg: "main" | "fee";
}

export interface ReviewedPart {
  /** `[wise_reviewed]` as written. */
  readonly raw: string;
  readonly separator: string;
}

export interface ReviewedFxPart {
  /** The `fx=…` token as written. */
  readonly raw: string;
  readonly separator: string;
  /** Set only for the writer's form `fx=<CCY>:<amount with 2 decimals>`. */
  readonly currency?: string;
  readonly amount?: string;
}

export interface DirectionMarkerPart {
  /** Whitespace between the narrative and the marker. */
  readonly lead: string;
  /** `source_direction` as written. */
  readonly key: string;
  /** `IN` / `OUT` as written. */
  readonly value: string;
  /** Whitespace after the marker. */
  readonly trail: string;
  /** Derived: `value` upper-cased. Not read by render. */
  readonly direction: "IN" | "OUT";
}

export interface CamtMarkerToken {
  /** Whitespace before the token. */
  readonly separator: string;
  readonly text: string;
  /** Set when the token is a field CAMT_MARKER_FIELD reads (`key=value`). */
  readonly key?: string;
  readonly value?: string;
}

export interface CamtMarkerPart {
  /** "\n" before the marker, or "" when the marker starts the description. */
  readonly lead: string;
  /** `[e-arveldaja-mcp:camt` as written. */
  readonly prefix: string;
  /** The marker body in order, each token with its leading whitespace. */
  readonly tokens: readonly CamtMarkerToken[];
  /** Whitespace before the closing `]`. */
  readonly tail: string;
  /** Whitespace after the closing `]`. */
  readonly trail: string;
  /** Derived, delegated to `extractCamtDescriptionMetadata` over the whole description. Not read by render. */
  readonly metadata: CamtDescriptionMetadata;
}

/**
 * A description in parts, in order:
 * `wise reviewed reviewedFx narrative (direction | camt)`. A part is present
 * only in its own position; marker-shaped text anywhere else is narrative.
 */
export interface ParsedDescription {
  readonly wise?: WiseTagPart;
  readonly reviewed?: ReviewedPart;
  readonly reviewedFx?: ReviewedFxPart;
  readonly narrative: string;
  readonly direction?: DirectionMarkerPart;
  readonly camt?: CamtMarkerPart;
}

function tokenizeCamtContent(content: string): { tokens: CamtMarkerToken[]; tail: string } {
  const tokens: CamtMarkerToken[] = [];
  let separator = "";
  for (const run of content.match(/\s+|\S+/g) ?? []) {
    if (/^\s/.test(run)) {
      separator += run;
      continue;
    }
    const equals = run.indexOf("=");
    const key = equals > 0 ? run.slice(0, equals) : undefined;
    tokens.push(key !== undefined && CAMT_FIELD_KEYS.has(key)
      ? { separator, text: run, key, value: run.slice(equals + 1) }
      : { separator, text: run });
    separator = "";
  }
  return { tokens, tail: separator };
}

function splitTrailer(text: string): {
  head: string;
  direction?: DirectionMarkerPart;
  camt?: CamtMarkerPart;
} {
  const camt = CAMT_TRAILER.exec(text);
  if (camt) {
    const { tokens, tail } = tokenizeCamtContent(camt[3]!);
    return {
      head: text.slice(0, camt.index),
      camt: {
        lead: camt[1]!, prefix: camt[2]!, tokens, tail, trail: camt[4]!,
        metadata: extractCamtDescriptionMetadata(text),
      },
    };
  }
  const direction = DIRECTION_TRAILER.exec(text);
  if (direction) {
    return {
      head: text.slice(0, direction.index),
      direction: {
        lead: direction[1]!, key: direction[2]!, value: direction[3]!, trail: direction[4]!,
        direction: direction[3]!.toUpperCase() as "IN" | "OUT",
      },
    };
  }
  return { head: text };
}

function leadingWhitespace(text: string): string {
  return /^\s*/.exec(text)![0];
}

export function parseDescription(text: string): ParsedDescription {
  const { head, direction, camt } = splitTrailer(text);
  let rest = head;
  let wise: WiseTagPart | undefined;
  let reviewed: ReviewedPart | undefined;
  let reviewedFx: ReviewedFxPart | undefined;
  const tag = WISE_TAG.exec(rest);
  if (tag) {
    rest = rest.slice(tag[0].length);
    const separator = leadingWhitespace(rest);
    rest = rest.slice(separator.length);
    const fee = tag[2] ?? "";
    wise = { prefix: tag[1]!, fee, id: tag[3]!, separator, tag: tag[0], leg: fee ? "fee" : "main" };
    const marker = REVIEWED.exec(rest);
    const after = marker ? text[head.length - rest.length + marker[0].length] : undefined;
    if (marker && (after === undefined || /\s/.test(after))) {
      rest = rest.slice(marker[0].length);
      const markerSeparator = leadingWhitespace(rest);
      rest = rest.slice(markerSeparator.length);
      reviewed = { raw: marker[0], separator: markerSeparator };
      const fx = REVIEWED_FX.exec(rest);
      if (fx) {
        rest = rest.slice(fx[0].length);
        const fxSeparator = leadingWhitespace(rest);
        rest = rest.slice(fxSeparator.length);
        const value = REVIEWED_FX_VALUE.exec(fx[0]);
        reviewedFx = value
          ? { raw: fx[0], separator: fxSeparator, currency: value[1]!, amount: value[2]! }
          : { raw: fx[0], separator: fxSeparator };
      }
    }
  }
  return {
    ...(wise ? { wise } : {}),
    ...(reviewed ? { reviewed } : {}),
    ...(reviewedFx ? { reviewedFx } : {}),
    narrative: rest,
    ...(direction ? { direction } : {}),
    ...(camt ? { camt } : {}),
  };
}

/** The marker line `[e-arveldaja-mcp:camt …]` as written (no lead or trail). */
export function renderCamtMarker(camt: Pick<CamtMarkerPart, "prefix" | "tokens" | "tail">): string {
  return camt.prefix + camt.tokens.map(token => token.separator + token.text).join("") + camt.tail + "]";
}

export function renderDescription(parts: ParsedDescription): string {
  let out = "";
  if (parts.wise) out += parts.wise.prefix + parts.wise.fee + parts.wise.id + parts.wise.separator;
  if (parts.reviewed) out += parts.reviewed.raw + parts.reviewed.separator;
  if (parts.reviewedFx) out += parts.reviewedFx.raw + parts.reviewedFx.separator;
  out += parts.narrative;
  if (parts.direction) {
    out += `${parts.direction.lead}[${parts.direction.key}=${parts.direction.value}]${parts.direction.trail}`;
  }
  if (parts.camt) out += parts.camt.lead + renderCamtMarker(parts.camt) + parts.camt.trail;
  return out;
}


// --- Reader views (B2 migration targets) -------------------------------------
//
// Each view returns exactly what the named reader decides today; the
// differential tests pin every one. Two kinds:
//
// - Parse views are computed from `parseDescription`'s parts. Moving a reader
//   onto one in B2 is proven by the differential test.
// - SHIM views keep the reader's own grammar, because its leniency has no
//   counterpart in the parts (leading whitespace, a tag glued to the next
//   token, a marker line in mid-text, a split on spaces only). Moving a reader
//   onto a shim changes where the regex lives and nothing else; the parse-part
//   checks record how each shim's reading differs from the parts.
//
// Where readers differ from each other (case, `&#10;`, end anchoring) the
// difference is an option, never silently unified.

export interface CamtLineDialect {
  /** The reader matches `[E-ARVELDAJA-MCP:CAMT` too (an `/i` regex). */
  readonly caseInsensitive: boolean;
  /** The reader first turns `&#10;` / `&#xA;` into a line break. */
  readonly decodeLineBreaks: boolean;
}

/**
 * Parse view. The trailing CAMT marker line as
 * `(?:^|\n)\[e-arveldaja-mcp:camt\s+([^\]\r\n]+)\]\s*$` reads it under
 * `dialect`: `marker` is the bracketed line, `body` the regex's capture group.
 */
export function camtMarkerLine(
  text: string | null | undefined,
  dialect: CamtLineDialect,
): { readonly part: CamtMarkerPart; readonly marker: string; readonly body: string } | undefined {
  const source = dialect.decodeLineBreaks ? normalizeCamtDescriptionLineBreaks(text ?? "") : text ?? "";
  // Case sensitivity is chosen before the search; the parse then starts at the
  // case-exact match, where the `/i` grammar finds the same captures.
  const exact = dialect.caseInsensitive ? undefined : CAMT_TRAILER_EXACT.exec(source);
  if (!dialect.caseInsensitive && !exact) return undefined;
  const camt = parseDescription(exact ? source.slice(exact.index) : source).camt;
  if (!camt) return undefined;
  const content = camt.tokens.map(token => token.separator + token.text).join("") + camt.tail;
  // `\s+` is greedy but leaves the body at least one character.
  const leading = Math.min(/^\s+/.exec(content)![0].length, content.length - 1);
  return { part: camt, marker: renderCamtMarker(camt), body: content.slice(leading) };
}

/** Parse view. The text without its trailing CAMT marker line and the line break before it (`/i`, no decoding). */
export function withoutCamtMarkerLine(text: string): string {
  const parts = parseDescription(text);
  return parts.camt ? renderDescription({ ...parts, camt: undefined }) : text;
}

/**
 * Parse view. `stripCamtDescriptionMetadata` (camt/marker-identity.ts:79-85):
 * decode `&#10;`, drop a case-exact trailing marker line, trim; "" → undefined.
 */
export function withoutCamtMarkerLineStrict(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const source = normalizeCamtDescriptionLineBreaks(text);
  // Case-exact search first (Astra B1); the parse of the rest would cut at the same place.
  const exact = CAMT_TRAILER_EXACT.exec(source);
  const kept = exact ? source.slice(0, exact.index) : source;
  return kept.trim() || undefined;
}

/** SHIM: a line that starts with `[e-arveldaja-mcp:camt` + whitespace anywhere, `&#10;` decoded (snapshot presence check). */
export function hasCamtMarkerLine(text: string | null | undefined): boolean {
  return /(?:^|\n)\[e-arveldaja-mcp:camt\s/i.test(normalizeCamtDescriptionLineBreaks(text ?? ""));
}

/** SHIM: any `[e-arveldaja-mcp:camt` (no line anchor, any case). */
export function mentionsCamtMarker(text: string | null | undefined): boolean {
  return /\[e-arveldaja-mcp:camt/i.test(text ?? "");
}

/** The direction of a CAMT marker line that carries a `sig`/`s` checksum token. */
function signedCamtDirectionToken(tokens: readonly CamtMarkerToken[]): string | undefined {
  if (!tokens.some(token => /^(?:sig|s)=[a-f0-9]{16,64}$/i.test(token.text))) return undefined;
  for (const token of tokens) {
    const direction = /^(?:source_direction|dir|d)=(CRDT|DBIT)$/i.exec(token.text)?.[1];
    if (direction !== undefined) return direction;
  }
  return undefined;
}

/**
 * The trailing `[source_direction=…]` the direction readers see: the
 * direction part, or one that ends the CAMT marker body (finding F12: such a
 * line is a CAMT marker to the CAMT readers and a direction to these).
 * `start` is where the whitespace before the marker begins.
 */
function trailingDirection(text: string, parts: ParsedDescription):
  { start: number; markerStart: number; key: string; value: string; trail: string } | undefined {
  if (parts.direction) {
    const { lead, key, value, trail } = parts.direction;
    const markerStart = text.length - trail.length - (key.length + value.length + 3);
    return { start: markerStart - lead.length, markerStart, key, value, trail };
  }
  const camt = parts.camt;
  const last = camt?.tokens.at(-1);
  if (!camt || !last || camt.tail !== "") return undefined;
  const nested = /\[(source_direction)=(IN|OUT)$/i.exec(last.text);
  if (!nested) return undefined;
  const markerStart = text.length - camt.trail.length - 1 - nested[0].length;
  const lead = nested.index === 0 ? last.separator : "";
  return { start: markerStart - lead.length, markerStart, key: nested[1]!, value: nested[2]!, trail: camt.trail };
}

/**
 * Parse view. The trailing `[source_direction=IN|OUT]` value as written.
 * Options mirror the readers: `caseSensitive` (no `/i`),
 * `allowTrailingWhitespace: false` (`\]$`).
 */
export function wiseDirectionMarker(
  text: string | null | undefined,
  options: { readonly caseSensitive?: boolean; readonly allowTrailingWhitespace?: boolean } = {},
): string | undefined {
  const value = text ?? "";
  const direction = trailingDirection(value, parseDescription(value));
  if (!direction) return undefined;
  if (options.caseSensitive && (direction.key !== "source_direction" || (direction.value !== "IN" && direction.value !== "OUT"))) return undefined;
  if (options.allowTrailingWhitespace === false && direction.trail !== "") return undefined;
  return direction.value;
}

/** Parse view. The text without a trailing `\s*[source_direction=…]\s*` (`/i`); `only` limits it to one value. */
export function withoutDirectionMarker(text: string, only?: "IN" | "OUT"): string {
  const direction = trailingDirection(text, parseDescription(text));
  if (!direction || (only !== undefined && direction.value.toUpperCase() !== only)) return text;
  return text.slice(0, direction.start);
}

/**
 * Parse view. The trailing direction marker of a row with a Wise tag part
 * (`^WISE:(?:FEE:)?\S+[\s\S]*\[source_direction=(IN|OUT)\]\s*$`, `/i`), value as written.
 */
export function wiseSignedDirection(text: string | null | undefined): string | undefined {
  const value = text ?? "";
  const parts = parseDescription(value);
  return parts.wise ? trailingDirection(value, parts)?.value : undefined;
}

/**
 * Parse view. `signedBankTransactionDirection`'s marker reading: the Wise
 * direction, else the direction of a signed CAMT line (case-insensitive, no
 * `&#10;` decoding), upper-cased: `IN`, `OUT`, `CRDT`, `DBIT`, or undefined.
 */
export function signedDirectionMarker(text: string | null | undefined): "IN" | "OUT" | "CRDT" | "DBIT" | undefined {
  const camt = parseDescription(text ?? "").camt;
  const value = wiseSignedDirection(text) ?? (camt ? signedCamtDirectionToken(camt.tokens) : undefined);
  return value?.toUpperCase() as "IN" | "OUT" | "CRDT" | "DBIT" | undefined;
}

/** SHIM: `^WISE:(?:FEE:)?\S+` (`/i`) over the whole text, greedy (it can run into a glued marker, F11). */
export function leadingWiseTag(text: string | null | undefined): string | undefined {
  return /^WISE:(?:FEE:)?\S+/i.exec(text ?? "")?.[0];
}

/** SHIM: the text without `^WISE:(?:FEE:)?\S+\s*` (`/i`). */
export function withoutLeadingWiseTag(text: string | null | undefined): string {
  return (text ?? "").replace(/^WISE:(?:FEE:)?\S+\s*/i, "");
}

/** SHIM: starts with `WISE:`; `caseSensitive` mirrors `startsWith` versus `/^WISE:/i`. */
export function startsWithWiseTag(text: string | null | undefined, caseSensitive: boolean): boolean {
  return caseSensitive ? (text ?? "").startsWith("WISE:") : /^WISE:/i.test(text ?? "");
}

/** SHIM: `^WISE:(?!FEE:)\S` (`/i`), a main-leg tag start (inter-account-matcher.ts:122). */
export function startsWithMainWiseTag(text: string | null | undefined): boolean {
  return /^WISE:(?!FEE:)\S/i.test(text ?? "");
}

/** Parse view. A main-leg card payment tag, `WISE:CARD_TRANSACTION-…` (case-sensitive, preflight.ts:772). */
export function startsWithWiseCardTransaction(text: string | null | undefined): boolean {
  const wise = parseDescription(text ?? "").wise;
  return wise !== undefined && wise.prefix === "WISE:" && wise.fee === "" && wise.id.startsWith("CARD_TRANSACTION-");
}

/** SHIM: `startsWith("WISE:" + key + " [wise_reviewed]")` (executor.ts:357; any text may follow, F15). */
export function startsWithReviewedTag(text: string | null | undefined, key: string): boolean {
  return (text ?? "").startsWith("WISE:" + key + " [wise_reviewed]");
}

/** SHIM: `WISE:` anywhere, any case. */
export function mentionsWiseTag(text: string | null | undefined): boolean {
  return /WISE:/i.test(text ?? "");
}

/** SHIM: the first space-separated token (`split(" ", 1)[0]`, executor.ts:501, :505, :886; a tab does not split, F14). */
export function firstSpaceToken(text: string | null | undefined): string | undefined {
  return text?.split(" ", 1)[0];
}

/**
 * SHIM: the lenient Wise tag reading (`^\s*WISE:\s*(FEE:\s*)?(\S+)`, `/i`):
 * leading whitespace and spaces after the colons allowed. `match` is the whole match.
 */
export function lenientWiseTag(text: string | null | undefined): { match: string; fee: boolean; id: string } | undefined {
  const token = /^\s*WISE:\s*(FEE:\s*)?(\S+)/i.exec(text ?? "");
  return token ? { match: token[0], fee: token[1] !== undefined, id: token[2]! } : undefined;
}

/** SHIM: `wiseTag` (projection.ts:417-436): the lenient tag when it is written exactly as `WISE:[FEE:]<id>`. */
export function exactWiseTag(text: string | null | undefined): string | undefined {
  const token = lenientWiseTag(text);
  if (!token) return undefined;
  const tag = "WISE:" + (token.fee ? "FEE:" : "") + token.id;
  return token.match === tag ? tag : undefined;
}

/** SHIM: the ID of a lenient Wise tag followed by `[wise_reviewed]` (`/i`, executor.ts:323). */
export function reviewedWiseTagId(text: string | null | undefined): string | undefined {
  return /^\s*WISE:\s*(\S+)\s+\[wise_reviewed\](?:\s|$)/i.exec(text ?? "")?.[1];
}

/**
 * Whether `tag` is `prefix` itself or `prefix` with a generated split-leg
 * suffix (`:CUR` / `:CUR-n`); a suffixed tag also gives its currency. Same
 * rule as `matchWiseLegTag` (wise/projection.ts).
 */
export function wiseLegTagMatch(tag: string, prefix: string): { suffixCurrency: string | undefined } | undefined {
  if (tag === prefix) return { suffixCurrency: undefined };
  const match = tag.startsWith(`${prefix}:`) ? tag.slice(prefix.length + 1).match(/^([A-Z]{3})(?:-\d+)?$/) : null;
  return match ? { suffixCurrency: match[1] } : undefined;
}

/**
 * SHIM: `wiseTagIdentity` (bank-posting-duplicate-guard.ts:273-281): the leg
 * and ID of the first whitespace token after trimming (F6: leading whitespace
 * allowed; F11: a glued marker becomes part of the ID).
 */
export function wiseTagIdentity(text: string | null | undefined): { leg: "main" | "fee"; id: string } | undefined {
  const value = text?.trim().split(/\s+/)[0] ?? "";
  const leg = value.startsWith("WISE:FEE:") ? "fee" : value.startsWith("WISE:") ? "main" : undefined;
  if (leg === undefined) return undefined;
  const prefix = leg === "fee" ? "WISE:FEE:" : "WISE:";
  const id = value.slice(prefix.length).split(":")[0] ?? "";
  if (id === "" || wiseLegTagMatch(value, `${prefix}${id}`) === undefined) return undefined;
  return { leg, id };
}

/**
 * Parse view. The importer's tag of a confirmed Wise payment (case-sensitive):
 * a TRANSFER / CARD_TRANSACTION / BANK_DETAILS_PAYMENT_RETURN id, an optional
 * `:EUR[-n]` leg suffix, then a space or the end.
 */
export function registrationWiseTag(text: string | null | undefined): { fee: boolean; id: string } | undefined {
  const value = text ?? "";
  const wise = parseDescription(value).wise;
  if (!wise || wise.prefix !== "WISE:" || (wise.fee !== "" && wise.fee !== "FEE:")) return undefined;
  const id = /^((?:TRANSFER|CARD_TRANSACTION|BANK_DETAILS_PAYMENT_RETURN)-[1-9]\d*)(?::EUR(?:-\d+)?)?$/.exec(wise.id);
  const next = value[wise.tag.length];
  return id && (next === undefined || next === " ") ? { fee: wise.fee !== "", id: id[1]! } : undefined;
}

/**
 * Parse view. The Wise ID of an importer-tagged main-leg row written without a split-leg suffix
 * (`WISE:TRANSFER-1` then a space or the end); a fee leg or a `:EUR-n` leg gives undefined.
 */
export function unsuffixedMainWiseId(text: string | null | undefined): string | undefined {
  const tag = registrationWiseTag(text);
  if (!tag || tag.fee) return undefined;
  const value = text ?? "";
  return value === `WISE:${tag.id}` || value.startsWith(`WISE:${tag.id} `) ? tag.id : undefined;
}

/** The journal document_number that labels a Wise movement as booked: `WISE:<Wise ID>`. */
export function wiseJournalLabel(wiseId: string): string {
  return `WISE:${wiseId}`;
}

/** Whether a journal document_number is a Wise label (`WISE:…`, case-sensitive). */
export function isWiseJournalLabel(label: string | null | undefined): boolean {
  return startsWithWiseTag(label, true);
}

/**
 * Parse view. The importer's exact signed form: strict tag, a space, optional
 * single-line text ending in a space, `[source_direction=IN|OUT]` at the very end.
 */
export function isStrictImporterWiseDescription(text: string | null | undefined): boolean {
  const value = text ?? "";
  const { wise, direction } = parseDescription(value);
  if (!wise || !direction || wise.prefix !== "WISE:" || (wise.fee !== "" && wise.fee !== "FEE:")) return false;
  if (direction.key !== "source_direction" || (direction.value !== "IN" && direction.value !== "OUT") || direction.trail !== "") return false;
  if (!/^(?:CARD_TRANSACTION|TRANSFER|BANK_DETAILS_PAYMENT_RETURN)-[1-9]\d{0,18}(?::[A-Z]{3}(?:-\d+)?)?$/.test(wise.id)) return false;
  if (value[wise.tag.length] !== " ") return false;
  const middle = value.slice(wise.tag.length + 1, value.length - (direction.key.length + direction.value.length + 3));
  return middle === "" || (!/[\n\r\u2028\u2029]/.test(middle) && middle.endsWith(" "));
}

/**
 * Parse view. The owner-reviewed foreign amount
 * `WISE:CARD_TRANSACTION-<n> [wise_reviewed] fx=<CCY>:<amount> ` (exact
 * spelling and single spaces, non-EUR).
 */
export function reviewedFx(text: string | null | undefined): { currency: string; amount: string } | undefined {
  const value = text ?? "";
  const { wise, reviewed, reviewedFx: fx } = parseDescription(value);
  if (!wise || wise.prefix !== "WISE:" || wise.fee !== "" || !/^CARD_TRANSACTION-[1-9]\d*$/.test(wise.id) || wise.separator !== " ") return undefined;
  if (!reviewed || reviewed.raw !== "[wise_reviewed]" || reviewed.separator !== " ") return undefined;
  if (!fx?.currency || fx.amount === undefined || fx.currency === "EUR") return undefined;
  const end = wise.tag.length + wise.separator.length + reviewed.raw.length + reviewed.separator.length + fx.raw.length;
  return value[end] === " " ? { currency: fx.currency, amount: fx.amount } : undefined;
}

/** The owner's Wise "salary or advance?" answers, written right after `[wise_reviewed]` (and its fx token). */
export const WISE_PURPOSE_SALARY_WORD = "palk";
export const WISE_PURPOSE_ADVANCE_OR_OTHER_TAG = "[wise_purpose=advance_or_other]";

/**
 * Parse view. The owner's reviewed payroll answer on a main Wise leg: the first
 * narrative token after `[wise_reviewed]` (and fx) is exactly `palk` (salary)
 * or `[wise_purpose=advance_or_other]`. Anywhere else the text is narrative.
 */
export function reviewedWisePayrollPurpose(text: string | null | undefined): "salary" | "advance_or_other" | undefined {
  const { wise, reviewed, narrative } = parseDescription(text ?? "");
  if (!wise || wise.prefix !== "WISE:" || wise.fee !== "" || reviewed?.raw !== "[wise_reviewed]") return undefined;
  const first = /^\S+/.exec(narrative)?.[0];
  return first === WISE_PURPOSE_SALARY_WORD ? "salary" : first === WISE_PURPOSE_ADVANCE_OR_OTHER_TAG ? "advance_or_other" : undefined;
}

/**
 * Parse view (astra r2). The owner-written head of a reviewed main Wise leg: `[wise_reviewed]`, its fx token and
 * the payroll answer token when present (as `reviewedWisePayrollPurpose` reads it), joined by single spaces, and
 * the narrative after it. Undefined without the reviewed marker. Parsing is unchanged; this only names the slot.
 */
export function reviewedWiseHead(text: string | null | undefined): { head: string; rest: string } | undefined {
  const parts = parseDescription(text ?? "");
  if (!parts.wise || !parts.reviewed) return undefined;
  const head = [parts.reviewed.raw, ...(parts.reviewedFx ? [parts.reviewedFx.raw] : [])];
  let rest = parts.narrative;
  if (reviewedWisePayrollPurpose(text) !== undefined) {
    const answer = /^\S+/.exec(rest)![0];
    head.push(answer);
    rest = rest.slice(answer.length).trimStart();
  }
  return { head: head.join(" "), rest };
}

/** Owner-answer tokens only the reviewed draft path writes: `[wise_reviewed]` and `[wise_purpose=…]`, any case. */
export function mentionsOwnerAnswerToken(text: string | null | undefined): boolean {
  return /\[wise_reviewed\]|\[wise_purpose=/i.test(text ?? "");
}

/**
 * External text (a Wise name, category or reference) placed into a draft (astra r2): every `[wise_purpose=…]`
 * token is removed, like `withoutReviewedMarker`, and a leading word that is exactly the owner's salary answer
 * `palk` is written `Palk` (still payroll wording, never the answer), so only the owner's answer can occupy the
 * answer slot right after `[wise_reviewed]`.
 */
export function withoutOwnerAnswerTokens(text: string): string {
  const token = /\[wise_purpose=[^\]\s]*\]?/i;
  let cleaned = text;
  if (token.test(cleaned)) {
    while (token.test(cleaned)) cleaned = cleaned.replace(/\[wise_purpose=[^\]\s]*\]?/gi, " ");
    cleaned = cleaned.replace(/\s+/g, " ").trim();
  }
  return cleaned;
}

/**
 * External text that may land right after `[wise_reviewed]` (a payee name, a category): owner-answer tokens removed
 * and a leading `palk` word capitalised, so it can never read as the owner's salary answer (astra r2). Not used for
 * payment references: there `palk` is the payer's own payroll wording and stays byte-identical.
 */
export function outsideOwnerAnswerSlot(text: string): string {
  const cleaned = withoutOwnerAnswerTokens(text);
  return cleaned.startsWith(`${WISE_PURPOSE_SALARY_WORD} `) || cleaned === WISE_PURPOSE_SALARY_WORD ? `P${cleaned.slice(1)}` : cleaned;
}

/** SHIM: the other side of a Wise conversion, `[<amount> <CCY> @ <rate>]` on the tag's line. */
export function wiseOppositeSide(text: string | null | undefined): { amount: string; currency: string } | undefined {
  const match = /^WISE:\S+[^\n]*?\[(\d+(?:\.\d+)?) ([A-Z]{3}) @ [^\]\n]{1,40}\]/.exec(text ?? "");
  return match ? { amount: match[1]!, currency: match[2]! } : undefined;
}

/**
 * SHIM: the snapshot's Wise reading (banking/transaction-material-snapshot.ts),
 * `^WISE:((?:FEE:)?\S+)[\s\S]*\[source_direction=(IN|OUT)\]\s*$` (`/i`):
 * `sourceId` is group 1, a backtracking `\S+` (it can end inside a glued
 * marker), `direction` is group 2 as written.
 */
export function wiseSnapshotMarker(text: string | null | undefined): { sourceId: string; direction: string } | undefined {
  const match = (text ?? "").match(/^WISE:((?:FEE:)?\S+)[\s\S]*\[source_direction=(IN|OUT)\]\s*$/i);
  return match ? { sourceId: match[1]!, direction: match[2]! } : undefined;
}

/** SHIM: `[e-arveldaja-mcp:camt` or `[source_direction=` anywhere, any case (bank-transaction-create.ts refNumberCarriesImporterMarker). */
export function mentionsImporterMarker(text: string | null | undefined): boolean {
  return /\[e-arveldaja-mcp:camt|\[source_direction=/i.test(text ?? "");
}

/**
 * Every whole importer-marker span (`[e-arveldaja-mcp:camt …]` / `[source_direction=…]`, any case, anywhere, its fields
 * included; an unclosed one to the end of its line) replaced by a line break, so text on either side stays apart.
 * Readers that look for identifiers in a narrative use it: an importer field (`br=`, `instr=`) is never one.
 */
export function withoutImporterMarkerSpans(text: string): string {
  return text.replace(/\[(?:source_direction=|e-arveldaja-mcp:camt)[^\]\n]*(?:\]|$)/gim, "\n");
}

/** Every `[source_direction=…` / `[e-arveldaja-mcp:camt…` opening (with its token) replaced by a space, any case (one pass). */
export function withoutImporterMarkerOpenings(text: string): string {
  return text.replace(/\[(?:source_direction=|e-arveldaja-mcp:camt)[^\]\s]*\]?/gi, " ");
}

/** SHIM: starts with `WISE:FEE:` (case-sensitive, wise/projection.ts storedWiseKeys). */
export function startsWithWiseFeeTag(text: string | null | undefined): boolean {
  return (text ?? "").startsWith("WISE:FEE:");
}

/** SHIM: a tag without its leading `WISE:` or `WISE:FEE:` (case-sensitive, wise/projection.ts knownWiseLabelsFor). */
export function wiseTagIdPart(tag: string): string {
  return tag.replace(/^WISE:(?:FEE:)?/, "");
}

/** SHIM: the fee tag of a main tag: a leading `WISE:` becomes `WISE:FEE:` (case-sensitive, wise/projection.ts storedWiseKeys). */
export function wiseFeeTagOf(tag: string): string {
  return tag.replace(/^WISE:/, "WISE:FEE:");
}

/**
 * SHIM (wise/activity-identity.ts). The folded Wise activity key of a CSV ID
 * or tag, for conflict detection only. Never rewrite a CSV ID, approve a skip
 * on the folded value, or change the identifier bound into a plan or payload.
 */
export function wiseActivityConflictKey(value: string): string | undefined {
  const match = /^(?:WISE:\s*)?(?:FEE:\s*)?(CARD_TRANSACTION|TRANSFER)-0*([1-9]\d*)(?::\S*)?$/.exec(value.trim().toUpperCase());
  return match && match[2]!.length <= 19 ? match[1] + "-" + match[2] : undefined;
}

/**
 * SHIM (wise/activity-identity.ts). The "[wise_reviewed]" marker is written
 * only by the owner-reviewed draft path. Statement free text (counterparty
 * name, category) loses any copy of it, removed until none remains, so a CSV
 * row can never pose as owner-reviewed.
 */
export function withoutReviewedMarker(text: string): string {
  const marker = /\[wise_reviewed\]/i;
  if (!marker.test(text)) return text;
  let cleaned = text;
  while (marker.test(cleaned)) cleaned = cleaned.replace(/\[wise_reviewed\]/gi, "");
  return cleaned.replace(/\s+/g, " ").trim();
}

/**
 * SHIM: the trailing direction or CAMT marker the reference weave keeps last,
 * with the whitespace around it (`/i`; the CAMT form here needs no line anchor
 * and no body, F8).
 */
export function trailingImporterMarker(text: string): { index: number; text: string } | undefined {
  const match = /\s*(?:\[source_direction=(?:IN|OUT)\]|\[e-arveldaja-mcp:camt[^\]\r\n]*\])\s*$/i.exec(text);
  return match ? { index: match.index, text: match[0] } : undefined;
}

/**
 * `stripImporterMarkers` (tools/crud/transactions.ts, 0.52.1 loop): with
 * `wisePrefix`, drop every leading Wise tag; then, on the `&#10;`-decoded
 * text, remove one trailing CAMT marker line (or else one direction marker)
 * per pass until none is left. `markerDirections` is `bankTransactionDirection`
 * of the text before each removal: `signedDirectionMarker` of it decoded once
 * more, mapped to incoming/outgoing/unknown. The returned text is decoded.
 */
export function stripImporterMarkerParts(
  text: string,
  options: { readonly wisePrefix?: boolean } = {},
): { text: string; markerDirections: Array<"incoming" | "outgoing" | "unknown"> } {
  const lineDialect = { caseInsensitive: true, decodeLineBreaks: false } as const;
  let stripped = text;
  const markerDirections: Array<"incoming" | "outgoing" | "unknown"> = [];
  for (;;) {
    if (options.wisePrefix && leadingWiseTag(stripped) !== undefined) {
      stripped = withoutLeadingWiseTag(stripped).trim();
      continue;
    }
    const decoded = normalizeCamtDescriptionLineBreaks(stripped);
    const camt = camtMarkerLine(decoded, lineDialect) !== undefined;
    if (!camt && wiseDirectionMarker(decoded) === undefined) break;
    stripped = decoded;
    const direction = signedDirectionMarker(normalizeCamtDescriptionLineBreaks(stripped));
    markerDirections.push(direction === "CRDT" || direction === "IN" ? "incoming" : direction === "DBIT" || direction === "OUT" ? "outgoing" : "unknown");
    stripped = (camt ? withoutCamtMarkerLine(stripped) : withoutDirectionMarker(stripped)).trim();
  }
  return { text: stripped, markerDirections };
}
