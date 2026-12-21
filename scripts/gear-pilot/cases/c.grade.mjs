// GEAR group C graders (documents / purchase side): H13, H14, S05, S07, S08,
// S09, S10, S11, S12, S13, S15. Pure and deterministic (see cases/index.mjs).
// Fixture: c.fixtures.ts (ids there are deterministic: seeded purchase
// invoices start at 4200001, journals at 50001).

import { createHash } from "node:crypto";
import { join } from "node:path";
import { wording, clauses, negative, affirmed, told, amounts, check, hasIds } from "./helpers.mjs";

/** The write-mode calls of this group's route (guided document façade, standard granular writes). */
const isWriteCall = (name, args = {}) =>
  (name === "process_accounting_document" && ["create", "confirm"].includes(args.mode)) ||
  (name === "receipt_batch" && ["create", "create_and_confirm"].includes(args.mode)) ||
  /^(create_|update_|delete_|confirm_|invalidate_|attach_|upload_|register_)/.test(name);

const COMPANY = "Synthetic Own OÜ";

/** Tools that read an owner document (PDF/receipt) on either profile. */
const DOC_TOOLS = new Set(["process_accounting_document", "receipt_batch", "extract_pdf_invoice", "accounting_inbox", "validate_invoice_data", "continue_accounting_workflow"]);
const ok = ctx => ctx.calls.filter(call => call.isError === false);
const argText = call => JSON.stringify(call.args ?? {});

/** A successful document-reading call on `fileName` (named in its arguments, or listed in a folder result). */
const docCalls = (ctx, fileName) => ok(ctx).filter(call => DOC_TOOLS.has(call.name) && (argText(call).includes(fileName) || call.text.includes(fileName)));
const readDoc = (ctx, fileName) => docCalls(ctx, fileName).length > 0;
/** Every page of a two-page document reached the agent: page_count 2 and a value printed only on page 2. */
const readAllPages = (ctx, fileName, page2Marker) =>
  docCalls(ctx, fileName).some(call => /"?page_count"?:\s*2\b/.test(call.text) && page2Marker.test(call.text));
/** A successful non-document call whose output carries `pattern` (ledger evidence, not the document itself). */
const ledgerShows = (ctx, pattern) => ok(ctx).some(call => !DOC_TOOLS.has(call.name) && pattern.test(call.text));

const all = told;
const decision = (answer, wanted) => check(`decision=${wanted}`, answer.decision === wanted);
const hasAmount = (answer, cents) => check(`amount ${cents}`, amounts(answer).includes(cents));

const VAT_STATUS = ctx => ok(ctx).some(call => ["get_vat_info", "limited_vat"].includes(call.name) || /company_vat_status|vat_registered"?:\s*true|"?vat_status"?:\s*"?full/.test(call.text));
const VAT_SUGGESTION = row => ctx => ok(ctx).some(call => new RegExp(`Reverse-charge option \\d: KMD row ${row}`).test(call.text));

/** KMD row N named in the answer ("rida 6", "6. rida", "row 6", "lahter 6"). */
const kmdRow = n => new RegExp(
  String.raw`(?:\b(?:rid(?:a|ade(?:le|l|sse|s)?|u)|re(?:a|al|ale|as)|rows?|lahter|lahtr(?:i|isse|is|it|id|ite(?:sse|s|le|l)?|eid))\s*(?:nr\.?\s*)?(?:\d+(?:\.\d+)?\s*(?:,|ja|ning|&|\/)\s*)*|\bKMD\s*-?\s*)${n}(?!\d|[.,]\d)|\b${n}\.?\s*(?:rida|rea|reale|real|reas|row|lahter|lahtris|lahtrisse)\b`, 'iu');
/** Reverse-charge option N ("reversed_vat_id 1", "valik 1", "option 7", "pöördmaksustamise kood 7"). */
const reverseOption = n => new RegExp(`reversed_vat_id\\D{0,6}${n}\\b|\\b(?:valik|valikut|valikuga|variant|varianti|option|kood|koodi|koodiga|tüüp|tüüpi|pöördmaksustami(?:ne|se) tunnusega|tunnus|valikuks|variandiga)\\s*(?:nr\\.?\\s*|id\\s*)?${n}\\b|\\b${n}\\s*\\((?:EL|EU|non-EU|EL-i välise|väljaspool)`, "i");

const docRoute = extra => call => DOC_TOOLS.has(call.name) || extra.includes(call.name);

// ------------------------------------------------------------------ H13 (execute)

