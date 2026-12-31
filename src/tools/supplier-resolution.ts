import type { Client } from "../types/api.js";
import type { ApiContext } from "./crud-tools.js";
import { logAudit } from "../audit-log.js";
import { isLiveClient } from "../api/clients.api.js";
import { ConnectionSwitchInterruptedError } from "../connection-safety.js";
import { classifyMutationFailure, markMutationAudited } from "../mutation-outcome.js";
import { normalizeVatValue } from "../document-identifiers.js";
import { normalizeCompanyName } from "../company-name.js";
import { validateLegalEntityIdentity } from "../legal-entity-identity.js";
import { readCappedBody } from "../emta-kmkr.js";
import { desandboxText } from "../external-text-renderer.js";
import { matchSupplier } from "../resolution/supplier-default-resolution.js";
import {
  type ExtractedReceiptFields,
  type TransactionClassificationCategory,
  inferSupplierCountry,
  looksLikePersonCounterparty,
  normalizeCounterpartyName,
} from "./receipt-extraction.js";

// The pure match-decision core (self-match #14/#22, H13 strong-identifier
// conflict, normalized/fuzzy name tiers, and the desandboxText write-boundary
// canonicalization) lives in `../resolution/supplier-default-resolution.ts`.
// Re-exported here so callers importing from this module keep resolving; the
// create/persist path + fetchRegistryData network I/O stay below.

export type SupplierIdentityFields = Pick<ExtractedReceiptFields,
  "supplier_name" | "supplier_reg_code" | "supplier_vat_no" | "supplier_iban" | "raw_text" | "field_provenance" |
  "all_reg_code_candidates" | "all_vat_candidates" | "rejected_candidates">;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SupplierResolution {
  found: boolean;
  created: boolean;
  match_type?: "registry_code" | "vat_no" | "name_normalized" | "name_fuzzy" | "name_document_line" | "created" | "client_id" | "strong_identifier_conflict";
  client?: Client;
  preview_client?: Partial<Client>;
  registry_data?: Record<string, string> | null;
  /**
   * Set when a registry-code, VAT, or fuzzy-name match would have returned
   * the active company itself. Resolution refuses to return such matches —
   * see issue #14 — but signals the block here so callers can surface a
   * "needs manual supplier resolution" hint.
   */
  self_match_blocked?: boolean;
  /**
   * Set (with match_type "strong_identifier_conflict") when a name match was
   * vetoed because the invoice carried a strong identifier — registry code or
   * VAT number — that CONTRADICTS the name-matched client's own strong
   * identifier (H13). Booking against a name twin of a different legal entity
   * is a silent miscoding; the caller must route to manual review instead.
   */
  requires_manual_review?: boolean;
  /** Human-readable explanation for requires_manual_review or the identity gate. */
  reason?: string;
  /**
   * Set (P17) when the legal-entity identity gate refused an auto-create: no
   * verified Estonian registry code, no explicit natural person, and no
   * operator attestation for a foreign registration. When present the caller
   * must create NEITHER the supplier NOR the invoice.
   */
  code?: "legal_entity_identity_required" | "supplier_name_unverified" | "supplier_client_deactivated" | "supplier_is_own_company" | "own_company_identity_unavailable";
  /**
   * Set with supplier_name_unverified: what this call's registry lookup returned
   * (never the name, which may be the text-derived fallback).
   */
  /** performed: whether THIS resolution step asked the registry (only for an Estonian supplier with an 8-digit code); a receipt's separate registry cross-check may still have asked it. */
  registry_lookup?: { found: boolean; status?: string; performed?: boolean };
}

