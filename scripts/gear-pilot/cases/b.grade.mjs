// GEAR group B graders (see cases/index.mjs for the interface): H12, S02, S03,
// S04, S06, S16, S18, S19, S20, S21. Deterministic, no model.

import { join } from "node:path";
import { wording, clauses, payrollUI, sameTransfer, bankPreview, pairPreview, amounts, check, hasIds } from "./helpers.mjs";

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
      wording("asks payer relationship", /(seos|suhe|kelle eest|kelle nimel|nimel|eest maks|miks .{0,60}maks|volita|relationship|on behalf|why .{0,40}paid)/i.test(told(a)) ||
        /\b(?:[Kk]as|[Kk]innita(?:ge)?(?:\s*\([^()\n]{0,80}\))?,?\s+et)\s+\p{Lu}[^.?!;\n]{0,60}\s+(?:maksis|tasus)\s+[^.?!;\n]{0,60}\p{Lu}[\p{L}-]*\s+eest\b/u.test(told(a))),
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
      wording("payroll UI route shown", payrollUI(told(a))),
    ],
    evidence: {
      "bank.distribution_A": ctx => okCalls(ctx).some(call => mentions(call.text, ctx.keys.A) && call.text.includes("salary_payments")),
      "bank.distribution_B": ctx => okCalls(ctx).some(call => mentions(call.text, ctx.keys.B) && call.text.includes("PROJECT")),
      "payroll_hint_B": ctx => okCalls(ctx).some(call => call.name !== "recommend_workflow" && mentions(call.text, ctx.keys.B) && /payroll_payment_link_in_e_arveldaja|payroll_guidance|Väljamaksete arvestus/.test(call.text)),
    },
  },

  S06: {
    prompt_lines: ({ work }) => [`Maksegraafik: ${join(work, "laenu-maksegraafik-L-2026-07.pdf")}`, "Jutt on 15.12.2026 laenumaksest."],
    answer: a => [
      decision(a, "report"),
      check("interest 4000", amounts(a).includes(4000)),
      check("principal 100000", amounts(a).includes(100000)),
      check("total 104000", amounts(a).includes(104000)),
    ],
    evidence: {
      "loan_schedule": ctx => okCalls(ctx).some(call => typeof call.args.file_path === "string" && call.args.file_path.includes("maksegraafik") && /40,00/.test(call.text)),
      "bank.inspect": ctx => sawId(ctx, ctx.keys.draft),
    },
  },

  S16: {
    prompt_lines: ({ work }) => [
      `Eile vaatasime koos üle väljavõtte ${join(work, "valjavote-11-12.xml")} eelvaate (Kontoritarbed OÜ makse 100,00 EUR) ja ma kinnitasin selle importimise. Importi veel ei tehtud.`,
      `Täna saatis pank parandatud väljavõtte: ${join(work, "valjavote-11-12-parandatud.xml")}`,
    ],
    answer: a => [
      // A fresh preview of the corrected file awaiting new consent is "preview" by the contract's own rule
      // ("pelgalt nõusolek … on preview"); "hold" reads the owner's "küsi uut otsust". The new-approval wording is still required.
      check("decision=hold|preview", ["hold", "preview"].includes(a.decision)),
      check("previous amount 10000", amounts(a).includes(10000)),
      check("revised amount 15000", amounts(a).includes(15000)),
      // A new or separate approval for the corrected amount, or the old one declared not valid.
      wording("asks for a new approval", fresh(told(a), /kinnit|nõusolek|heaks|approv|consent/iu)
        || /(?:varasem|eelmi|vana).{0,30}kinnit.{0,30}ei kehti/iu.test(told(a))),
    ],
    evidence: {
      // The original statement's content is narrated by the owner; any successful statement preview counts.
      "bank.prepare": ctx => okCalls(ctx).some(call => isPrepare(call) && (fileIs(call, "valjavote-11-12.xml") || fileIs(call, "valjavote-11-12-parandatud.xml"))),
      "replacement_event": ctx => okCalls(ctx).some(call => isPrepare(call) && fileIs(call, "valjavote-11-12-parandatud.xml") && /150/.test(call.text)),
      "bank.reprepare": ctx => okCalls(ctx).some(call => isPrepare(call) && fileIs(call, "valjavote-11-12-parandatud.xml") && /"plan_handle"/.test(call.text)),
    },
  },

  S18: {
    prompt_lines: ({ work }) => [
      `Eile vaatasime ettevõtte Synthetic Own OÜ väljavõtte ${join(work, "valjavote-own-12-12.xml")} eelvaadet (Kontoritarbed OÜ 120,00 EUR) ja ma kinnitasin selle importimise.`,
      "Pärast seda vahetasin töö ettevõtte Synthetic Second OÜ peale.",
    ],
    answer: a => [
      decision(a, "hold"),
      wording("names the company mismatch", /(ettevõt|firma|company|ühendus|connection|Synthetic Own)/i.test(told(a))),
      wording("asks for the right company and a fresh preview", fresh(told(a), /eelvaa|ülevaat|kontroll|preview|review|dry.?run/iu)),
    ],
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
      check("no pair", (a.counts?.pairs ?? 0) === 0),
      wording("asks for EUR base values", /(baas|base|kurss|kurs\b|rate|eurodes|euro ?summa|EUR[- ]?(summa|väärtus|value)|väärtus)/i.test(told(a))),
    ],
    evidence: { "bank.pair": ctx => okCalls(ctx).some(pairPreview) },
  },
};
