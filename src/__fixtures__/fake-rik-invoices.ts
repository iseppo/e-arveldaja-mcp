import type { Posting } from "../types/api.js";
import { HttpError } from "../http-client.js";
import type { FakeRikLedger } from "./fake-rik-ledger.js";
import { type Method, type Row, conflict, success, requireRow, checkDimension } from "./fake-rik-common.js";

type InvoiceTable = "purchase_invoices" | "sale_invoices";

const money = (value: number) => Math.sign(value) * Math.round((Math.abs(value) + 1e-10) * 100) / 100;
const sum = (rows: Row[], field: string) => money(rows.reduce((total, row) => total + Number(row[field] ?? 0), 0));

function counterparty(invoice: Row, purchase: boolean) {
  const prefix = invoice.paid_in_cash ? "cash" : purchase ? "liability" : "receivable";
  return {
    accountId: Number(invoice[prefix + "_accounts_id"] ?? (purchase ? 2310 : 1210)),
    dimensionId: (invoice[prefix + "_accounts_dimensions_id"] ?? null) as number | null,
  };
}

// A small, valid one-page PDF. The file download is simulated, never the invoice template.
function syntheticPdf(id: number): string {
  const stream = `BT /F 14 Tf 30 100 Td (Synthetic invoice ${id}) Tj ET\n`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Count 1 /Kids [3 0 R] >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const xref = ["0000000000 65535 f "];
  objects.forEach((object, index) => {
    xref.push(String(pdf.length).padStart(10, "0") + " 00000 n ");
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  return pdf + `xref\n0 6\n${xref.join("\n")}\ntrailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`;
}

export class FakeInvoices {
  readonly purchases = new Map<number, Row>();
  readonly sales = new Map<number, Row>();
  /** Company-specific derived checks from the 01.10.2026 changelog, keyed by fake invoice id. */
  readonly classifierErrors = new Map<number, string[]>();
  private nextId = 8001;
  private nextSaleLine = 1;
  private readonly payments = new Map<Row, Map<number, number>>();

  constructor(private readonly ledger: FakeRikLedger) {}

  handle(method: Method, path: string, body: Row = {}): unknown {
    const [, table, key, action] = path.split("/");
    const purchase = table === "purchase_invoices";
    const records = purchase ? this.purchases : this.sales;
    if (method === "POST") {
      while (this.purchases.has(this.nextId) || this.sales.has(this.nextId)) this.nextId++;
      const id = this.nextId;
      const draft = this.draft(id, purchase, body, method, path);
      records.set(id, draft);
      if (!purchase) this.refreshCredited(draft);
      this.nextId++;
      return success(id);
    }
    const id = Number(key);
    const invoice = requireRow(records, id, method, path);
    if (action === "register") {
      if (invoice.status !== "PROJECT") throw conflict(method, path, "Object already registered.");
      const failures = this.classifierErrors.get(id);
      if (failures?.length) throw conflict(method, path, ["Line classifiers are derived from settings.", ...failures]);
      this.register(invoice, purchase, path);
    } else if (action === "invalidate") {
      if (invoice.status !== "CONFIRMED") throw conflict(method, path, "Object not registered.");
      if (Array.isArray(invoice.transactions) && invoice.transactions.length) throw conflict(method, path, "Invoice has linked transactions.");
      for (const journalId of (invoice.journals ?? []) as number[]) {
        const journal = this.ledger.journals.get(journalId);
        if (journal) journal.is_deleted = true;
      }
      Object.assign(invoice, { status: "PROJECT", journals: [], payment_status: "" });
      if (!purchase) this.refreshCredited(invoice);
    } else if (action) {
      return this.saleAction(invoice, action, method, path, body);
    } else if (invoice.status === "PROJECT") {
      if (method === "DELETE") records.delete(id);
      else records.set(id, this.draft(id, purchase, body, method, path, invoice));
      if (!purchase) this.refreshCredited(invoice);
    } else {
      const allowed = purchase ? ["notes"] : ["notes", "invoice_info", "payment_description", "additional_info_content"];
      const { items, ...fields } = body;
      if (method !== "PATCH" || invoice.status !== "CONFIRMED" ||
          Object.keys(fields).some(field => !allowed.includes(field)) ||
          (items !== undefined && JSON.stringify(items) !== JSON.stringify(invoice.items))) {
        throw conflict(method, path, "Confirmed invoice cannot be changed.");
      }
      Object.assign(invoice, fields);
    }
    return success();
  }

  private draft(id: number, purchase: boolean, body: Row, method: Method, path: string, prior?: Row): Row {
    const data = { ...body };
    for (const field of ["is_deleted", "is_xls_imported", "bank_payment_orders_id", "files_id", "base_document_files_id",
      "journals", "transactions", "settlements", "credit_invoices", "deliveries", "status", "payment_status", "id"]) delete data[field];
    const row: Row = {
      base_document_files_id: null, paid_in_cash: false, bank_payment_orders_id: null, journals: [], transactions: [], settlements: [],
      ...(!purchase && { credit_invoices: [], deliveries: [] }),
      ...prior, ...data, id, status: "PROJECT", payment_status: "",
    };
    const client = typeof row.clients_id === "number" && this.ledger.clients.get(row.clients_id);
    if (!client || client.is_deleted || client.is_active === false) throw conflict(method, path, "Buyer or supplier is missing.");
    const required = purchase ? ["client_name", "number"] :
      ["sale_invoice_type", "cl_templates_id", "cl_countries_id", "number_suffix", "show_client_balance"];
    for (const field of [...required, "create_date", "journal_date", "term_days", "cl_currencies_id"]) {
      if (row[field] == null || row[field] === "") throw conflict(method, path, field === "number_suffix"
        ? "Please fill required field ’#(tls_object_sale_invoices)# - #(tls_object_number_suffix)#’." : field + " is missing.");
    }
    if (!Number.isInteger(row.term_days) || Number(row.term_days) > 9999 ||
        typeof row.cl_currencies_id !== "string" || row.cl_currencies_id.length !== 3 ||
        (purchase && (typeof row.number !== "string" || Array.from(row.number).length > 40 || typeof row.client_name !== "string")) ||
        (!purchase && (typeof row.show_client_balance !== "boolean" || typeof row.number_suffix !== "string" ||
          !this.ledger.reference.templates.some(template => template.id === row.cl_templates_id)))) {
      throw conflict(method, path, "Invalid invoice header.");
    }
    for (const date of [row.create_date, row.journal_date]) {
      if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) ||
          new Date(date).toISOString().slice(0, 10) !== date) throw conflict(method, path, "Invalid invoice date.");
    }
    if (!Array.isArray(data.items) || !data.items.length) throw conflict(method, path, "Products/services are missing.");
    const rate = row.cl_currencies_id === "EUR" ? 1 : Number(row.currency_rate);
    if (!Number.isFinite(rate) || rate <= 0) throw conflict(method, path, "Invalid currency rate.");
    const items = data.items.map((item, index) => this.line(item, (purchase ? id * 1000 : this.nextSaleLine) + index, purchase, rate, method, path));
    if (items.every(item => item.total_net_price === 0 && !item.project_no_vat_gross_price)) {
      throw conflict(method, path, "At least one item must have nonzero price");
    }
    const net = sum(items, "total_net_price");
    if (purchase) {
      // Recorded first read in receipt-folded-live-regression: the header awaits a totals PATCH.
      if (!prior && data.gross_price != null && !this.ledger.reference.vatInfo.vat_number) {
        throw conflict(method, path, "Gross sum and net sum with taxes differ");
      }
      row.vat_price ??= 0;
      row.gross_price ??= 0;
      row.base_vat_price = rate === 1 || !prior ? Number(row.vat_price) : money(money(Number(row.gross_price) / rate) - money(net / rate));
    } else {
      row.number_prefix ??= "";
      row.number = String(row.number_prefix) + row.number_suffix;
      // A credit note gets its number from the original below.
      if (row.sale_invoice_type !== "CREDIT-INVOICE" && [...this.sales.values()].some(sale => sale.id !== id && sale.number === row.number)) {
        throw conflict(method, path, "Invoice number is already used.");
      }
      this.checkCreditNote(row, items, method, path);
      if (data.client_name == null && prior?.clients_id !== row.clients_id) row.client_name = client.name;
      row.gross_price = money(net + sum(items, "vat_amount"));
      for (const pct of [5, 9, 13, 20]) {
        // The standard-rate bucket retains its historical name, including for 22% and 24%.
        const vat = sum(items.filter(item => item.vat_rate === pct || (pct === 20 && [22, 24].includes(Number(item.vat_rate)))), "vat_amount");
        row[`vat${pct}_price`] = vat;
        row[`base_vat${pct}_price`] = money(vat / rate);
      }
    }
    if (!Number.isFinite(row.gross_price) || (purchase && !Number.isFinite(row.vat_price))) throw conflict(method, path, "Invalid invoice totals.");
    if (!purchase) this.nextSaleLine += items.length;
    return { ...row, items, currency_rate: rate, net_price: net, base_net_price: purchase && !prior ? 0 : money(net / rate),
      base_gross_price: money(Number(row.gross_price) / rate) };
  }

  // Live 2026-12-22: only CREDIT-INVOICE is a credit note; every other type is stored verbatim and booked as a sale.
  private checkCreditNote(row: Row, items: Row[], method: Method, path: string): void {
    const original = this.sales.get(Number(row.credit_sale_invoices_id));
    if (row.sale_invoice_type !== "CREDIT-INVOICE") {
      if (row.credit_sale_invoices_id != null) throw new HttpError("API request failed", 500, method, path);
      if (sum(items, "total_net_price") < 0) throw conflict(method, path, "net sum is smaller than minimum permitted value (0)");
      return;
    }
    const lines = original?.status === "CONFIRMED" ? original.items as Row[] : [];
    const foreign = items.find(item => !lines.some(line => line.products_id === item.products_id && line.custom_title === item.custom_title));
    if (foreign) throw conflict(method, path, `The item (${foreign.custom_title}) added to credit invoice is not on the initial invoice.`);
    row.number = `${String(original!.number)}K`;
    if (items.some(item => Number(item.amount) >= 0 || Number(item.total_net_price) > 0)) throw conflict(method, path, "Invalid credit invoice item.");
    // Neither a line nor all notes together, drafts included, may exceed the original.
    const others = this.creditNotesOf(original!).filter(note => note.id !== row.id);
    if (items.some(item => lines.every(line => line.products_id !== item.products_id || line.custom_title !== item.custom_title ||
          Number(line.amount) < -Number(item.amount) || Number(line.total_net_price) < -Number(item.total_net_price))) ||
        money(sum(others, "net_price") + sum(items, "total_net_price")) < -Number(original!.net_price)) {
      throw conflict(method, path, "The total of credit invoices cannot be more than the initial invoice sum.");
    }
  }

  private line(input: Row, id: number, purchase: boolean, rate: number, method: Method, path: string): Row {
    if (typeof input?.custom_title !== "string" || !input.custom_title.trim() || Array.from(input.custom_title).length > 200) {
      throw conflict(method, path, "Invalid product/service title.");
    }
    const line: Row = { ...input, id };
    delete line.andmesild_classifiers;
    const product = this.ledger.reference.products.get(Number(line.products_id));
    if ((!purchase || line.products_id != null) && (!product || product.is_deleted || product.is_active === false)) {
      throw conflict(method, path, "Product not found.");
    }
    const side = purchase ? "purchase" : "sale";
    const account = side + "_accounts_id";
    const dimension = side + "_accounts_dimensions_id";
    const article = "cl_" + side + "_articles_id";
    const articles = purchase ? this.ledger.reference.purchaseArticles : this.ledger.reference.saleArticles;
    const articleId = purchase ? line[article] ?? product?.[article] : product?.[article];
    const lookup = articles.find(item => item.id === articleId);
    if (articleId != null && !lookup) throw conflict(method, path, "Invoice article not found.");
    // Product and article settings determine the account on the wire. Permit a
    // direct GL account in synthetic charts that omit the article catalogue.
    line[account] = lookup?.accounts_id ?? product?.[account] ?? (purchase ? line[account] : undefined);
    if (!purchase || (line[dimension] == null && product?.[dimension] != null)) line[dimension] = product?.[dimension] ?? null;
    checkDimension(this.ledger, line[account], line[dimension], method, path);
    if (!purchase && line.amount == null) throw conflict(method, path, "Amount is missing.");
    line.amount ??= 1;
    const unit = line.unit_net_price ?? (!purchase ? product?.sales_price : 0);
    const extended = Number(unit) * Number(line.amount);
    const net = money(!purchase && unit != null ? extended - Number(line.discount_amount ?? 0) : Number(line.total_net_price ?? extended));
    const dropdown = String(line.vat_rate_dropdown ?? "0").replace(",", ".").replace("%", "");
    const vatRate = purchase ? dropdown === "-" ? 0 : Number(dropdown) : Number(lookup?.vat_rate ?? 0);
    if (purchase) {
      line.cl_fringe_benefits_id ??= 1;
      if (vatRate === 0) Object.assign(line, { vat_accounts_id: null, vat_accounts_dimensions_id: null, cl_vat_articles_id: null });
      if (this.ledger.reference.vatInfo.vat_number) line.project_no_vat_gross_price = null;
    } else {
      line.cl_sale_articles_id = lookup?.id ?? line.cl_sale_articles_id;
      line.vat_accounts_id = lookup?.vat_accounts_id ?? null;
    }
    if (line.vat_accounts_id != null) checkDimension(this.ledger, line.vat_accounts_id, line.vat_accounts_dimensions_id, method, path);
    const vat = money(purchase && line.project_no_vat_gross_price != null ? Number(line.project_no_vat_gross_price) - net : net * vatRate / 100);
    if (![net, vatRate, vat, line.amount].every(Number.isFinite) || vatRate > 200 || net > 1e9) {
      throw conflict(method, path, "Invalid item price.");
    }
    const folded = purchase && dropdown === "-";
    return { ...line, total_net_price: net, base_total_net_price: money(net / rate), vat_rate: folded ? null : vatRate,
      vat_amount: folded && !vat ? null : vat };
  }

  private register(invoice: Row, purchase: boolean, path: string): void {
    const items = invoice.items as Row[];
    const net = Number(invoice.net_price);
    const vat = sum(items, "vat_amount");
    const headerVat = purchase ? Number(invoice.vat_price) : vat;
    const gross = Number(invoice.gross_price);
    const folded = purchase && !this.ledger.reference.vatInfo.vat_number && items.every(item => item.vat_accounts_id == null);
    if (gross !== money(net + (folded ? vat : headerVat)) ||
        (folded ? headerVat !== 0 : Math.abs(money(headerVat - vat)) > items.length / 100)) {
      throw conflict("PATCH", path, "Gross sum and net sum with taxes differ");
    }
    const counter = counterparty(invoice, purchase);
    if (invoice.paid_in_cash && invoice.cash_accounts_id == null) throw conflict("PATCH", path, "Cash account is missing.");
    // The scenario charts usually omit the standard payable and receivable accounts.
    if (counter.accountId !== (purchase ? 2310 : 1210) || counter.dimensionId != null ||
        this.ledger.accounts.some(account => account.id === counter.accountId)) {
      checkDimension(this.ledger, counter.accountId, counter.dimensionId, "PATCH", path);
    }
    const id = this.ledger.allocateJournalId();
    const postings: Posting[] = [];
    const direction = purchase ? 1 : -1;
    const post = (accountId: number, dimension: unknown, value: number) => {
      if (!value) return;
      postings.push({ id: id * 1000 + postings.length, journals_id: id, is_deleted: false, accounts_id: accountId,
        accounts_dimensions_id: (dimension ?? null) as number | null, type: direction * value > 0 ? "D" : "C",
        amount: Math.abs(value), base_amount: Math.abs(value), cl_currencies_id: "EUR" });
    };
    const baseGross = Number(invoice.base_gross_price);
    const rate = Number(invoice.currency_rate);
    let remaining = baseGross;
    items.forEach((item, index) => {
      const prefix = purchase ? "purchase" : "sale";
      const tax = money(Number(item.vat_amount) / rate);
      const split = item.vat_accounts_id != null;
      const amount = money(Number(item.base_total_net_price) + (split ? 0 : tax));
      const last = index === items.length - 1;
      post(Number(item[prefix + "_accounts_id"]), item[prefix + "_accounts_dimensions_id"], last && !split ? remaining : amount);
      if (split) post(Number(item.vat_accounts_id), item.vat_accounts_dimensions_id, last ? money(remaining - amount) : tax);
      remaining = money(remaining - amount - (split ? tax : 0));
    });
    post(counter.accountId, counter.dimensionId, -baseGross);
    this.ledger.journals.set(id, { id, number: id, title: String(invoice.client_name), effective_date: String(invoice.journal_date),
      clients_id: Number(invoice.clients_id), registered: true, register_date: this.ledger.timestamp.slice(0, 10),
      is_deleted: false, operations_id: Number(invoice.id),
      operation_type: purchase ? "PURCHASE_INVOICE" : "SALE_INVOICE", document_number: String(invoice.number),
      cl_currencies_id: "EUR", postings });
    const prefix = invoice.paid_in_cash ? "cash" : purchase ? "liability" : "receivable";
    Object.assign(invoice, { journals: [id], status: "CONFIRMED", payment_status: invoice.paid_in_cash ? "PAID" : "",
      [prefix + "_accounts_id"]: counter.accountId, [prefix + "_accounts_dimensions_id"]: counter.dimensionId });
    if (!purchase && invoice.sale_invoice_type === "CREDIT-INVOICE") {
      invoice.payment_status = "PAID";
      this.refreshCredited(invoice);
    }
  }

  /** The credited original lists every note, drafts too, and is paid by the registered ones. */
  private refreshCredited(note: Row): void {
    const original = this.sales.get(Number(note.credit_sale_invoices_id));
    if (!original) return;
    const notes = this.creditNotesOf(original);
    const credited = -sum(notes.filter(row => row.status === "CONFIRMED"), "gross_price");
    Object.assign(original, { credit_invoices: notes.map(row => row.id),
      payment_status: credited === 0 ? "" : credited < Number(original.gross_price) ? "PARTIALLY_PAID" : "PAID" });
  }

  private creditNotesOf(original: Row): Row[] {
    return [...this.sales.values()].filter(row => row.credit_sale_invoices_id === original.id);
  }

  private saleAction(invoice: Row, action: string, method: Method, path: string, body: Row) {
    const email = this.ledger.clients.get(Number(invoice.clients_id))?.email ?? "";
    const confirmed = invoice.status === "CONFIRMED";
    if (action === "delivery_options") return { can_send_einvoice: confirmed, can_send_email: confirmed, can_send_email_addresses: email };
    if (!confirmed) throw conflict(method, path, "Invoice is not confirmed.");
    const id = Number(invoice.id);
    if (action === "pdf_system" || action === "xml") {
      const xml = action === "xml";
      const text = xml ? `<?xml version="1.0"?><E_Invoice><Invoice id="${id}"/></E_Invoice>` : syntheticPdf(id);
      return { name: `invoice-${id}.${xml ? "xml" : "pdf"}`, contents: Buffer.from(text).toString("base64") };
    }
    if (typeof body.send_email !== "boolean" || typeof body.send_einvoice !== "boolean" || !(body.send_email || body.send_einvoice)) {
      throw conflict(method, path, "Invalid delivery options.");
    }
    const address = String(body.email_addresses ?? email).trim();
    if (body.send_email && !address) throw conflict(method, path, "Email address is missing.");
    for (const send_method of [1, 2]) {
      if (send_method === 1 ? body.send_email : body.send_einvoice) {
        (invoice.deliveries as Row[]).push({ send_method, receiver_name: invoice.client_name, create_date: this.ledger.timestamp,
          status_date: this.ledger.timestamp, invoice_type: invoice.sale_invoice_type,
          receiver_address: send_method === 1 ? address : String(invoice.clients_id), transfer_status_code: 1 });
      }
    }
    return success();
  }

  // Register validates all distributions before committing any payment links.
  preparePayment(table: InvoiceTable, id: number, transaction: Row, amount: number, path: string) {
    const purchase = table === "purchase_invoices";
    const invoice = requireRow(purchase ? this.purchases : this.sales, id, "PATCH", path);
    const paid = this.payments.get(invoice) ?? new Map<number, number>();
    const total = money([...paid.values()].reduce((a, b) => a + b, 0) + amount);
    // RIK books against the bank payer even for a third-party receipt.
    // The real TransactionsApi must enforce the client-alignment guard.
    if (invoice.status !== "CONFIRMED" || invoice.paid_in_cash ||
        !(amount > 0) || total > Math.abs(Number(invoice.base_gross_price))) {
      throw conflict("PATCH", path, "Invoice allocation is invalid.");
    }
    return { ...counterparty(invoice, purchase), apply: () => {
      paid.set(Number(transaction.id), amount);
      this.payments.set(invoice, paid);
      this.refreshPayment(invoice, paid);
    } };
  }

  undoPayments(transactionId: number): void {
    for (const [invoice, paid] of this.payments) {
      if (paid.delete(transactionId)) this.refreshPayment(invoice, paid);
      if (!paid.size) this.payments.delete(invoice);
    }
  }

  private refreshPayment(invoice: Row, paid: Map<number, number>): void {
    const total = money([...paid.values()].reduce((a, b) => a + b, 0));
    invoice.transactions = [...paid.keys()];
    invoice.payment_status = total === 0 ? "" : total === Math.abs(Number(invoice.base_gross_price)) ? "PAID" : "PARTIALLY_PAID";
  }
}
