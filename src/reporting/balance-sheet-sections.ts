import { getLiabilityClassificationRule } from "../accounting-rules.js";

export type LiabilityClass = "current" | "non_current" | "manual_review";
interface SectionAccount {
  account_id: number;
  account_type_est: string;
  name_est: string;
  name_eng: string;
}

function hasExplicitCurrentLiabilityMarker(name: string): boolean {
  const hasCurrentPortionMarker = /\bcurrent\b.*\bportion\b/.test(name) && !/\bnon[-\s]+current\b.*\bportion\b/.test(name);
  return (
    name.includes("lühiajal") ||
    name.includes("järgmisel perioodil") ||
    /\bshort\b/.test(name) ||
    hasCurrentPortionMarker
  );
}

function hasExplicitNonCurrentLiabilityMarker(name: string): boolean {
  return (
    name.includes("pikaajal") ||
    /\bnon(?:-|\s)?current\b/.test(name) ||
    /\blong\b/.test(name)
  );
}

// Standard chart: 21xx-27xx Kohustused are current (short-term loans, current
// portions of long-term debt, customer prepayments, payables, taxes, payroll,
// accruals, short-term provisions/grants) and 28xx are non-current. An
// explicit current-portion marker wins first (2120 "Pikaajalise võlakohustuse
// tagasimaksed järgmisel perioodil" is current despite "pikaajal"); a
// long-term name marker still diverts a custom 21xx-27xx account; configured
// overrides in accounting-rules.md take precedence over everything.
export function classifyLiabilitySection(balance: SectionAccount): LiabilityClass {
  const name = `${balance.name_est} ${balance.name_eng}`.toLowerCase();
  const configured = getLiabilityClassificationRule(balance.account_id);
  if (configured) return configured;
  if (hasExplicitCurrentLiabilityMarker(name)) return "current";
  if (hasExplicitNonCurrentLiabilityMarker(name)) return "non_current";
  if (balance.account_id >= 2100 && balance.account_id <= 2799) return "current";
  if (balance.account_id >= 2800 && balance.account_id <= 2899) return "non_current";
  return "manual_review";
}

// Balance-sheet asset classification by account-number prefix. Current assets
// (Käibevara) span 10–16 — cash (10), short-term financial investments / broker
// cash (11), trade receivables (12), other receivables (13–14), tax prepayments /
// prepaid expenses (15), inventories (16); non-current assets (Põhivara) span 17–19.
// Extracted so the same predicates drive both the displayed lines and the
// unclassified-asset safety net (an asset outside both ranges would otherwise
// vanish from the asset lines while still counting toward total assets — the
// liabilities side already has this via the "Klassifitseerimata kohustused" line).
export function isCurrentAssetAccount(balance: SectionAccount): boolean {
  return balance.account_type_est === "Varad" && /^1[0-6]/.test(String(balance.account_id));
}

export function isNonCurrentAssetAccount(balance: SectionAccount): boolean {
  return balance.account_type_est === "Varad" && /^1[7-9]/.test(String(balance.account_id));
}

export function loanSection(balance: SectionAccount): LiabilityClass {
  if (balance.account_type_est === "Kohustused") return classifyLiabilitySection(balance);
  if (isCurrentAssetAccount(balance)) return "current";
  if (isNonCurrentAssetAccount(balance)) return "non_current";
  return "manual_review";
}
