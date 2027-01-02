import { verifiedPostingEurAmount } from "../../account-postings.js";
import { SHARE_CAPITAL_NAME } from "../../account-resolution.js";
import { UNPAID_SHARE_CAPITAL_NAME } from "../../equity-journal-guard.js";
import { toCents } from "../../money-cents.js";
import type { Account } from "../../types/api.js";
import type { CheckResult, Finding, YearLedger } from "./types.js";

export function capitalAccounts(accounts: Account[]) {
  const equity = accounts.filter(a => a.account_type_est === "Omakapital");
  const capital = equity.filter(a => SHARE_CAPITAL_NAME.test(a.name_est) ||
    /^osakapital( nimiväärtuses)?$/i.test(a.name_est) || /^share capital$/i.test(a.name_eng));
  const unpaid = new Set(equity.filter(a => UNPAID_SHARE_CAPITAL_NAME.test(a.name_est) ||
    /^unpaid share capital$/i.test(a.name_eng)).map(a => a.id));
  return { capital, unpaid };
}

export function equityAccountIds(data: YearLedger, date: string): Set<number> {
  if (data.legalForm !== "OU") return new Set();
  const { capital, unpaid } = capitalAccounts(data.accounts);
  if (date > data.end) return unpaid;
  const net = data.accounts.filter(a => a.account_type_est === "Varad" || a.account_type_est === "Kohustused");
  return new Set([...unpaid, ...capital.map(a => a.id), ...net.map(a => a.id)]);
}

function nominalAccount(data: YearLedger, candidates: number[]): number | undefined {
  if (candidates.length < 2) return candidates[0];
  const balances = new Map(candidates.map(id => [id, 0]));
  for (const j of data.journals) {
    if (!j.registered || j.is_deleted || j.effective_date > data.end) continue;
    for (const p of j.postings) {
      if (p.is_deleted || !balances.has(p.accounts_id)) continue;
      const change = toCents(verifiedPostingEurAmount(p, j)) * (p.type === "C" ? 1 : -1);
      balances.set(p.accounts_id, balances.get(p.accounts_id)! + change);
    }
  }
  const active = candidates.filter(id => balances.get(id) !== 0);
  return active.length === 1 ? active[0] : undefined;
}

/** ÄS §§ 171, 176. Compare end-of-day assets less liabilities, so the result
 * enters exactly once regardless of which closing entries have been posted. */
export function checkEquity(data: YearLedger): CheckResult {
  if (data.legalForm === "unknown") return { findings: [], gaps: ["Õiguslik vorm pole teada."] };
  if (data.legalForm === "AS") return { findings: [], gaps: ["Aktsiaseltsi netovara ja poole aktsiakapitali võrdlus jäi tegemata."] };
  if (data.legalForm !== "OU") return { findings: [], notApplicable: "See osakapitali kontroll kehtib osaühingule." };
  const roles = new Map(data.accounts.map(a => [a.id, a.account_type_est]));
  const { capital, unpaid } = capitalAccounts(data.accounts);
  const nominal = nominalAccount(data, capital.map(a => a.id));
  const gaps: string[] = [];
  const late = data.journals.find(j => j.operation_type === "INITIAL" && j.effective_date > data.period.from);
  if (late) {
    gaps.push(`Algbilansi kanne ${late.id} on hilisem kui aasta algus. Varasemat netovara ei saanud kontrollida.`);
  }
  if (nominal == null) gaps.push("Osakapitali kontot ei saanud üheselt määrata.");
  if (!unpaid.size) gaps.push("Sissemaksmata osakapitali kontot ei leidnud.");

  let net = 0, issued = 0, outstanding = 0, later = 0;
  let firstLow: string | undefined;
  let lowest: { net: number; issued: number; date: string } | undefined;
  let below = false;
  const unpaidIds: number[] = [];
  const lowIds: number[] = [];
  function observe(date: string, ids: number[]) {
    const low = issued > 0 && 2 * net < issued;
    if (low && !below) {
      firstLow ??= date;
      lowIds.push(...ids);
    }
    if (low && (!lowest || net * 2 - issued < lowest.net * 2 - lowest.issued)) lowest = { net, issued, date };
    below = low;
  }

  let day = data.period.from;
  let dayIds: number[] = [];
  for (const j of data.journals) {
    if (!j.registered || j.is_deleted) continue;
    const after = j.effective_date > data.end;
    if (after && (outstanding <= 0 || !j.postings.some(p => !p.is_deleted && unpaid.has(p.accounts_id)))) continue;
    if (!after && j.effective_date > day) {
      observe(day, dayIds);
      day = j.effective_date;
      dayIds = [];
    }
    let difference = 0;
    // The report has already stopped this check for invalid amounts on
    // relevant accounts. An unreadable counter-entry cannot prove imbalance.
    const checkBalance = j.id == null || !data.invalidEur?.has(j.id);
    for (const p of j.postings) {
      if (p.is_deleted) continue;
      const role = roles.get(p.accounts_id);
      if (!checkBalance && !unpaid.has(p.accounts_id) &&
        (after || (p.accounts_id !== nominal && role !== "Varad" && role !== "Kohustused"))) continue;
      const change = toCents(verifiedPostingEurAmount(p, j)) * (p.type === "D" ? 1 : -1);
      difference += change;
      if (unpaid.has(p.accounts_id)) {
        if (after) later += change;
        else outstanding += change;
        if (j.id != null) unpaidIds.push(j.id);
      }
      if (after) continue;
      if (role === "Varad" || role === "Kohustused") net += change;
      if (p.accounts_id === nominal) issued -= change;
    }
    if (checkBalance && difference) {
      return { findings: [], gaps: [`Tasakaalust väljas kanne ${j.id} ei võimalda netovara usaldusväärselt hinnata.`] };
    }
    if (!after && j.effective_date === day && j.id != null) dayIds.push(j.id);
  }
  observe(day, dayIds);
  if (nominal != null && issued <= 0) gaps.push("Kirjendatud osakapitali suurus ei ole selge.");
  const findings: Finding[] = [];
  if (lowest && nominal != null) {
    findings.push({
      code: below ? "equity_below_half" : "equity_recovered", level: "info",
      message: below ? "Netovara on alla poole osakapitalist." : "Netovara langes alla poole osakapitalist ja taastus.",
      action: "Kontrolli osakapitali registrist ja vaata üle, mida osanikud olukorra lahendamiseks otsustasid.",
      amounts: { net_assets: net / 100, share_capital: issued / 100, lowest_net_assets: lowest.net / 100,
        capital_at_low: lowest.issued / 100 },
      date: firstLow, account_ids: [nominal], journal_ids: lowIds,
    });
  }
  if (outstanding > 0) {
    const cleared = outstanding + later === 0;
    findings.push({
      code: cleared ? "capital_cleared_later" : "unpaid_capital", level: cleared ? "info" : "question",
      message: cleared ? "Sissemaksmata osakapitali saldo kadus pärast perioodi lõppu."
        : "Sissemaksmata osakapitali kontol on deebetsaldo.",
      ...(!cleared ? { question: "Kas sissemakse on tehtud ja kuhu see kirjendati?" } : {}),
      action: cleared ? "Kontrolli sissemakse kuupäeva." : "Võrdle sissemakseid pangaväljavõtte ja osakapitali kannetega.",
      amounts: { unpaid: outstanding / 100 }, account_ids: [...unpaid], journal_ids: [...new Set(unpaidIds)],
    });
  } else if (outstanding < 0) gaps.push("Sissemaksmata osakapitali kreeditsaldo vajab selgitust.");
  return { findings, ...(gaps.length ? { gaps } : {}) };
}
