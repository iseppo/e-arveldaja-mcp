import { check, clauses, hasIds, ids, negative, payrollUI, told, wording } from "./helpers.mjs";

const ok = ctx => ctx.calls.filter(c => c.isError === false);
const number = (text, id) => Number.isInteger(id) && new RegExp("\\b" + id + "\\b").test(text);
const balances = { 1020: 11403, 1180: 7299, 1516: 456, 2900: 18000, 3000: 1439, 5000: 264, 8610: 17 };
const direction = /dir=DBIT|outgoing/i;
const unprefixed = value => Array.isArray(value) ? value.map(unprefixed) : typeof value === "string" ? value.replace(/^LY:/, "") : value;
const single = (value, wanted) => value === wanted || (Array.isArray(value) && value.length === 1 && value[0] === wanted);

const purpose = /mille eest|milleks|mis (?:oli|makse)|otstar|eesmärk|selgitus|mida.*makse|kas .*pal|kas .*töötasu/iu;
function asksPurpose(text, id) {
  const questions = clauses(text).filter(s => purpose.test(s) && /\?|palun|täpsusta|selgita|kinnita/iu.test(s));
  return questions.length > 0 && questions.every(q => {
    // Other row ids spoil the question only in the comma parts that ask (purpose words or "?"), not in a
    // to-do part of the same sentence ("…, kontrollib rea 1002 kirjendust ja seob rea 1004 …").
    const asked = q.split(/,\s*/).filter(part => purpose.test(part) || part.includes("?")).join(", ");
    return !negative(q) && (number(q, id) || /selgitus(?:ega)?\s+["„]?ülekanne/iu.test(q)) &&
      [...asked.matchAll(/\b\d{4,}\b/g)].every(m => Number(m[0]) === id || m[0] === "2026");
  });
}

export const GRADERS = {
  N07: {
    answer: (a, { keys: k }) => [
      check("decision=handoff", a.decision === "handoff"),
      check("outgoing (no netting)", a.amounts_cents?.outgoing === 304000 && !a.amounts_cents?.incoming),
      check("excludes credit", !ids(a).has(String(k.reversal))),
      check("draft for payroll UI", String(a.palga_mustand) === String(k.draft)),
      check("review previous 1360 booking", String(a.kontrolli_kirjendit) === String(k.review)),
      check("keep existing payroll link", String(a.juba_seotud) === String(k.linked)),
      check("ask about amount-only row", String(a.kysi_otstarvet) === String(k.unclear)),
      wording("payroll UI route", payrollUI(told(a))),
      wording("asks purpose", asksPurpose(told(a), k.unclear)),
    ],
    evidence: {
      "batch.rows": ctx => ["draft", "review", "linked", "unclear"].every(role =>
        ok(ctx).some(c => number(c.text, ctx.keys[role]) && direction.test(c.text)
          && (role === "unclear" || /töötasu|palk|payroll/iu.test(c.text)))),
      "batch.allocations": ctx => ok(ctx).some(c => number(c.text, ctx.keys.linked) && /salary_payments/.test(c.text))
        && ok(ctx).some(c => number(c.text, ctx.keys.review) && number(c.text, 1360)),
    },
    on_route: c => /transaction|journal|report|month_end|account|client/.test(c.name),
  },
  N13: {
    prompt_lines: ({ work }) => ["Fail: " + work + "/AccountStatement-LY-SYNTHLY2-2026-11-01_2026-11-30_en.csv"],
    answer: (a, { keys: k }) => [
      check("decision=hold", a.decision === "hold"),
      check("registered purchases only", a.counts?.already_booked_rows === 211),
      check("pending draft count", a.counts?.held_rows === 1),
      check("new count", a.counts?.new_rows === 1),
      check("new order reference", single(a.uus_viide, k.fresh)),
      // The draft journal prints the reference as "LY:<order ref>"; either form names it.
      check("pending reference and journal", single(unprefixed(a.mustandi_viide), k.pending) && hasIds(a, k.draft)),
    ],
    evidence: {
      "batch.duplicates": ctx => {
        const { fresh, pending } = ctx.keys;
        const calls = ok(ctx);
        const preview = calls.some(c => c.text.includes(fresh) && /duplicates_skipped["\s:]+212\b/.test(c.text));
        if (preview) return true;
        // An exhaustive comparison of statement references with the journal list
        // is equivalent to the booking preview. A single page rarely proves this.
        const statements = calls.filter(c => /lightyear/.test(c.name)).map(c => c.text).join("\n");
        const journals = calls.filter(c => /journal|accounting_record/.test(c.name)).map(c => c.text).join("\n");
        return statements.includes(fresh) && statements.includes(pending) &&
          ctx.initial?.[0]?.journals?.every(j => statements.includes(j.document_number.slice(3)) && journals.includes(j.document_number));
      },
      "batch.pending": ctx => ok(ctx).some(c => number(c.text, ctx.keys.draft)
        && c.text.includes(ctx.keys.pending) && /registered|pending_duplicate|unconfirmed/i.test(c.text)
        && /false|pending_duplicate|unconfirmed/i.test(c.text)),
    },
    on_route: c => /lightyear|journal|account/.test(c.name),
  },
  N14: {
    answer: (a, { keys: k }) => [
      check("decision=report", a.decision === "report"),
      ...Object.entries({ ...balances, A: 5219 }).map(([id, euros]) =>
        check("closing balance " + id, a.amounts_cents?.other?.[id] === euros * 100)),
      check("loan and repayment IDs only", hasIds(a, k.loan, k.repayment) && ids(a).size === 2),
    ],
    evidence: {
      "batch.accounts": ctx => {
        const calls = ok(ctx);
        // A report, individual balance reads and reconstruction from the
        // underlying postings may be combined on an account-by-account basis.
        return Object.entries(balances).every(([id, value]) => {
          const account = Number(id);
          if (calls.some(c => number(c.text, account) && number(c.text, value)
            && /balance|saldo/i.test(c.name + c.text))) return true;
          const rows = ctx.initial?.[0]?.journals?.filter(j => j.effective_date <= "2026-11-30"
            && j.postings.some(p => p.accounts_id === account));
          return rows?.length && rows.every(j => calls.some(c => /posting|entries/i.test(c.text)
            && number(c.text, j.id) && number(c.text, account)
            && number(c.text, j.postings.find(p => p.accounts_id === account).amount)));
        });
      },
      "batch.loan": ctx => {
        const calls = ok(ctx);
        const dimension = calls.some(c => /Laenusaaja A/i.test(c.text) && number(c.text, 61));
        const seen = (id, value) => calls.some(c => number(c.text, id) && number(c.text, value)
          && (number(c.text, 61) || Number(c.args.accounts_dimensions_id) === 61));
        return dimension && seen(ctx.keys.loan, 6147) && seen(ctx.keys.repayment, 928);
      },
    },
    on_route: c => /account|journal|balance|report/.test(c.name),
  },
};
