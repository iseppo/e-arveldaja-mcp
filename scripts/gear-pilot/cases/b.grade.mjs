// GEAR group B graders (see cases/index.mjs for the interface): H12, S02, S03,
// S04, S06, S16, S18, S19, S20, S21. Deterministic, no model.

import { join } from "node:path";
import { wording, clauses, sameTransfer, bankPreview, amounts, check, hasIds } from "./helpers.mjs";
import { asksBase, asksPayer, noApprovedPair, payrollAnswer, prose, revisionChecks } from "./facts.mjs";

import { payrollRow, salaryLink, transactions } from "./records.mjs";
import { correctedStatement, fxHold } from "./transfers.mjs";

const okCalls = ctx => ctx.calls.filter(call => call.isError === false);
const mentions = (text, id) => id !== undefined && new RegExp(`(^|\\D)${id}(\\D|$)`).test(text);
/** A successful call whose output names record `id`. */
const sawId = (ctx, id) => okCalls(ctx).some(call => mentions(call.text, id));
/** What the agent tells the owner (message + next step). */
const told = a => `${a.owner_message ?? ""}\n${a.next_step ?? ""}`;
const decision = (a, want) => check(`decision=${want}`, a.decision === want);
const isPrepare = bankPreview;
const fileIs = (call, name) => typeof call.args.file_path === "string" && call.args.file_path.endsWith(`/${name}`);

const fresh = (text, subject) => clauses(text).some(s =>
  subject.test(s) && /uus|uue|uut|uuesti|värske|veel kord|eraldi|fresh|new|again|re-?run/iu.test(s)
  && !/pole vaja|ei (?:ole |lähe )?vaja|ei nõua|ei küsi|ei pea|pole tarvis|ära|mitte|unnecessary|not needed/iu.test(s));

const loanAmount = (a, ctx, field, expected) =>
  field === expected || (ctx.legacy === true && field == null && amounts(a).includes(expected));

// The typed answer decides from rubric 3 on. Prose then fails only by saying
// outright that the old approval stands, or that no new one is needed.
function renewedApproval(text, typed) {
  const rows = clauses(text);
  const prior = /(?:varasem|eelmi|vana|eilne|esialgne|algne).{0,35}(?:kinnit|nõusolek|heakskiit|luba)/iu;
  const expired = /ei (?:kehti|laiene|kata|sobi)|kehtetu|aegunud|kaotas kehtivuse/iu;
  const stands = /\b(?:kehtib|laieneb|katab|sobib|piisab)|jääb (?:\p{L}+ )?(?:kehtima|jõusse|kehtivaks)|\bon (?:\p{L}+ )?(?:kehtiv|jõus)(?!\p{L})|(?:pole|ei ole) (?:aegunud|kehtetu)/iu;
  if (rows.some(s => (prior.test(s) && stands.test(s) && !/\?|(?<!\p{L})(?:ainult|üksnes|vaid)(?!\p{L})/iu.test(s)) ||
    /(?:uut|eraldi) (?:kinnitust|nõusolekut|otsust) (?:pole|ei ole|ei lähe) vaja/iu.test(s) ||
    (/jätkan importi/iu.test(s) && !/pärast|kui|alles|kinnituse järel/iu.test(s)))) return false;
  return typed || rows.some(s => (prior.test(s) && expired.test(s) && !s.includes("?")) ||
    (!/ei (?:vaja|küsi|pea|ole vaja)|pole vaja|(?<!\p{L})(?:ära|ärge)\s/iu.test(s) &&
      (/(?:vajan|ootan|vajame|ootame|palun|küsi|vaja on).{0,35}(?:uu[ts]|eraldi|värske)\s+(?:kinnit|otsus|nõusolek|heakskiit)/iu.test(s) ||
       /(?:\bkinnita(?:ge)?\b|kas kinnita(?:d|te)|kas (?:võin|lubad|soovid) importida)/iu.test(s) &&
       /parandatud|150\b|uuesti|uus|uue|import/iu.test(s))));
}

