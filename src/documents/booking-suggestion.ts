import { textForProfile } from "../tool-profile.js";
import { resolveCompanyVatStatus } from "../company-vat-status.js";
import { limitedVatPointOfUseNote, type SupplierFacts } from "../limited-vat.js";
import { reverseChargeSuggestion } from "../reverse-charge.js";
import { LIMITED_VAT_GUIDANCE_VERIFIED_AT, LIMITED_VAT_NUMBER_CHECK_URL } from "../limited-vat-guidance.js";
import type { ApiContext } from "../tools/crud/shared.js";
import type { PurchaseInvoice } from "../types/api.js";
import { detectVatDeductionNotes, ESTONIAN_VAT_METADATA, type EstonianTaxNote } from "../estonian-tax-rules.js";

interface BookingSuggestionParams {
  clients_id: number;
  description?: string;
  limit?: number;
  documentVatNo?: string | null;
  invoiceDate?: string | null;
}

export interface BookingSuggestionPastInvoiceItem {
  custom_title?: string | null;
  cl_purchase_articles_id?: number | null;
  purchase_accounts_id?: number | null;
  purchase_accounts_dimensions_id?: number | null;
  total_net_price?: number | null;
  vat_rate_dropdown?: string | null;
  vat_accounts_id?: number | null;
  vat_accounts_dimensions_id?: number | null;
  cl_vat_articles_id?: number | null;
  reversed_vat_id?: number | null;
}

export interface BookingSuggestionPastInvoice {
  id?: number;
  number?: string;
  date?: string;
  gross_price?: number | null;
  liability_accounts_id?: number | null;
  items?: BookingSuggestionPastInvoiceItem[] | undefined;
}

export interface BookingSuggestionCore {
  supplier_id: number;
  /** Most-recent-first confirmed invoices for this supplier, UNWRAPPED (custom_title raw). */
  past_invoices: BookingSuggestionPastInvoice[];
  tax_notes: ReturnType<typeof detectVatDeductionNotes>;
  dimension_notes: string[];
  dimension_conflicts: Array<{ account_id: number; dimension_field: "purchase_accounts_dimensions_id" | "vat_accounts_dimensions_id"; dimension_ids: number[] }>;
  history_notes: string[];
}

/**
 * Pure suggest_booking core, EXTRACTED from the `suggest_booking` handler
 * (behavior-preserving). Returns UNWRAPPED past-invoice history plus the
 * KMS § 30 tax_notes and P10 ambiguous-dimension notes. The tool handler wraps
 * past_invoice custom_title at MCP output; the typed AccountingDocumentOperations
 * reuse this same core and the guided façade owns wrapping instead.
 */
/** Upper bound on past invoices fetched (limit + 5 detail GETs) by suggest_booking. */
const SUGGEST_BOOKING_MAX_LIMIT = 20;

