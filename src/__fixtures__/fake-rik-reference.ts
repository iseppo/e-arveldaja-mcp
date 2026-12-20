import type { BankAccount, CompanyInvoiceInfo, InvoiceSeries, PurchaseArticle, SaleArticle, Template } from "../types/api.js";
import { chartAccount, type FakeRikLedger } from "./fake-rik-ledger.js";
import { checkDimension, conflict, requireRow, success, type Method, type Row } from "./fake-rik-common.js";

// Keep partial PATCHes separate from the server-managed fields on GET.
function writable(body: Row, fields: string): Row {
  return Object.fromEntries(fields.split(" ").filter(key => Object.hasOwn(body, key) && body[key] !== undefined)
    .map(key => [key, structuredClone(body[key])]));
}

function text(value: unknown, length: number): value is string {
  return typeof value === "string" && value.trim() !== "" && Array.from(value).length <= length;
}

export class FakeReference {
  readonly products = new Map<number, Row>();
  readonly projects: Row[] = [];
  readonly series: InvoiceSeries[] = [];
  readonly invoiceInfo: CompanyInvoiceInfo;
  readonly vatInfo = { vat_number: null as string | null, tax_refnumber: null as string | null };
  readonly templates: Template[] = [{ id: 1, name: "Default template", is_default: true, cl_languages_id: "ET" }];
  readonly saleArticles: SaleArticle[] = [];
  readonly purchaseArticles: PurchaseArticle[] = [];
  private nextProduct = 1;
  private nextSeries = 1;
  private nextBank: number;
  private nextDimension: number;
  private readonly bankAccountId: number;

  constructor(private readonly ledger: FakeRikLedger) {
    this.invoiceInfo = { invoice_company_name: ledger.companyName, cl_templates_id: 1 };
    this.nextBank = ledger.bankAccounts.length + 1;
    this.nextDimension = ledger.dimensions.reduce((next, dim) => Math.max(next, (dim.id ?? 0) + 1), 1);
    const first = ledger.bankAccounts[0]?.accounts_dimensions_id;
    this.bankAccountId = first == null ? 1020 : ledger.accountOf(first);
    // Synthetic selectors, independent of the GL IDs. Fixtures can supply a
    // different article catalogue before the first reference-data read.
    for (const account of ledger.accounts) {
      const base = { name_est: account.name_est, name_eng: account.name_eng, accounts_id: account.id, cl_account_groups: account.cl_account_groups };
      if (account.account_type_est === "Kulud") this.purchaseArticles.push({ ...base, id: this.purchaseArticles.length + 1, level: 2 });
      if (account.account_type_est === "Tulud") this.saleArticles.push({
        ...base, id: this.saleArticles.length + 1, group_est: "Tulud", group_eng: "Income", is_valid: true, vat_type: 0,
      });
    }
  }

  handle(method: Method, path: string, body: Row = {}): unknown {
    const [, root, rawId, action] = path.split("/");
    const id = Number(rawId);
    switch (root) {
      case "accounts": return structuredClone(this.ledger.accounts);
      case "account_dimensions": return structuredClone(this.ledger.dimensions);
      case "currencies": return [
        { id: "EUR", name_est: "Euro", name_eng: "Euro" },
        { id: "USD", name_est: "USA dollar", name_eng: "US dollar" },
      ];
      case "purchase_articles": return structuredClone(this.purchaseArticles);
      case "sale_articles": return structuredClone(this.saleArticles);
      case "templates": return structuredClone(this.templates);
      case "vat_info": return structuredClone(this.vatInfo);
      case "invoice_info": {
        if (method === "GET") return structuredClone(this.invoiceInfo);
        const patch = writable(body, "address email phone fax webpage cl_templates_id invoice_company_name invoice_email_subject invoice_email_body balance_email_subject balance_email_body balance_document_footer");
        if (patch.cl_templates_id != null && !this.templates.some(t => t.id === patch.cl_templates_id)) {
          throw conflict(method, path, "Template not found.");
        }
        Object.assign(this.invoiceInfo, patch);
        return success();
      }
      case "invoice_series": return this.invoiceSeries(method, path, body, id);
      case "bank_accounts": return this.bank(method, path, body, id);
      case "clients":
      case "products": {
        const current = method === "POST" ? undefined : root === "clients"
          ? requireRow(this.ledger.clients, id, method, path)
          : requireRow(this.products, id, method, path);
        if (current && action) {
          const active = action === "reactivate";
          Object.assign(current, { is_active: active, deactivated_date: active ? null : this.ledger.timestamp.slice(0, 10) });
          return success();
        }
        if (current && method === "DELETE") {
          if (this.inUse(root, id)) throw conflict(method, path, "Record is in use.");
          current.is_deleted = true;
          return success();
        }
        return root === "clients" ? this.client(method, path, body, current) : this.product(method, path, body, current);
      }
    }
    throw new Error(`Unexpected reference path ${path}`);
  }

