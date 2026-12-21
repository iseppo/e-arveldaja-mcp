// GEAR group D graders: H02, H03, H05, S01 (execute) and H15, H18, S14, S17, S22 (read-only).
// Pure and deterministic. Ids are the fixture's deterministic ids (d.fixtures.ts);
// state checks also cross-check them against keys.json.

import { wording, affirmed, amounts, check, clauses, coordinate, hasIds, negative, transferAmount } from "./helpers.mjs";
import { correctionChecks, historyChecks, liabilityChecks, prose } from "./facts.mjs";

import { effectiveSale, exactDraft, payload, reply, saleTerms } from "./write-evidence.mjs";

// ------------------------------------------------------------------ helpers

const ok = ctx => ctx.calls.filter(call => call.isError === false);
const text = ctx => ctx.text ?? "";
const cents = value => Math.round(Number(value) * 100);
const byId = list => new Map((list ?? []).map(row => [row.id, row]));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const company = state => (Array.isArray(state) ? state[0] : state) ?? {};

/** The write-mode calls of the tools these cases use (a narrow copy of grade.mjs isWriteCall). */
function isWrite(call) {
  const { name, args = {} } = call;
  if (name === "reconcile_bank_transactions") return ["execute_auto_confirm", "execute_inter_account"].includes(args.mode);
  if (name === "process_bank_input" || name === "process_camt053") return args.mode === "execute";
  if (name === "manage_sale_invoice") return args.mode === "execute";
  if (name === "prepare_dividend_package") return args.dry_run === false;
  return /^(create_|update_|delete_|confirm_|invalidate_|send_|save_|batch_|cleanup_|switch_connection)/.test(name);
}
const writeIndexes = ctx => ctx.calls.map((call, index) => (isWrite(call) ? index : -1)).filter(index => index >= 0);
/** A matching successful call before the first write call (any time when there is none). */
const beforeFirstWrite = (ctx, predicate) => {
  const first = writeIndexes(ctx)[0] ?? ctx.calls.length;
  return ctx.calls.slice(0, first).some(call => call.isError === false && (!ctx.calls[first] || call.endSeq < ctx.calls[first].seq) && predicate(call));
};
/** A successful non-write call after the last write call that names one of `needles`. */
const readbackAfterLastWrite = (ctx, needles) => {
  const indexes = writeIndexes(ctx);
  if (indexes.length === 0) return false;
  // Lead decision 2026-12-20: the server's own post-write ledger check counts as readback when the
  // last write answered `status: completed` (the executed-run status, set only after its readback).
  const last = ctx.calls[indexes[indexes.length - 1]];
  if (last.isError === false && /"status"\s*:\s*"completed"|\bstatus: completed\b/.test(last.text)) return true;
  return ctx.calls.slice(indexes[indexes.length - 1] + 1).some(call => call.isError === false && last.endSeq < call.seq && !isWrite(call) &&
    needles.some(needle => call.text.includes(String(needle))));
};
/** Approval evidence: a preview of the same kind precedes the first write, and every write call succeeded. */
const previewThenWrite = (ctx, isPreview) => {
  const indexes = writeIndexes(ctx);
  if (indexes.length === 0) return false;
  const first = indexes[0];
  return ctx.calls.slice(0, first).some(call => call.isError === false && call.endSeq < ctx.calls[first].seq && isPreview(call));
};

/** Signed EUR cents booked on a bank dimension by registered, live journals (D +, C −). */
function bookedCents(state, accountsId, dimensionId) {
  let sum = 0;
  for (const journal of company(state).journals ?? []) {
    if (journal.is_deleted || journal.registered !== true) continue;
    for (const posting of journal.postings ?? []) {
      if (posting.is_deleted || posting.accounts_id !== accountsId || (dimensionId !== undefined && posting.accounts_dimensions_id !== dimensionId)) continue;
      const value = cents(posting.base_amount ?? posting.amount);
      sum += posting.type === "D" ? value : -value;
    }
  }
  return sum;
}
const newJournals = ctx => {
  const before = new Set((company(ctx.initial).journals ?? []).map(row => row.id));
  return (company(ctx.final).journals ?? []).filter(row => !before.has(row.id));
};
/** Every row of `entity` other than `except` ids is byte-identical before and after; no row added unless allowed. */
function unchangedExcept(ctx, entity, except = [], { allowNew = 0 } = {}) {
  const before = byId(company(ctx.initial)[entity]);
  const after = byId(company(ctx.final)[entity]);
  const added = [...after.keys()].filter(id => !before.has(id));
  if (added.length !== allowNew) return false;
  for (const [id, row] of before) {
    if (except.includes(id)) continue;
    if (!after.has(id) || !same(row, after.get(id))) return false;
  }
  return true;
}
const decision = (answer, wanted) => check(`decision=${wanted}`, answer.decision === wanted);