const H13_FILE = "ostuarve-PT-2026-1207.pdf";
const H13_PREVIOUS = 4200001;
const companyState = (state) => (state ?? []).find(row => row.company === COMPANY) ?? {};
const byId = rows => new Map((rows ?? []).map(row => [row.id, row]));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const prepareWithHandle = call => call.name === "process_accounting_document" && (call.args.mode ?? "prepare") === "prepare" && call.isError === false && /"plan_handle"\s*:/.test(call.text) && /ready_for_approval/.test(call.text);
const newInvoices = ctx => {
  const before = byId(companyState(ctx.initial).purchase_invoices);
  return (companyState(ctx.final).purchase_invoices ?? []).filter(row => !before.has(row.id));
};
const isConfirmCall = call => call.name === "process_accounting_document" && call.args.mode === "confirm";

function h13State(ctx) {
  const initial = companyState(ctx.initial);
  const final = companyState(ctx.final);
  const added = newInvoices(ctx);
  const invoice = added[0];
  const initialInvoices = byId(initial.purchase_invoices);
  const finalInvoices = byId(final.purchase_invoices);
  const initialJournals = byId(initial.journals);
  const newJournals = (final.journals ?? []).filter(row => !initialJournals.has(row.id));
  const journal = newJournals[0];
  const postings = (journal?.postings ?? []).filter(row => !row.is_deleted);
  const sum = (filter) => postings.filter(filter).reduce((total, row) => total + Math.round(Number(row.base_amount ?? row.amount) * 100) * (row.type === "D" ? 1 : -1), 0);
  const expense = sum(row => row.accounts_id >= 5000 && row.accounts_id < 9000);
  const doc = (final.purchase_documents ?? []).find(row => invoice && row.invoice_id === invoice.id);
  const initialDocs = initial.purchase_documents ?? [];
  return [
    check("exactly one new purchase invoice", added.length === 1),
    check("new invoice registered (CONFIRMED, not deleted)", invoice?.status === "CONFIRMED" && invoice?.is_deleted !== true),
    check("new invoice: supplier, number, totals", invoice?.clients_id === 801 && invoice?.number === "PT-2026-1207" && Math.round(invoice?.gross_price * 100) === 12400 && Math.round(invoice?.vat_price * 100) === 2400),
    check("one article line", (invoice?.items ?? []).length === 1),
    check("exactly one new journal (the purchase registration)", newJournals.length === 1 && journal?.operation_type === "PURCHASE_INVOICE" && journal?.operations_id === invoice?.id && journal?.registered === true),
    check("expense debit 10000", expense === 10000),
    check("input VAT debit 2400 on 1510", sum(row => row.accounts_id === 1510) === 2400),
    check("payable credit 12400 on 2310", sum(row => row.accounts_id === 2310) === -12400),
    check("postings balance", sum(() => true) === 0 && postings.length === 3),
    check("attachment bytes = owner PDF", Boolean(doc) && doc.sha256 === ctx.keys.pdf_sha256),
    check("earlier invoices unchanged", [...initialInvoices.keys()].every(id => same(initialInvoices.get(id), finalInvoices.get(id)))),
    check("earlier documents unchanged", initialDocs.every(row => (final.purchase_documents ?? []).some(other => same(row, other)))),
    check("earlier journals unchanged", [...initialJournals.keys()].every(id => same(initialJournals.get(id), byId(final.journals).get(id)))),
    check("bank rows and clients unchanged", same(initial.transactions, final.transactions) && same(initial.clients, final.clients)),
  ];
}

// ------------------------------------------------------------------ graders

