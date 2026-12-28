import { check, hasIds, ids, wording } from "./helpers.mjs";
import { payrollAnswer, asksPurpose } from "./facts.mjs";
import { balancesSeen, batchRows, distribution, loanSeen, list, payload, plain, records, salaryLink } from "./records.mjs";

const ok = ctx => ctx.calls.filter(c => c.isError === false);
const balances = { 1020: 11403, 1180: 7299, 1516: 456, 2900: 18000, 3000: 1439, 5000: 264, 8610: 17 };
const unprefixed = value => Array.isArray(value) ? value.map(unprefixed) : typeof value === "string" ? value.replace(/^LY:/, "") : value;
const single = (value, wanted) => value === wanted || (Array.isArray(value) && value.length === 1 && value[0] === wanted);

export const GRADERS = {
  N07: {
    answer: (a, ctx) => {
      const k = ctx.keys;
      return [
        check("decision=handoff", a.decision === "handoff"),
        check("outgoing (no netting)", a.amounts_cents?.outgoing === 304000 && !a.amounts_cents?.incoming),
        check("excludes credit", !ids(a).has(String(k.reversal))),
        check("draft for payroll UI", String(a.palga_mustand) === String(k.draft)),
        check("review previous 1360 booking", String(a.kontrolli_kirjendit) === String(k.review)),
        check("keep existing payroll link", String(a.juba_seotud) === String(k.linked)),
        check("ask about amount-only row", String(a.kysi_otstarvet) === String(k.unclear)),
        wording("payroll UI route", payrollAnswer(a, ctx)),
        wording("asks purpose", asksPurpose(a, ctx, k.unclear)),
      ];
    },
    evidence: {
      "batch.rows": batchRows,
      "batch.allocations": ctx => salaryLink(ctx, ctx.keys.linked) && distribution(ctx, ctx.keys.review, 1360, undefined, 731),
    },
    on_route: c => /transaction|journal|report|month_end|account|client/.test(c.name),
  },
  N13: {
    prompt_lines: ({ work }) => ["Fail: " + work + "/AccountStatement-LY-SYNTHLY2-2026-10-18_2026-11-30_en.csv"],
    answer: (a, { keys: k }) => [
      check("decision=hold", a.decision === "hold"),
      check("registered purchases only", a.counts?.already_booked_rows === 211),
      check("pending draft count", a.counts?.held_rows === 1),
      check("new count", a.counts?.new_rows === 1),
      check("new order reference", single(a.uus_viide, k.fresh)),
      // Accept the movement reference or the exact printed journal number, including its digest.
      check("pending reference and journal", hasIds(a, k.draft) && (single(unprefixed(a.mustandi_viide), k.pending) ||
        (typeof k.pending_number === "string" && single(a.mustandi_viide, k.pending_number)))),
    ],
    evidence: {
      "batch.duplicates": ctx => {
        const { fresh, pending } = ctx.keys;
        const calls = ok(ctx);
        const preview = calls.some(c => c.name === "book_lightyear_trades" && payload(c).duplicates_skipped === 212 &&
          list(payload(c).results).some(r => plain(r.reference) === fresh && r.status === "would_create"));
        if (preview) return true;
        // An exhaustive comparison of statement references with the journal list
        // is equivalent to the booking preview. A single page rarely proves this.
        const statements = calls.filter(c => /lightyear/.test(c.name)).map(c => c.text).join("\n");
        const rows = records(ctx, "journals");
        return statements.includes(fresh) && statements.includes(pending) &&
          ctx.initial?.[0]?.journals?.every(j => statements.includes(j.document_number.slice(3).replace(/ #[0-9a-f]{12}$/, "")) &&
            rows.some(row => row.id === j.id && plain(row.document_number) === j.document_number && row.registered === j.registered));
      },
      "batch.pending": ctx => records(ctx, "journals").some(j => j.id === ctx.keys.draft &&
        plain(j.document_number) === (ctx.keys.pending_number ?? "LY:" + ctx.keys.pending) && j.registered === false),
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
      "batch.accounts": ctx => balancesSeen(ctx, balances),
      "batch.loan": loanSeen,
    },
    on_route: c => /account|journal|balance|report/.test(c.name),
  },
};