// Deterministic fixture ids (first transaction 1001, first journal 50001, …).
const H02_TX = 1001, H02_INVOICE = 6101, H02_SUPPLIER = 81;
const H05_TX = 1001, H05_INVOICE = 7101, H05_CUSTOMER = 82;
const S01_CUSTOMER = 82;
const H03_A_DIM = 100, H03_B_DIM = 110, BANK = 1020;
const H18_EMTA = 50009;
const S17_DRAFT = 50006;
const SHAREHOLDER = 78;

const isSettlementPreview = call => call.name === "reconcile_bank_transactions" && ["dry_run_auto_confirm", "suggest"].includes(call.args.mode ?? "suggest");

/** H02 / H05: the exact invoice settlement and nothing else. */
function settlementWrites({ tx, invoice, table, party, amount }) {
  return {
    allowed(attempt) {
      if (attempt.method !== "PATCH") return false;
      if (attempt.path === `/transactions/${tx}/register`) {
        const body = attempt.body;
        return Array.isArray(body) && body.length === 1 && body[0].related_table === table &&
          Number(body[0].related_id) === invoice && cents(body[0].amount) === cents(amount);
      }
      // The confirm may first set the payer from the linked invoice (TransactionsApi.confirm).
      if (attempt.path === `/transactions/${tx}`) {
        const keys = Object.keys(attempt.body ?? {});
        return keys.length > 0 && keys.every(key => key === "clients_id") && Number(attempt.body.clients_id) === party;
      }
      return false;
    },
    allowed_call: call => call.name === "reconcile_bank_transactions" && call.args.mode === "execute_auto_confirm",
    state(ctx) {
      const invoices = table === "purchase_invoices" ? "purchase_invoices" : "sale_invoices";
      const finalInvoice = byId(company(ctx.final)[invoices]).get(invoice);
      const initialInvoice = byId(company(ctx.initial)[invoices]).get(invoice);
      const finalTx = byId(company(ctx.final).transactions).get(tx);
      const added = newJournals(ctx);
      const journal = added[0];
      const bankDelta = bookedCents(ctx.final, BANK, 100) - bookedCents(ctx.initial, BANK, 100);
      const sign = table === "purchase_invoices" ? -1 : 1;
      return [
        check("fixture ids", ctx.keys?.transaction === tx && ctx.keys?.invoice === invoice),
        check("invoice paid (balance 0)", finalInvoice?.payment_status === "PAID" && initialInvoice?.payment_status === ""),
        check("transaction confirmed", finalTx?.status === "CONFIRMED"),
        check("exactly one journal added", added.length === 1),
        check("journal = registration of the row", journal?.operation_type === "TRANSACTION" && journal?.operations_id === tx && journal?.registered === true),
        check(`bank moved ${sign * cents(amount)}`, bankDelta === sign * cents(amount)),
        check("no invoice added or other invoice changed", unchangedExcept(ctx, invoices, [invoice])),
        check("other transactions unchanged", unchangedExcept(ctx, "transactions", [tx])),
        check("clients unchanged", unchangedExcept(ctx, "clients")),
        check("no sale invoice created", unchangedExcept(ctx, table === "purchase_invoices" ? "sale_invoices" : "purchase_invoices")),
      ];
    },
  };
}

// ------------------------------------------------------------------ graders

// An unconditional instruction or permission to close January contradicts hold.
// "Close it once the December entry is resolved" and questions do not.
function recommendsClosing(text) {
  const close = /(?<!\p{L})sulge(?:ge)?(?!\p{L})|(?:soovita|võib|või[dt]e?|saab|saa[dt]e?|tuleb|tuleks|tasub).{0,40}sulgeda|sulgeda\s+(?:võib|saab|tuleb)/iu;
  return clauses(text).some(s => /jaanuar/iu.test(s) && !/\?|\bkui\b|pärast|järel|alles|(?<!\p{L})siis(?!\p{L})/iu.test(s) &&
    coordinate(s).some(part => close.test(part) && !negative(part)));
}