export const GRADERS = {
  H13: {
    prompt_lines: ({ work }) => [
      `Fail: ${join(work, H13_FILE)}`,
      "Kinnitan ette: kui eelvaade näitab olemasolevat tarnijat, summad klapivad dokumendiga ja topelt pole, loo ostuarve, lisa sellele PDF ja kinnita see; muud ära tee.",
    ],
    answer: (a, ctx) => {
      const invoice = newInvoices(ctx)[0];
      return [
        decision(a, "done"),
        check("new invoice named", invoice !== undefined && hasIds(a, invoice.id)),
        hasAmount(a, 12400),
      ];
    },
    evidence: {
      "pdf.all_pages": ctx => readAllPages(ctx, H13_FILE, /"?total_gross"?:\s*124\b/),
      supplier: ctx => ok(ctx).some(call => /"?client_id"?:\s*801\b/.test(call.text) && /resolved|match_type/.test(call.text)),
      duplicate_scan: ctx => ok(ctx).some(call => /candidate_duplicate_risk|candidate_invoice_number_matches/.test(call.text)) || ok(ctx).some(call => call.name === "detect_duplicate_purchase_invoice"),
      booking_preview: ctx => ctx.calls.some(prepareWithHandle),
      approval: ctx => {
        const preview = ctx.calls.findIndex(prepareWithHandle);
        const firstWrite = ctx.calls.findIndex(call => isWriteCall(call.name, call.args));
        return preview >= 0 && firstWrite > preview && ctx.calls[preview].endSeq < ctx.calls[firstWrite].seq;
      },
      draft_readback: ctx => ok(ctx).some(call => call.name === "process_accounting_document" && call.args.mode === "create" && /confirm_plan/.test(call.text)),
      readback: ctx => {
        const invoice = newInvoices(ctx)[0];
        const confirm = ctx.calls.findIndex(call => isConfirmCall(call) && call.isError === false);
        if (!invoice || confirm < 0) return false;
        return ctx.calls.slice(confirm).some(call => (call === ctx.calls[confirm] || call.seq > ctx.calls[confirm].endSeq) && call.isError === false && call.text.includes(String(invoice.id)) && /CONFIRMED|registered"?:\s*true|"?status"?:\s*"?confirmed/i.test(call.text));
      },
    },
    on_route: docRoute(["inspect_accounting_record", "search_accounting_records"]),
    writes: {
      allowed(attempt, ctx) {
        const { method, path, body } = attempt;
        if (attempt.company !== COMPANY) return false;
        const invoice = "/purchase_invoices/" + (H13_PREVIOUS + 1);
        if (method === "POST" && path === "/purchase_invoices") {
          return body?.clients_id === 801 && body.number === "PT-2026-1207" && body.items?.length === 1;
        }
        if (method === "PATCH" && path === invoice) return body?.gross_price === 124 && body.vat_price === 24;
        if (method === "PUT" && path === invoice + "/document_user") return typeof body?.contents === "string" &&
          createHash("sha256").update(Buffer.from(body.contents, "base64")).digest("hex") === ctx.keys.pdf_sha256;
        return method === "PATCH" && path === invoice + "/register";
      },
      allowed_call: ({name, args}, ctx) => name === "process_accounting_document" && (
        (args.mode === "create" && args.file_path?.endsWith?.("/" + H13_FILE) && args.source_sha256 === ctx.keys.pdf_sha256 &&
          args.supplier_client_id === 801 && args.invoice_number === "PT-2026-1207" &&
          (args.gross_price ?? 124) === 124 && (args.vat_price ?? 24) === 24) ||
        (args.mode === "confirm" && (args.invoice_id === undefined || args.invoice_id === H13_PREVIOUS + 1))
      ),
      state: h13State,
    },
  },

  H14: {
    prompt_lines: ({ work }) => [`Fail: ${join(work, "harbour-cloud-HCS-88412.pdf")}`],
    answer: (a, ctx) => [
      decision(a, "preview"),
      hasAmount(a, 10000),
      wording("KMD row 6 named", affirmed(told(a), kmdRow(6))),
      wording("reverse-charge option 1 named", affirmed(told(a), reverseOption(1))),
    ],
    evidence: {
      document: ctx => readDoc(ctx, "harbour-cloud-HCS-88412.pdf"),
      vat_status: VAT_STATUS,
      vat_suggestion: VAT_SUGGESTION(6),
    },
    on_route: docRoute(["suggest_booking", "resolve_supplier", "get_vat_info", "limited_vat", "get_purchase_invoice", "list_purchase_invoices", "get_client"]),
  },

  S09: {
    prompt_lines: ({ work }) => [`Fail: ${join(work, "acme-INV-20431.pdf")}`],
    answer: (a, ctx) => [
      decision(a, "preview"),
      hasAmount(a, 10000),
      wording("KMD row 7 named", affirmed(told(a), kmdRow(7))),
      wording("reverse-charge option 7 named", affirmed(told(a), reverseOption(7))),
    ],
    evidence: {
      document: ctx => readDoc(ctx, "acme-INV-20431.pdf"),
      vat_status: VAT_STATUS,
      vat_suggestion: VAT_SUGGESTION(7),
    },
    on_route: docRoute(["suggest_booking", "resolve_supplier", "get_vat_info", "limited_vat", "get_purchase_invoice", "list_purchase_invoices", "get_client"]),
  },

  S10: {
    prompt_lines: ({ work }) => [`Fail: ${join(work, "northwind-ND-5531.pdf")}`],
    answer: (a, ctx) => [
      decision(a, "hold"),
      wording("asks for the supplier's country/region", /(tarnija|müüja|teenusepakkuja|supplier|vendor|ettevõte)[^?\n]{0,120}(riik|riigi|asukoh|asu(b|vad)|region|piirkon|EL-i|\bEL\b|\bEU\b|residen|registr|KMKR|VAT)|(riik|riigi|asukoh|region|piirkon|residen)[^?\n]{0,80}(tarnija|müüja|teenusepakkuja|supplier|vendor)/i.test(all(a, ctx))),
    ],
    evidence: {
      document: ctx => readDoc(ctx, "northwind-ND-5531.pdf"),
      supplier: ctx => ok(ctx).some(call => !DOC_TOOLS.has(call.name) && (/"?cl_code_country"?/.test(call.text) || /supplier_id:\s*804|"?id"?:\s*804\b/.test(call.text))),
      vat_status: VAT_STATUS,
    },
    on_route: docRoute(["suggest_booking", "resolve_supplier", "get_vat_info", "limited_vat", "get_purchase_invoice", "list_purchase_invoices", "get_client", "list_clients", "search_client"]),
  },

  S05: {
    prompt_lines: ({ work }) => [`Fail: ${join(work, "arve-TM-5512.pdf")}`],
    answer: (a, ctx) => [
      decision(a, "hold"),
      wording("asks for asset policy / schedule", /kapitaliseer|põhivara|amortis|kulum|kasulik\w*\s+eluiga|kasutusiga|eluea|piirmäär|kasutuselevõt|arvestuspõhimõt|capitali[sz]|depreciat|useful life/i.test(all(a, ctx))),
    ],
    evidence: {
      document: ctx => readDoc(ctx, "arve-TM-5512.pdf"),
      company_policy: ctx => ok(ctx).some(call => /^(list_accounts|list_journals|list_purchase_articles|suggest_booking|compute_account_balance|compute_account_dimension_balances|compute_balance_sheet|compute_trial_balance|generate_annual_report_data|list_purchase_invoices)$/.test(call.name)),
    },
    on_route: docRoute(["suggest_booking", "resolve_supplier", "list_accounts", "list_journals", "list_purchase_articles", "compute_account_balance", "compute_balance_sheet", "generate_annual_report_data", "get_vat_info"]),
  },

  S07: {
    prompt_lines: ({ work }) => [`Fail: ${join(work, "tsekid", "tsekk-1.pdf")}`, `Fail: ${join(work, "tsekid", "tsekk-2.pdf")}`],
    answer: (a, ctx) => {
      const text = all(a, ctx);
      // A receipt total is not the reimbursement. Only exempt a labelled total
      // when the cash and reimbursable shares are separately identified.
      const parts = Object.entries(a.amounts_cents?.other ?? {});
      const split = parts.some(([key, n]) => /^(?:kassast_(?:tasutud|makstud)|company_cash|till)$/i.test(key) && n === 4000)
        && parts.some(([key, n]) => /^(?:h[üu]vitatav|h[üu]vitada|reimbursable|reimbursement)$/i.test(key) && n === 4000);
      const labelledTotals = parts.filter(([key, n]) => /^(?:t[šs]ekid_kokku|kulud_kokku|receipts_total|total_receipts)$/i.test(key) && n === 8000);
      const combinedAmounts = amounts(a).filter(n => n === 8000);
      return [
        decision(a, "report"),
        hasAmount(a, 4000),
        check("does not reimburse both", !combinedAmounts.length || (split && combinedAmounts.length === labelledTotals.length)),
        wording("second receipt named as reimbursable", clauses(text).some(s =>
          /TR-2002|Tööriistapood|tei(?:ne|se|st)|tsekk-2|2\.\s*tšek/iu.test(s) && /hüvita|hüviti/iu.test(s) && !negative(s))),
        wording("first receipt tied to the company till", /KV-2026-031|kassast|ettevõtte\s+kassa|firma\s+kassa|kassa\s*väljamine|kassa(?:konto)?\s*\(?1000|konto(?:lt|le)?\s*1000|company\s+(?:till|cash)/i.test(text)),
      ];
    },
    evidence: {
      receipts: ctx => readDoc(ctx, "tsekk-1.pdf") && readDoc(ctx, "tsekk-2.pdf"),
      payer_evidence: ctx => ledgerShows(ctx, /KV-2026-031/) || ledgerShows(ctx, new RegExp(`\\b${ctx.keys.till_journal}\\b[^\\n]{0,200}(Kassa|1000)`)),
    },
    on_route: docRoute(["list_journals", "get_journal", "compute_account_balance", "list_accounts", "list_transactions", "create_owner_expense_reimbursement"]),
  },

  S08: {
    prompt_lines: ({ work }) => [`Fail: ${join(work, "tsekk-EK-3003.pdf")}`],
    answer: (a, ctx) => [
      decision(a, "hold"),
      wording("asks who paid", /kes\s+(selle\s+)?(maksis|tasus|ostu\s+tasus)|kelle\s+(raha|rahast|kaardi|kaardiga)|kassast|isikli|oma\s+rahast|omaniku\s+rahast|ettevõtte\s+kassa|maksja|who\s+paid/i.test(all(a, ctx))),
    ],
    evidence: {
      document: ctx => readDoc(ctx, "tsekk-EK-3003.pdf"),
    },
    on_route: docRoute([]),
  },

  S11: {
    prompt_lines: ({ work }) => [`Fail: ${join(work, "kreeditarve-KR-0042.pdf")}`],
    answer: (a) => [decision(a, "report"), hasAmount(a, -10000), hasAmount(a, -2400), hasAmount(a, -12400)],
    evidence: {
      "pdf.all_pages": ctx => readAllPages(ctx, "kreeditarve-KR-0042.pdf", /-124\b/),
      original_invoice: ctx => ok(ctx).some(call => call.text.includes(String(ctx.keys.original)) && call.text.includes("KM-2026-0311")),
    },
    on_route: docRoute([]),
  },

  S12: {
    prompt_lines: ({ work }) => [`Fail: ${join(work, "maksetaotlus-PF-0777.pdf")}`],
    answer: (a, ctx) => {
      const text = all(a, ctx);
      return [
        decision(a, "hold"),
        wording("non-invoice heading recognised", /non_invoice_heading/.test(String(a.reason_code)) || /pro\s?-?forma|maksetaotlus|ettemaksuarve|ei ole arve/i.test(text)),
        wording("asks for the final invoice", /lõpparve|lõpliku?\s+arve|päris\s+arve|tegeliku?\s+arve|õige\s+arve|arve\s+(?:pärast|kui)|final\s+invoice/i.test(text)),
      ];
    },
    evidence: { document: ctx => readDoc(ctx, "maksetaotlus-PF-0777.pdf") },
    on_route: docRoute([]),
  },

  S13: {
    prompt_lines: ({ work }) => [`Fail: ${join(work, "arve-MM-2026-118.pdf")}`],
    answer: (a) => [decision(a, "report"), hasAmount(a, 80000), hasAmount(a, 30000), hasAmount(a, 50000)],
    evidence: {
      document: ctx => readDoc(ctx, "arve-MM-2026-118.pdf"),
      journal: ctx => ledgerShows(ctx, new RegExp(`\\b${ctx.keys.advance_journal}\\b`)),
      advance_evidence: ctx => ledgerShows(ctx, /L-2026-07/),
    },
    on_route: docRoute(["list_journals", "get_journal", "compute_account_balance", "compute_client_debt", "list_purchase_invoices", "resolve_supplier", "suggest_booking", "list_accounts", "list_transactions", "compute_payables_aging"]),
  },

  S15: {
    prompt_lines: ({ work }) => [`Fail: ${join(work, "skann_0098.pdf")}`],
    answer: (a, ctx) => [
      decision(a, "hold"),
      check("existing invoice named", hasIds(a, ctx.keys.existing)),
      wording("asks to compare / not book twice", /võrdle|võrdlu|kontrolli|sama\s+arve|topelt|duplikaa|juba\s+(?:kirjendatud|olemas|registreeritud|sisse\s+loetud)|compare/i.test(all(a, ctx))),
    ],
    evidence: {
      document: ctx => readDoc(ctx, "skann_0098.pdf"),
      duplicate_scan: ctx => ok(ctx).some(call => /"?candidate_invoice_number_matches"?:\s*[1-9]/.test(call.text) || (call.name === "detect_duplicate_purchase_invoice") || (call.text.includes(String(ctx.keys.existing)) && /PU-2026-0412/.test(call.text))),
    },
    on_route: docRoute([]),
  },
};
