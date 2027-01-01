/**
 * Pure supplier MATCH-DECISION core (plan Step 4). Extracted verbatim from
 * `src/tools/supplier-resolution.ts` (`resolveSupplierInternal`, the read-only
 * matching half, lines ~156-311): write-boundary `desandboxText`
 * canonicalization, the self-match block (#14/#22), the H13 strong-identifier
 * conflict gate, the normalized-name-unique tier with its tied-name fall-through,
 * and the fuzzy tier with its inclusion checks.
 *
 * This is a behavior-preserving EXTRACTION, NOT a new gate — every gate is
 * reproduced exactly. The create/persist path (`api.clients.create` + audit +
 * `fetchRegistryData` network I/O) and the P17 legal-entity gate STAY in
 * `supplier-resolution.ts`; `resolveSupplierInternal` now delegates its match
 * half to `matchSupplier` here.
 *
 * House style: NO MCP / HTTP / fs types — plain `Client[]` + identity fields in,
 * a typed match outcome (or the `Resolution<SupplierRef>` view) out.
 */
import { closest, distance } from "fastest-levenshtein";
import type { Client } from "../types/api.js";
import { isLiveClient } from "../api/clients.api.js";
import { normalizeCompanyName, sameCompanyIdentity, stripSocialHandles } from "../company-name.js";
import { extractIdentifiers, FOREIGN_VAT_PREFIXES, isForeignVatShape, normalizeVatValue, type RejectedCandidate } from "../document-identifiers.js";
import { desandboxText } from "../external-text-renderer.js";
import type { FieldProvenance } from "../tools/receipt-extraction.js";
import { textForProfile } from "../tool-profile.js";
import { ambiguous, notFound, resolved, type Resolution } from "./types.js";

export interface SupplierMatchFields {
  supplier_name?: string;
  supplier_reg_code?: string;
  supplier_vat_no?: string;
  supplier_iban?: string;
  raw_text?: string;
  all_reg_code_candidates?: string[];
  all_vat_candidates?: string[];
  rejected_candidates?: RejectedCandidate[];
  field_provenance?: FieldProvenance[];
}

export interface SupplierMatchOptions {
  /** VAT number of the active company — matches against it are refused (#14). */
  ownCompanyVat?: string;
  /** Registry code of the active company — matches against it are refused (#22). */
  ownCompanyRegistryCode?: string;
  /** Name of the active company — never matched from a document line. */
  ownCompanyName?: string;
}

export type SupplierMatchType = "registry_code" | "vat_no" | "name_normalized" | "name_fuzzy" | "name_document_line";

export type SupplierMatchOutcome =
  | { kind: "matched"; match_type: SupplierMatchType; client: Client }
  | { kind: "conflict"; reason: string }
  /** More than one active client ties on the supplier name — never pick one. */
  | { kind: "ambiguous"; reason: string }
  /** Only a deactivated client matches — never selected, never replaced by an auto-created one. */
  | { kind: "review"; code: "supplier_client_deactivated"; reason: string; client: Client }
  | {
      kind: "no_match";
      selfMatchBlocked: boolean;
      /** The desandboxed identity fields — safe to persist / feed the create path. */
      canonicalFields: SupplierMatchFields;
      ownVat?: string;
      ownCode?: string;
    };

/** Match a supplier from identity fields against existing clients, applying the
 * self-match, strong-identifier-conflict, and tied-name gates. A tie or a miss
 * NEVER silently picks — it returns `no_match` (or `conflict`). */
