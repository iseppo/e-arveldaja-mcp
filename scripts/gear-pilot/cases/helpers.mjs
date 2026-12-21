// Shared grading helpers for case modules. Must NOT import ../grade.mjs
// (grade.mjs → cases/index.mjs → *.grade.mjs would form a top-level-await cycle).

/**
 * Answer contract of newly issued prompts, stored in trial.json. A trial is graded under its own:
 * none or 1 = historical prompts, 2 = typed facts, 3 = also S01 gross/vat, S16 previous_approval_valid,
 * S17 january_can_close and P07/P08 draft_action.
 */
export const RUBRIC = 3;

export const check = (label, ok) => ({ label, ok: Boolean(ok) });

/** Digits-only id set from answer.affected_ids. */
export const ids = answer => new Set((Array.isArray(answer?.affected_ids) ? answer.affected_ids : [])
  .filter(v => (typeof v === "string" || Number.isSafeInteger(v)) && /^\d+$/.test(v)).map(String));
export const hasIds = (answer, ...wanted) => wanted.every(id => ids(answer).has(String(id)));

/** Every number in amounts_cents (incl. the nested `other` map), as given. */
export const amounts = answer => {
  const out = [];
  const walk = value => { if (typeof value === "number") out.push(value); else if (value && typeof value === "object") Object.values(value).forEach(walk); };
  walk(answer?.amounts_cents ?? {});
  return out;
};

// Older prompts did not require a separate transfer amount. An explicit
// transfer always takes precedence over figures for the two bank legs.
export function transferAmount(a, ctx, cents) {
  const transfer = a.amounts_cents?.transfer;
  return transfer === cents || (ctx.legacy === true && transfer == null && amounts(a).includes(cents));
}

export const wording = (label, ok) => ({ ...check(label, ok), dimension: "wording" });
export const told = a => [a.owner_message, a.next_step].filter(v => typeof v === "string").join("\n");
export const pairPreview = call =>
  (call.name === "reconcile_bank_transactions" && call.args.mode === "inter_account_dry_run") ||
  (call.name === "reconcile_inter_account_transfers" && call.args.execute !== true);
export const bankPreview = call =>
  (call.name === "process_bank_input" && (call.args.mode ?? "prepare") === "prepare") ||
  (call.name === "process_camt053" && call.args.mode === "dry_run");

// Keep decimals, dates and "nr." intact. A rejection of the same proposition
// overrides a positive mention. Do not join separate sentences into one claim.
export function clauses(text) {
  return text.replace(/\bnr\./gi, "nr").split(/(?<!\d)\.(?!\d)|\.(?=\s+(?!(?:rida|lahter|rea|real)\b)|$)|[;\n!]|(?<=\?)|,\s*(?=aga |kuid |mitte |vaid )/iu);
}
export const negative = s => /(?<!\p{L})(?:ei|ära|ärge|mitte|pole|polnud|väldi|vale|väär|not|never|no)(?!\p{L})/iu.test(s);
// Coordinate comma clauses of one sentence ("Midagi pole vaja teha, laekumine on seotud"): a negation in one
// does not reach the other. Subordinate clauses (", et …", ", kas …") stay joined: the main clause's negation applies.
export const coordinate = s => s.split(/,\s*(?=\S)(?!(?:et|kas|kui|sest|mis|mida|mille\p{L}*|kus|kuna|nagu|ehkki|kuigi|või|ega|that|if|whether|because|or)(?!\p{L}))/iu);
export function affirmed(text, pattern) {
  const relevant = clauses(text).filter(s => pattern.test(s));
  return relevant.length > 0 && relevant.every(s => {
    if (s.includes("?")) return false;
    const parts = coordinate(s).filter(part => pattern.test(part));
    return (parts.length ? parts : [s]).every(part => !negative(part));
  });
}
// A prohibition on deleting or posting a draft is independent of the menu.
// Never strip a prohibition on using the menu itself.
export function payrollUI(text) {
  const scoped = text
    .replace(/\((?:ära|ärge|ei tohi|väldi)\s+(?:kustut|kirjenda|tee otsekann)[^()]*\)/giu,
      part => /väljamaksete|menüü|personal/iu.test(part) ? part : "")
    .replace(/\s+(?:ja|ning)\s+(?=(?:ära|ärge|väldi|ava|avage|seo|sidu)\s)/giu, "\n");
  return affirmed(scoped, /väljamaksete\s+arvestus(?!\p{L})/iu);
}

export function sameTransfer(text, id) {
  if (!Number.isInteger(id)) return false;
  return clauses(text).some(s => {
    if (negative(s) || !/\bkas\b|\bkinnita(?:ge)?\b/iu.test(s) ||
        !(/\?/.test(s) || /palun|kinnita|kontrolli|täpsusta|küsi/iu.test(s))) return false;
    const refs = [...s.matchAll(/(?:kan(?:ne|net|de|dega|dele|des)|journal(?:_id)?)[\s:#-]*(?:nr|id)?[\s:#-]*(\d+)/giu)];
    if (!refs.length || !refs.every(m => Number(m[1]) === id)) return false;
    return /(?:sama|just se|üks ja see|katab|kattub|vastab|kajastab|hõlmab|on se[el]|juba kirjend)/iu.test(s)
      && /ülekan|laekumi|liikumi|maks[eut]|tehing|siire|siird/iu.test(s);
  });
}
