import { isStrictDate } from "./strict-date.js";

// Settlement instants (CAMT `ValDt/DtTm`, LHV MCP `settlementDtime`) and their
// Europe/Tallinn calendar day, plus the compact `t=` marker encoding. Pure.

const SETTLEMENT_DTIME = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Milliseconds of an ISO instant with an explicit offset (Z or ±hh:mm), else
 * undefined. A fraction of up to 9 digits is truncated to milliseconds
 * (truncation never moves an instant across a second or a day).
 */
export function instantMs(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const match = SETTLEMENT_DTIME.exec(value);
  if (!match || !isStrictDate(match[1]!)) return undefined;
  if (Number(match[2]) > 23 || Number(match[3]) > 59 || Number(match[4]) > 59) return undefined;
  const fraction = (match[5] ?? "").slice(0, 3).padEnd(3, "0");
  const ms = Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${fraction}${match[6]}`);
  return Number.isFinite(ms) ? ms : undefined;
}

const tallinnParts = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Europe/Tallinn",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  fractionalSecondDigits: 3,
  hourCycle: "h23",
});

/** `YYYY-MM-DD HH:mm:ss.SSS` of an instant in Europe/Tallinn (real DST rules). */
export function tallinnLocalTime(ms: number): string {
  const parts = Object.fromEntries(tallinnParts.formatToParts(new Date(ms)).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}.${parts.fractionalSecond}`;
}

/** The Europe/Tallinn calendar date of an instant. */
export function tallinnDateOf(ms: number): string {
  return tallinnLocalTime(ms).slice(0, 10);
}

/** 2020-01-01T00:00:00Z: the epoch of the marker's `t=` field. */
const MARKER_TIME_EPOCH_MS = Date.UTC(2020, 0, 1);
const MARKER_TIME_RE = /^[0-9a-z]{6}$/;

/** `t=`: whole seconds since 2020-01-01 UTC in base36, exactly 6 characters (until 2089), else undefined. */
export function encodeMarkerTime(settlementTime: string | undefined): string | undefined {
  const ms = instantMs(settlementTime);
  if (ms === undefined || ms < MARKER_TIME_EPOCH_MS) return undefined;
  const encoded = Math.floor((ms - MARKER_TIME_EPOCH_MS) / 1000).toString(36).padStart(6, "0");
  return MARKER_TIME_RE.test(encoded) ? encoded : undefined;
}

/** True for a value `encodeMarkerTime` can write. */
export function isMarkerTime(value: string): boolean {
  return MARKER_TIME_RE.test(value);
}
