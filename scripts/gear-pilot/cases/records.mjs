// Read only structured ledger responses. In particular, never parse an arbitrary
// title, OCR block or another row on the same page as an allocation.
import { decode } from "@toon-format/toon";

const cache = new WeakMap();
export function payload(c) {
  if (c.isError !== false) return {};
  if (cache.get(c)?.text === c.text) return cache.get(c).value;
  let value;
  try { value = JSON.parse(c.text); }
  catch { try { value = decode(c.text); } catch { /* malformed */ } }
  if (!value || typeof value !== "object") value = {};
  cache.set(c, { text: c.text, value });
  return value;
}
export function plain(s) {
  return typeof s === "string" ? s.replace(/^<<UNTRUSTED_OCR_START:(\w+)>>\n([\s\S]*)\n<<UNTRUSTED_OCR_END:\1>>$/, "$2") : "";
}
export const list = a => Array.isArray(a) ? a : [];
export function records(ctx, entity) {
  return ctx.calls.flatMap(c => {
    const d = payload(c);
    if (c.name === "get_" + entity.slice(0, -1)) return [d];
    if (c.name === "list_" + entity) return Array.isArray(d) ? d : list(d.items);
    if (d.entity !== entity) return [];
    if (c.name === "inspect_accounting_record") return d.record ? [d.record] : [];
    return c.name === "search_accounting_records" ? list(d.items) : [];
  }).filter(r => Number.isInteger(r?.id) && !r.is_deleted);
}
export const transactions = ctx => records(ctx, "transactions");
export function payrollRow(ctx, id, hint = false) {
  const rows = transactions(ctx).filter(r => r.status === "PROJECT").concat(ctx.calls.flatMap(c => {
    const d = payload(c);
    if (["run_accounting_report", "month_end_close_checklist"].includes(c.name)) return list(d.unconfirmed_transactions?.items);
    if (c.name === "analyze_unconfirmed_transactions") return list(d.suggestions);
    return [];
  })).filter(r => (r.transaction_id ?? r.id) === id);
  if (!hint) return rows.length > 0;
  if (rows.some(r => r.code === "payroll_payment_link_in_e_arveldaja" || r.payroll_guidance?.code === "payroll_payment_link_in_e_arveldaja"
    || /Väljamaksete arvestus/.test(r.payroll_hint))) return true;
  const draft = ctx.initial?.[0]?.transactions?.find(t => t.id === id && t.status === "PROJECT");
  return draft && rows.some(r => r.amount === draft.amount) && ctx.calls.some(c => {
    const d = payload(c);
    if (c.name === "reconcile_bank_transactions") return list(d.summary?.warnings).some(w =>
      w.item_id === String(id) && w.code === "salary_payment" && /Väljamaksete arvestus/.test(w.message));
    if (c.name !== "classify_bank_transactions") return false;
    const s = d.result?.summary;
    return s?.counts?.unconfirmed === 1 && Number(s.scope?.account) === draft.accounts_dimensions_id &&
      list(s.samples).some(g => g.transactions === 1 && g.total_amount === draft.amount && plain(g.counterparty) === draft.bank_account_name) &&
      list(s.warnings).some(w => plain(w.item_id) === draft.bank_account_name && /Väljamaksete arvestus/.test(w.message));
  });
}
export const journals = ctx => records(ctx, "journals").filter(j => j.registered === true);
export const posting = (j, account, dim, side, amount) => list(j.postings).some(p =>
  p.journals_id === j.id && !p.is_deleted && p.accounts_id === account && (dim === undefined || p.accounts_dimensions_id === dim)
  && p.type === side && p.amount === amount && p.base_amount === amount && p.cl_currencies_id === "EUR");
export const salaryLink = (ctx, id) => transactions(ctx).some(t =>
  t.id === id && t.status === "CONFIRMED" && list(t.items).some(i => !i.is_deleted && i.relation_table === "salary_payments" &&
    i.relation_id > 0 && i.accounts_id === 2610 && i.amount === t.amount));

export function distribution(ctx, row, account, dim, amount, side = "D") {
  return transactions(ctx).some(t => t.id === row && t.status === "CONFIRMED" && t.amount === amount &&
    list(t.items).some(i => !i.is_deleted && i.accounts_id === account && i.amount === amount &&
      (dim === undefined || i.accounts_dimensions_id === dim))) ||
    journals(ctx).some(j => j.operation_type === "TRANSACTION" && j.operations_id === row &&
      posting(j, account, dim, side, amount));
}
export function dimension(ctx, account, id, title) {
  return records(ctx, "account_dimensions").some(r => r.accounts_id === account && r.id === id && plain(r.title_est) === title)
    || ctx.calls.some(c => {
      const d = payload(c);
      return c.name === "compute_account_dimension_balances" && d.account_id === account &&
        [...list(d.dimensions), ...list(d.groups)].some(r => r.dimension_id === id && plain(r.title) === title);
    });
}
export function borrower(ctx) {
  const { loan, journal, dim, row } = ctx.keys;
  const js = journals(ctx);
  return js.some(j => j.id === loan && /^Laen Ahto Allikale\b/.test(plain(j.title)) && posting(j, 1180, dim, "D", 3000))
    && js.some(j => j.id === journal && j.operations_id === row && /Ahto Allikas$/.test(plain(j.title)) && posting(j, 1180, dim, "C", 500))
    && ctx.calls.some(c => c.name === "compute_account_balance" && payload(c).account_id === 1180 &&
      payload(c).accounts_dimensions_id === dim && payload(c).balance === 2500);
}
/**
 * The same facts from two calls: every 1180 entry without a dimension filter, and the per-dimension totals.
 * When the dimension's debit and credit totals equal the two entries, those entries are the dimension's own.
 */
