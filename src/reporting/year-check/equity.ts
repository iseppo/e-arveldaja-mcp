import { verifiedPostingEurAmount } from "../../account-postings.js";
import { SHARE_CAPITAL_NAME } from "../../account-resolution.js";
import { UNPAID_SHARE_CAPITAL_NAME } from "../../equity-journal-guard.js";
import { toCents } from "../../money-cents.js";
import type { CheckResult, Finding, YearLedger } from "./types.js";

/** ÄS §§ 171, 176. Compare end-of-day assets less liabilities, so the result
 * enters exactly once regardless of which closing entries have been posted. */
export function checkEquity(data: YearLedger): CheckResult {
  if (data.legalForm === "unknown") return { findings: [], gaps: ["Õiguslik vorm pole teada."] };
  if (data.legalForm !== "OU") return { findings: [], notApplicable: "See osakapitali kontroll kehtib osaühingule." };
  const roles = new Map(data.accounts.map(a => [a.id, a.account_type_est]));
  const equity = data.accounts.filter(a => a.account_type_est === "Omakapital");
  const capital = equity.filter(a => SHARE_CAPITAL_NAME.test(a.name_est) ||
    /^osakapital( nimiväärtuses)?$/i.test(a.name_est) || /^share capital$/i.test(a.name_eng));
  const unpaid = new Set(equity.filter(a => UNPAID_SHARE_CAPITAL_NAME.test(a.name_est) ||
    /^unpaid share capital$/i.test(a.name_eng)).map(a => a.id));
  const gaps: string[] = [];
  if (data.journals.some(j => j.operation_type === "INITIAL" && j.effective_date > data.period.from)) {
    gaps.push("Algbilanss on hilisem kui aasta algus. Varasemat netovara ei saanud kontrollida.");
  }
  if (capital.length !== 1) gaps.push("Osakapitali kontot ei saanud üheselt määrata.");
  if (!unpaid.size) gaps.push("Sissemaksmata osakapitali kontot ei leidnud.");

  const nominal = capital.length === 1 ? capital[0]!.id : undefined;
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
    if (!after && j.effective_date > day) {
      observe(day, dayIds);
      day = j.effective_date;
      dayIds = [];
    }
    let difference = 0;
    for (const p of j.postings) {
      if (p.is_deleted) continue;
      const change = toCents(verifiedPostingEurAmount(p, j)) * (p.type === "D" ? 1 : -1);
      const role = roles.get(p.accounts_id);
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
    if (difference && (!after || j.postings.some(p => unpaid.has(p.accounts_id)))) {
      return { findings: [], gaps: ["Tasakaalust väljas kanne ei võimalda netovara usaldusväärselt hinnata."] };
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