  private inUse(root: "clients" | "products", id: number): boolean {
    const ledger = this.ledger;
    if (root === "clients" && (ledger.liveTransactions().some(t => t.clients_id === id) ||
        [...ledger.journals.values()].some(j => !j.is_deleted && j.clients_id === id))) return true;
    for (const invoices of [ledger.invoices.purchases, ledger.invoices.sales]) {
      for (const invoice of invoices.values()) {
        if (invoice.is_deleted) continue;
        if (root === "clients" && (invoice.clients_id === id || invoice.recipient_clients_id === id)) return true;
        if (root === "products" && Array.isArray(invoice.items) && invoice.items.some(item => item?.products_id === id)) return true;
      }
    }
    return false;
  }

  private client(method: Method, path: string, body: Row, current?: object) {
    // Clients schema plus the observed ignored is_related_party PATCH (#17).
    const patch = writable(body, "is_client is_supplier name alt_name code address_ads_oid address_adr_id address_text postal_address_text email accounting_email telephone contact_person bank_account_no notes invoice_electronic_opts invoice_days invoice_overdue_charge invoice_vat_no cl_invoice_country cl_purchase_articles_id is_physical_entity is_juridical_entity cl_code_country is_member send_invoice_to_email send_invoice_to_accounting_email bank_ref_number_sales bank_ref_number_purchases bank_account_custom_name");
    const values: Row = { ...current, ...patch };
    if (!text(values.name, 1000)) throw conflict(method, path, "Invalid client name.");
    if (!current || "is_physical_entity" in patch || "is_juridical_entity" in patch) {
      const natural = patch.is_physical_entity === true;
      if (natural === (patch.is_juridical_entity === true)) {
        throw conflict(method, path, "Please choose if it is a natural or a juridical person.");
      }
      patch.is_physical_entity = natural;
      patch.is_juridical_entity = !natural;
    }
    if ((patch.is_juridical_entity ?? values.is_juridical_entity) && !text(values.code, 1000)) {
      throw conflict(method, path, "Registry code is required.");
    }
    if ("cl_purchase_articles_id" in patch) {
      const article = this.purchaseArticles.find(a => a.id === patch.cl_purchase_articles_id);
      if (patch.cl_purchase_articles_id != null && !article) throw conflict(method, path, "Purchase article not found.");
      patch.purchase_accounts_id = article?.accounts_id ?? null;
    }
    if (current) {
      Object.assign(current, patch);
      return success();
    }
    const id = this.ledger.addClient(values.name);
    Object.assign(this.ledger.clients.get(id)!, { is_related_party: false, is_staff: false, invoice_electronic_opts: {} }, patch);
    return success(id);
  }

  private product(method: Method, path: string, body: Row, current?: object) {
    const patch = writable(body, "name code foreign_names cl_sale_articles_id sale_accounts_dimensions_id cl_purchase_articles_id purchase_accounts_dimensions_id description sales_price net_price price_currency notes translations activity_text emtak_code emtak_version unit amount");
    const values: Row = { ...current, ...patch };
    if (!text(values.name, 1000) || !text(values.code, 20)) throw conflict(method, path, "Invalid product name or code.");
    // src/tools/crud/products.ts records that RIK requires an article even on PATCH.
    if (patch.cl_sale_articles_id == null && patch.cl_purchase_articles_id == null) throw conflict(method, path, "Product article is required.");
    for (const side of ["sale", "purchase"] as const) {
      const articleId = values[`cl_${side}_articles_id`];
      const dimension = values[`${side}_accounts_dimensions_id`];
      const articles = side === "sale" ? this.saleArticles : this.purchaseArticles;
      const article = articles.find(a => a.id === articleId);
      if (articleId != null || dimension != null) {
        if (!article) throw conflict(method, path, "Product article not found.");
        checkDimension(this.ledger, article.accounts_id, dimension, method, path);
      }
      patch[`${side}_accounts_id`] = article?.accounts_id ?? null;
    }
    if (current) {
      Object.assign(current, patch);
      return success();
    }
    while (this.products.has(this.nextProduct)) this.nextProduct++;
    const id = this.nextProduct++;
    this.products.set(id, { id, is_deleted: false, is_active: true, price_currency: "EUR", foreign_names: {}, translations: {}, ...patch });
    return success(id);
  }

