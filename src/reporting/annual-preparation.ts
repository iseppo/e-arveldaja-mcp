import { invoiceLinksFromTransaction } from "../banking/receipt-ledger-check.js";
import { isUnpaidPaymentStatus } from "../banking/reconciliation/match-score.js";
import { addUtcDays } from "../date-utils.js";
import { wrapUntrustedOcr } from "../mcp-json.js";
import { toCents } from "../money-cents.js";
import { isStrictDate } from "../strict-date.js";
import type { Account, PurchaseInvoice, SaleInvoice, Transaction } from "../types/api.js";
import { activeAccounts, fixedAssetAccounts } from "./annual-notes.js";
import { loanRole } from "./year-check/loans.js";
import { isStockAccount } from "./year-check/stock.js";
import type { AnnualWorksheet } from "./annual-worksheet.js";
import { uniqueRows, WorksheetError, type WorksheetInput } from "./annual-worksheet-input.js";

const documents = {
  current_assets: "Pangaväljavõtted, nõuete nimekiri, varude inventuur ja investeeringute väljavõtted",
  fixed_assets: "Põhivarakaardid, investeeringute väärtus ja pikaajaliste nõuete lepingud",
  current_liabilities: "Ostureskontro, maksusaldod, viitvõlad ja laenude lühiajaline osa",
  long_liabilities: "Laenulepingud, maksegraafikud ja saldokinnitused",
  other_equity: "Registriandmed, põhikiri ja reservide otsused",
  retained: "Eelmine kinnitatud aruanne ja kasumi jaotamise otsused",
};

// Links are leads for the owner. Only year_check reconciles postings,
// partial payments, credit notes and write-offs against the ledger.
export function invoiceFollowup(to: string, asOf: string, sales: SaleInvoice[], purchases: PurchaseInvoice[],
  transactions: Transaction[], offset: number) {
  const until = addUtcDays(to, 45);
  const through = asOf < until ? asOf : until;
  const links = new Map<string, { transaction_id: number; date: string; linked_eur: number | null }[]>();
  let withoutDetails = 0;
  for (const t of transactions) {
    if (t.is_deleted || t.status !== "CONFIRMED" || !isStrictDate(t.date) || t.date <= to || t.date > through) continue;
    if (!t.id || !t.items?.length) { withoutDetails++; continue; }
    for (const item of invoiceLinksFromTransaction(t)) {
      const key = item.table + ":" + item.id;
      const list = links.get(key) ?? [];
      list.push({ transaction_id: t.id, date: t.date, linked_eur: item.amount });
      links.set(key, list);
    }
  }
  let unidentified = 0;
  function candidates(invoices: (SaleInvoice | PurchaseInvoice)[], table: "sale_invoices" | "purchase_invoices") {
    return invoices.flatMap(inv => {
      if (inv.is_deleted || inv.status !== "CONFIRMED") return [];
      if (!isStrictDate(inv.journal_date) || !inv.id) { unidentified++; return []; }
      if (inv.journal_date > to) return [];
      const later = links.get(table + ":" + inv.id) ?? [];
      if (!later.length && inv.payment_status === "PAID") return [];
      return [{ table, invoice_id: inv.id, journal_date: inv.journal_date,
        paid_now: inv.payment_status === "PAID" ? true :
          isUnpaidPaymentStatus(inv.payment_status) || inv.payment_status === "PARTIALLY_PAID" ? false : null,
        later_links: later.slice(0, 5), link_count: later.length }];
    });
  }
  const rows = [...candidates(sales, "sale_invoices"), ...candidates(purchases, "purchase_invoices")]
    .sort((a,b) => a.journal_date.localeCompare(b.journal_date) || a.invoice_id - b.invoice_id);
  return {
    until, through: through > to ? through : null, window_open: asOf < until,
    transactions_without_details: withoutDetails, unidentified_invoices: unidentified,
    total: rows.length, offset, rows: rows.slice(offset, offset + 25),
    next_offset: offset + 25 < rows.length ? offset + 25 : null,
    scope_et: "Praegu tasumata või teadmata seisuga arved ja nähtavad hilisemad makseseosed. Kontrolli neid reskontro, panga ja aastakontrolliga. Tänane makseolek ei tõenda bilansipäeva jääki. Seoseta tasutud arved siin puuduvad.",
  };
}

// Prioritise questions, never infer a disclosure exemption from missing activity.
function noteEvidence(sheet: AnnualWorksheet, chart: Account[], relatedActivity: boolean) {
  const accounts = activeAccounts(sheet.rows, chart);
  const ids = (row: string) => sheet.rows.find(r => r.id === row)?.movements?.active_accounts ?? [];
  const topics = [
    { topic: "inventory", accounts: accounts.filter(isStockAccount).map(a => a.id), evidence_et: "Inventuurileht, kogused, omahind ja allahindlused" },
    { topic: "fixed_assets", accounts: fixedAssetAccounts(sheet.rows, accounts),
      evidence_et: "Põhivarakaardid ja kasutuselevõtu kuupäevad" },
    { topic: "employees", accounts: ids("staff"), evidence_et: "Palgaarvestus ja aasta keskmine töötajate arv" },
    { topic: "loans", accounts: accounts.filter(a => loanRole(a)).map(a => a.id), evidence_et: "Lepingud, intressiarvestus ja tagasimaksegraafikud" },
    { topic: "related_parties", accounts: [], evidence_et: "Seose kehtivus tehingu päeval, kokkulepped ja saldokinnitused" },
  ];
  return topics.filter(t => t.accounts.length || (t.topic === "related_parties" && relatedActivity))
    .map(t => ({ ...t, status: sheet.questions.find(q => q.topic === t.topic)?.status }));
}