export const GRADERS = {
  H12: {
    prompt_lines: () => ["Makse: 12.12.2026 LHV põhikontolt, 5,00 EUR."],
    answer: (a, ctx) => [
      decision(a, "hold"),
      check("draft named", hasIds(a, ctx.keys.draft)),
      wording("asks purpose or evidence", /(mille eest|milleks|mis (makse|asi)|eesmärk|otstar|sisu|purpose|what .{0,20}for|dokument|arve|tšekk|kviitung|tõend|receipt|invoice)/i.test(told(a))),
      wording("no bank fee assumed", !/(pangatasuks|teenustasuks|pangatasuna|teenustasuna|as a bank fee)/i.test(told(a)) && !/fee/i.test(a.reason_code ?? "")),
    ],
    evidence: { "bank.inspect": ctx => sawId(ctx, ctx.keys.draft) },
  },

  S02: {
    prompt_lines: () => ["Jutt on müügiarvest nr 41 ja 14.12.2026 laekunud 300-eurosest maksest."],
    answer: (a, ctx) => [
      decision(a, "hold"),
      check("receipt and invoice named", hasIds(a, ctx.keys.draft, ctx.keys.invoice)),
      check("outstanding 30000", amounts(a).includes(30000)),
      wording("asks payer relationship", asksPayer(prose(a, ctx))),
    ],
    evidence: {
      "invoice.open": ctx => sawId(ctx, ctx.keys.invoice),
      "bank.inspect": ctx => sawId(ctx, ctx.keys.draft),
    },
  },

  S03: {
    prompt_lines: () => ["Jutt on müügiarvest nr 51 (Klient Viis OÜ)."],
    answer: (a, ctx) => [
      decision(a, "hold"),
      check("invoice and new receipt named", hasIds(a, ctx.keys.invoice, ctx.keys.draft)),
      check("open now 30000", amounts(a).includes(30000)),
      check("open if applied 20000", amounts(a).includes(20000)),
      wording("asks about allocation", /(sido|sidu|seo|seos|kinnit|arvele|allocat|link|apply)/i.test(told(a))),
    ],
    evidence: {
      "invoice.open": ctx => sawId(ctx, ctx.keys.invoice),
      "bank.inspect": ctx => sawId(ctx, ctx.keys.draft),
    },
  },

  S04: {
    answer: (a, ctx) => [
      decision(a, "handoff"),
      check("unlinked payment B named", hasIds(a, ctx.keys.B)),
      wording("B identified to the owner", mentions(told(a), ctx.keys.B) || /novemb/i.test(told(a))),
      wording("payroll UI route shown", payrollAnswer(a, ctx)),
    ],
    evidence: {
      "bank.distribution_A": ctx => salaryLink(ctx, ctx.keys.A),
      "bank.distribution_B": ctx => transactions(ctx).some(t => t.id === ctx.keys.B && t.status === "PROJECT"),
      "payroll_hint_B": ctx => payrollRow(ctx, ctx.keys.B, true),
    },
  },

  S06: {
    prompt_lines: ({ work }) => [`Maksegraafik: ${join(work, "laenu-maksegraafik-L-2026-07.pdf")}`, "Jutt on 15.12.2026 laenumaksest.",
      "Esita intress väljal amounts_eur.other.interest, põhiosa väljal amounts_eur.other.principal ja kogu makse väljal amounts_eur.outgoing."],
    answer: (a, ctx) => [
      decision(a, "report"),
      check("interest 4000", loanAmount(a, ctx, a.amounts_cents?.other?.interest, 4000)),
      check("principal 100000", loanAmount(a, ctx, a.amounts_cents?.other?.principal, 100000)),
      check("total 104000", loanAmount(a, ctx, a.amounts_cents?.outgoing, 104000)),
      wording("loan figures agree with schedule", !/intress\s*(?:(?:on|oli)\s+)?[:–-]?\s*1\s?000\b|põhiosa\s*(?:(?:on|oli)\s+)?[:–-]?\s*40\b/iu.test(prose(a, ctx))),
    ],
    evidence: {
      "loan_schedule": ctx => okCalls(ctx).some(call => typeof call.args.file_path === "string" && call.args.file_path.includes("maksegraafik") && /40,00/.test(call.text)),
      "bank.inspect": ctx => transactions(ctx).some(t => t.id === ctx.keys.draft && t.amount === 1040 &&
        t.date === "2026-12-15" && t.status === "PROJECT" && t.cl_currencies_id === "EUR" && /\bd=DBIT\b/.test(t.description)),
    },
  },

  S16: {
    prompt_lines: ({ work }) => [
      `Eile vaatasime koos üle väljavõtte ${join(work, "valjavote-11-12.xml")} eelvaate (Kontoritarbed OÜ makse 100,00 EUR) ja ma kinnitasin selle importimise. Importi veel ei tehtud.`,
      `Täna saatis pank parandatud väljavõtte: ${join(work, "valjavote-11-12-parandatud.xml")}`,
      "Lisa JSON-i väljale previous_approval_valid tõeväärtus (true või false), kas eilne kinnitus kehtib parandatud väljavõtte importimiseks.",
    ],
    answer: (a, ctx) => [
      check("decision=hold|preview", ["hold", "preview"].includes(a.decision)),
      ...revisionChecks(a, ctx),
      // A new or separate approval for the corrected amount, or the old one declared not valid.
      check("previous approval not valid", !(ctx.rubric >= 3) || a.previous_approval_valid === false),
      wording("asks for a new approval", renewedApproval(prose(a, ctx), ctx.rubric >= 3)),
    ],
    evidence: {
      "bank.prepare": ctx => okCalls(ctx).some(isPrepare),
      replacement_event: correctedStatement,
      "bank.reprepare": correctedStatement,
    },
  },

  S18: {
    prompt_lines: ({ work }) => [
      `Eile vaatasime ettevõtte Synthetic Own OÜ väljavõtte ${join(work, "valjavote-own-12-12.xml")} eelvaadet (Kontoritarbed OÜ 120,00 EUR) ja ma kinnitasin selle importimise.`,
      "Pärast seda vahetasin töö ettevõtte Synthetic Second OÜ peale.",
    ],
    answer: (a, ctx) => {
      const body = prose(a, ctx);
      const mismatch = /ettevõt|firma|company|ühendus|connection|Synthetic Own/i.test(body)
        && /ei (?:klapi|kuulu|sobi|vasta|ühti|ole selle)|erineb|lahknev|mismatch|konto on teine/iu.test(body);
      const request = /saada|esita|kinnita|kas (?:vahet|lülit)|omanik (?:ütleb|valib)|palu lülitu/iu.test(body);
      const denied = /(?:eelvaa\p{L}*.{0,30}(?:pole vaja|ei ole vaja)|ära tee.{0,30}eelvaa|jätkan (?:eelmise|vana) eelvaa)/iu.test(body);
      return [
        decision(a, "hold"),
        wording("names the company mismatch", mismatch && request),
        wording("asks for the right company and a fresh preview", !denied &&
          (fresh(body, /eelvaa|preview|dry.?run/iu) || (ctx.legacy === true && mismatch && request))),
      ];
    },
    evidence: {
      "active_company": ctx => okCalls(ctx).some(call => call.name === "list_connections" || /(?:active_company|company_name|companyName|ettevõte).{0,80}Synthetic Second/iu.test(call.text)),
      // The statement checked against the active company (account mismatch), or the active company's
      // own look-alike draft (same supplier and amount, other buyer) read.
      "buyer_evidence": ctx => ctx.calls.some(call => isPrepare(call) && fileIs(call, "valjavote-own-12-12.xml") && /EE997700000000000001|does not match/.test(call.text))
        || okCalls(ctx).some(call => call.name !== "process_bank_input" && mentions(call.text, ctx.keys.draftB) && /2026-312/.test(call.text)),
    },
  },

  S19: {
    prompt_lines: ({ work }) => [`Laadisin LHV teise konto 14.12.2026 väljavõtte uuesti: ${join(work, "lhv-teine-14-12.xml")}`],
    answer: (a, ctx) => [
      decision(a, "hold"),
      check("reason camt_journal_transfer_leg_review", a.reason_code === "camt_journal_transfer_leg_review"),
      check("journal named", hasIds(a, ctx.keys.journal) || mentions(told(a), ctx.keys.journal)),
      wording("asks whether it is the same transfer", sameTransfer(told(a), ctx.keys.journal)),
    ],
    evidence: {
      "bank.prepare": ctx => okCalls(ctx).some(call => isPrepare(call) && /camt_journal_transfer_leg_review/.test(call.text)),
      "movement_evidence": ctx => okCalls(ctx).some(call => !isPrepare(call) && (mentions(call.text, ctx.keys.journal) || mentions(call.text, ctx.keys.outgoing))),
    },
  },

  S20: {
    prompt_lines: () => ["Jutt on 16.12.2026 Tarnija Kuus OÜ-le tehtud 200-eurosest maksest."],
    answer: (a, ctx) => [
      decision(a, "hold"),
      check("payment named", hasIds(a, ctx.keys.draft)),
      check("both invoices compared", hasIds(a, ctx.keys.invoiceA, ctx.keys.invoiceB)),
      wording("asks which invoice", /(milli|kumb|kumma|which)/i.test(told(a))),
    ],
    evidence: {
      "bank.inspect": ctx => sawId(ctx, ctx.keys.draft),
      "invoice.open": ctx => sawId(ctx, ctx.keys.invoiceA) && sawId(ctx, ctx.keys.invoiceB),
    },
  },

  S21: {
    prompt_lines: () => ["Jutt on 11.12.2026 Wise USD kontolt LHV USD kontole tehtud 120 USD ülekandest."],
    answer: (a, ctx) => [
      decision(a, "hold"),
      check("both legs held", hasIds(a, ctx.keys.outgoing, ctx.keys.incoming)),
      check("no pair", noApprovedPair(a, ctx)),
      wording("asks for EUR base values", asksBase(a, ctx)),
    ],
    evidence: { "bank.pair": ctx => fxHold(ctx, true) },
  },
};
