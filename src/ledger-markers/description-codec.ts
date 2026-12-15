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
 * regex it replaces. This module has no callers yet.
 */
import {
  extractCamtDescriptionMetadata,
  normalizeCamtDescriptionLineBreaks,
  type CamtDescriptionMetadata,
} from "../camt/marker-identity.js";

// --- Grammar ------------------------------------------------------------------

/** The CAMT marker line at the end of the description (line-anchored). */
const CAMT_TRAILER = /(^|\n)(\[e-arveldaja-mcp:camt)(\s+[^\]\r\n]+)\](\s*)$/i;
/** The Wise signed-direction marker at the end of the description. */
const DIRECTION_TRAILER = /(\s*)\[(source_direction)=(IN|OUT)\](\s*)$/i;
/** The leading Wise identity tag. */
const WISE_TAG = /^(WISE:)(FEE:)?(\S+)/i;
/** The owner-reviewed marker, right after the Wise tag. */
const REVIEWED = /^\[wise_reviewed\](?=\s|$)/i;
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
    if (marker) {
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
// Each view returns exactly what the named reader regex decides today. Where
// readers differ (case, `&#10;`, end-anchoring), the difference is an option,
// never silently unified: unifying is a behaviour change for a later step.

export interface CamtLineDialect {
  /** The reader matches `[E-ARVELDAJA-MCP:CAMT` too (an `/i` regex). */
  readonly caseInsensitive: boolean;
  /** The reader first turns `&#10;` / `&#xA;` into a line break. */
  readonly decodeLineBreaks: boolean;
}

/**
 * The trailing CAMT marker line as `(?:^|\n)\[e-arveldaja-mcp:camt\s+([^\]\r\n]+)\]\s*$`
 * reads it under `dialect`: `marker` is the bracketed line, `body` the regex's
 * capture group.
 */
export function camtMarkerLine(
  text: string | null | undefined,
  dialect: CamtLineDialect,
): { readonly part: CamtMarkerPart; readonly marker: string; readonly body: string } | undefined {
  const source = dialect.decodeLineBreaks ? normalizeCamtDescriptionLineBreaks(text ?? "") : text ?? "";
  const camt = parseDescription(source).camt;
  if (!camt || (!dialect.caseInsensitive && camt.prefix !== "[e-arveldaja-mcp:camt")) return undefined;
  const content = camt.tokens.map(token => token.separator + token.text).join("") + camt.tail;
  // `\s+` is greedy but leaves the body at least one character.
  const leading = Math.min(/^\s+/.exec(content)![0].length, content.length - 1);
  return { part: camt, marker: renderCamtMarker(camt), body: content.slice(leading) };
}

/** A line that starts with `[e-arveldaja-mcp:camt` + whitespace anywhere (snapshot presence check). */
export function hasCamtMarkerLine(text: string | null | undefined): boolean {
  return /(?:^|\n)\[e-arveldaja-mcp:camt\s/i.test(normalizeCamtDescriptionLineBreaks(text ?? ""));
}

/** Any `[e-arveldaja-mcp:camt` (no line anchor, any case). */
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
 * The trailing `[source_direction=IN|OUT]` value as written. Options mirror the
 * readers: `caseSensitive` (no `/i`), `allowTrailingWhitespace: false` (`\]$`).
 */
export function wiseDirectionMarker(
  text: string | null | undefined,
  options: { readonly caseSensitive?: boolean; readonly allowTrailingWhitespace?: boolean } = {},
): string | undefined {
  const match = DIRECTION_TRAILER.exec(text ?? "");
  if (!match) return undefined;
  if (options.caseSensitive && (match[2] !== "source_direction" || (match[3] !== "IN" && match[3] !== "OUT"))) return undefined;
  if (options.allowTrailingWhitespace === false && match[4] !== "") return undefined;
  return match[3];
}

/**
 * The trailing direction marker of a row whose description starts with a Wise
 * tag (`^WISE:(?:FEE:)?\S+[\s\S]*\[source_direction=(IN|OUT)\]\s*$`, `/i`),
 * value as written.
 */
export function wiseSignedDirection(text: string | null | undefined): string | undefined {
  const value = text ?? "";
  const match = DIRECTION_TRAILER.exec(value);
  if (!match || !/^WISE:/i.test(value)) return undefined;
  const markerStart = match.index + match[1]!.length;
  return markerStart > 5 && /\S/.test(value[5]!) ? match[3] : undefined;
}

/**
 * `signedBankTransactionDirection`'s marker reading: the Wise direction, else
 * the direction of a signed CAMT line (case-insensitive, no `&#10;` decoding),
 * upper-cased: `IN`, `OUT`, `CRDT`, `DBIT`, or undefined.
 */
export function signedDirectionMarker(text: string | null | undefined): "IN" | "OUT" | "CRDT" | "DBIT" | undefined {
  const camt = camtMarkerLine(text, { caseInsensitive: true, decodeLineBreaks: false });
  const value = wiseSignedDirection(text) ?? (camt ? signedCamtDirectionToken(camt.part.tokens) : undefined);
  return value?.toUpperCase() as "IN" | "OUT" | "CRDT" | "DBIT" | undefined;
}

/** The text without a trailing `\s*[source_direction=…]\s*` (`/i`); `only` limits it to one value. */
export function withoutDirectionMarker(text: string, only?: "IN" | "OUT"): string {
  const match = DIRECTION_TRAILER.exec(text);
  if (!match || (only !== undefined && match[3]!.toUpperCase() !== only)) return text;
  return text.slice(0, match.index);
}

/** The text without its trailing CAMT marker line and the line break before it (`/i`, no decoding). */
export function withoutCamtMarkerLine(text: string): string {
  const match = CAMT_TRAILER.exec(text);
  return match ? text.slice(0, match.index) : text;
}

/** `^WISE:(?:FEE:)?\S+` (`/i`) over the whole text: the leading tag, greedy. */
export function leadingWiseTag(text: string | null | undefined): string | undefined {
  return /^WISE:(?:FEE:)?\S+/i.exec(text ?? "")?.[0];
}

/** The text without `^WISE:(?:FEE:)?\S+\s*` (`/i`). */
export function withoutLeadingWiseTag(text: string | null | undefined): string {
  const value = text ?? "";
  const tag = leadingWiseTag(value);
  return tag === undefined ? value : value.slice(tag.length + leadingWhitespace(value.slice(tag.length)).length);
}

/** Starts with `WISE:`; `caseSensitive` mirrors `startsWith` versus `/^WISE:/i`. */
export function startsWithWiseTag(text: string | null | undefined, caseSensitive: boolean): boolean {
  return caseSensitive ? (text ?? "").startsWith("WISE:") : /^WISE:/i.test(text ?? "");
}

/** `WISE:` anywhere, any case. */
export function mentionsWiseTag(text: string | null | undefined): boolean {
  return /WISE:/i.test(text ?? "");
}

/**
 * The lenient Wise tag reading (`^\s*WISE:\s*(FEE:\s*)?(\S+)`, `/i`): leading
 * whitespace and spaces after the colons allowed. `match` is the whole match.
 */
export function lenientWiseTag(text: string | null | undefined): { match: string; fee: boolean; id: string } | undefined {
  const token = /^\s*WISE:\s*(FEE:\s*)?(\S+)/i.exec(text ?? "");
  return token ? { match: token[0], fee: token[1] !== undefined, id: token[2]! } : undefined;
}

/** The ID of a lenient Wise tag followed by `[wise_reviewed]` (`/i`). */
export function reviewedWiseTagId(text: string | null | undefined): string | undefined {
  return /^\s*WISE:\s*(\S+)\s+\[wise_reviewed\](?:\s|$)/i.exec(text ?? "")?.[1];
}

/**
 * The importer's tag of a confirmed Wise payment (case-sensitive): a
 * TRANSFER / CARD_TRANSACTION / BANK_DETAILS_PAYMENT_RETURN id, an optional
 * `:EUR[-n]` leg suffix, then a space or the end.
 */
export function registrationWiseTag(text: string | null | undefined): { fee: boolean; id: string } | undefined {
  const tag = /^WISE:(FEE:)?((?:TRANSFER|CARD_TRANSACTION|BANK_DETAILS_PAYMENT_RETURN)-[1-9]\d*)(?::EUR(?:-\d+)?)?(?: |$)/
    .exec(text ?? "");
  return tag ? { fee: tag[1] !== undefined, id: tag[2]! } : undefined;
}

/** The importer's exact signed form: strict tag, a space, optional text, `[source_direction=IN|OUT]` at the very end. */
export function isStrictImporterWiseDescription(text: string | null | undefined): boolean {
  return /^WISE:(?:FEE:)?(?:CARD_TRANSACTION|TRANSFER|BANK_DETAILS_PAYMENT_RETURN)-[1-9]\d{0,18}(?::[A-Z]{3}(?:-\d+)?)? (?:.* )?\[source_direction=(?:IN|OUT)\]$/
    .test(text ?? "");
}

/**
 * The owner-reviewed foreign amount `WISE:CARD_TRANSACTION-<n> [wise_reviewed] fx=<CCY>:<amount> `
 * (exact spelling and single spaces, non-EUR), read from the parts.
 */
export function reviewedFx(text: string | null | undefined): { currency: string; amount: string } | undefined {
  const value = text ?? "";
  const parts = parseDescription(value);
  const { wise, reviewed, reviewedFx: fx } = parts;
  if (!wise || wise.prefix !== "WISE:" || wise.fee !== "" || !/^CARD_TRANSACTION-[1-9]\d*$/.test(wise.id) || wise.separator !== " ") return undefined;
  if (!reviewed || reviewed.raw !== "[wise_reviewed]" || reviewed.separator !== " ") return undefined;
  if (!fx?.currency || fx.amount === undefined || fx.currency === "EUR") return undefined;
  const end = wise.tag.length + wise.separator.length + reviewed.raw.length + reviewed.separator.length + fx.raw.length;
  return value[end] === " " ? { currency: fx.currency, amount: fx.amount } : undefined;
}

/** The other side of a Wise conversion, `[<amount> <CCY> @ <rate>]` on the tag's line. */
export function wiseOppositeSide(text: string | null | undefined): { amount: string; currency: string } | undefined {
  const match = /^WISE:\S+[^\n]*?\[(\d+(?:\.\d+)?) ([A-Z]{3}) @ [^\]\n]{1,40}\]/.exec(text ?? "");
  return match ? { amount: match[1]!, currency: match[2]! } : undefined;
}

/**
 * The trailing direction or CAMT marker the reference weave keeps last, with
 * the whitespace around it (`/i`; the CAMT form here needs no line anchor and
 * no body).
 */
export function trailingImporterMarker(text: string): { index: number; text: string } | undefined {
  const match = /\s*(?:\[source_direction=(?:IN|OUT)\]|\[e-arveldaja-mcp:camt[^\]\r\n]*\])\s*$/i.exec(text);
  return match ? { index: match.index, text: match[0] } : undefined;
}

/**
 * `stripImporterMarkers` (tools/crud/transactions.ts): remove trailing
 * direction/CAMT markers one at a time until none is left, and with
 * `wisePrefix` every leading Wise tag. `markerDirections` is
 * `signedDirectionMarker` of the text before each removal.
 */
export function stripImporterMarkerParts(
  text: string,
  options: { readonly wisePrefix?: boolean } = {},
): { text: string; markerDirections: Array<ReturnType<typeof signedDirectionMarker>> } {
  let stripped = text;
  const markerDirections: Array<ReturnType<typeof signedDirectionMarker>> = [];
  for (;;) {
    if (options.wisePrefix && leadingWiseTag(stripped) !== undefined) {
      stripped = withoutLeadingWiseTag(stripped).trim();
      continue;
    }
    if (wiseDirectionMarker(stripped) === undefined && !CAMT_TRAILER.test(stripped)) break;
    markerDirections.push(signedDirectionMarker(stripped));
    stripped = withoutDirectionMarker(withoutCamtMarkerLine(stripped)).trim();
  }
  return { text: stripped, markerDirections };
}