  private invoiceSeries(method: Method, path: string, body: Row, id: number) {
    if (path === "/invoice_series" && method === "GET") return structuredClone(this.series);
    const current = this.series.find(s => s.id === id);
    if (!current && method !== "POST") throw conflict(method, path, "No such object.");
    if (method === "GET") return structuredClone(current);
    if (method === "DELETE" && current) {
      if ([...this.ledger.invoices.sales.values()].some(s => !s.is_deleted && s.number_prefix === current.number_prefix)) {
        throw conflict(method, path, "Invoice series is in use.");
      }
      this.series.splice(this.series.indexOf(current), 1);
      return success();
    }
    const next = { ...current, ...writable(body, "is_active is_default number_prefix number_start_value term_days overdue_charge") } as InvoiceSeries;
    if (!text(next.number_prefix, 100) || !Number.isInteger(next.number_start_value) || !Number.isInteger(next.term_days) ||
        next.term_days > 9999 || typeof next.is_default !== "boolean" || typeof next.is_active !== "boolean") {
      throw conflict(method, path, "Invalid invoice series.");
    }
    if (next.is_default) for (const entry of this.series) entry.is_default = false;
    if (current) {
      Object.assign(current, next);
      return success();
    }
    while (this.series.some(s => s.id === this.nextSeries)) this.nextSeries++;
    next.id = this.nextSeries++;
    this.series.push(next);
    return success(next.id);
  }

  private bank(method: Method, path: string, body: Row, id: number) {
    const { bankAccounts, accounts, dimensions } = this.ledger;
    if (path === "/bank_accounts" && method === "GET") return structuredClone(bankAccounts);
    const current = bankAccounts.find(bank => bank.id === id);
    if (!current && method !== "POST") throw conflict(method, path, "No such object.");
    if (method === "GET") return structuredClone(current);
    const dim = dimensions.find(d => d.id === current?.accounts_dimensions_id);
    if (method === "DELETE" && current) {
      if (this.ledger.liveTransactions().some(t => t.accounts_dimensions_id === dim?.id || t.bank_accounts_id === id) ||
          [...this.ledger.journals.values()].some(j => !j.is_deleted && j.postings?.some(p => p.accounts_dimensions_id === dim?.id))) {
        throw conflict(method, path, "Bank account is in use.");
      }
      bankAccounts.splice(bankAccounts.indexOf(current), 1);
      if (dim) dimensions.splice(dimensions.indexOf(dim), 1);
      return success();
    }
    const patch = writable(body, "account_name_est account_name_eng account_no cl_banks_id bank_name bank_regcode iban_code swift_code start_sum day_limit credit_limit show_in_sale_invoices default_salary_account beneficiary_name");
    const next = { ...current, ...patch } as BankAccount;
    if (!text(next.account_name_est, 100) || !text(next.account_no, 100)) throw conflict(method, path, "Invalid account name or number.");
    if (patch.account_no != null && patch.iban_code == null) next.iban_code = next.account_no;
    if (current) {
      Object.assign(current, next);
      if (dim) dim.title_est = next.account_name_est;
      return success();
    }
    if (!accounts.some(a => a.id === this.bankAccountId)) accounts.push(chartAccount(this.bankAccountId, "Pank", "Varad", "D"));
    accounts.find(a => a.id === this.bankAccountId)!.allows_dimensions = true;
    next.id = this.nextBank++;
    next.accounts_dimensions_id = this.nextDimension++;
    dimensions.push({ id: next.accounts_dimensions_id, accounts_id: this.bankAccountId, title_est: next.account_name_est, is_deleted: false });
    bankAccounts.push(next);
    return success(next.id);
  }
}