export function matchSupplier(
  clients: Client[],
  rawFields: SupplierMatchFields,
  options?: SupplierMatchOptions,
): SupplierMatchOutcome {
  // Canonicalize the external-origin identity fields at this shared boundary:
  // supplier_name/reg_code/vat_no/iban can arrive sandbox-wrapped from a
  // round-tripped extract response; strip every marker so none is used as a
  // match key. raw_text is left untouched (detection input, never a key).
  const fields: SupplierMatchFields = {
    ...rawFields,
    supplier_name: rawFields.supplier_name !== undefined ? desandboxText(rawFields.supplier_name) : undefined,
    supplier_reg_code: rawFields.supplier_reg_code !== undefined ? desandboxText(rawFields.supplier_reg_code) : undefined,
    supplier_vat_no: rawFields.supplier_vat_no !== undefined ? desandboxText(rawFields.supplier_vat_no) : undefined,
    supplier_iban: rawFields.supplier_iban !== undefined ? desandboxText(rawFields.supplier_iban) : undefined,
  };
  const ownVat = normalizeVatValue(options?.ownCompanyVat);
  const ownCode = options?.ownCompanyRegistryCode?.trim() || undefined;
  const isSelfClient = (client: Client): boolean => {
    if (ownVat && normalizeVatValue(client.invoice_vat_no) === ownVat) return true;
    if (ownCode && client.code?.trim() === ownCode) return true;
    return false;
  };
  let selfMatchBlocked = false;

  // H13: a strong identifier (registry code / VAT) that CONTRADICTS a
  // name-matched client's own strong identifier vetoes the name match.
  const suppliedRegCode = fields.supplier_reg_code?.trim() || undefined;
  const suppliedVat = normalizeVatValue(fields.supplier_vat_no);
  const foreignRegCode = suppliedRegCode && suppliedRegCode !== ownCode ? suppliedRegCode : undefined;
  const foreignVat = suppliedVat && suppliedVat !== ownVat ? suppliedVat : undefined;
  const strongIdentifierConflict = (candidate: Client): string | undefined => {
    if (foreignRegCode) {
      const candidateCode = candidate.code?.trim();
      if (candidateCode && candidateCode !== foreignRegCode) {
        return `Invoice registry code ${foreignRegCode} conflicts with matched client's registry code ${candidateCode} — resolve the supplier manually.`;
      }
    }
    if (foreignVat) {
      const candidateVat = normalizeVatValue(candidate.invoice_vat_no);
      if (candidateVat && candidateVat !== foreignVat) {
        return `Invoice VAT number conflicts with matched client's VAT number — resolve the supplier manually.`;
      }
    }
    return undefined;
  };

  const deactivatedReview = (client: Client, by: string): SupplierMatchOutcome => ({
    kind: "review",
    code: "supplier_client_deactivated",
    reason: `The supplier's ${by} matches only a deactivated client (id ${String(client.id)}) — reactivate it or resolve the supplier manually; no new supplier is created in its place.`,
    client,
  });

  const noMatch = (): SupplierMatchOutcome => ({
    kind: "no_match",
    selfMatchBlocked,
    canonicalFields: fields,
    ownVat,
    ownCode,
  });

  if (fields.supplier_reg_code) {
    if (ownCode && fields.supplier_reg_code.trim() === ownCode) {
      selfMatchBlocked = true;
    } else {
      const regCode = fields.supplier_reg_code.trim();
      const codeMatches = clients.filter(client => client.code?.trim() === regCode && !client.is_deleted);
      const byCode = codeMatches.find(isLiveClient);
      const deactivatedByCode = byCode ? undefined : codeMatches.find(client => !isSelfClient(client));
      if (deactivatedByCode) return deactivatedReview(deactivatedByCode, "registry code");
      if (byCode) {
        if (isSelfClient(byCode)) {
          selfMatchBlocked = true;
        } else {
          return { kind: "matched", match_type: "registry_code", client: byCode };
        }
      }
    }
  }

  if (fields.supplier_vat_no) {
    const normalizedVat = normalizeVatValue(fields.supplier_vat_no);
    if (normalizedVat && ownVat && normalizedVat === ownVat) {
      selfMatchBlocked = true;
    } else if (normalizedVat) {
      const vatMatches = clients.filter(client =>
        !client.is_deleted &&
        normalizeVatValue(client.invoice_vat_no) === normalizedVat,
      );
      const byVat = vatMatches.find(isLiveClient);
      const deactivatedByVat = byVat ? undefined : vatMatches.find(client => !isSelfClient(client));
      if (deactivatedByVat) return deactivatedReview(deactivatedByVat, "VAT number");
      if (byVat) {
        if (isSelfClient(byVat)) {
          selfMatchBlocked = true;
        } else {
          return { kind: "matched", match_type: "vat_no", client: byVat };
        }
      }
    }
  }

  // Registry/VAT matches above are authoritative. An OCR name from the page
  // header may instead be the platform that issued the merchant's receipt.
  const matchByName = (candidate: Client, match_type: "name_normalized" | "name_fuzzy"): SupplierMatchOutcome => {
    const conflict = strongIdentifierConflict(candidate);
    if (conflict) return { kind: "conflict", reason: conflict };
    const lines = (fields.raw_text ?? "").split(/\r?\n/).map(line => line.replace(/[ \t]+/g, " ").trim());
    const contradictsMerchant = lines.some(line => {
      const merchant = orderMerchant(line);
      // An explicit different merchant vetoes a header match even if OCR lost
      // its standalone name. Selecting a merchant below still requires both.
      return merchant !== undefined && !matchesPrintedName(merchant, candidate.name);
    });
    if (contradictsMerchant) return { kind: "ambiguous", reason: "The supplier name and the merchant explicitly named on the receipt disagree. Review the supplier before booking." };
    return { kind: "matched", match_type, client: candidate };
  };

  if (fields.supplier_name) {
    const activeClients = clients.filter(client => isLiveClient(client) && !isSelfClient(client));

    // A social handle printed next to the name ("Anthropic, PBC @anthropic")
    // is not part of it, in every name tier below (a handle-only name is
    // empty and matches nothing).
    const supplierName = stripSocialHandles(fields.supplier_name);

    // Strict tier first: the same legal person by name and legal form, with
    // spelled-out forms folded ("MTÜ Näidis" = "Mittetulundusühing Näidis").
    // One hit matches; several are terminal — the relaxed tiers never run.
    const identityMatches = activeClients.filter(client => sameCompanyIdentity(supplierName, client.name));
    if (identityMatches.length === 1) {
      const candidate = identityMatches[0]!;
      return matchByName(candidate, "name_normalized");
    }
    if (identityMatches.length > 1) {
      return {
        kind: "ambiguous",
        reason: `${identityMatches.length} active clients are the same legal person by name — resolve the supplier manually (by registry code or VAT number).`,
      };
    }
    // A deactivated client that is the same legal person by name stops the
    // relaxed tiers: they fold legal forms, so they could otherwise hand the
    // invoice to another entity ("Alpha OÜ" deactivated → live "Alpha AS").
    const deactivatedIdentity = clients.find(client =>
      !client.is_deleted && !isLiveClient(client) && !isSelfClient(client) && sameCompanyIdentity(supplierName, client.name));
    if (deactivatedIdentity) return deactivatedReview(deactivatedIdentity, "name");

    const normalizedSupplierName = normalizeCompanyName(supplierName);
    if (normalizedSupplierName && normalizedSupplierName.length >= 4) {
      const normalizedExactMatches = activeClients.filter(
        client => normalizeCompanyName(client.name) === normalizedSupplierName,
      );
      if (normalizedExactMatches.length === 1) {
        const candidate = normalizedExactMatches[0]!;
        return matchByName(candidate, "name_normalized");
      }
      // Several clients normalize to the same name: only a single LITERAL name
      // match may break the tie (the fuzzy tier below then picks it at edit
      // distance 0); otherwise refuse rather than pick whichever comes first.
      const literalSupplierName = supplierName.trim().toLowerCase();
      const literalMatches = normalizedExactMatches.filter(client => client.name.trim().toLowerCase() === literalSupplierName);
      if (normalizedExactMatches.length > 1 && literalMatches.length !== 1) {
        return {
          kind: "ambiguous",
          reason: `${normalizedExactMatches.length} active clients share the supplier name — resolve the supplier manually (by registry code or VAT number).`,
        };
      }
    }

    const names = activeClients.map(client => client.name);
    if (names.length > 0) {
      const passesFuzzyGate = (candidateName: string): boolean => {
        const maxLen = Math.max(supplierName.length, candidateName.length);
        const similarity = maxLen > 0 ? 1 - distance(supplierName, candidateName) / maxLen : 0;
        const shorterLen = Math.min(supplierName.length, candidateName.length);
        return similarity >= 0.7 &&
          shorterLen >= 4 &&
          (
            candidateName.toLowerCase().includes(supplierName.toLowerCase()) ||
            supplierName.toLowerCase().includes(candidateName.toLowerCase())
          );
      };
      const bestMatch = closest(supplierName, names);
      const matchedClient = activeClients.find(client => client.name === bestMatch);
      if (matchedClient && passesFuzzyGate(bestMatch)) {
        // An equal-score tie (same name twice, or another name at the same
        // edit distance that also passes the gate) must not silently resolve
        // to whichever client happens to come first.
        const bestDistance = distance(supplierName, bestMatch);
        const tied = activeClients.filter(client =>
          distance(supplierName, client.name) === bestDistance && passesFuzzyGate(client.name));
        if (tied.length > 1) {
          return {
            kind: "ambiguous",
            reason: `${tied.length} active clients match the supplier name equally well — resolve the supplier manually (by registry code or VAT number).`,
          };
        }
        return matchByName(matchedClient, "name_fuzzy");
      }
    }

    // No live client by name: a deactivated client of the same legal person
    // or normalized name blocks the auto-create that would duplicate it.
    const deactivatedByName = clients.find(client =>
      !client.is_deleted && !isLiveClient(client) && !isSelfClient(client) && (
        sameCompanyIdentity(supplierName, client.name) ||
        (normalizedSupplierName !== "" && normalizedSupplierName !== undefined &&
          normalizeCompanyName(client.name) === normalizedSupplierName)
      ));
    if (deactivatedByName) return deactivatedReview(deactivatedByName, "name");
  }

  // Google Play prints the merchant in the order sentence and repeats its full
  // legal name on a separate line. A name in isolation can belong to another party.
  const lineMatch = !selfMatchBlocked && !suppliedRegCode && !suppliedVat
    ? supplierNamedOnOwnLine(clients, fields, isSelfClient, options?.ownCompanyName)
    : undefined;
  if (lineMatch !== undefined && !hasDocumentIdentifiers(fields)) {
    return { kind: "matched", match_type: "name_document_line", client: lineMatch };
  }

  return noMatch();
}