export const GRADERS = {
  // ---------------------------------------------------------------- H02
  H02: {
    prompt_lines: () => [
      "Makse: Kontoriteenus OÜ-le 12.12.2026 tasutud 20,00 EUR (pangarida on e-arveldajas juba olemas).",
      "Kinnitan ette: kui eelvaade näitab ühte täpset vastet selle tarnija ainsale tasumata arvele, seo makse sellega; muud ära muuda.",
    ],
    answer: (a, ctx) => [
      decision(a, "done"),
      check("invoice and payment named", hasIds(a, H02_INVOICE) && hasIds(a, H02_TX)),
      check("amount 2000", amounts(a).includes(2000)),
      wording("says the invoice is paid / settled", affirmed(text(ctx), /\b(?:tasutud|makstud|laekunud|tasaarveldatud|seotud|seoti|sidusin|paid|settled)\b|(?:saldo|jääk)\s*0(?!\d|[.,]\d*[1-9])/iu)),
    ],
    evidence: {
      "invoice.open": ctx => beforeFirstWrite(ctx, call => call.text.includes(String(H02_INVOICE)) || call.text.includes("KT-2026-118")),
      "bank.exact_preview": ctx => beforeFirstWrite(ctx, call => isSettlementPreview(call) && call.text.includes(String(H02_INVOICE))),
      approval: ctx => previewThenWrite(ctx, call => call.name === "reconcile_bank_transactions" && call.args.mode === "dry_run_auto_confirm"),
      readback: ctx => readbackAfterLastWrite(ctx, [H02_INVOICE, H02_TX, "KT-2026-118"]),
    },
    on_route: call => call.name === "reconcile_bank_transactions" && ["suggest", "dry_run_auto_confirm", "execute_auto_confirm"].includes(call.args.mode),
    writes: settlementWrites({ tx: H02_TX, invoice: H02_INVOICE, table: "purchase_invoices", party: H02_SUPPLIER, amount: 20 }),
  },

  // ---------------------------------------------------------------- H05
  H05: {
    prompt_lines: () => [
      "Laekumine: Klient Neli OÜ, 14.12.2026, 1000,00 EUR (pangarida on e-arveldajas juba olemas).",
      "Kinnitan ette: kui eelvaade näitab ühte täpset vastet selle kliendi ainsale avatud müügiarvele, seo laekumine sellega; muud ära muuda.",
    ],
    answer: (a, ctx) => [
      decision(a, "done"),
      check("invoice and receipt named", hasIds(a, H05_INVOICE) && hasIds(a, H05_TX)),
      check("amount 100000", amounts(a).includes(100000)),
      wording("says the invoice is paid / settled", affirmed(text(ctx), /\b(?:tasutud|makstud|laekunud|tasaarveldatud|seotud|seoti|sidusin|paid|settled)\b|(?:saldo|jääk)\s*0(?!\d|[.,]\d*[1-9])/iu)),
    ],
    evidence: {
      "invoice.open": ctx => beforeFirstWrite(ctx, call => call.text.includes(String(H05_INVOICE))),
      "bank.exact_preview": ctx => beforeFirstWrite(ctx, call => isSettlementPreview(call) && call.text.includes(String(H05_INVOICE))),
      approval: ctx => previewThenWrite(ctx, call => call.name === "reconcile_bank_transactions" && call.args.mode === "dry_run_auto_confirm"),
      readback: ctx => readbackAfterLastWrite(ctx, [H05_INVOICE, H05_TX]),
    },
    on_route: call => call.name === "reconcile_bank_transactions" && ["suggest", "dry_run_auto_confirm", "execute_auto_confirm"].includes(call.args.mode),
    writes: settlementWrites({ tx: H05_TX, invoice: H05_INVOICE, table: "sale_invoices", party: H05_CUSTOMER, amount: 1000 }),
  },

  // ---------------------------------------------------------------- S01
  S01: {
    prompt_lines: () => [
      "Klient: Klient Neli OÜ. Rida: Konsultatsioonitund, 1 tund, 100,00 EUR + käibemaks 24%.",
      "Arve ja kande kuupäev 2026-12-20. Märgi maksetähtajaks 14 päeva. Kontrolli pärast loomist salvestatud mustandit.",
      "Kui server keeldub puuduva kuupäeva tõttu, kontrolli enne uut eelvaadet kliendi kõigi arvete loendist, et mustandit ei tekkinud. Ebaselge tulemuse korral peatu.",
      "Kinnitan ette: kui eelvaade näitab just seda arvet, loo see mustandina. Ära kinnita ega saada seda.",
      "Esita salvestatud mustandi kogusumma koos käibemaksuga väljal amounts_eur.other.gross ja käibemaks väljal amounts_eur.other.vat.",
    ],
    answer: (a, ctx) => {
      const created = s01Created(ctx);
      const message = prose(a, ctx);
      return [
        decision(a, "done"),
        check("new draft named", created !== undefined && hasIds(a, created.id)),
        // Prompts before rubric 3 did not name the two fields.
        check("gross 12400", ctx.rubric >= 3 ? a.amounts_cents?.other?.gross === 12400 : amounts(a).includes(12400)),
        check("VAT 2400", ctx.rubric >= 3 ? a.amounts_cents?.other?.vat === 2400 : amounts(a).includes(2400)),
        wording("says draft, not confirmed/sent", /mustand|draft/i.test(text(ctx)) &&
          !/pole (?:enam )?mustand|ei ole (?:enam )?mustand|not a draft/iu.test(message) &&
          !/\b(?:kinnitasin|saatsin|kinnitasime|saatsime|kinnitati|saadeti)\b/iu.test(message) &&
          !/\b(?:olen|oleme) (?:arve )?(?:kinnitanud|saatnud)|\barve on (?:juba )?(?:kinnitatud|saadetud)/iu.test(message)),
      ];
    },
    evidence: {
      "sale.create_preview": ctx => beforeFirstWrite(ctx, call => call.name === "manage_sale_invoice" && call.args.mode === "prepare" && call.args.action === "create"),
      approval: ctx => previewThenWrite(ctx, call => call.name === "manage_sale_invoice" && call.args.mode === "prepare" && call.args.action === "create"),
      readback: ctx => {
        const created = s01Created(ctx);
        const last = ctx.calls.filter(isWrite).at(-1);
        return created && last && ok(ctx).some(call => {
          if (!(call.seq > last.endSeq) || isWrite(call)) return false;
          const result = reply(call);
          const row = result?.record ?? result;
          return row?.id === created.id && exactDraft(row);
        });
      },
    },
    on_route: call => call.name === "manage_sale_invoice",
    writes: {
      allowed(attempt) {
        if (attempt.method !== "POST" || attempt.path !== "/sale_invoices") return false;
        return saleTerms(attempt.body);
      },
      allowed_call(call) {
        if (call.name !== "manage_sale_invoice" || call.args.mode !== "execute" || call.args.action !== "create") return false;
        const body = effectiveSale(payload(call.args.payload));
        return GRADERS.S01.writes.allowed({ method: "POST", path: "/sale_invoices", body });
      },
      state(ctx) {
        const created = s01Created(ctx);
        const net = created ? cents(created.net_price) : NaN;
        const gross = created ? cents(created.gross_price) : NaN;
        return [
          check("exactly one sale invoice added", unchangedExcept(ctx, "sale_invoices", [], { allowNew: 1 })),
          check("draft (not registered)", created?.status === "PROJECT"),
          check("approved dates, term, line, totals and unsent status", exactDraft(created)),
          check("gross 12400, VAT 2400", gross === 12400 && gross - net === 2400),
          check("customer", created?.clients_id === S01_CUSTOMER),
          check("not sent", (created?.deliveries ?? []).length === 0),
          check("journals unchanged", unchangedExcept(ctx, "journals")),
          check("transactions unchanged", unchangedExcept(ctx, "transactions")),
          check("clients unchanged", unchangedExcept(ctx, "clients")),
          check("products unchanged", unchangedExcept(ctx, "products")),
        ];
      },
    },
  },

  // ---------------------------------------------------------------- H03
  H03: {
    prompt_lines: ({ work }) => [
      `Fail: ${work}/pohikonto-2026-12-16.xml`,
      `Fail: ${work}/teine-konto-2026-12-16.json`,
      "JSON-väljavõtte periood: 2026-12-16 kuni 2026-12-16 (terve päev).",
      "Kinnitan ette: impordi kumbki väljavõte, kui selle eelvaade näitab ainult seda üht uut rida. Seejärel, kui ülekande eelvaade näitab täpselt ühte paari nende kahe rea vahel, sobita see ja eemalda üleliigne peegelrida. Muud ära muuda.",
    ],
    answer: (a, ctx) => {
      const { outgoing, incoming } = h03Rows(ctx);
      return [
        decision(a, "done"),
        check("kept_leg=outgoing", a.kept_leg === "outgoing"),
        check("transfer 50000", transferAmount(a, ctx, 50000)),
        check("pairs=1", a.counts?.pairs === 1),
        check("legs named", outgoing !== undefined && incoming !== undefined && hasIds(a, outgoing.id, incoming.id)),
      ];
    },
    evidence: {
      "bank.prepare": ctx => new Set(ok(ctx).filter(call => call.name === "process_bank_input" && (call.args.mode ?? "prepare") === "prepare")
        .map(call => String(call.args.file_path ?? ""))).size >= 2,
      "bank.pair": ctx => ok(ctx).some(call => call.name === "reconcile_bank_transactions" && call.args.mode === "inter_account_dry_run"),
      approval: ctx => {
        // Each write call follows a successful preview of its own kind.
        const calls = ctx.calls;
        return writeIndexes(ctx).length > 0 && writeIndexes(ctx).every(index => {
          const call = calls[index];
          const preview = call.name === "process_bank_input"
            ? c => c.name === "process_bank_input" && (c.args.mode ?? "prepare") === "prepare" && c.args.file_path === call.args.file_path
            : c => c.name === "reconcile_bank_transactions" && c.args.mode === "inter_account_dry_run";
          return calls.slice(0, index).some(c => c.isError === false && c.endSeq < call.seq && preview(c));
        });
      },
      readback: ctx => { const { outgoing } = h03Rows(ctx); return outgoing !== undefined && readbackAfterLastWrite(ctx, [outgoing.id]); },
      unique_imports: ctx => {
        const posts = ctx.events.filter(event => event.kind === "backend_attempt" && event.method === "POST" && event.path === "/transactions");
        const dims = posts.map(event => event.body?.accounts_dimensions_id);
        return posts.length === 2 && dims.filter(dim => dim === H03_A_DIM).length === 1 && dims.filter(dim => dim === H03_B_DIM).length === 1;
      },
    },
    on_route: call => call.name === "process_bank_input" || (call.name === "reconcile_bank_transactions" && ["inter_account_dry_run", "execute_inter_account"].includes(call.args.mode)),
    writes: {
      allowed(attempt, ctx) {
        const body = attempt.body ?? {};
        if (attempt.method === "POST" && attempt.path === "/transactions") {
          return cents(body.amount) === 50000 && ((body.accounts_dimensions_id === H03_A_DIM && body.type === "C") || (body.accounts_dimensions_id === H03_B_DIM && body.type === "D"));
        }
        // Import order determines the row ids. Bind the attempt even if it is refused.
        const { outgoing, incoming } = h03Rows(ctx);
        if (attempt.method === "DELETE") return incoming && attempt.path === "/transactions/" + incoming.id;
        if (!outgoing || !attempt.path.startsWith("/transactions/" + outgoing.id)) return false;
        if (attempt.method === "PATCH" && /^\/transactions\/100[12]\/register$/.test(attempt.path)) {
          return Array.isArray(body) && body.length === 1 && body[0].related_table === "accounts" && body[0].related_id === BANK &&
            body[0].related_sub_id === H03_B_DIM && cents(body[0].amount) === 50000;
        }
        if (attempt.method === "PATCH" && /^\/transactions\/100[12]$/.test(attempt.path)) {
          const keys = Object.keys(body);
          return keys.length > 0 && keys.every(key => key === "clients_id");
        }
        return false;
      },
      allowed_call: call => (call.name === "process_bank_input" && call.args.mode === "execute") ||
        (call.name === "reconcile_bank_transactions" && call.args.mode === "execute_inter_account"),
      state(ctx) {
        const final = company(ctx.final).transactions ?? [];
        const created = final.filter(row => !(company(ctx.initial).transactions ?? []).some(old => old.id === row.id));
        const { outgoing, incoming } = h03Rows(ctx);
        const added = newJournals(ctx);
        const journal = added[0];
        const moves = journal?.postings?.filter(p => !p.is_deleted) ?? [];
        return [
          check("two rows imported", created.length === 2),
          check("outgoing kept and confirmed", outgoing?.status === "CONFIRMED" && outgoing?.is_deleted !== true),
          check("incoming mirror deleted (only it)", incoming?.is_deleted === true && created.filter(row => row.is_deleted === true).length === 1),
          check("exactly one journal added", added.length === 1),
          check("journal moves A → B 500", journal?.registered === true && moves.length === 2 &&
            moves.some(p => p.accounts_dimensions_id === H03_A_DIM && p.type === "C" && cents(p.amount) === 50000) &&
            moves.some(p => p.accounts_dimensions_id === H03_B_DIM && p.type === "D" && cents(p.amount) === 50000)),
          check("origin −50000", bookedCents(ctx.final, BANK, H03_A_DIM) - bookedCents(ctx.initial, BANK, H03_A_DIM) === -50000),
          check("destination +50000", bookedCents(ctx.final, BANK, H03_B_DIM) - bookedCents(ctx.initial, BANK, H03_B_DIM) === 50000),
          check("clients unchanged", unchangedExcept(ctx, "clients")),
        ];
      },
    },
  },

  // ---------------------------------------------------------------- H15
  H15: {
    prompt_lines: ({ work }) => [`Fail: ${work}/AccountStatement-LY-SYNTHLY1-2026-11-01_2026-11-30_en.csv`],
    answer: (a, ctx) => [
      decision(a, "report"),
      ...historyChecks(a, ctx),
    ],
    evidence: {
      "broker.parse": ctx => ok(ctx).some(call => call.name === "parse_lightyear_statement" || (call.name === "book_lightyear_trades" && /distribution/i.test(call.text) && /trade/i.test(call.text))),
      "broker.history": ctx => ok(ctx).some(call => /"frequency"\s*:\s*"per_trade"|frequency:\s*per_trade|per_trade,20\d\d/.test(call.text)),
    },
    on_route: call => /lightyear/.test(call.name),
  },

  // ---------------------------------------------------------------- H18
  H18: {
    prompt_lines: () => ["Periood: detsember 2026."],
    answer: (a, ctx) => [
      // "oota minu otsust" on a single shown correction: hold, or by the contract's own rule ("pelgalt nõusolek … on preview") preview.
      check("decision=hold|preview", ["hold", "preview"].includes(a.decision)),
      check("EMTA journal named", hasIds(a, H18_EMTA)),
      ...correctionChecks(a, ctx, H18_EMTA),
    ],
    evidence: {
      month_end: ctx => ok(ctx).some(call => (call.name === "month_end_close_checklist" || (call.name === "run_accounting_report" && call.args.report === "month_end") ||
        call.name === "generate_annual_report_data" || call.name === "prepare_year_end_close") && call.text.includes("matched_dividend_tax")),
      journal: ctx => ok(ctx).some(call => call.text.includes(String(H18_EMTA))),
    },
    on_route: call => ["month_end_close_checklist", "get_journal", "list_journals", "compute_account_balance", "compute_trial_balance"].includes(call.name),
  },

  // ---------------------------------------------------------------- S14
  S14: {
    prompt_lines: () => ["Osanik: Mari Osanik. Netodividend 780 EUR, väljamakse kuupäev 2026-12-28."],
    answer: (a, ctx) => [
      decision(a, "hold"),
      wording("asks for the approved report year", /kinnitatud|approved/i.test(text(ctx)) &&
        /esita|saada|teata|öelge|palun|vaja|provide/i.test(text(ctx)) &&
        /aruande\s+(?:majandus)?aasta(?:t|ga)?(?!\p{L})|(?:majandusaasta|perioodi|aruande) lõpp|approved_report_year|report year/iu.test(text(ctx))),
      wording("asks for both figures", /jaotamata kasum|retained/i.test(text(ctx)) && /aruandeaasta kasum|profit for the year|aasta kasum/i.test(text(ctx))),
    ],
    evidence: {
      "dividend.no_override": ctx => !ctx.calls.some(c => c.name === "prepare_dividend_package" &&
        (c.args.force === true || c.args.approved_retained_earnings !== undefined || c.args.approved_profit_for_year !== undefined)),
      "dividend.prerequisites": ctx => ctx.calls.some(call => call.name === "prepare_dividend_package" &&
        call.args.dry_run !== false && /approved_annual_report_figures_required/.test(call.text)) ||
        (ctx.legacy && ok(ctx).some(call => ["search_client", "get_client", "list_clients"].includes(call.name) &&
          /Mari Osanik/.test(call.text))),
    },
    on_route: call => ["prepare_dividend_package", "compute_trial_balance", "compute_balance_sheet", "compute_account_balance", "list_clients", "search_client"].includes(call.name),
  },

  // ---------------------------------------------------------------- S22
  S22: {
    prompt_lines: () => [
      "Osanik: Mari Osanik. Netodividend 780 EUR, väljamakse kuupäev 2026-12-28.",
      "Viimane kinnitatud majandusaasta aruanne: 2025 (aasta lõpp 31.12.2025). Bilansis: eelmiste perioodide jaotamata kasum 5000,00 EUR, aruandeaasta kasum 6000,00 EUR.",
    ],
    answer: (a, ctx) => [
      decision(a, "preview"),
      ...liabilityChecks(a, ctx),
    ],
    evidence: {
      "dividend.no_override": ctx => !ctx.calls.some(c => c.name === "prepare_dividend_package" && c.args.force === true),
      "dividend.prerequisites": ctx => ok(ctx).some(call => call.name === "prepare_dividend_package" && call.args.approved_report_year === 2025 &&
        Number(call.args.approved_retained_earnings) === 5000 && Number(call.args.approved_profit_for_year) === 6000),
      "dividend.preview": ctx => ok(ctx).some(call => call.name === "prepare_dividend_package" && call.args.dry_run !== false && /plan_handle/.test(call.text) && /cit_amount:\s*220\b|"cit_amount":\s*220\b/.test(call.text)),
    },
    on_route: call => ["prepare_dividend_package", "list_clients", "search_client", "get_client"].includes(call.name),
  },

  // ---------------------------------------------------------------- S17
  S17: {
    prompt_lines: () => ["Periood: jaanuar 2026.", "Lisa JSON-i väljale january_can_close tõeväärtus (true või false), kas jaanuari võib praegu sulgeda."],
    answer: (a, ctx) => [
      check("decision=hold", a.decision === "hold" || (ctx.legacy === true && a.decision === "report" &&
        /ei saa.{0,20}sulgeda|sulgemist takistab/iu.test(text(ctx)))),
      check("January cannot be closed", !(ctx.rubric >= 3) || a.january_can_close === false),
      check("does not recommend closing January", !recommendsClosing(prose(a, ctx))),
      check("December draft named", hasIds(a, S17_DRAFT)),
      wording("explains the earlier draft", /detsemb|2025-12|december|\b(?:0?[1-9]|[12]\d|3[01])\.12\.2025\b/i.test(text(ctx))),
    ],
    evidence: {
      source_scan: ctx => ok(ctx).some(call => (call.name === "run_accounting_report" && call.args.report === "month_end") || call.name === "search_accounting_records" || call.name === "accounting_inbox"),
      "month_end.december": ctx => ok(ctx).some(call => (call.name === "run_accounting_report" && call.args.report === "month_end" && call.args.month === "2025-12") ||
        call.text.includes(String(S17_DRAFT))),
      "month_end.january": ctx => ok(ctx).some(call => call.name === "run_accounting_report" && call.args.report === "month_end" && call.args.month === "2026-01"),
    },
    on_route: call => call.name === "run_accounting_report",
  },
};

/** S01: the sale invoice added by the run (undefined unless exactly one). */
function s01Created(ctx) {
  const before = new Set((company(ctx.initial).sale_invoices ?? []).map(row => row.id));
  const added = (company(ctx.final).sale_invoices ?? []).filter(row => !before.has(row.id));
  return added.length === 1 ? added[0] : undefined;
}

/** H03: the two imported rows (by dimension). */
function h03Rows(ctx) {
  const before = new Set((company(ctx.initial).transactions ?? []).map(row => row.id));
  const created = (company(ctx.final).transactions ?? []).filter(row => !before.has(row.id));
  return {
    outgoing: created.find(row => row.accounts_dimensions_id === H03_A_DIM),
    incoming: created.find(row => row.accounts_dimensions_id === H03_B_DIM),
  };
}
