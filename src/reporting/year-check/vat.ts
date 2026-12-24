import { ESTONIAN_VAT_METADATA, standardVatRateOn, VAT_REGISTRATION_THRESHOLD_EUR } from "../../estonian-tax-rules.js";
import { LIMITED_GOODS_THRESHOLD_EUR } from "../../limited-vat-guidance.js";
import { classifySupplier, computeLimitedVatMonth, EU_COUNTRIES_EXCEPT_EST, limitedVatDocumentNumber, supplierChargedVat } from "../../limited-vat.js";
import { asCents, creditRefersTo, purchaseTiming, reversedPurchase } from "./vat-evidence.js";
import { deductedInputVatOn, pastInputVat } from "../../input-vat-history.js";
import { roundMoneyExact } from "../../money.js";
import { exactCents } from "../../money-cents.js";
import { verifiedPurchaseNets } from "../../purchase-invoice-readback-numbers.js";
import { normalizeInvoiceNumberForComparison } from "../../purchase-invoice-status.js";
import { isStrictDate } from "../../strict-date.js";
import type { Account, Journal, PurchaseInvoice } from "../../types/api.js";
import { debit } from "./holders.js";
import type { CheckResult, Finding, YearLedger } from "./types.js";

const serviceText = /pilveteenus|saas|software|cloud|reklaam|advertising|consulting|konsultatsioon|andmetöötlus/iu;

function role(a: Account) {
  const name = a.name_est + " " + a.name_eng;
  if (a.account_type_est === "Tulud") {
    if (/dividend|investeering|väärtpaber|põhivara müü|investment|securities|fixed asset|deposit interest|hoiuseintress|kursivahe|maksuvaba (?:tervishoid|õpe)/iu.test(name)) return;
    if (/rent|üür|kindlustus|insurance|finantsteen|financial service|laenuintress|intressitulu laen/iu.test(name)) return "conditional";
    if (/müük|müügi|käive|sales|revenue|teenuste tulu/iu.test(name)) return "sales";
  }
  if (a.account_type_est !== "Varad" && a.account_type_est !== "Kohustused") return;
  if (/pöördmaks|pöördkäibemaks|reverse.charge/iu.test(name)) return "reverse";
  if (/sisendkäibemaks|käibemaks ostu|input vat|deductible vat/iu.test(name)) return "input";
  if (/käibemaks (?:müügil|el)|käibemaksukohustis|arvestatud käibemaks|output vat|vat upon sale/iu.test(name)) return "output";
  if (a.is_vat_account) return "unknown";
}

export function vatAccountIds(data: YearLedger) {
  return new Set(data.accounts.filter(role).map(a => a.id));
}

interface Item { j: Journal; cents: number; invoice?: PurchaseInvoice }
function evidence(rows: Item[]) {
  const ids = rows.map(r => r.j.id!);
  const purchases = rows.flatMap(r => r.invoice?.id ? [r.invoice.id] : []);
  return {
    journal_ids: ids, purchase_ids: purchases, count: rows.length, date: rows[0].j.effective_date,
    cause_ids: [...ids.map(id => "journal:" + id), ...purchases.map(id => "purchase:" + id)],
  };
}

function checkLimit(rows: Item[], goods: boolean, data: YearLedger, findings: Finding[]) {
  const threshold = goods ? LIMITED_GOODS_THRESHOLD_EUR : VAT_REGISTRATION_THRESHOLD_EUR;
  const years = new Map<string, Item[]>();
  for (const row of rows) {
    const year = row.j.effective_date.slice(0,4);
    if (!years.has(year)) years.set(year, []);
    years.get(year)!.push(row);
  }
  for (const list of years.values()) {
    let total = 0, crossing: Item | undefined;
    for (const row of list) {
      total += row.cents;
      if (total <= threshold * 100) crossing = undefined;
      else crossing ??= row;
    }
    if (!crossing || crossing.j.effective_date < data.period.from) continue;
    findings.push({
      code: goods ? "vat_acquisition_threshold" : "vat_threshold", level: "question",
      ...evidence(list), date: crossing.j.effective_date, amounts: { amount: total / 100, threshold },
      // The crossing, not every invoice in the year, is the direct cause.
      cause_ids: evidence([crossing]).cause_ids,
      message: goods ? "ELi kaubaostude summa võib ületada piiratud registreerimise piiri."
        : "Kalendriaasta käive võib ületada käibemaksukohustuslasena registreerimise piiri.",
      question: goods ? "Millised kaubad saabusid teisest ELi riigist Eestisse?"
        : "Millised tehingud kuuluvad Eestis arvestatava käibe hulka?",
      action: goods ? "Kontrolli kaupade liikumist ja registreerimise kuupäeva (KMS § 21)."
        : "Kontrolli käibe tekkimise kohta ning kinnisvara-, kindlustus- ja finantstehingute sisu (KMS § 19 ja § 19¹ lg 3).",
    });
  }
}