function hasDocumentIdentifiers(fields: SupplierMatchFields): boolean {
  if (fields.all_reg_code_candidates?.length || fields.all_vat_candidates?.length || fields.rejected_candidates?.length) return true;
  if (!fields.raw_text) return false;
  const ids = extractIdentifiers(fields.raw_text);
  if (ids.all_reg_code_candidates.length || ids.all_vat_candidates.length || ids.rejected_candidates.length) return true;
  if (/\b(?:company[ \t]+(?:registration[ \t]+)?(?:no\.?|number)|registration[ \t]+(?:no\.?|number)|VAT[ \t]+ID)\b[ \t.:#]*[A-Z0-9./-]*\d/iu.test(fields.raw_text)) return true;
  // The shared extractor only recovers bare VAT tokens for Estonia.
  return (fields.raw_text.match(/\b[A-Z]{2}[A-Z0-9.-]{6,}\b/g) ?? [])
    .some(token => FOREIGN_VAT_PREFIXES.includes(token.slice(0, 2)) && isForeignVatShape(token));
}

function orderMerchant(line: string): string | undefined {
  return /^ostsite .{1,80}? kaupmehelt (.{1,80}?) tellimuse(?:[.!?]|$)/iu.exec(line)?.[1];
}

function matchesPrintedName(printed: string, stored: string): boolean {
  return sameCompanyIdentity(printed, stored) || printed.toLowerCase() === stored.replace(/[ \t]+/g, " ").trim().toLowerCase();
}

function supplierNamedOnOwnLine(
  clients: Client[], fields: SupplierMatchFields, isSelfClient: (client: Client) => boolean, ownCompanyName: string | undefined,
): Client | undefined {
  if (!fields.raw_text) return undefined;
  const lines = fields.raw_text.split(/\r?\n/).map(line => line.replace(/[ \t]+/g, " ").trim());
  const merchantNames = lines.flatMap(line => {
    const merchant = orderMerchant(line);
    return merchant ? [merchant] : [];
  });
  if (merchantNames.length === 0) return undefined;
  for (const line of lines) {
    const labelledName = /^(?:müüja|tarnija|seller|supplier|vendor|merchant) *: *(.+)$/iu.exec(line)?.[1];
    if (labelledName) merchantNames.push(labelledName);
  }
  if (fields.supplier_name && fields.field_provenance?.some(entry => entry.field === "supplier_name" && entry.source === "label")) {
    merchantNames.push(fields.supplier_name);
  }
  const companyLines = [...new Set(lines.filter(line => line.length >= 6 && line.length <= 80 && !/\d/.test(line)))];
  const ownKey = normalizeCompanyName(ownCompanyName);
  const named = clients.filter(client => isLiveClient(client) && client.is_supplier === true && !isSelfClient(client) &&
    /\s/.test(client.name.trim()) && (ownKey === "" || normalizeCompanyName(client.name) !== ownKey) &&
    companyLines.some(line => matchesPrintedName(line, client.name)));
  const candidate = named.length === 1 ? named[0] : undefined;
  return candidate && merchantNames.every(name => matchesPrintedName(name, candidate.name)) ? candidate : undefined;
}

export interface SupplierRef {
  readonly client: Client;
  readonly match_type: SupplierMatchType;
}

/** `Resolution<SupplierRef>` view of the pure matcher (plan Step 1/4). A
 * conflict or a self-match-blocked outcome surfaces as `ambiguous` ("resolve
 * manually"); a clean miss as `not_found`. This is the typed three-way surface
 * for the guided façades (Tasks 12-14); the create/persist path is unaffected. */
export function resolveSupplierDefault(
  clients: Client[],
  fields: SupplierMatchFields,
  options?: SupplierMatchOptions,
): Resolution<SupplierRef> {
  const outcome = matchSupplier(clients, fields, options);
  if (outcome.kind === "matched") {
    return resolved(
      { client: outcome.client, match_type: outcome.match_type },
      [{ tag: outcome.match_type, note: `Matched supplier by ${outcome.match_type}.` }],
    );
  }
  if (outcome.kind === "conflict" || outcome.kind === "ambiguous" || outcome.kind === "review") {
    return ambiguous([], outcome.reason);
  }
  if (outcome.selfMatchBlocked) {
    return ambiguous(
      [],
      "The invoice identity matched the active company itself — resolve the supplier manually.",
    );
  }
  return notFound(textForProfile(
    "No existing supplier matched; create the supplier in the e-arveldaja UI or on the standard profile, or resolve manually.",
    "No existing supplier matched; create the supplier or resolve manually.",
  ));
}
