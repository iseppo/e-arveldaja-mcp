import type { Account } from "../types/api.js";
import { outsideOwnerAnswerSlot, parseDescription, reviewedWiseHead, reviewedWisePayrollPurpose, withoutReviewedMarker } from "../ledger-markers/description-codec.js";

/** Standard-chart payroll liability "Võlad töövõtjatele". */
export const STANDARD_PAYROLL_LIABILITY_ACCOUNT = 2610;
const PAYROLL_LIABILITY_NAME = "võlad töövõtjatele";
/** Payroll words in a bank row's text (Estonian and English). */
const PAYROLL_TEXT = /(?:^|[^\p{L}\p{N}])(?:palk|palga\p{L}*|töötasu\p{L}*|salary|salaries|wages?|payroll)(?=$|[^\p{L}\p{N}])/iu;
/** A 2610 name that does not contradict the payroll role. */
const PAYROLL_ROLE_NAME = /töövõtja|töötaja|palk|palga|töötasu/i;

/**
 * The chart's payroll liability: `resolved` (one account), `ambiguous` (several
 * accounts carry the name; never picked by order) or `none` (the chart names no
 * payroll liability and the standard 2610 is missing, inactive or something else).
 */
export type PayrollLiabilityResolution =
  | { readonly kind: "resolved"; readonly account: number }
  | { readonly kind: "ambiguous"; readonly accounts: readonly number[] }
  | { readonly kind: "none" };

function normalizedName(name: string | null | undefined): string {
  return (name ?? "").normalize("NFC").replace(/\s+/g, " ").trim().toLowerCase();
}

/** An active account the chart does not mark as something other than a liability (a disabled account never counts). */
function maybeLiability(account: Account): boolean {
  return account.is_valid !== false && account.is_disabled !== true &&
    (!account.account_type_est || account.account_type_est === "Kohustused");
}

/**
 * Resolve the payroll liability on the active chart: the active account named
 * "Võlad töövõtjatele" (trimmed, case- and space-normalised); only when no
 * active account has that name, the valid standard 2610 whose name and type do not
 * contradict the role. A disabled account (`is_disabled`) is never a candidate.
 */
export function resolvePayrollLiability(accounts: readonly Account[]): PayrollLiabilityResolution {
  const named = accounts.filter(a => maybeLiability(a) && normalizedName(a.name_est) === PAYROLL_LIABILITY_NAME)
    .map(a => a.id).sort((x, y) => x - y);
  if (named.length === 1) return { kind: "resolved", account: named[0]! };
  if (named.length > 1) return { kind: "ambiguous", accounts: named };
  const standard = accounts.find(a => a.id === STANDARD_PAYROLL_LIABILITY_ACCOUNT);
  return standard && maybeLiability(standard) && (!normalizedName(standard.name_est) || PAYROLL_ROLE_NAME.test(standard.name_est))
    ? { kind: "resolved", account: STANDARD_PAYROLL_LIABILITY_ACCOUNT } : { kind: "none" };
}

/** Every account the resolution names: the resolved one, or all ambiguous candidates. */
export function payrollLiabilityCandidates(resolution: PayrollLiabilityResolution): readonly number[] {
  return resolution.kind === "resolved" ? [resolution.account] : resolution.kind === "ambiguous" ? resolution.accounts : [];
}

/** The payroll liability account number, or undefined when the chart does not name exactly one. */
export function payrollLiabilityAccount(accounts: readonly Account[]): number | undefined {
  const resolution = resolvePayrollLiability(accounts);
  return resolution.kind === "resolved" ? resolution.account : undefined;
}

/**
 * Whether `accountNumber` (as the API wrote it) is, or may be, the payroll liability.
 * Without a chart (`undefined`) only the standard 2610 is.
 */
export function isPayrollLiabilityAccount(resolution: PayrollLiabilityResolution | undefined, accountNumber: string): boolean {
  if (resolution === undefined) return accountNumber === String(STANDARD_PAYROLL_LIABILITY_ACCOUNT);
  if (resolution.kind === "resolved") return accountNumber === String(resolution.account);
  return resolution.kind === "ambiguous" && resolution.accounts.some(account => accountNumber === String(account));
}

/** Whether a text names payroll (`PAYROLL_TEXT`, Estonian and English). */
export function hasPayrollWording(text: string | null | undefined): boolean {
  return PAYROLL_TEXT.test(text ?? "");
}

/**
 * The bank-row fields salary evidence is read from. The counterparty name is never evidence: `bank_account_name`
 * is read only to drop the Wise importer's copy of it from the description narrative (astra r2).
 */
export interface SalaryEvidenceSource {
  readonly description?: string | null;
  readonly ref_number?: string | null;
  readonly bank_ref_number?: string | null;
  readonly bank_account_name?: string | null;
}

export type SalaryTextField = "description" | "ref_number" | "bank_ref_number";

/** Explicit salary evidence a bank row carries. */
export interface SalaryPaymentEvidence {
  /** The owner's Wise answer, read only from its reserved place right after `[wise_reviewed]`. */
  readonly ownerAnswer: "salary" | "advance_or_other" | undefined;
  /** Fields whose text names payroll (the description's narrative, without its Wise/CAMT markers). */
  readonly payrollTextFields: readonly SalaryTextField[];
  /** The salary answer, or payroll wording without an `advance_or_other` answer. */
  readonly explicitSalary: boolean;
}

/**
 * The description narrative salary wording is read from. On a Wise row the importer copies the counterparty name
 * right after the tag (and the owner's reviewed head): that copy is the payee, not a statement about the payment,
 * so it is dropped (astra r2: a supplier "Palk OÜ" is no salary declaration). Only the name as the importer wrote
 * it there (the stored `bank_account_name`, owner-reviewed marker removed) is dropped, up to a word boundary; any
 * other text, a reference woven after it included, stays evidence.
 */
function evidenceNarrative(description: string, bankAccountName: string | null | undefined): string {
  const parts = parseDescription(description);
  if (!parts.wise) return parts.narrative;
  const rest = parts.reviewed ? reviewedWiseHead(description)?.rest ?? parts.narrative : parts.narrative;
  const raw = withoutReviewedMarker(bankAccountName ?? "").trim();
  // The importer copies the payee name as read (older drafts) or kept out of the answer slot (astra r2).
  for (const name of new Set([raw, outsideOwnerAnswerSlot(raw)])) {
    if (name === "") continue;
    let common = 0;
    while (common < name.length && common < rest.length && rest[common] === name[common]) common++;
    // The copy may be cut by the description budget ("Palk O"): drop it only up to a word boundary of the narrative.
    if (common === 0 || (common < rest.length && !/\s/.test(rest[common]!))) continue;
    return rest.slice(common).trimStart();
  }
  return rest;
}

/** Pure: which explicit salary evidence the row carries. An `advance_or_other` answer defeats payroll wording. */
export function salaryPaymentEvidence(row: SalaryEvidenceSource): SalaryPaymentEvidence {
  const ownerAnswer = reviewedWisePayrollPurpose(row.description);
  const texts: Record<SalaryTextField, string | null | undefined> = {
    description: row.description == null ? undefined : evidenceNarrative(row.description, row.bank_account_name),
    ref_number: row.ref_number,
    bank_ref_number: row.bank_ref_number,
  };
  const payrollTextFields = (Object.keys(texts) as SalaryTextField[]).filter(field => PAYROLL_TEXT.test(texts[field] ?? ""));
  return {
    ownerAnswer,
    payrollTextFields,
    explicitSalary: ownerAnswer === "salary" || (ownerAnswer === undefined && payrollTextFields.length > 0),
  };
}