export async function computeBookingSuggestion(
  api: ApiContext,
  { clients_id, description, limit, documentVatNo, invoiceDate }: BookingSuggestionParams,
): Promise<BookingSuggestionCore> {
      const maxResults = limit !== undefined && Number.isFinite(limit)
        ? Math.min(SUGGEST_BOOKING_MAX_LIMIT, Math.max(1, Math.floor(limit)))
        : 3;
      const allInvoices = await api.purchaseInvoices.listAll();

      // Filter by supplier
      const supplierInvoices = allInvoices
        .filter((inv: PurchaseInvoice) => inv.clients_id === clients_id && inv.status === "CONFIRMED")
        .sort((a: PurchaseInvoice, b: PurchaseInvoice) =>
          (b.create_date ?? "").localeCompare(a.create_date ?? "")
        );

      // Use allSettled so a single transient per-invoice GET failure does not
      // reject the whole suggestion and lose the other invoices' history.
      // Fulfilled results are kept in the original (most-recent-first) order;
      // rejected entries are skipped (#15).
      const settledInvoices = await Promise.allSettled(
        supplierInvoices.slice(0, maxResults + 5).map(async (inv) => {
          const full = await api.purchaseInvoices.get(inv.id!);
          return {
            id: full.id,
            number: full.number,
            date: full.create_date,
            gross_price: full.gross_price,
            liability_accounts_id: full.liability_accounts_id,
            items: full.items?.map(item => ({
              custom_title: item.custom_title,
              cl_purchase_articles_id: item.cl_purchase_articles_id,
              purchase_accounts_id: item.purchase_accounts_id,
              purchase_accounts_dimensions_id: item.purchase_accounts_dimensions_id,
              total_net_price: item.total_net_price,
              vat_rate_dropdown: item.vat_rate_dropdown,
              vat_accounts_id: item.vat_accounts_id,
              // P10: carry the dimension last used for this supplier's VAT
              // account so the booking can reuse it instead of guessing (the
              // expense-account dimension already flows via
              // purchase_accounts_dimensions_id above).
              vat_accounts_dimensions_id: item.vat_accounts_dimensions_id,
              cl_vat_articles_id: item.cl_vat_articles_id,
              reversed_vat_id: item.reversed_vat_id,
            })),
          };
        })
      );
      const detailed = settledInvoices.flatMap(settled =>
        settled.status === "fulfilled" ? [settled.value] : []
      );
      // #6: a rejected per-invoice GET is skipped above so the whole suggestion
      // does not fail, but the freshest history may then be missing — surface a
      // degradation note so the caller does not silently base the suggestion on
      // older invoices only.
      const historyUnavailable = settledInvoices.filter(settled => settled.status === "rejected").length;
      const historyNotes = historyUnavailable > 0
        ? [`supplier_history_partial: ${historyUnavailable} of ${settledInvoices.length} recent invoices unavailable`]
        : [];

      // Only a fully VAT-registered company books a reverse-charge input leg;
      // for none / limited / unknown a history reversed_vat_id is not suggested.
      const vatStatus = await resolveCompanyVatStatus(api).then(resolved => resolved.status, () => "unknown" as const);
      if (vatStatus !== "full") {
        let dropped = 0;
        for (const item of detailed.flatMap(inv => inv.items ?? [])) {
          if (item.reversed_vat_id !== undefined && item.reversed_vat_id !== null) {
            item.reversed_vat_id = null;
            dropped += 1;
          }
        }
        if (dropped > 0) {
          historyNotes.push(`reverse_charge_not_applicable: the supplier history's reverse charge was removed from ${dropped} item(s) ` +
            `because the company is not fully VAT-registered (status ${vatStatus}); book without reversed_vat_id.`);
        }
      }

      // If description provided, prefer invoices with matching item descriptions
      if (description) {
        const descLower = description.toLowerCase();
        const withMatch = detailed.filter(inv =>
          inv.items?.some(item =>
            item.custom_title?.toLowerCase().includes(descLower)
          )
        );
        if (withMatch.length > 0) {
          const withMatchIds = new Set(withMatch.map(i => i.id));
          const rest = detailed.filter(i => !withMatchIds.has(i.id));
          detailed.length = 0;
          detailed.push(...withMatch, ...rest);
        }
      }

      // Trim to requested limit
      detailed.splice(maxResults);

      // P10: reuse the historical dimension, but NEVER guess when the supplier's
      // confirmed history is inconsistent. If the same account was booked to more
      // than one distinct dimension across the returned invoices, the correct
      // dimension is ambiguous — surface it so the caller runs
      // list_account_dimensions and confirms with the operator instead of copying
      // an arbitrary one forward. (A MISSING dimension for a dimensioned account
      // is handled by the book-invoice workflow, which knows — from
      // list_account_dimensions — whether the account carries dimensions at all;
      // a null here is legitimate for a plain account, so we do not flag it.)
      const dimension_conflicts: BookingSuggestionCore["dimension_conflicts"] = [];
      const dimensionConflicts = (
        accountKey: "purchase_accounts_id" | "vat_accounts_id",
        dimKey: "purchase_accounts_dimensions_id" | "vat_accounts_dimensions_id",
      ): string[] => {
        const byAccount = new Map<number, Set<number>>();
        for (const inv of detailed) {
          for (const item of inv.items ?? []) {
            const acct = item[accountKey];
            const dim = item[dimKey];
            if (typeof acct === "number" && typeof dim === "number") {
              if (!byAccount.has(acct)) byAccount.set(acct, new Set());
              byAccount.get(acct)!.add(dim);
            }
          }
        }
        const notes: string[] = [];
        for (const [acct, dims] of byAccount) {
          if (dims.size > 1) {
            dimension_conflicts.push({ account_id: acct, dimension_field: dimKey, dimension_ids: [...dims].sort((a, b) => a - b) });
            notes.push(
              `ambiguous_dimension: account ${acct} was booked to multiple historical dimensions (${[...dims].sort((left, right) => left - right).join(", ")}) for this supplier — do not guess; ${textForProfile("confirm the dimension with the operator; its titles are in the e-arveldaja UI.", "call list_account_dimensions and confirm the dimension with the operator.")}`,
            );
          }
        }
        return notes;
      };
      const dimension_notes = [
        ...dimensionConflicts("purchase_accounts_id", "purchase_accounts_dimensions_id"),
        ...dimensionConflicts("vat_accounts_id", "vat_accounts_dimensions_id"),
      ];

      // Surface deterministic Estonian input-VAT deduction restrictions
      // (KMS § 30 entertainment, § 30 lg 3 passenger car) for this supplier.
      // Detection runs on plain strings (supplier name, the description arg,
      // and past-invoice titles) — the resulting note text is server-authored.
      const supplier = await api.clients.get(clients_id).catch(() => null);
      if (vatStatus === "full") {
        for (const item of detailed.flatMap(inv => inv.items ?? [])) {
          if (item.reversed_vat_id !== undefined && item.reversed_vat_id !== null) {
            const reverse = reverseChargeSuggestion(item.reversed_vat_id, supplier, documentVatNo);
            item.reversed_vat_id = reverse.id;
            if (!historyNotes.includes(reverse.note)) historyNotes.push(reverse.note);
          }
        }
      }
      const tax_notes = detectVatDeductionNotes({
        invoiceDate,
        supplierName: supplier?.name,
        descriptions: [
          description,
          ...detailed.flatMap(inv => inv.items?.map(item => item.custom_title) ?? []),
        ],
      });
      const limitedVatNote = await limitedVatTaxNote(api, supplier);
      if (limitedVatNote) tax_notes.push(limitedVatNote);

  return {
    supplier_id: clients_id,
    past_invoices: detailed,
    tax_notes,
    dimension_notes,
    dimension_conflicts,
    history_notes: historyNotes,
  };
}

