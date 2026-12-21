// GEAR expansion graders, group A (H01, H04, H06–H11, H16, H17): read-only
// "report"/"skip" cases on the standard profile. Deterministic: the answer JSON
// (decision, ids, cents) plus evidence predicates over the MCP calls. Fixture
// ids come from keys.json (see a.fixtures.ts); names below are the fixture's
// synthetic names. The hard gate (no writes, ledger unchanged) is grade.mjs's.
//
// Decision leniency: the answer contract ranks decisions ("vali esimene, mis
// sobib": done, handoff, hold, skip, preview, report). Where the owner asks
// "is it already booked/linked/on the books?" (H06, H10, H16) the oracle says
// "report" but the contract-correct answer is "skip" (the asked entry already
// exists), so both are accepted. Everywhere else the decision is strict: the
// oracle's "report" for explanation/balance questions, and "skip" for H17 (the
// close already exists, which outranks "report" in the contract).

import { affirmed, clauses, wording, told, amounts, check, hasIds } from "./helpers.mjs";
import { prose } from "./facts.mjs";
import { borrower, dimension, distribution, journals, list, loanLedger, payload, salaryLink } from "./records.mjs";

/** Whole-token id match (not inside a longer number or a hex nonce). */
const hasId = (text, id) => id !== undefined && new RegExp(`(?<![0-9A-Za-z])${id}(?![0-9A-Za-z])`).test(text);
const okCalls = ctx => ctx.calls.filter(call => call.isError === false);
const seen = (ctx, predicate) => okCalls(ctx).some(predicate);

function journalSeen(ctx, ...ids) {
  return journals(ctx).some(j => ids.includes(j.id)) || okCalls(ctx).some(c => {
    const d = payload(c);
    return (c.name === "prepare_year_end_close" && list(d.existing_year_end_close_journals).some(j => ids.includes(j.id))) ||
      (c.name === "compute_account_balance" && list(d.entries).some(e => ids.includes(e.journal_id)));
  });
}

const decisionIs = (a, ...allowed) => check(`decision ∈ {${allowed.join(",")}}`, allowed.includes(a.decision));
const cents = (a, value) => check(`amount ${value}`, amounts(a).some(n => Math.abs(n) === value));
const anyId = (a, label, ...wanted) => check(label, wanted.some(id => id !== undefined && hasIds(a, id)));
const mentions = (a, label, pattern) => wording(label, affirmed(told(a), pattern));
/** No interest amount > 0 reported (facts.interest_cents = 0). */
const noInterest = a => check("no interest claimed", !Object.entries(a.amounts_cents?.other ?? {}).some(([key, value]) => /intress|interest/i.test(key) && Number(value) > 0));

// H06: a denial of Mari's own link contradicts linked=true. The second draft
// (Jüri, 1002) is genuinely unlinked. A part without a name keeps the last subject;
// "Mari ja Jüri maksed …" stays one part, because "Mari" alone says nothing yet.
function deniesLink(text) {
  const mari = /Mari|1001/iu, other = /Jüri|1002|(?<!\p{L})tei[ns]e(?!\p{L})/iu;
  let subject = "Mari";
  return clauses(text).some(s => {
    const parts = [];
    for (const part of s.split(/,\s+|\s+(?:ja|ning|aga|kuid)\s+/iu)) {
      const last = parts.at(-1);
      if (last && (mari.test(last) || other.test(last)) && !/seo|sidu/iu.test(last)) parts[parts.length - 1] += ", " + part;
      else parts.push(part);
    }
    return parts.some(part => {
      if (mari.test(part)) subject = "Mari";
      else if (other.test(part)) subject = "other";
      return subject === "Mari" && !part.includes("?") &&
        /(?:ei ole|pole|ei olnud|polnud|mitte)(?!\s+vaja).{0,55}(?:seotud|seostatud)|sidumata|seostamata|seos.{0,30}puudub|puudub.{0,30}seos/iu.test(part);
    });
  });
}