function reverseDue(invoice: PurchaseInvoice, date: string) {
  const rate = standardVatRateOn(date);
  const items = invoice.items ?? [];
  const prices = verifiedPurchaseNets(items, invoice.net_price, { allowDerivedUnit: true });
  if (rate == null || !prices || !items.some(i => i.reversed_vat_id != null)) return;
  let due = 0;
  for (const [i, line] of items.entries()) {
    if (line.reversed_vat_id == null) continue;
    const base = line.base_total_net_price ?? (invoice.cl_currencies_id === "EUR" ? prices.nets[i] : undefined);
    if (base == null || asCents(base) == null) return;
    due += exactCents(roundMoneyExact([base, rate], [100]));
  }
  return due;
}

export function checkVat(data: YearLedger): CheckResult {
  const findings: Finding[] = [];
  const gaps = new Set<string>();
  const start = data.period.from.slice(0,4) + "-01-01";
  const history = data.vatHistory ?? [];
  const undatedYears = new Set<string>();
  const statusAt = (date: string) => {
    const matches = history.filter(p => isStrictDate(p.from) && isStrictDate(p.to) && p.from <= date && date <= p.to);
    if (matches.length === 1) return matches[0].status;
    undatedYears.add(date.slice(0,4));
    gaps.add("Tehingupäeva käibemaksustaatus pole üheselt teada. Kontrolli registreerimise algus- ja lõppkuupäevi.");
  };
  if (!data.purchases) gaps.add("Ostuarveid ei saanud kontrollida.");
  if (!data.sales) gaps.add(data.salesDisabled ? "Müügiarveid selles seadistuses ei kontrollitud." : "Müügiarveid ei saanud kontrollida.");
  const roles = new Map(data.accounts.map(a => [a.id, role(a)]));
  const invoices = new Map(data.purchases?.filter(i => !i.is_deleted && i.status === "CONFIRMED").map(i => [i.id, i]));
  const clients = new Map(data.clients?.filter(c => !c.is_deleted).map(c => [c.id, c]));
  const sales = new Map(data.sales?.filter(i => !i.is_deleted && i.status === "CONFIRMED").map(i => [i.id, i]));
  const incompleteMonths = new Set<string>();
  const timing = purchaseTiming(data, incompleteMonths);
  const journals = data.journals.filter(j => j.registered && !j.is_deleted && j.effective_date >= start &&
    j.effective_date <= data.asOf && !["INITIAL","YEAR_CLOSING","EMTA_VAT_DECLARATION","EMTA_PREPAYMENT"].includes(j.operation_type ?? ""))
    .sort((a,b) => a.effective_date.localeCompare(b.effective_date) || a.id! - b.id!);
  const posted = new Set<number>();
  const postedSales = new Set<number>();
  const byId = new Map(journals.map(j => [j.id, j]));
  const corrections = new Map<number, Journal[]>();
  const references = new Map<string, Journal[]>();
  const ref = (j: Journal) => {
    const inv = j.operation_type === "PURCHASE_INVOICE" ? invoices.get(j.operations_id) : undefined;
    const number = normalizeInvoiceNumberForComparison(inv?.number || j.document_number);
    const client = inv?.clients_id ?? j.clients_id;
    return number && client ? client + "/" + number : undefined;
  };
  for (const j of journals) {
    if (j.operation_type === "PURCHASE_INVOICE" || j.operation_type === "SALE_INVOICE") {
      const key = ref(j);
      if (key) references.set(key, [...(references.get(key) ?? []), j]);
      if (j.operations_id && j.operation_type === "PURCHASE_INVOICE") posted.add(j.operations_id);
      if (j.operations_id && j.operation_type === "SALE_INVOICE") postedSales.add(j.operations_id);
    }
  }
  const linked = new Set<Journal>();
  const roots = new Map<number, number>();
  const purchases = journals.filter(j => j.operation_type === "PURCHASE_INVOICE" && invoices.has(j.operations_id));
  // Only an unambiguous, complete credit can cancel an earlier purchase.
  for (const credit of purchases) {
    const inv = invoices.get(credit.operations_id)!;
    if ((inv.gross_price ?? 0) >= 0) continue;
    const matches = purchases.filter(j => {
      const original = invoices.get(j.operations_id)!;
      return !corrections.has(j.id!) && original.gross_price === -inv.gross_price! &&
        original.cl_currencies_id === inv.cl_currencies_id && creditRefersTo(inv, original);
    });
    if (matches.length === 1 && reversedPurchase([matches[0], credit])) {
      const source = matches[0].id!;
      roots.set(credit.id!, source);
      corrections.set(source, [credit]);
      linked.add(credit);
    }
  }
  for (const j of journals) {
    if (j.operation_type && j.operation_type !== "ENTRY") continue;
    const matches = references.get(ref(j) ?? "");
    const id = j.parent_id ?? (matches?.length === 1 && matches[0].effective_date <= j.effective_date ? matches[0].id : undefined);
    if (id == null || !byId.has(id) || id === j.id) continue;
    const root = roots.get(id) ?? id;
    const source = byId.get(root)!;
    const purchase = source.operation_type === "PURCHASE_INVOICE" ? invoices.get(source.operations_id) : undefined;
    if (purchase && !j.postings.some(p => !p.is_deleted && (roles.get(p.accounts_id) ||
      (p.accounts_id !== purchase.liability_accounts_id && p.accounts_id !== purchase.cash_accounts_id &&
        source.postings.some(q => q.accounts_id === p.accounts_id && !q.is_deleted))))) continue;
    roots.set(j.id!, root);
    corrections.set(root, [...(corrections.get(root) ?? []), j]);
    linked.add(j);
  }
  const turnover: Item[] = [], goods: Item[] = [], services: Item[] = [], input: Item[] = [];
  const monthly = new Map<string, Item[]>();
  const booked = new Map<string, Item[]>();
  let active = false;
  for (const j of journals) {
    const date = j.effective_date;
    if (linked.has(j)) continue;
    const invoice = j.operation_type === "PURCHASE_INVOICE" ? invoices.get(j.operations_id) : undefined;
    const time = invoice && timing(invoice);
    const serviceDate = time?.date ?? date;
    const serviceInPeriod = serviceDate >= data.period.from && serviceDate <= data.end;
    // Later invoices can complete the evidence for a payment made this year.
    if (date > data.end && (!invoice || !serviceInPeriod)) continue;
    const sale = j.operation_type === "SALE_INVOICE" ? sales.get(j.operations_id) : undefined;
    if (j.operation_type === "PURCHASE_INVOICE" && !invoice) {
      gaps.add("Ostukande kinnitatud arvet ei leidnud.");
      incompleteMonths.add(date.slice(0,7));
    }
    if (j.operation_type === "SALE_INVOICE" && !sale && !data.salesDisabled)
      gaps.add("Müügikande kinnitatud arvet ei leidnud.");
    const current = date >= data.period.from && date <= data.end;
    const markIncomplete = () => {
      if (invoice && serviceInPeriod) incompleteMonths.add(serviceDate.slice(0,7));
    };
    const related = [j, ...(corrections.get(j.id!) ?? [])];
    if (!invoice && !sale && !related.some(r => r.postings.some(p => !p.is_deleted && roles.get(p.accounts_id)))) continue;
    if (current) active = true;
    if (related.some(r => data.invalidEur?.has(r.id!))) {
      markIncomplete();
      gaps.add("Kande " + j.id + " eurosummat ei saanud kontrollida.");
      continue;
    }
    let revenue = 0, deducted = 0, output = 0, reverse = false;
    for (const r of related) for (const p of r.postings) {
      if (p.is_deleted) continue;
      const kind = roles.get(p.accounts_id);
      if (!kind) continue;
      const value = debit(p, r);
      if (kind === "sales" || kind === "conditional") revenue -= value;
      if (kind === "input") deducted += value;
      if (kind === "output") output -= value;
      if (kind === "reverse") {
        reverse = true;
        if (p.type === "D") deducted += value;
        else output -= value;
      }
      if (kind === "unknown") gaps.add("Käibemaksukonto rolli ei saanud määrata.");
    }
    const status = statusAt(current || !invoice ? date : serviceDate);
    if (!status) { markIncomplete(); continue; }
    const pkm = /^PKM-(\d{4}-\d{2})(?:-P\d+)?$/u.exec(j.document_number ?? "");
    if (pkm && current && status === "limited") {
      const month = pkm[1]!;
      if (!output) incompleteMonths.add(month);
      booked.set(month, [...(booked.get(month) ?? []), { j, cents: output }]);
    }
    if (sale && status !== "full" && !j.postings.some(p => !p.is_deleted &&
      ["sales","conditional"].includes(roles.get(p.accounts_id) ?? "")))
      gaps.add("Müügiarve tulukonto rolli ei saanud käibe arvutamiseks kinnitada.");
    if (revenue && status !== "full") {
      if (date < ESTONIAN_VAT_METADATA.registration.scope_effective_from)
        gaps.add("Selle aasta käibe koosseisu ei saanud kontrollida.");
      else if (sale?.cl_countries_id && sale.cl_countries_id !== "EST")
        gaps.add("Väliskliendi käibe tekkimise kohta ei saanud kinnitada.");
      else turnover.push({ j, cents: revenue });
    }
    let taxDate = date;
    if (invoice) {
      if (!isStrictDate(invoice.create_date)) { markIncomplete(); gaps.add("Ostuarve kuupäev puudub."); continue; }
      const cancelled = reversedPurchase(related);
      if (cancelled == null) { markIncomplete(); gaps.add("Ostuarve paranduse eurosummat ei saanud kontrollida."); continue; }
      if (cancelled) continue;
      if (!time) { markIncomplete(); gaps.add("Ostuarve makse kuupäeva või osalise ettemakse jaotust ei saanud kinnitada."); continue; }
      taxDate = time.date;
      if (statusAt(taxDate) !== status) { markIncomplete(); gaps.add("Arve ja kande käibemaksustaatust tuleb võrrelda."); continue; }
      const client = clients.get(invoice.clients_id);
      const items = invoice.items ?? [];
      if (status !== "full" && !client?.cl_code_country) {
        markIncomplete();
        gaps.add("Tarnija riiki ei saanud kontrollida.");
      }
      const supplier = classifySupplier(client, undefined);
      if (serviceInPeriod && status === "limited" && supplier.decision === "unclassified" &&
        !items.some(i => i.reversed_vat_id != null) && !reverse && !output) {
        const month = taxDate.slice(0,7);
        const service = items.length && items.every(i => serviceText.test(i.custom_title));
        const result = service && computeLimitedVatMonth(month, [{ invoice, client, payments: time.payments }],
          new Map([[invoice.clients_id, "counts"]]), {});
        const due = result ? asCents(result.included[0]?.vat) : undefined;
        if (due == null) incompleteMonths.add(month);
        else monthly.set(month, [...(monthly.get(month) ?? []), { j, invoice, cents: due }]);
      }
      if (status === "none" && supplier.decision === "unclassified") {
        const eu = EU_COUNTRIES_EXCEPT_EST.has(client!.cl_code_country.toUpperCase());
        const charged = supplierChargedVat(invoice);
        const nets = verifiedPurchaseNets(items, invoice.net_price);
        if (!nets || charged !== false) gaps.add("Välisostu maksustamist või kauba ja teenuse jaotust ei saanud kinnitada.");
        else for (const [i, item] of items.entries()) {
          const value = item.base_total_net_price ?? (invoice.cl_currencies_id === "EUR" ? nets.nets[i] : undefined);
          const cents = asCents(value);
          if (cents == null) { gaps.add("Välisostu eurosumma puudub."); continue; }
          const text = item.custom_title ?? "";
          if (serviceText.test(text)) {
            if (serviceInPeriod) services.push({ j, invoice, cents });
          } else if (item.products_id || /kau[pb]|goods|merchandise|tooraine|materjal|seadmed/iu.test(text)) {
            if (eu && date <= data.end) goods.push({ j, invoice, cents });
          } else gaps.add("Välisostu liiki ei saanud kinnitada.");
        }
      }
      if (status !== "full" && items.some(item => deductedInputVatOn(item.purchase_accounts_id, items) ||
        pastInputVat(item, items) === "partly_deducted") && !deducted) {
        gaps.add("Arveridade sisendkäibemaksu ei saanud pearaamatuga siduda.");
      }
    }
    if (!current) continue;
    if (status !== "full" && deducted > 0) input.push({ j, invoice, cents: deducted });
    if (reverse || invoice?.items?.some(item => item.reversed_vat_id != null) || (invoice && output > 0)) {
      const expected = invoice && reverseDue(invoice, taxDate);
      if (expected == null) gaps.add("Pöördmaksustamise alust ei saanud arveridade järgi kinnitada.");
      else if (Math.abs(output - expected) > 1) findings.push({
        ...evidence([{ j, cents: output, invoice }]), code: "reverse_vat_review", level: "question",
        amounts: { amount: output / 100, expected: expected / 100, difference: (output-expected) / 100 },
        message: "Pöördmaksustamise summa erineb arveridade järgi arvutatud summast.",
        question: "Kas kõigile märgitud ridadele kehtis sama määr?",
        action: "Võrdle arve ridu, tehingu aega ja käibemaksukannet.",
      });
    }
  }
  for (const invoice of invoices.values()) {
    if (invoice.journal_date >= start && invoice.journal_date <= data.end && !posted.has(invoice.id!)) {
      incompleteMonths.add((timing(invoice)?.date ?? invoice.journal_date).slice(0,7));
      gaps.add("Ostuarve kinnitatud kannet ei leidnud.");
    }
  }
  for (const invoice of sales.values()) {
    if (invoice.journal_date >= start && invoice.journal_date <= data.end && !postedSales.has(invoice.id!))
      gaps.add("Müügiarve kinnitatud kannet ei leidnud.");
  }
  for (const month of new Set([...monthly.keys(), ...booked.keys(), ...incompleteMonths])) {
    const expectedRows = monthly.get(month), actualRows = booked.get(month) ?? [];
    if (!expectedRows && !actualRows.length && !history.some(p => p.status === "limited" &&
      p.from.slice(0,7) <= month && month <= p.to.slice(0,7))) continue;
    if (!expectedRows || incompleteMonths.has(month)) {
      gaps.add(limitedVatDocumentNumber(month) + " alus või maksusumma jäi kontrollimata.");
      continue;
    }
    const expected = expectedRows.reduce((s,r) => s+r.cents,0);
    const actual = actualRows.reduce((s,r) => s+r.cents,0);
    if (Math.abs(actual - expected) > 1) findings.push({
      ...evidence([...expectedRows,...actualRows]), code: "reverse_vat_review", level: "question",
      amounts: { amount: actual/100, expected: expected/100, difference: (actual-expected)/100 },
      message: limitedVatDocumentNumber(month) + " ja välisteenustelt arvutatud käibemaks erinevad.",
      question: "Kas need teenused kuulusid pöördmaksustamisele ja kus maks kirjendati?",
      action: "Võrdle arveid, makseid ja kuu paranduskandeid.",
    });
  }
  const dated = (row: Item) => !undatedYears.has(row.j.effective_date.slice(0,4));
  checkLimit(turnover.filter(dated), false, data, findings);
  checkLimit(goods.filter(dated), true, data, findings);
  if (input.length) findings.push({ ...evidence(input), code: "input_vat_review", level: "question",
    amounts: { amount: input.reduce((s,r) => s+r.cents,0)/100 },
    message: "Sisendkäibemaks on kirjendatud ajal, mil ettevõte polnud täieõiguslik käibemaksukohustuslane.",
    question: "Mis alusel sisendkäibemaks maha arvati?", action: "Kontrolli arveid, registreerimise aega ja parandusi." });
  const pending = services.filter(r => r.cents > 0);
  for (const credit of services.filter(r => r.cents < 0)) {
    const matches = pending.filter(r => creditRefersTo(credit.invoice!, r.invoice!));
    if (matches.length === 1) matches[0].cents += credit.cents;
    else gaps.add("Välisteenuse kreeditarvet ei saanud algse arvega siduda.");
  }
  const open = pending.filter(r => r.cents > 0);
  const netServices = open.reduce((s,r) => s+r.cents,0);
  if (netServices > 0) findings.push({ ...evidence(open), code: "foreign_service_review", level: "question",
    amounts: { amount: netServices/100 }, message: "Enne registreerimist on ostetud välismaalt teenuseid.",
    question: "Kas teenuse saamisel tuli end registreerida piiratud maksukohustuslasena?",
    action: "Kontrolli teenuse liiki, tarnija registreeringut ja makse aega." });
  return { findings, gaps: [...gaps], ...(!active && !findings.length ? { notApplicable: "Käibemaksuga seotud tehinguid ei leidnud." } : {}) };
}