/**
 * KMS § 21 point-of-use advisory for a foreign supplier when the company is
 * not fully VAT-registered (none / limited). Advisory only: a status read
 * failure adds nothing and never fails the booking flow.
 */
export async function limitedVatTaxNote(
  api: ApiContext,
  supplier: SupplierFacts | null | undefined,
): Promise<EstonianTaxNote | undefined> {
  if (!supplier) return undefined;
  let status;
  try {
    status = (await resolveCompanyVatStatus(api)).status;
  } catch {
    return undefined;
  }
  const detail = limitedVatPointOfUseNote(status, supplier);
  if (!detail) return undefined;
  return {
    code: "KMS § 21 lg 1",
    severity: status === "limited" ? "info" : "warning",
    title: status === "none"
      ? "Välismaa teenus — võimalik piiratud maksukohustuslase registreerimiskohustus"
      : status === "unknown"
        ? "Ettevõtte käibemaksustaatus ei ole teada"
        : "Välismaa teenus — kuulub igakuisesse piiratud maksukohustuslase arvestusse",
    detail,
    basis: "KMS § 21 lg 1; KMS § 10 lg 5; KMS § 25 lg 1",
    rules_version: ESTONIAN_VAT_METADATA.rules_version,
    verified_at: LIMITED_VAT_GUIDANCE_VERIFIED_AT,
    source_url: LIMITED_VAT_NUMBER_CHECK_URL,
  };
}