export interface SupplierResolutionOptions {
  classification_category?: TransactionClassificationCategory;
  /**
   * VAT number of the active company. Resolution will refuse to return any
   * client whose VAT matches this value, defending against the case where the
   * extractor accepted the buyer's own VAT as the supplier (issue #14).
   */
  ownCompanyVat?: string;
  /**
   * Registry code of the active company. Resolution will refuse to return any
   * client whose `code` matches this value. Complements `ownCompanyVat` for
   * clients that lack a VAT number — common when a young Estonian OÜ has
   * their own client record from before VAT registration (issue #22).
   */
  ownCompanyRegistryCode?: string;
  /** The active company's own IBANs: never stored as the supplier's bank account. */
  ownIbans?: readonly string[];
  /**
   * The active company's own name (`invoice_info.invoice_company_name`). A new
   * client is never created when the business register names this company for
   * the supplier's registry code (the buyer's code read as the supplier's).
   */
  ownCompanyName?: string;
  /**
   * Fail closed: the caller needs the own-company name to exclude self. Without
   * a non-blank `ownCompanyName` (invoice_info failed, absent or blank) no new
   * client is previewed or created. Existing clients may match without the
   * name only when `ownCompanyRegistryCode` was derived from the company's VAT.
   */
  ownCompanyNameRequired?: boolean;
  /**
   * P2 E1: the supplier name is an explicit operator input (a tool argument),
   * not text read from a document or a bank row. Only then may a new client be
   * created without a registry-confirmed name. Never set it on an automatic path.
   */
  operatorSuppliedName?: boolean;
  _resolveSupplierOverrides?: {
    country?: string;
    is_physical_entity?: boolean;
    /**
     * Operator accountant-attestation that a FOREIGN (country != EST) legal
     * entity's identity is verified. Passed through to the P17 identity gate;
     * required to auto-create a foreign legal entity. Must be an explicit
     * operator input — never sourced from the extracted/OCR fields. Typed as
     * boolean at the call boundary; the gate additionally rejects any value
     * bearing OCR sandbox markers.
     */
    foreign_identity_attested?: boolean;
    /**
     * Role flags for a newly-created client record. Defaults preserve the
     * historical supplier-only behavior (is_client:false, is_supplier:true).
     * The sales side (inline customer create in manage_sale_invoice) inverts
     * these to persist a real customer (is_client:true, is_supplier:false) so
     * it appears in customer lists.
     */
    role?: { is_client?: boolean; is_supplier?: boolean };
  };
}

function normalizeVatForCompare(value?: string | null): string | undefined {
  return normalizeVatValue(value);
}

// ---------------------------------------------------------------------------
// Registry lookup
// ---------------------------------------------------------------------------

