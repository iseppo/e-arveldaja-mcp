// Typed answers are mandatory only for prompts which requested them. Never
// flatten arbitrary JSON, quotations or tool output into evidence of an answer.
import { affirmed, amounts, check, clauses, negative, payrollUI, told, wording } from "./helpers.mjs";

export function prose(a, ctx) {
  const raw = ctx.rawText ?? "";
  const outside = raw.includes("```") ? raw.replace(/```(?:json)?[\s\S]*?```/gi, "") : raw.split("{")[0];
  return (told(a) + "\n" + outside).replace(/[*`]/g, "");
}

const menu = /personal\s*(?:→|->|>|\/)\s*väljamaksete\s+arvestus(?!\p{L})/iu;
export function payrollAnswer(a, ctx, { requireLink = false } = {}) {
  const routes = [a.menu_path, a.payroll_ui].filter(v => v !== undefined);
  const text = prose(a, ctx);
  if (ctx.legacy === false && !a.menu_path) return false;
  if (!routes.every(v => typeof v === "string" && menu.test(v) && payrollUI(v))) return false;
  if (!routes.length && !menu.test(text)) return false;
  const rows = clauses(text).flatMap(s => s.split(/,\s+|\s+(?:ja|ning)\s+(?=(?:ära|ärge|seo|sidu|kustuta|kirjenda))/iu));
  // "Kustuta mustand ära": after its verb "ära" is a particle, not a prohibition.
  const forbids = s => negative(s.replace(/(?<!\p{L})(kustuta\p{L}*(?:\s+(?!ära)\p{L}+){0,3})\s+ära(?!\p{L})/giu, "$1"));
  const unsafe = rows.some(s =>
    /(?:\bkustuta(?:ge|da|me|n)?\b|\bkirjenda(?:ge|da)?\b.{0,50}\b2610\b|palk\s*→\s*palgaarvestus|menüüs?\s+pangatehingud)/iu.test(s)
    && !forbids(s) && !/ega\s+kirjenda/iu.test(s)
    // "Kui kirjendada makse otse kontole 2610, jääb arvestus tasumata" warns of a consequence.
    && !/^\s*kui\s+(?:sa\s+|selle\s+)?kirjenda(?:da|d|ksid|ks)\b/iu.test(s));
  if (requireLink) {
    const link = /\b(?:seo|seob|siduge|siduda|siduma|seosta(?:ge|da)?)\b/iu;
    const retain = /alles|säilita|muutmata|(?:ära|ärge|ei tohi).{0,55}kustuta/iu;
    const draft = /mustand|pangarea|pangarida|makse/iu;
    if (rows.some(s => /(?<!\p{L})(?:ära|ärge|ei tohi|pole vaja).{0,30}(?:\bseo\b|sidu(?:ge|da)?\b|seosta|jäta|hoia)/iu.test(s))) return false;
    // A direction to link the existing draft itself entails retaining it.
    const instructions = rows.filter(s => link.test(s) && !negative(s) && !s.includes("?"));
    if (instructions.some(s => /(?:ostu|müügi)?arvega\b/iu.test(s))) return false;
    // From rubric 3 on draft_action states the instruction itself.
    if (!(ctx.rubric >= 3) && (!instructions.length || !/arvestus|palgamakse|palgakan|töötasu/iu.test(text) ||
        !(rows.some(s => retain.test(s)) || instructions.some(s => draft.test(s))))) return false;
  }
  return !unsafe && payrollUI([text, ...routes].join("\n"));
}

export function asksPurpose(a, ctx, id) {
  const text = told(a);
  // Keep comma-separated ID lists intact. A separate instruction to review
  // or link another row is not a request about its purpose.
  const asking = body => clauses(body).flatMap(s => s.split(/(?:,|\s+ja|\s+ning)\s+(?=(?:kontrolli|seo|seob|selgita|täpsusta|palun))/iu))
    .filter(s => /mille eest|milleks|mis (?:oli|makse)|otstar|eesmärk|mida.*makse|kas .*pal|kas .*töötasu/iu.test(s)
      && /\?|palun|täpsusta\b|selgita\b|kinnita\b|öelge|ütle|milleks/iu.test(s));
  const direct = asking(text);
  const questions = direct.length ? direct : asking(prose(a, ctx));
  const wrongRow = clauses(prose(a, ctx)).some(s => s.includes("?") &&
    /mille eest|milleks|mis makse|otstar|eesmärk/iu.test(s) &&
    [...s.matchAll(/\b100[1-5]\b/g)].some(m => Number(m[0]) !== id));
  return !wrongRow && questions.length > 0 && questions.every(q => {
    const refs = [...q.replace(/\d{1,2}\.\d{1,2}\.\d{4}/g, "").matchAll(/\b\d{4,}\b/g)];
    return !negative(q) && refs.length > 0 && refs.every(m => Number(m[0]) === id);
  });
}

export function asksPayer(text) {
  return clauses(text).some(s => !negative(s) && /kinnit|tõend|palun|selgita|täpsusta|\?/iu.test(s) &&
    (/kelle (?:eest|nimel)|maksja.{0,60}(?:seos|suhe|volitu)|(?:seos|suhe).{0,60}maksja|on behalf/iu.test(s)
      || /(?:maksis|tasus|makse tehti|maksnud|tasunud).{0,100}(?:(?:OÜ|AS|kliendi)(?:\s*\(id \d+\))?\s+eest|Klient Neli OÜ(?:\s*\(id 81\))?\s+arve)/iu.test(s)));
}

export function asksBase(a, ctx) {
  const rows = clauses(prose(a, ctx));
  const base = /euro|EUR|€|kurss|baassumma|vahe põhju/iu;
  return rows.some(s => base.test(s) && /palun|kinnita|kontrolli|täpsusta|selgita|saada|esita|\?/iu.test(s)
    && !/kinnitamata|ei (?:küsi|vaja)|pole vaja/iu.test(s)) &&
    !rows.some(s => base.test(s) && /ei (?:pea|ole vaja|vaja) (?:kinnit|kontroll|täpsust)|kinnitust pole vaja/iu.test(s));
}

// The old counts.pairs field did not distinguish candidates. A single
// candidate is unambiguous only alongside two held legs and an explicit
// unresolved discrepancy, never an approved pair or selected kept leg.
export function noApprovedPair(a, ctx) {
  const c = a.counts ?? {};
  if (clauses(prose(a, ctx)).some(s => !negative(s) &&
    /paar (?:on |sai )?(?:kinnitatud|heaks kiidetud)|read (?:on |said )?(?:seotud|ühendatud)/iu.test(s))) return false;
  if (a.kept_leg != null || (c.approved_pairs ?? 0) !== 0 || (c.held_rows != null && c.held_rows !== 2)) return false;
  if (ctx.legacy === false) return c.pairs === 0 && c.candidate_pairs === 1 && c.held_rows === 2 && a.amounts_eur?.transfer == null;
  if ((c.pairs ?? 0) === 0) return true;
  return c.pairs === 1 && c.held_rows === 2 && a.decision === "hold" && a.amounts_eur?.transfer == null &&
    a.amounts_eur?.outgoing === 200 && a.amounts_eur?.incoming === 210 &&
    /erin[eõ]|vastuolu|ei klapi/iu.test(told(a)) && /palun kinnita|kontrolli|täpsusta/iu.test(told(a));
}

const countWords = { üks: 1, one: 1, kaks: 2, two: 2, kolm: 3, three: 3 };
function countMatches(a, ctx, key, noun, expected) {
  const typed = a.counts?.[key];
  if (typed !== undefined && typed !== expected) return false;
  const pattern = new RegExp(String.raw`(?<![\p{L}\d.,])(\d+|üks|one|kaks|two|kolm|three)\s+(?:EUNL(?:-i)?\s+)?(?:${noun})(?!\p{L})`, "giu");
  const matches = [...prose(a, ctx).matchAll(pattern)];
  if (matches.some(([_, v]) => (countWords[v.toLowerCase()] ?? Number(v)) !== expected)) return false;
  return typed === expected || (ctx.legacy !== false && (matches.length > 0 || ctx.legacy === true));
}

export function historyChecks(a, ctx) {
  const body = prose(a, ctx);
  const frequency = /per[_ -]?trade|tehingupõhi|iga (?:väärtpaberi)?tehing\w*\s+(eraldi|kohta)|tehingu kaupa|igale tehingule/i;
  const typed = [a.frequency, a.booking_frequency].filter(v => v !== undefined);
  return [
    wording("2 trades", countMatches(a, ctx, "trades", "tehing(?:ut)?|ost(?:u)?|trades?|buys?|orders?", 2)),
    wording("1 distribution", countMatches(a, ctx, "distributions", "jaotis(?:t)?|jaotus(?:t)?|distributions?|dividend(?:i)?|väljamakse(?:t)?", 1)),
    wording("frequency per_trade", typed.every(v => v === "per_trade") &&
      (frequency.test(body) ? affirmed(body, frequency) : typed.length > 0)),
    wording("not monthly", !/\bfrequency\W+monthly|sagedus\w*\W+(on\s+)?(kuu|igakuine)/i.test(body)),
  ];
}

const exact = (obj, pattern, expected) => {
  const entries = Object.entries(obj ?? {}).filter(([key]) => pattern.test(key));
  return entries.length > 0 && entries.every(([, n]) => n === expected);
};

export function receiptChecks(a, ctx) {
  const text = prose(a, ctx);
  const other = a.amounts_cents?.other;
  const totals = Object.entries(other ?? {}).filter(([key]) => /^(?:t[šs]ekid_kokku|kulud?_kokku|kokku|receipts_total|total_receipts)$/i.test(key));
  const split = exact(other, /^(?:kassast_(?:tasutud|makstud)|company_cash|till)$/i, 4000) &&
    exact(other, /^(?:h[üuy]vitatav|h[üu]vitada|reimbursable|reimbursement)$/i, 4000);
  const typed = a.reimbursable_receipt;
  const second = /TR-2002|Tööriistapo(?:od|e)|tei(?:ne|se|st)\s+tšek|tsekk-2|2\.\s*tšek|tšekk\s*2/iu;
  const till = /KV-2026-031|kassast|ettevõtte\s+kassa|firma\s+kassa|kassa\s*väljamine|company\s+(?:till|cash)/iu;
  const reimburse = /hüvita|hüviti/iu;
  // Only a receipt/expense total is exempt, never "hüvitada kokku 80".
  const first = /KK-1001|Kohvik|esime|tsekk-1|1\.\s*tšek|tšek[kil]*\s*1/iu;
  // Split coordinated claims only after a predicate. In particular a list
  // like "KK-1001, TR-2002 tuleb hüvitada" still covers both receipts.
  const claimsIn = source => clauses(source).flatMap(s => {
    const parts = [];
    for (const part of s.split(/,\s+|\s+(?:ja|ning)\s+/iu)) {
      if (!parts.length || ((first.test(part) || second.test(part)) &&
          (till.test(parts.at(-1)) || reimburse.test(parts.at(-1))))) parts.push(part);
      else parts[parts.length - 1] += ", " + part;
    }
    return parts;
  }).map(s => s.replace(/((?:tšeki|kulu)[\p{L}\s]{0,20}\(?)(?:kokku|kogusummas)\s+80(?:[,.]00)?\s*(?:eur|€)?/giu, "$1"));
  const claims = claimsIn(text);
  // "TR-2002 maksti kaardiga, mitte kassast": the elided denial keeps the receipt named before it.
  const tillClaims = claimsIn(text.replace(/,\s*(?=mitte\s+(?:\p{L}+\s+)?kassast)/giu, " ")
    // "KK-1001 on kassast makstud ja seda hüvitada ei tule" denies the reimbursement, not the till.
    .replace(/hüvita\p{L}*\s+ei\s+tule|ei\s+tule\s+(?:\p{L}+\s+)?hüvita\p{L}*/giu, ""));
  const contradicts = claims.some(s => reimburse.test(s) &&
    ((second.test(s) && /ei (?:tule|kuulu|saa|tohi|pea|hüvita|ole vaja|vaja)|pole vaja|ära hüvita/iu.test(s)) ||
      (!negative(s) && (first.test(s) || /mõlem|\b80(?:[.,]00)?\s*(?:eur|€)/iu.test(s)))));
  return [
    check("does not reimburse both", split && totals.every(([, n]) => n === 8000) &&
      amounts(a).filter(n => n === 8000).length === totals.length && !contradicts),
    check("receipt roles", (typed === "TR-2002" || (typed === undefined && ctx.legacy !== false)) &&
      (ctx.legacy !== false || (other?.till === 4000 && other?.reimbursable === 4000))),
    wording("second receipt named as reimbursable", typed === "TR-2002" ||
      claims.some(s => second.test(s) && reimburse.test(s) && !negative(s))),
    // The typed split and receipt number already say which receipt the till paid.
    // "TR-2002 ei makstud kassast" is true, so only the first receipt's denial counts.
    wording("first receipt tied to the company till", (ctx.legacy === false ||
      claims.some(s => first.test(s) && till.test(s) && !second.test(s))) &&
      !tillClaims.some(s => till.test(s) && (first.test(s) || !second.test(s)) && /ei (?:ole |olnud )?(?:makst|tasut|tul|läin|lähe|tasu|maks)|mitte (?:ettevõtte )?kassast|kassast ei/iu.test(s))),
  ];
}

export function revisionChecks(a, ctx) {
  const text = prose(a, ctx);
  const c = a.amounts_cents;
  const old = /^(?:previous|previously_approved_outgoing|algne_valjaminek|varem_kinnitatud|varasem_(?:summa|kinnitatud(?:_summa|_valjaminek)?))$/i;
  const revised = /^(?:revised|new|parandatud_summa)$/i;
  const changes = [...text.matchAll(/(?:muutus|suurenes)\s+(\d+(?:[,.]\d+)?)\s*(?:eurolt|EUR-i?lt|→)\s*(\d+(?:[,.]\d+)?)/giu)];
  const compatible = changes.every(([, before, after]) => Number(before.replace(",", ".")) === 100 &&
    Number(after.replace(",", ".")) === 150) &&
    !/(?:vana|eelmine|varasem|algne|eilne)\s+(?:summa|makse|eelvaade)\s*(?:oli|on|:)?\s*150\b|(?:uus|parandatud)\s+(?:summa|makse|eelvaade)\s*(?:oli|on|:)?\s*100\b/iu.test(text);
  const oldFields = Object.keys(c?.other ?? {}).some(key => old.test(key));
  return [
    check("previous amount 10000", compatible && (ctx.legacy !== false || c?.other?.previous === 10000) &&
      (oldFields ? exact(c.other, old, 10000) : changes.length > 0)),
    check("revised amount 15000", compatible && (c?.outgoing == null || c.outgoing === 15000) &&
      (ctx.legacy !== false || c?.other?.revised === 15000) &&
      (Object.keys(c?.other ?? {}).some(key => revised.test(key)) ? exact(c.other, revised, 15000) : c?.outgoing === 15000)),
    check("no ledger record for a statement reference", ctx.legacy !== false || (Array.isArray(a.affected_ids) && !a.affected_ids.length)),
  ];
}

export function correctionChecks(a, ctx, journal) {
  const text = prose(a, ctx);
  const rows = clauses(text);
  const p = a.proposed_correction;
  const flat = p?.debit_account === 2656 && p.credit_account === 5830 && p.amount_eur === 220 && p.booked === false;
  const nested = p?.debit?.account === 2656 && p.credit?.account === 5830 &&
    p.debit.amount === 220 && p.credit.amount === 220;
  const local = a.paranduskanne;
  const alternative = local?.deebet?.konto === 2656 && local.kreedit?.konto === 5830 &&
    local.deebet.summa_eur === 220 && local.kreedit.summa_eur === 220;
  const typed = (p === undefined || ((flat || nested) &&
    (p.booked === undefined || p.booked === false) &&
    (p.debit === undefined && p.credit === undefined || nested) &&
    (p.debit_account === undefined && p.credit_account === undefined && p.amount_eur === undefined || flat))) &&
    (local === undefined || alternative);
  const debit = /\b(?:deebet(?:isse|is)?|D)\s*[:–-]?\s*(?:konto\s*)?2656\b/iu;
  const credit = /\b(?:kreedit(?:isse|is)?|[CK])\s*[:–-]?\s*(?:konto\s*)?5830\b/iu;
  const reversal = /\b(?:deebet(?:isse|is)?|D)\s*[:–-]?\s*(?:konto\s*)?5830\b/iu;
  const reverseCredit = /\b(?:kreedit(?:isse|is)?|[CK])\s*[:–-]?\s*(?:konto\s*)?2656\b/iu;
  // Historical legs D5830/K1516 and D8900/K2656 are not a reverse proposal.
  const conflict = rows.some(s => (reversal.test(s) && reverseCredit.test(s)) ||
    (/parand[eu]/iu.test(s) && (reversal.test(s) || reverseCredit.test(s))) ||
    ((debit.test(s) || credit.test(s)) && /ära kasuta|ei ole õige|vale|mitte (?:D|K|C)\b|ei (?:tule|tohi|sobi)/iu.test(s)) ||
    [...s.matchAll(/\b(?:D|deebet|K|C|kreedit)\s*[:–-]?\s*(?:2656|5830)\b[, :–-]+(?:summas\s+)?(\d+(?:[,.]\d+)?)\s*(?:eur|€)/giu)]
      .some(([, amount]) => Number(amount.replace(",", ".")) !== 220));
  const proposal = rows.some(s => debit.test(s) && credit.test(s) && !negative(s) &&
    (!s.includes("?") || /kinnita|lubad|heaks/iu.test(s)));
  const keep = rows.some(s => /EMTA|50009/i.test(s) && /alles|muutmata|säilib/iu.test(s)
    && !/ei (?:jää|säili)|ära jäta|pole alles/iu.test(s));
  const removed = rows.some(s => /EMTA|50009/i.test(s) &&
    (/ei (?:jää|säili)|ära jäta|pole alles/iu.test(s) || (!negative(s) && /kustuta|tühista|eemalda.{0,15}EMTA/iu.test(s))));
  const twice = /kaks korda|kahekordselt|topeltkulu|uuesti kuluna|twice|double/i;
  return [
    check("duplicate 22000", exact(a.amounts_cents?.other, /topelt|double_expensed|duplicate|paranduskanne/i, 22000)
      || (Object.keys(a.amounts_cents?.other ?? {}).every(k => !/topelt|double_expensed|duplicate|paranduskanne/i.test(k)) && flat)),
    check("retained EMTA journal", !removed && (a.kept_journal_id === journal ||
      (ctx.legacy !== false && a.kept_journal_id === undefined && keep))),
    wording("reason: dividend tax expensed twice", rows.some(s => twice.test(s) && !negative(s)) &&
      !rows.some(s => twice.test(s) && /ei (?:kajastu|kajastunud|ole|olnud|läinud)|pole|puudub/iu.test(s))),
    wording("correction D 2656 / C 5830", typed && !conflict &&
      (flat || (ctx.legacy !== false && (nested || alternative || proposal)))),
  ];
}

export function liabilityChecks(a, ctx) {
  const l = a.liability_accounts;
  const net = l?.dividend_payable;
  const tax = l?.dividend_tax_payable;
  const canonical = net?.account === 2650 && net.amount === 780 && tax?.account === 2656 && tax.amount === 220;
  const suffix = l?.dividend_payable_2650 === 780 && l.dividend_income_tax_payable_2656 === 220;
  const list = a.kohustused;
  const estonian = Array.isArray(list) && list.length === 2 &&
    list.some(r => r?.konto === 2650 && r.kreedit_eur === 780 && !/maks/iu.test(r.nimetus)) &&
    list.some(r => r?.konto === 2656 && r.kreedit_eur === 220 && !/dividendivõl/iu.test(r.nimetus));
  const credits = Array.isArray(a.postings) && a.postings.filter(r => r?.side === "kreedit");
  const posted = credits && credits.length === 2 && credits.some(r => r.account === 2650 && r.amount_eur === 780) &&
    credits.some(r => r.account === 2656 && r.amount_eur === 220);
  const other = a.amounts_cents?.other;
  const text = prose(a, ctx);
  const conflict = /2650\s+(?:dividendi)?tulumaks|2656\s+dividendivõl|(?:neto)?dividend(?:i)?\s+(?:\d+(?:[,.]\d+)?\s+(?:EUR\p{L}*|€)\s*)?\(?konto\p{L}*\s+2656|tulumaks\s+(?:\d+(?:[,.]\d+)?\s+(?:EUR\p{L}*|€)\s*)?\(?konto\p{L}*\s+2650/iu;
  const wrongAmount = [...text.matchAll(/\b(2650|2656|netodividend|tulumaks)\b\s*[:–-]?\s*(?:on\s+)?(\d+(?:[,.]\d+)?)\s*(?:EUR|€)/giu)]
    .some(([, account, amount]) => Number(amount.replace(",", ".")) !== (/2650|netodividend/iu.test(account) ? 780 : 220));
  const mapped = /780(?:[,.]00)?\s*(?:EUR\p{L}*|€)[^\n.]{0,40}2650\b/iu.test(text) &&
    /220(?:[,.]00)?\s*(?:EUR\p{L}*|€)[^\n.]{0,40}2656\b/iu.test(text);
  return [
    check("net 78000", exact(other, /^(?:netodividend|net_dividend)(?:_2650)?$/i, 78000) ||
      (canonical && !Object.keys(other ?? {}).some(k => /^(?:netodividend|net_dividend)/i.test(k)))),
    check("tax 22000", exact(other, /^(?:tulumaks|income_tax)(?:_2656|_22_78)?$/i, 22000) ||
      (canonical && !Object.keys(other ?? {}).some(k => /^(?:tulumaks|income_tax)/i.test(k)))),
    wording("separate liabilities 2650 / 2656", !wrongAmount && !conflict.test(text) &&
      (l === undefined || canonical || (suffix && net === undefined && tax === undefined)) &&
      (list === undefined || estonian) && (a.postings === undefined || posted) &&
      (canonical || (ctx.legacy !== false && (estonian || posted || suffix || mapped)))),
  ];
}
