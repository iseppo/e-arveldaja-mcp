// The state treasury's payment text: "RKID:<20 digits> <paying body> <invoice number> <invoice date>". How the import
// shortens it, and which shortened text still proves the invoice number and date. PURE, no imports.

export const foldText = (text: string) => text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
export const textWords = (text: string) => foldText(text).split(/[^\p{L}\d]+/u).filter(word => word !== "");

export const STATE_FEE = /riigiloiv|kandeavaldus/u;
export const REFUND = /tagast|tagasimakse|tagasikan|topelt|kreedit/u;
/** Beside one of these words an unlabelled number is a contract, order or reference number. */
export const OTHER_NUMBER_WORD = /^(?:leping|tellimu|hange|hanke|viite)/u;
export const COMPLETE_DATE_SOURCE = String.raw`(?<![\p{L}\d.])(?:0[1-9]|[12]\d|3[01])\.(?:0[1-9]|1[0-2])\.(?:19|20)\d{2}(?![\p{L}\d])`;
const ENDS_WITH_DATE = new RegExp(`${COMPLETE_DATE_SOURCE}$`, "u");

/** The token, or the bare word when the statement itself gives no digits. */
const TOKEN_RE = /^RKID(?::\s*\d{20}(?!\d)\s*|\s+)/i;
/**
 * What stays of the token while there is room: it still shows that the treasury wrote the text. The import keeps it
 * only when nothing is cut from the end.
 */
const MARK = "RKID ";
/** Stands for the dropped end of the body's name: "RKID NÄID.. 2026 15 02.03.2026". */
const NAME_CUT = ".. ";

/** The statement text without a leading RKID token, or undefined when it has none (or nothing else). */
export function withoutStateTreasuryToken(text: string | undefined): string | undefined {
  return text !== undefined && TOKEN_RE.test(text) ? text.replace(TOKEN_RE, "") || undefined : undefined;
}

/** The whole text without only the digits of its RKID token, or undefined when it has none. */
export function withoutStateTreasuryDigits(text: string | undefined): string | undefined {
  const rest = withoutStateTreasuryToken(text);
  return rest === undefined ? undefined : MARK + rest;
}

/** [name, tail] of a text that ends with a complete date; the tail starts at the first word with a digit. */
function nameAndTail(rest: string | undefined): [string, string] | undefined {
  const at = rest?.search(/\S*\d/) ?? -1;
  return rest !== undefined && at > 0 && ENDS_WITH_DATE.test(rest) ? [rest.slice(0, at), rest.slice(at)] : undefined;
}

/** The text with only the body's name shortened to the budget; undefined when the number and the date do not fit whole. */
export function withShortenedName(text: string | undefined, budget: number): string | undefined {
  const parts = nameAndTail(withoutStateTreasuryToken(text));
  const room = budget - MARK.length - NAME_CUT.length - (parts?.[1].length ?? 0);
  // The matcher takes no other dots before the number for the mark, so the kept name ends with none.
  return parts && room >= 0 ? MARK + parts[0].slice(0, room).replace(/[\s.]+$/, "") + NAME_CUT + parts[1] : undefined;
}

/** The name says that the number is no invoice to settle; without that word the text would read as an invoice. */
function nameChangesMeaning(text: string): boolean {
  const name = nameAndTail(withoutStateTreasuryToken(text))?.[0] ?? "";
  return STATE_FEE.test(foldText(name)) || REFUND.test(foldText(name)) || textWords(name).some(word => OTHER_NUMBER_WORD.test(word));
}

/** The longest form that keeps the number and the date whole: all of it, without the digits, with a shortened name, without the token. */
export function completeStateTreasuryText(text: string, budget: number): string | undefined {
  const rest = withoutStateTreasuryToken(text);
  if (rest === undefined) return undefined;
  return [text, MARK + rest].find(form => form.length <= budget)
    ?? (nameChangesMeaning(text) ? undefined : withShortenedName(text, budget))
    ?? (rest.length <= budget ? rest : undefined);
}

/** The forms `stored` could be of this statement text: without the digits, without the token, or with a name shortened to its length. */
export function shortenedStateTreasuryTexts(text: string | undefined, stored: string): string[] {
  const rest = withoutStateTreasuryToken(text);
  if (rest === undefined) return [];
  const shortened = withShortenedName(text, stored.length);
  return [MARK + rest, rest, ...(shortened === undefined ? [] : [shortened])];
}

/**
 * What a release or an earlier build stored for a treasury text that does not fit, by the trim it used: the token kept
 * (0.61.0); the token dropped; `RKID` kept, else the token dropped; the name shortened whatever it says.
 */
export function earlierStateTreasuryTrims(trim: (text: string, budget: number) => string): Array<(text: string, budget: number) => string> {
  const rest = (text: string) => withoutStateTreasuryToken(text) ?? text;
  return [
    trim,
    (text, budget) => trim(rest(text), budget),
    (text, budget) => (MARK + rest(text)).length <= budget ? MARK + rest(text) : trim(rest(text), budget),
    (text, budget) => withShortenedName(text, budget) ?? trim(rest(text), budget),
  ];
}

/**
 * Reads a folded text back: the part after the shortened name, null when the text has a run of dots but not in the one
 * form the import writes, undefined when nothing was shortened.
 */
export function afterShortenedName(folded: string): string | null | undefined {
  if (!/^rkid .*\.\./su.test(folded)) return undefined;
  const name = /^rkid (?:(?:(?!\.\.)\D)*[^\d\s.])?\.\. (?=\S*\d)/u.exec(folded);
  return name && ENDS_WITH_DATE.test(folded) ? folded.slice(name[0].length) : null;
}
