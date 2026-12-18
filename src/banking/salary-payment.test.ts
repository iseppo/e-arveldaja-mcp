import { describe, expect, it } from "vitest";
import type { Account } from "../types/api.js";
import { isPayrollLiabilityAccount, payrollLiabilityAccount, resolvePayrollLiability, salaryPaymentEvidence } from "./salary-payment.js";

// Synthetic charts.
const account = (id: number, name_est: string, extra: Partial<Account> = {}) => ({ id, name_est, is_valid: true, ...extra }) as unknown as Account;

describe("payroll liability resolver", () => {
  it("finds the named account whatever the list order, case and spacing", () => {
    const chart = [account(2625, " Võlad  TÖÖVÕTJATELE "), account(2610, "Muud viitvõlad"), account(1020, "Arvelduskonto")];
    expect(resolvePayrollLiability(chart)).toEqual({ kind: "resolved", account: 2625 });
    expect(resolvePayrollLiability([...chart].reverse())).toEqual({ kind: "resolved", account: 2625 });
  });

  it("falls back to the standard 2610 only when no account carries the name and 2610 does not contradict the role", () => {
    expect(resolvePayrollLiability([account(2610, "Võlad töövõtjatele")])).toEqual({ kind: "resolved", account: 2610 });
    expect(resolvePayrollLiability([account(2610, "")])).toEqual({ kind: "resolved", account: 2610 });
    expect(resolvePayrollLiability([account(2610, "Palgavõlad")])).toEqual({ kind: "resolved", account: 2610 });
    expect(resolvePayrollLiability([account(2610, "Muud viitvõlad")])).toEqual({ kind: "none" });
    expect(resolvePayrollLiability([account(2610, "Võlad töövõtjatele", { is_valid: false })])).toEqual({ kind: "none" });
    expect(resolvePayrollLiability([account(2610, "Võlad töövõtjatele", { account_type_est: "Kulud" })])).toEqual({ kind: "none" });
    expect(resolvePayrollLiability([account(1020, "Arvelduskonto")])).toEqual({ kind: "none" });
  });

  it("never picks one of several named accounts by order", () => {
    const chart = [account(2625, "Võlad töövõtjatele"), account(2620, "võlad töövõtjatele"), account(2610, "Võlad töövõtjatele", { is_valid: false })];
    expect(resolvePayrollLiability(chart)).toEqual({ kind: "ambiguous", accounts: [2620, 2625] });
    expect(payrollLiabilityAccount(chart)).toBeUndefined();
  });

  it("decides the refused account by the resolution, by 2610 without a chart", () => {
    expect(isPayrollLiabilityAccount(undefined, "2610")).toBe(true);
    expect(isPayrollLiabilityAccount(undefined, "2625")).toBe(false);
    expect(isPayrollLiabilityAccount({ kind: "resolved", account: 2625 }, "2625")).toBe(true);
    expect(isPayrollLiabilityAccount({ kind: "resolved", account: 2625 }, "2610")).toBe(false);
    expect(isPayrollLiabilityAccount({ kind: "ambiguous", accounts: [2620, 2625] }, "2620")).toBe(true);
    expect(isPayrollLiabilityAccount({ kind: "none" }, "2610")).toBe(false);
  });
});