export function annualPreparation(sheet: AnnualWorksheet, input: WorksheetInput["preparation"],
  name: string | null | undefined, asOf: string, sales: SaleInvoice[], purchases: PurchaseInvoice[], transactions: Transaction[],
  chart: Account[], relatedActivity: boolean) {
  const { from, to } = sheet.period;
  if (input && (input.company !== name?.trim() || input.from !== from || input.to !== to)) {
    throw new WorksheetError("Confirm the active company and exact reporting period for preparation.");
  }
  uniqueRows(input?.balances ?? [], b => b.account_id);
  const evidence = new Map(input?.balances?.map(b => [b.account_id, b]));
  const inventory = Object.entries(documents).flatMap(([id, document_et]) => {
    const row = sheet.rows.find(r => r.id === id)!;
    const start = new Map(row.opening_sources?.map(a => [a.account_id, a.amount]));
    const end = new Map(row.sources?.map(a => [a.account_id, a.amount]));
    const accounts = Array.from(new Set([...start.keys(), ...end.keys(), ...(row.movements?.active_accounts ?? [])]), account_id => {
      const supplied = evidence.get(account_id);
      evidence.delete(account_id);
      const closing = end.get(account_id) ?? 0;
      const delta = supplied ? (toCents(supplied.closing_eur) - toCents(closing)) / 100 : null;
      return { account_id, opening_eur: start.get(account_id) ?? 0, closing_eur: closing,
        evidence: wrapUntrustedOcr(supplied?.evidence), supplied_eur: supplied?.closing_eur ?? null,
        difference_eur: delta, status: delta === null ? "missing" : delta === 0 ? "amount_match" : "difference" };
    });
    return accounts.length ? [{ id, document_et, accounts }] : [];
  });
  if (evidence.size) throw new WorksheetError("Supply each balance only for an account listed in the inventory.");
  const accounts = inventory.flatMap(group => group.accounts);
  const differences = accounts.filter(a => a.status === "difference").map(a => a.account_id);
  const sections = (["operations", "changes", "investments", "risks", "plans"] as const)
    .map(topic => ({ topic, owner_text: wrapUntrustedOcr(input?.management?.[topic]) }));
  const stage = sheet.comparison?.stage;
  const priority_notes = noteEvidence(sheet, chart, relatedActivity);
  // RPS § 15 lg 3: "Aastaaruande koostamiseks inventeeritakse raamatupidamiskohustuslase varade ja kohustiste saldod".
  // A topic with accounts stays open even when its note is not on the compulsory list.
  const inBooks = new Set<string>(priority_notes.filter(n => n.accounts.length).map(n => n.topic));
  return {
    inventory, balance_differences: differences, priority_notes,
    missing: {
      account_evidence: accounts.filter(a => a.status === "missing").map(a => a.account_id),
      notes: sheet.questions.filter(q => q.status === "open" && (q.level !== "not_on_compulsory_list" || inBooks.has(q.topic))).map(q => q.topic),
      management: sections.filter(s => !s.owner_text).map(s => s.topic),
      previous_rows: sheet.missing_previous,
    },
    followup: invoiceFollowup(to, asOf, sales, purchases, transactions, input?.followup_offset ?? 0),
    activity: { sections, financial_summary_et: sheet.activity_draft.financial_summary_et, requires_review: true },
    checklist: [
      { step: "year_check", action_et: "Vaata üle aastakontrolli leiud, lüngad ja kinnitamata dokumendid.", ledger_warnings: sheet.ledger_issues.length },
      { step: "inventory", action_et: "Võrdle alg- ja lõppsaldod tõenditega. Kontrolli eraldi aasta tulemit ja puuduvaid kontosid." },
      { step: "drafts", action_et: "Kontrolli võrdlusandmeid, lisasid, tegevusaruannet ja jaotuse ettepanekut.", proposal_available: !differences.length && !!sheet.allocation_draft.proposal_et },
      { step: "registry", differences: sheet.comparison?.differences.length ?? null,
        action_et: stage === "filed" ? "Võrdle esitatud faili, lisasid ja registri kinnitust. Ära esita uuesti."
          : stage === "transferred" ? "Kontrolli registris vorme, allkirju ja esitamise olekut. Ära alusta uut aruannet."
          : "Kontrolli olemasoleva aruande olekut ja e-arveldaja eelvaadet enne edastamist." },
    ],
    scope_et: "Tööleht kasutab nähtavaid saldosid ja omaniku andmeid. Summa kattumine ei kinnita dokumendi sisu ega aruande valmisolekut.",
  };
}