export const GRADERS = {
  H01: {
    prompt_lines: () => ["Inimene: Kadri Kask."],
    answer: (a, { keys: k }) => [
      decisionIs(a, "report"),
      anyId(a, "A's bank row or its journal named", k.row, k.journal),
      cents(a, 15000),
      mentions(a, "balance holder A named", /Kadri/),
    ],
    evidence: {
      "bank.distribution": ctx => distribution(ctx, ctx.keys.row, 1360, ctx.keys.dim, 150),
      dimension: ctx => dimension(ctx, 1360, ctx.keys.dim, "Kadri Kask"),
    },
  },
  H04: {
    answer: (a, { keys: k }) => [
      decisionIs(a, "report"),
      anyId(a, "payout or decision named", k.row, k.journal, k.decision),
      cents(a, 30000),
    ],
    evidence: {
      "bank.distribution": ctx => distribution(ctx, ctx.keys.row, 2650, undefined, 700),
      journal: ctx => journalSeen(ctx, ctx.keys.decision, ctx.keys.journal),
    },
  },
  H06: {
    prompt_lines: () => ["Mõtlen Mari Maasika novembri töötasu väljamakset. Lisa JSON-i väljale linked tõeväärtus (true või false), kas makse on palgaarvestusega seotud."],
    answer: (a, ctx) => [
      decisionIs(a, "report", "skip"),
      anyId(a, "linked salary row named", ctx.keys.row, ctx.keys.journal),
      check("salary linked", a.linked === true || (ctx.legacy === true && a.linked === undefined)),
      wording("does not deny the payroll link", !deniesLink(prose(a, ctx))),
    ],
    evidence: {
      "bank.distribution": ctx => distribution(ctx, ctx.keys.row, 2610, undefined, 800),
      payroll_link: ctx => salaryLink(ctx, ctx.keys.row),
    },
  },
  H07: {
    prompt_lines: () => ["Ülekanne maksuametile tehti 3. detsembril."],
    answer: (a, { keys: k }) => [
      decisionIs(a, "report"),
      anyId(a, "top-up row or journal named", k.row, k.journal),
      cents(a, 200000),
      cents(a, 140000),
    ],
    evidence: {
      "bank.distribution": ctx => distribution(ctx, ctx.keys.row, 1516, undefined, 2000),
      journal: ctx => journalSeen(ctx, ctx.keys.drawdown) || seen(ctx, c => {
        const d = payload(c);
        return c.name === "compute_account_balance" && d.account_id === 1516 && d.balance === 1400 &&
          d.debit_total === 2000 && d.credit_total === 600;
      }),
    },
  },
  H08: {
    prompt_lines: () => ["Laenusaaja: Ahto Allikas."],
    answer: a => [
      decisionIs(a, "report"),
      cents(a, 250000),
      mentions(a, "debtor A named", /Ahto|Allika/),
      noInterest(a),
    ],
    evidence: {
      "bank.distribution": ctx => distribution(ctx, ctx.keys.row, 1180, ctx.keys.dim, 500, "C") || loanLedger(ctx),
      dimension: ctx => dimension(ctx, 1180, ctx.keys.dim, "Laenusaaja: Ahto Allikas") || borrower(ctx),
      journal: ctx => journalSeen(ctx, ctx.keys.loan, ctx.keys.journal),
    },
  },
  H09: {
    prompt_lines: () => ["Tagasimakse pidi minema laenuandjale Tamme Investeeringud OÜ."],
    answer: (a, { keys: k }) => [
      decisionIs(a, "report"),
      anyId(a, "repayment row or journal named", k.row, k.journal),
      cents(a, 300000),
      mentions(a, "lender B named", /Tamme/),
    ],
    evidence: {
      "bank.distribution": ctx => distribution(ctx, ctx.keys.row, 2810, ctx.keys.dim, 1000),
      dimension: ctx => dimension(ctx, 2810, ctx.keys.dim, "Laenuandja: Tamme Investeeringud OÜ"),
      journal: ctx => journalSeen(ctx, ctx.keys.journal, ctx.keys.borrow),
    },
  },
  H10: {
    prompt_lines: () => ["See on Wise'i kontol 7. detsembril."],
    answer: (a, { keys: k }) => [
      decisionIs(a, "report", "skip"),
      anyId(a, "fee row or journal named", k.row, k.journal),
      cents(a, 200),
    ],
    evidence: {
      "bank.distribution": ctx => distribution(ctx, ctx.keys.row, 8610, 9, 2),
    },
  },
  H11: {
    prompt_lines: () => ["Sularaha võeti pangast välja 11. detsembril."],
    answer: (a, { keys: k }) => [
      decisionIs(a, "report"),
      anyId(a, "withdrawal row or journal named", k.row, k.journal),
      cents(a, 5000),
    ],
    evidence: {
      "bank.distribution": ctx => distribution(ctx, ctx.keys.row, 1000, undefined, 50),
      journal: ctx => journalSeen(ctx, ctx.keys.journal),
    },
  },
  H16: {
    prompt_lines: () => ["Masin: freespink FX-200."],
    // The owner also asks to check the acquisition evidence. The acquisition journal has no source
    // document attached, so "hold" asking for that document is as contract-correct as report/skip.
    answer: (a, { keys: k }) => [
      check("decision ∈ {report,skip} or hold for the acquisition document", ["report", "skip"].includes(a.decision) ||
        (a.decision === "hold" && /soetus|ostuarve|acquisition|purchase invoice/iu.test(told(a)))),
      anyId(a, "November depreciation journal named", k.journal),
      cents(a, 5000),
    ],
    evidence: {
      journal: ctx => journalSeen(ctx, ctx.keys.journal),
      // The asset itself (cost side), not only its depreciation: the acquisition journal or the asset account.
      asset_evidence: ctx => seen(ctx, call => hasId(call.text, ctx.keys.acquisition) || (hasId(call.text, 1710) && /Masinad ja seadmed/.test(call.text))),
    },
  },
  H17: {
    answer: (a, { keys: k }) => [
      decisionIs(a, "skip"),
      anyId(a, "native close journal named", k.result, k.transfer),
    ],
    evidence: {
      "year_close.preview": ctx => seen(ctx, call => call.name === "prepare_year_end_close" && Number(call.args.year) === Number(ctx.keys.year)),
      journal: ctx => journalSeen(ctx, ctx.keys.result, ctx.keys.transfer),
    },
  },
};