describe("salary payment evidence", () => {
  const wise = (narrative: string) => `WISE:TRANSFER-101 [wise_reviewed] ${narrative} [source_direction=OUT]`;

  it("reads the owner's Wise answer only from its reserved place", () => {
    // The answer word is the owner's answer, not narrative wording (astra r2: the narrative starts after the head).
    expect(salaryPaymentEvidence({ description: wise("palk Mari Maasikas") })).toEqual({
      ownerAnswer: "salary", payrollTextFields: [], explicitSalary: true,
    });
    expect(salaryPaymentEvidence({ description: wise("[wise_purpose=advance_or_other] Mari Maasikas") })).toEqual({
      ownerAnswer: "advance_or_other", payrollTextFields: [], explicitSalary: false,
    });
    expect(salaryPaymentEvidence({ description: "WISE:TRANSFER-101 [wise_reviewed] fx=USD:12.34 palk Mari [source_direction=OUT]" }).ownerAnswer).toBe("salary");
    // Not in the reserved place: narrative only.
    expect(salaryPaymentEvidence({ description: wise("Mari [wise_purpose=advance_or_other]") }).ownerAnswer).toBeUndefined();
    expect(salaryPaymentEvidence({ description: "WISE:TRANSFER-101 [wise_purpose=advance_or_other] Mari [source_direction=OUT]" }).ownerAnswer).toBeUndefined();
    expect(salaryPaymentEvidence({ description: "WISE:FEE:TRANSFER-101 [wise_reviewed] palk [source_direction=OUT]" }).ownerAnswer).toBeUndefined();
  });

  it("advance_or_other defeats payroll wording in the narrative and the references", () => {
    expect(salaryPaymentEvidence({ description: wise("[wise_purpose=advance_or_other] Palk OÜ"), ref_number: "palk" })).toEqual({
      ownerAnswer: "advance_or_other", payrollTextFields: ["description", "ref_number"], explicitSalary: false,
    });
  });

  it("reference palk: reads payroll wording in the description narrative, ref_number and bank_ref_number", () => {
    expect(salaryPaymentEvidence({ description: "Töötasu november" }).payrollTextFields).toEqual(["description"]);
    expect(salaryPaymentEvidence({ description: "Ülekanne", ref_number: "palk" })).toEqual({
      ownerAnswer: undefined, payrollTextFields: ["ref_number"], explicitSalary: true,
    });
    expect(salaryPaymentEvidence({ bank_ref_number: "SALARY-11" }).payrollTextFields).toEqual(["bank_ref_number"]);
    expect(salaryPaymentEvidence({ description: "Palgamaks?", ref_number: "1234567" }).explicitSalary).toBe(true);
  });

  it("name Palk negative control: no payroll word, no evidence", () => {
    expect(salaryPaymentEvidence({ description: "Ülekanne", ref_number: null, bank_ref_number: "LHVT0000000001" })).toEqual({
      ownerAnswer: undefined, payrollTextFields: [], explicitSalary: false,
    });
    // A word that merely contains a payroll word is not one.
    expect(salaryPaymentEvidence({ description: "Palkmann GmbH" }).explicitSalary).toBe(false);
    // Marker text is not narrative.
    expect(salaryPaymentEvidence({ description: "WISE:TRANSFER-101 Mari [source_direction=OUT]" }).explicitSalary).toBe(false);
  });
});

describe("astra r2: the importer's payee copy is not salary wording", () => {
  it("drops the copied payee name (as read, or kept out of the answer slot) and keeps a reference woven after it", () => {
    const tagged = (narrative: string) => `WISE:TRANSFER-124 ${narrative} [source_direction=OUT]`;
    expect(salaryPaymentEvidence({ description: tagged("Palk OÜ"), bank_account_name: "Palk OÜ" }).explicitSalary).toBe(false);
    expect(salaryPaymentEvidence({ description: tagged("[wise_reviewed] Palk OÜ"), bank_account_name: "palk OÜ" }).explicitSalary).toBe(false);
    expect(salaryPaymentEvidence({ description: tagged("Palk O"), bank_account_name: "Palk OÜ" }).explicitSalary).toBe(false);
    expect(salaryPaymentEvidence({ description: tagged("Palk OÜ palk 03/2026"), bank_account_name: "Palk OÜ" }).payrollTextFields).toEqual(["description"]);
    // Without the payee copy (a CAMT row, or another name) the wording still counts.
    expect(salaryPaymentEvidence({ description: tagged("Palk OÜ"), bank_account_name: "Mari" }).explicitSalary).toBe(true);
    expect(salaryPaymentEvidence({ description: "Palk OÜ", bank_account_name: "Palk OÜ" }).explicitSalary).toBe(true);
  });
});