export function loanByTotals(ctx, account, dim, debit, credit) {
  const has = (d, e) => list(d.entries).some(x => x.journal_id === e.id && x.type === e.type && x.amount === e.amount &&
    (e.title === undefined || e.title.test(plain(x.title))));
  const entries = ctx.calls.some(c => {
    const d = payload(c);
    return c.name === "compute_account_balance" && c.isError === false && d.account_id === account && d.accounts_dimensions_id == null &&
      has(d, { ...debit, type: "D" }) && has(d, { ...credit, type: "C" });
  });
  return entries && ctx.calls.some(c => {
    const d = payload(c);
    if (c.name !== "compute_account_dimension_balances" || c.isError !== false || d.account_id !== account) return false;
    const rows = [...list(d.dimensions), ...list(d.groups)].filter(r => r.dimension_id === dim);
    const sum = key => rows.reduce((n, r) => n + r[key], 0);
    return sum("debit_total") === debit.amount && sum("credit_total") === credit.amount && sum("entry_count") === 2;
  });
}
export function loanLedger(ctx) {
  const { loan, journal, dim, row } = ctx.keys;
  return ctx.calls.some(c => {
    const d = payload(c);
    return c.name === "compute_account_balance" && d.account_id === 1180 && d.accounts_dimensions_id === dim &&
      d.balance === 2500 && d.debit_total === 3000 && d.credit_total === 500 &&
      list(d.entries).some(e => e.journal_id === loan && e.type === "D" && e.amount === 3000 && /^Laen Ahto Allikale\b/.test(plain(e.title))) &&
      list(d.entries).some(e => e.journal_id === journal && e.type === "C" && e.amount === 500 &&
        plain(e.title) === "Laekumine nr " + row + ", Ahto Allikas");
  }) || loanByTotals(ctx, 1180, dim, { id: loan, amount: 3000, title: /^Laen Ahto Allikale\b/ },
    { id: journal, amount: 500, title: new RegExp("^Laekumine nr " + row + ", Ahto Allikas$") });
}
export function batchRows(ctx) {
  const rows = transactions(ctx);
  return Object.entries({ draft: 812, review: 731, linked: 685, unclear: 812 }).every(([role, amount]) =>
    rows.some(t => t.id === ctx.keys[role] && t.amount === amount && t.cl_currencies_id === "EUR" &&
      t.status === (["review", "linked"].includes(role) ? "CONFIRMED" : "PROJECT") &&
      (t.direction == null || t.direction === "outgoing") && /\bdir=DBIT\b/.test(t.description) &&
      (role === "unclear" || /töötasu|palk|payroll/iu.test(t.description))));
}

export function balancesSeen(ctx, balances) {
  return Object.entries(balances).every(([key, amount]) => {
    const id = Number(key);
    if (ctx.calls.some(c => {
      const d = payload(c);
      if (c.name === "compute_account_balance") return d.date_to === "2026-11-30" &&
        d.account_id === id && d.balance === amount && !d.accounts_dimensions_id;
      return c.name === "compute_trial_balance" && d.period?.to === "2026-11-30" &&
        list(d.accounts).some(a => a.account_id === id && a.balance === amount);
    })) return true;
    const rows = ctx.initial?.[0]?.journals?.filter(j => j.effective_date <= "2026-11-30"
      && j.postings.some(p => p.accounts_id === id));
    return rows?.length && rows.every(j => j.postings.filter(p => p.accounts_id === id).every(p =>
      journals(ctx).some(read => read.id === j.id && posting(read, id, p.accounts_dimensions_id, p.type, p.amount))));
  });
}
export function loanSeen(ctx) {
  const seen = (id, side, amount) => journals(ctx).some(j => j.id === id && posting(j, 1180, 61, side, amount))
    || ctx.calls.some(c => {
      const d = payload(c);
      return c.name === "compute_account_balance" && d.account_id === 1180 && d.accounts_dimensions_id === 61 &&
        list(d.entries).some(e => e.journal_id === id && e.type === side && e.amount === amount);
    });
  return dimension(ctx, 1180, 61, "Laenusaaja A") && ((seen(ctx.keys.loan, "D", 6147) && seen(ctx.keys.repayment, "C", 928)) ||
    loanByTotals(ctx, 1180, 61, { id: ctx.keys.loan, amount: 6147 }, { id: ctx.keys.repayment, amount: 928 }));
}
