import { addUtcDays, getMonthLastDay } from "../../date-utils.js";
import { isStrictDate, isStrictDateRange, parseStrictMonth } from "../../strict-date.js";
import { normalizeDate } from "../../tools/receipt-extraction.js";
import { exceptionEvidence, periodEntries, type Exception, type PeriodEntry } from "./period-entries.js";
import type { CheckResult, YearLedger } from "./types.js";

function deferralIds(data: YearLedger) {
  return new Set(data.accounts.filter(a => ["Varad", "Kohustused"].includes(a.account_type_est) &&
    !a.is_vat_account && !/maksuamet|maksude|ettemaksukonto|tax prepayment/iu.test(a.name_est) &&
    /ettemaks|ettemakstud|tulevaste perioodide|viitvõl|viitlaek|deferred (income|revenue|expense)|prepaid|prepayment|accrued/iu.test(a.name_est))
    .map(a => a.id));
}

export function cutoffAccountIds(data: YearLedger) {
  return new Set([...deferralIds(data), ...data.accounts.filter(a =>
    a.account_type_est === "Kulud" || a.account_type_est === "Tulud").map(a => a.id)]);
}

interface Range { from: string; to: string }

// Require a range or a recognisable month, not an arbitrary embedded year.
// Only service-labelled dates are usable on their own outside invoice numbers.
function serviceRange(text: string, number: boolean): Range | undefined {
  if (/maksetähtaeg|due date|viide |lepingu nr|credit note|kreeditarve|paranduskanne/iu.test(text)) return;
  const span = /(?<!\d)(\d{4}-\d{2}-\d{2}|\d{1,2}[./]\d{1,2}[./]\d{4})\s*(?:[-–—]|\.{2,3}|kuni|to|through)\s*(\d{4}-\d{2}-\d{2}|\d{1,2}[./]\d{1,2}[./]\d{4})(?!\d)/iu.exec(text);
  if (span) {
    const from = normalizeDate(span[1]), to = normalizeDate(span[2]);
    if (from && to && from <= to) return { from, to };
    return;
  }
  const service = /teenus|periood|service|subscription|rent|üür|tarne|delivery|period|litsents|license|tellimus/iu.test(text);
  const day = /(?:^|\s)(\d{4}-\d{2}-\d{2}|\d{1,2}[./]\d{1,2}[./]\d{4})(?=$|[\s,;])/u.exec(text);
  if (day && (service || number)) {
    const date = normalizeDate(day[1]);
    if (date) return { from: date, to: date };
  }
  const numeric = /(?:^|[\s:])(?:(\d{4})[-./](\d{2})|(\d{1,2})[./](\d{4}))(?=$|[\s,;])/u.exec(text);
  let month: string | undefined;
  if (numeric && (service || (!number && text.trim() === numeric[0].trim()))) {
    month = parseStrictMonth((numeric[1] ?? numeric[4]) + "-" + (numeric[2] ?? numeric[3]).padStart(2, "0"))?.canonical;
  }
  for (const match of text.matchAll(/(?<!\p{L})(\p{L}{3,12})\.?\s+(\d{4})(?!\d)/gu)) {
    const date = normalizeDate("1. " + match[1] + " " + match[2]);
    if (date) { month = date.slice(0, 7); break; }
  }
  if (month) return { from: month + "-01", to: month + "-" + getMonthLastDay(month) };
}

function evidence(row: PeriodEntry, gaps: Set<string>): Range[] {
  const inv = row.invoice;
  if (inv && "sale_invoice_type" in inv && (inv.period_start_date || inv.period_end_date)) {
    const from = inv.period_start_date, to = inv.period_end_date;
    if (from && to && isStrictDateRange(from, to)) return [{ from, to }];
    gaps.add("Kande " + row.journal.id + " müügiarve teenuseperiood on puudulik.");
  }
  const fields = [inv?.number, inv?.notes, row.journal.title, row.transaction?.description,
    ...(inv?.items ?? []).map(i => i.custom_title)];
  if (inv && "sale_invoice_type" in inv) fields.push(inv.invoice_content_text, inv.additional_info_content);
  return fields.flatMap(field => field ? serviceRange(field, field.trim() === inv?.number?.trim()) ?? [] : []);
}

export function checkCutoff(data: YearLedger): CheckResult {
  const gaps = new Set<string>();
  const rows: Exception[] = [];
  const { from, to } = data.period;
  const entries = periodEntries(data, gaps, deferralIds(data), row =>
    evidence(row, gaps).some(r => r.from <= to && r.to >= from));
  const first = addUtcDays(from, 44), before = addUtcDays(to, -44), after = addUtcDays(to, 45);
  let applicable = false;
  for (const row of entries) {
    const date = row.journal.effective_date;
    const issued = row.invoice?.create_date;
    if (date > after && !(issued && issued >= from && issued <= to)) continue;
    applicable = true;
    if (row.deferred) continue;
    if (row.invoice && (!issued || !isStrictDate(issued))) gaps.add("Kande " + row.journal.id + " arve kuupäeva ei saanud kontrollida.");
    const ranges = evidence(row, gaps);
    const spans = ranges.some(r => r.from <= to && r.to > to || r.from < from && r.to >= from && date <= first);
    const earlier = ranges.some(r => (date >= from && date <= first && r.to < from) || (date > to && r.to >= from && r.to <= to));
    const later = (date >= before && date <= to && ranges.some(r => r.from > to)) ||
      (date < from && ranges.some(r => r.from >= from && r.from <= to));
    const supportsBooking = ranges.length > 0 && ranges.every(r => date < from ? r.to < from
      : date > to ? r.from > to : r.from >= from && r.to <= to);
    const split = !supportsBooking && issued && isStrictDate(issued) &&
      ((issued >= from && issued <= to) !== (date >= from && date <= to));
    const reason = spans ? "Teenuseperiood ulatub üle majandusaasta piiri. Jaotuskannet ei leidnud."
      : earlier || later ? "Teenuse aeg ja kanne on eri majandusaastates."
      : split ? "Arve ja kande kuupäevad on eri majandusaastates." : undefined;
    if (reason) rows.push({ ...row, reason });
  }
  const result: CheckResult = { findings: [] };
  if (gaps.size) result.gaps = [...gaps];
  else if (!applicable) result.notApplicable = "Kontrollitavaid kulu- ega tulukandeid ei olnud.";
  if (rows.length) result.findings.push({
    ...exceptionEvidence(rows), code: "period_mismatch", level: "question",
    message: "Arve, teenuse või kande kuupäevad viitavad eri majandusaastatele.",
    question: "Millal kaup üle anti või teenus osutati ja kuidas jagati summa aastate vahel?",
    action: "Võrdle arveid lepingute ja perioodide vahel tehtud jaotuskannetega.",
    amounts: { amount: rows.reduce((sum, r) => sum + r.cents, 0) / 100 },
  });
  return result;
}
