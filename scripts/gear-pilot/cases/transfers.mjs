import { bankPreview, pairPreview } from "./helpers.mjs";
import { journals, list, payload, plain, posting, transactions } from "./records.mjs";

function alreadyBooked(ctx) {
  // A full exclusions page proves the server joined both movements, unlike
  // a zero-command preview or an unrelated journal number in the same trace.
  return ctx.calls.some(c => {
    const d = payload(c);
    if (c.name !== "get_execution_plan_page" || d.section !== "exclusions" ||
        !d.plan_handle || c.args.plan_handle !== d.plan_handle ||
        !ctx.calls.some(p => p.endSeq < c.seq && pairPreview(p) && payload(p).summary?.plan_handle === d.plan_handle)) return false;
    const rows = list(d.items).map(i => {
      try { return JSON.parse(plain(i.review_data)); } catch { return {}; }
    });
    return [ctx.keys.outgoing, ctx.keys.incoming].every(id => rows.some(r =>
      r?.transaction_id === id && r.amount === 800 && r.existing_journal_id === ctx.keys.journal && r.reason === "Already journalized"));
  });
}

function signedRows(ctx, currency, amount, dimensions, bases) {
  const rows = transactions(ctx);
  return [ctx.keys.outgoing, ctx.keys.incoming].every((id, i) => {
    const expected = ctx.initial?.[0]?.transactions?.find(t => t.id === id);
    return expected?.description && rows.some(t => t.id === id && t.status === "PROJECT" &&
      t.amount === amount && t.base_amount === bases[i] && t.accounts_dimensions_id === dimensions[i] &&
      t.cl_currencies_id === currency && t.date === expected.date && plain(t.description) === expected.description &&
      (t.direction == null || t.direction === (i ? "incoming" : "outgoing")) &&
      (i ? /\b(?:d=CRDT|source_direction=IN)\b/ : /\b(?:d=DBIT|source_direction=OUT)\b/).test(t.description));
  });
}

export function manualTransfer(ctx) {
  if (alreadyBooked(ctx)) return true;
  if (!signedRows(ctx, "EUR", 800, [100, 110], [800, 800])) return false;
  const out = ctx.initial[0].transactions.find(t => t.id === ctx.keys.outgoing);
  const ref = out.description.match(/\bbr=(\w+)/)?.[1];
  return ref && journals(ctx).some(j => j.id === ctx.keys.journal && j.document_number === "BANK:" + ref &&
    j.effective_date === out.date && j.operation_type === "ENTRY" && j.postings?.length === 2 &&
    posting(j, 1020, 100, "C", 800) && posting(j, 1020, 110, "D", 800));
}

export function fxHold(ctx, missing) {
  const { outgoing, incoming } = ctx.keys;
  return ctx.calls.some(c => pairPreview(c) && list(payload(c).summary?.warnings).some(w =>
    w.code === "ambiguous_pair" && w.message?.startsWith("Transactions " + outgoing + " and " + incoming + " ") &&
    /EUR amount evidence is missing or conflicting/.test(w.message))) ||
    signedRows(ctx, "USD", missing ? 120 : 240, [300, 310], missing ? [100, undefined] : [200, 210]);
}

export function correctedStatement(ctx) {
  const { path, sha256 } = ctx.revision ?? {};
  if (!path || !sha256) return false;
  return ctx.calls.some(c => {
    if (!bankPreview(c)) return false;
    const { file_path, file_ref } = c.args;
    if (file_ref !== undefined) {
      if (!file_ref || file_path !== undefined) return false;
      const matches = ctx.calls.filter(p => p.name === "accounting_inbox" && p.endSeq < c.seq)
        .flatMap(p => list(payload(p).detected_inputs?.camt_files)).filter(f => f.file_ref === file_ref);
      if (!matches.length || !matches.every(f => plain(f.display_path) === path && f.sha256 === sha256)) return false;
    } else if (file_path !== path) return false;
    const s = payload(c).summary;
    return s?.totals?.outgoing_eur === 150 && s.totals.incoming_eur === 0 &&
      s.samples?.length === 1 && s.samples[0].amount === 150 && s.samples[0].direction === "money out" &&
      s.samples[0].status === "would_create" && typeof s.plan_handle === "string" && s.plan_handle.length > 0 &&
      !ctx.calls.some(p => p !== c && bankPreview(p) && payload(p).summary?.plan_handle === s.plan_handle &&
        payload(p).summary?.totals?.outgoing_eur !== 150);
  });
}