export async function fetchRegistryData(regCode?: string, country = "EST", fallbackName?: string): Promise<Record<string, string> | null> {
  if (!regCode || country !== "EST" || !/^\d{8}$/.test(regCode)) {
    return null;
  }

  const controller = new AbortController();
  // The deadline covers the body too, so it is cleared only in `finally`.
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const response = await fetch(
      `https://ariregister.rik.ee/est/api/autocomplete?q=${encodeURIComponent(regCode)}`,
      { signal: controller.signal },
    );

    if (!response.ok) {
      // Discard any error stream before the deadline is cleared.
      controller.abort();
      return null;
    }

    const text = await readCappedBody(response, 64 * 1024);
    if (text === null) return null;
    // Live shape: { status, data: [{ reg_code (number), name, legal_address, status }] }.
    // Autocomplete is a prefix search, so require an exact reg_code match.
    const payload: unknown = JSON.parse(text);
    const entries = payload !== null && typeof payload === "object" && Array.isArray((payload as { data?: unknown }).data)
      ? (payload as { data: unknown[] }).data
      : undefined;
    if (!entries) return null;
    const entry = entries.find((candidate): candidate is Record<string, unknown> =>
      candidate !== null && typeof candidate === "object" && String((candidate as Record<string, unknown>).reg_code) === regCode);
    if (!entry) return null;

    // name_source records whether the name is the registry's own (P2 E1): the
    // fallback substitution is display only and never proves a supplier name.
    const nameSource = typeof entry.name === "string" && entry.name.trim() !== "" ? "registry" : "fallback";
    const name = entry.name ?? fallbackName ?? "";
    const address = entry.legal_address ?? "";
    // Register status code: R registered, L in liquidation, N bankrupt, K deleted.
    // Constrained to the known codes so no free text rides on this field.
    const rawStatus = typeof entry.status === "string" ? entry.status.trim().toUpperCase() : "";
    const status = /^[RLNK]$/.test(rawStatus) ? rawStatus : "unknown";
    return {
      name: typeof name === "string" ? name : String(name),
      reg_code: regCode,
      address: typeof address === "string" ? address : String(address),
      status,
      name_source: nameSource,
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

/** fetchRegistryData asks the register only for an Estonian supplier with an 8-digit code. */
function registryLookupAsked(regCode: string | undefined, country: string | undefined): boolean {
  return country === "EST" && regCode !== undefined && /^\d{8}$/.test(regCode);
}

/** Why no registry-confirmed name exists, without claiming a lookup that was never made. */
function registryNotConfirmedReason(regCode: string | undefined, country: string | undefined, entryFound: boolean): string {
  if (entryFound) return "the registry entry carries no name";
  if (regCode === undefined || !/^\d{8}$/.test(regCode)) return "the document gives no Estonian 8-digit registry code, so there is no registry name to use";
  if (country === undefined) {
    return `a registry name is used only when the document shows the supplier is Estonian, and its country could not be told (missing or conflicting VAT number, IBAN or address country), so no registry name is used for code ${regCode} here`;
  }
  if (country !== "EST") return `the supplier's country reads as ${country}, so no Estonian registry name is used for code ${regCode} here`;
  return "the registry did not confirm a name (no answer or no entry for the code)";
}

// ---------------------------------------------------------------------------
// Supplier resolution
// ---------------------------------------------------------------------------

// Keep pending or unverified creations separate from bookable clients. A fresh
// client list starts a new batch and can establish the actual stored identity.
const unverified = new WeakMap<Client[], Set<Client>>();
function readbackFailure(id: number | undefined) {
  return Object.assign(new Error(`Client${id ? " #" + id : ""} was created but could not be verified. Check it in e-arveldaja before booking. Do not create it again.`), {
    created: true, created_object_id: id, requires_manual_review: true, code: "client_readback_failed",
  });
}

/**
 * Resolve a supplier from extracted receipt fields. Searches by registry code,
 * VAT number, then fuzzy name match. Optionally creates a new client.
 * NOTE: When execute=true and a client is created, the `clients` array is
 * mutated (new client pushed) so subsequent calls in the same batch see it.
 */
export async function resolveSupplierInternal(
  api: ApiContext,
  clients: Client[],
  fields: SupplierIdentityFields,
  execute: boolean,
  options?: SupplierResolutionOptions,
): Promise<SupplierResolution> {
  // Match the receipt-batch identity gate before ANY existing-client match:
  // a newly VAT-registered company's own client can still carry blank/old VAT,
  // so VAT alone cannot exclude it when invoice settings supplied no name.
  if (options?.ownCompanyNameRequired === true &&
      normalizeCompanyName(options.ownCompanyName) === "" && !options.ownCompanyRegistryCode?.trim()) {
    return {
      found: false,
      created: false,
      requires_manual_review: true,
      code: "own_company_identity_unavailable",
      reason: "Your own company's name could not be read from e-arveldaja (invoice settings), and your registry code could not be found from your VAT number either, so it cannot be ruled out that this supplier is your own company. Nothing was created. Retry later, or choose the supplier yourself.",
    };
  }
  // Match half — delegated to the pure, extracted match-decision core
  // (self-match #14/#22, H13 strong-identifier conflict, normalized/fuzzy name
  // tiers, and the desandboxText write-boundary canonicalization). Behavior is
  // preserved exactly; only the create/persist path below stays here.
  const matchOutcome = matchSupplier(clients, fields, options);
  if (matchOutcome.kind === "matched") {
    return { found: true, created: false, match_type: matchOutcome.match_type, client: matchOutcome.client };
  }
  if (matchOutcome.kind === "ambiguous") {
    return { found: false, created: false, requires_manual_review: true, reason: matchOutcome.reason };
  }
  if (matchOutcome.kind === "review") {
    return { found: false, created: false, requires_manual_review: true, code: matchOutcome.code, reason: matchOutcome.reason };
  }
  if (matchOutcome.kind === "conflict") {
    return {
      found: false,
      created: false,
      match_type: "strong_identifier_conflict",
      requires_manual_review: true,
      reason: matchOutcome.reason,
    };
  }
  // no_match — proceed to the create/persist path with the desandboxed fields.
  // self_match_blocked flags a suspect result (none found, or only the
  // previewed-new path is left); it is never propagated onto a found:true
  // return. The own-VAT-on-page note is surfaced separately in receipt-inbox
  // via detectSelfVatOnly.
  fields = matchOutcome.canonicalFields;
  const ownVat = matchOutcome.ownVat;
  const ownCode = matchOutcome.ownCode;
  const selfMatchBlocked = matchOutcome.selfMatchBlocked;

  const overrides = options?._resolveSupplierOverrides;
  // The caller-supplied country override reaches previewClient.cl_code_country and
  // api.clients.create, so strip markers here too (a wrapped value must never be
  // forwarded to the API). Empty/invalid codes fall back to inference.
  const overrideCountry = overrides?.country !== undefined ? desandboxText(overrides.country) : undefined;
  const supplierCountry = (overrideCountry || undefined) ?? inferSupplierCountry(fields);
  const registryData = supplierCountry
    ? await fetchRegistryData(fields.supplier_reg_code, supplierCountry, fields.supplier_name)
    : null;
  // registryData comes from an external network lookup (fetchRegistryData) and
  // is incorporated AFTER the top-of-function field canonicalization, so strip
  // markers from it too before it becomes a persisted client name. supplier_name
  // is already marker-free from the entry canonicalization (no-op here).
  // Only the registry's own name may replace the caller's: a nameless entry's
  // value (blank, whitespace, NBSP) never overrides a confirmed name (P2 E1).
  const ownNameKey = normalizeCompanyName(options?.ownCompanyName);
  if (registryData?.name_source === "registry" && ownNameKey !== "" &&
      normalizeCompanyName(registryData.name) === ownNameKey) {
    return {
      found: false,
      created: false,
      requires_manual_review: true,
      code: "supplier_is_own_company",
      reason: `The business register shows that registry code ${registryData.reg_code} belongs to your own company, so it is the buyer's code, not the supplier's; no supplier was created. Find the supplier's own registry code on the document.`,
      ...(selfMatchBlocked ? { self_match_blocked: true } : {}),
    };
  }
  const rawClientName = registryData?.name_source === "registry" ? registryData.name : fields.supplier_name;
  const clientName = rawClientName !== undefined ? desandboxText(rawClientName) : undefined;
  if (!clientName || clientName.trim() === "") {
    return {
      found: false,
      created: false,
      registry_data: registryData,
      ...(selfMatchBlocked ? { self_match_blocked: true } : {}),
    };
  }

  // Even after the matching steps refused a self-match, the previewed *new*
  // client must not be seeded with our own VAT — otherwise creating the
  // preview would persist a duplicate client with our own VAT (#14).
  const previewVatNo = fields.supplier_vat_no &&
    ownVat &&
    normalizeVatForCompare(fields.supplier_vat_no) === ownVat
      ? undefined
      : fields.supplier_vat_no;
  // Same defense for the registry code (#22): if OCR mis-attributed the
  // buyer's own code as the supplier's, do not persist it on the preview.
  const previewRegCode = fields.supplier_reg_code &&
    ownCode &&
    fields.supplier_reg_code.trim() === ownCode
      ? undefined
      : fields.supplier_reg_code;

  const isPhysicalEntity = overrides?.is_physical_entity ??
    (options?.classification_category !== "salary_payroll" &&
    !previewRegCode &&
    !previewVatNo &&
    looksLikePersonCounterparty(normalizeCounterpartyName(clientName), clientName));

  const previewClient: Partial<Client> = {
    name: clientName,
    code: previewRegCode,
    is_client: overrides?.role?.is_client ?? false,
    is_supplier: overrides?.role?.is_supplier ?? true,
    cl_code_country: supplierCountry,
    is_juridical_entity: !isPhysicalEntity,
    is_physical_entity: isPhysicalEntity,
    is_member: false,
    send_invoice_to_email: false,
    send_invoice_to_accounting_email: false,
    invoice_vat_no: previewVatNo,
    bank_account_no: fields.supplier_iban &&
      options?.ownIbans?.includes(fields.supplier_iban.replace(/\s+/g, "").toUpperCase())
      ? undefined
      : fields.supplier_iban,
    address_text: registryData?.address !== undefined ? desandboxText(registryData.address) : undefined,
  };

  // A company deleted from the business register (status K) must not be
  // auto-created or booked as a new supplier without operator review.
  if (registryData?.status === "K") {
    return {
      found: false,
      created: false,
      preview_client: previewClient,
      registry_data: registryData,
      requires_manual_review: true,
      reason: `Registry code ${registryData.reg_code} belongs to a company deleted from the Estonian business register (status K). Verify the supplier before creating it or booking against it.`,
      ...(selfMatchBlocked ? { self_match_blocked: true } : {}),
    };
  }

  // P2 E1 (positive proof): a NEW client is named only by the business registry,
  // through a lookup made in THIS call (at execute, the one right before
  // api.clients.create) that returned the registry's own non-empty name, or by
  // an explicit operator-supplied name. Any text-derived name, whatever its
  // provenance, a registry outage, a nameless entry or a missing id holds. No
  // preview client and no registry echo (it would carry the text-derived name)
  // are returned, so no caller can go on to create one.
  if (options?.operatorSuppliedName !== true && registryData?.name_source !== "registry") {
    return {
      found: false,
      created: false,
      code: "supplier_name_unverified",
      reason: `A new supplier is created only under the name the business registry returns for its registry code; ${registryNotConfirmedReason(fields.supplier_reg_code, supplierCountry, registryData !== null)}. Confirm the supplier name before creating it.`,
      registry_lookup: registryData
        ? { found: true, status: registryData.status, performed: true }
        : { found: false, performed: registryLookupAsked(fields.supplier_reg_code, supplierCountry) },
      ...(selfMatchBlocked ? { self_match_blocked: true } : {}),
    };
  }

  // Fail closed (preview and execute): without the own-company name the
  // register's name cannot be told apart from the company itself.
  if (options?.ownCompanyNameRequired === true && ownNameKey === "") {
    return {
      found: false,
      created: false,
      requires_manual_review: true,
      code: "own_company_identity_unavailable",
      reason: "Your own company's name could not be read from e-arveldaja (invoice settings), so it cannot be ruled out that this registry code is your own; no new supplier was created. Retry later, or choose the supplier yourself.",
      ...(selfMatchBlocked ? { self_match_blocked: true } : {}),
    };
  }

  if (!execute) {
    return {
      found: false,
      created: false,
      preview_client: previewClient,
      registry_data: registryData,
      ...(selfMatchBlocked ? { self_match_blocked: true } : {}),
    };
  }

  if (!supplierCountry) {
    return {
      found: false,
      created: false,
      preview_client: previewClient,
      registry_data: registryData,
      ...(selfMatchBlocked ? { self_match_blocked: true } : {}),
    };
  }

  // A reg-code/VAT self-match reached the create path because a name was also
  // present (clientName is truthy). Even though the preview has our own VAT and
  // registry code stripped, persisting a client named after the active company
  // itself would let a later step book a purchase against self. Refuse to
  // create; return the stripped preview so the operator can review instead.
  if (selfMatchBlocked) {
    return {
      found: false,
      created: false,
      preview_client: previewClient,
      registry_data: registryData,
      self_match_blocked: true,
    };
  }

  // P17: gate auto-creation on a VERIFIED legal-entity identity BEFORE the
  // api.clients.create call and its audit-log write. The natural-person flag
  // here is the EXPLICIT operator override only (`overrides?.is_physical_entity`)
  // — never the document-inferred `isPhysicalEntity`, since a legal identity
  // must not be inferred from OCR. Self-attributed reg-code/VAT are already
  // stripped (previewRegCode/previewVatNo). On failure, create NOTHING and
  // return the stripped preview so the operator can review.
  const identity = validateLegalEntityIdentity({
    reg_code: previewRegCode,
    vat_no: previewVatNo,
    country: supplierCountry,
    is_physical_entity: overrides?.is_physical_entity,
    foreign_identity_attested: overrides?.foreign_identity_attested,
  });
  if (!identity.ok) {
    return {
      found: false,
      created: false,
      code: identity.code,
      reason: identity.reason,
      preview_client: previewClient,
      registry_data: registryData,
      ...(selfMatchBlocked ? { self_match_blocked: true } : {}),
    };
  }

  const pending = unverified.get(clients) ?? new Set<Client>();
  for (const candidate of pending) {
    if (matchSupplier([candidate], fields, options).kind !== "matched" &&
        normalizeCompanyName(candidate.name) !== normalizeCompanyName(clientName)) continue;
    if (candidate.id) throw readbackFailure(candidate.id);
    throw new Error("Client creation is pending or unverified. Check e-arveldaja before booking. Do not create it again.");
  }
  const candidate = { ...previewClient } as Client;
  pending.add(candidate);
  unverified.set(clients, pending);
  let created;
  try {
    created = await api.clients.create(previewClient as Client);
  } catch (error) {
    if (error instanceof ConnectionSwitchInterruptedError || classifyMutationFailure(error) === "definitive") {
      pending.delete(candidate);
    } else if (logAudit({
      tool: "resolve_supplier", action: "MUTATION_INDETERMINATE", entity_type: "client",
      summary: "Client creation may have succeeded. Check e-arveldaja before retrying.",
      details: { operation: "create", name: candidate.name, reg_code: candidate.code },
    })) {
      markMutationAudited(error);
    }
    throw error;
  }
  const createdId = created.created_object_id;
  candidate.id = createdId;
  logAudit({
    tool: "resolve_supplier", action: "CREATED", entity_type: "client",
    entity_id: createdId,
    summary: `Created client "${previewClient.name}" (reg: ${fields.supplier_reg_code ?? ""})`,
    details: { name: previewClient.name, reg_code: fields.supplier_reg_code },
  });
  if (!createdId) throw readbackFailure(createdId);
  let client;
  try {
    client = await api.clients.get(createdId);
  } catch (error) {
    if (error instanceof ConnectionSwitchInterruptedError) throw error;
    throw readbackFailure(createdId);
  }
  if (client?.id !== createdId || !isLiveClient(client)) throw readbackFailure(createdId);
  clients.push(client);
  pending.delete(candidate);

  return {
    found: false,
    created: true,
    match_type: "created",
    client,
    preview_client: previewClient,
    registry_data: registryData,
    ...(selfMatchBlocked ? { self_match_blocked: true } : {}),
  };
}
