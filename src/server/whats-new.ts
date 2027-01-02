import { isRecord } from "../record-utils.js";
import { isUnfinishedReport } from "../reporting/report-completion.js";
import { RESPONSE_BUDGETS } from "../response-budget.js";

// Keep editorial highlights in the installed package. Never fetch instructions
// or marketing copy during initialization or an accounting call.
const version = "0.83.0";
const news = {
  year: {
    et: "Profiilides standard ja full näed, millised osad ja lisad peavad sinu aastaaruandes olema. Assistent selgitab ka, mida tähendab üks aasta üle piirmäärade.",
    en: "On standard and full profiles, see which parts and notes your annual report must contain, and what one year over the size limits means.",
  },
  month: {
    et: "Teist sama suurt ülekannet oma kontode vahel ei peeta enam kohe korduseks. Vaata see üle ja kinnita ise.",
    en: "A second equal transfer between your own accounts is no longer treated as a repeat straight away. Review it and confirm it yourself.",
  },
  forms: {
    et: "Kui ettevõttel on aktsiaid, saad profiilides standard ja full kontrollida, kas nende ostutasud on kirjendatud nii, nagu valitud aastaaruanne nõuab.",
    en: "If the company holds shares, use standard and full profiles to check whether purchase fees are booked the way the chosen annual report requires.",
  },
};

export function whatsNew(running: string) {
  const entries = running === version ? Object.values(news) : [];
  return {
    version: running,
    et: { highlights: entries.map(n => n.et), url: "https://seppo.ai/e-arveldaja/uuendused/" },
    en: { highlights: entries.map(n => n.en), url: "https://seppo.ai/en/e-arveldaja/updates/" },
    changelog_url: "https://github.com/iseppo/e-arveldaja-mcp/blob/v" + running + "/CHANGELOG.md",
  };
}

function topic(name: string, args: Record<string, unknown>) {
  if (name === "month_end_close_checklist") return "month";
  if (name === "generate_annual_report_data" && isRecord(args.worksheet) && !args.worksheet.postings &&
      !args.worksheet.differences_only && !args.worksheet.rik && !args.worksheet.preview_previous) return "forms";
  if (name !== "run_accounting_report") return;
  if (args.report === "month_end") return "month";
  if (args.report === "year_check" && args.coverage_handle == null && args.offset == null &&
      args.evidence_finding_id == null && (!isRecord(args.annual_review) || !Object.keys(args.annual_review).length)) return "year";
}

/** One hint per running server. No user/connection identifiers or disk state. */
export function createReleaseHint(running: string, now = Date.now, worksheetAvailable = true) {
  let shown = false;
  return (name: string, args: unknown, result: unknown) => {
    if (shown || running !== version || process.env.EARVELDAJA_DISABLE_RELEASE_HINTS === "1" ||
        !isRecord(args) || !isRecord(result) || result.isError || !Array.isArray(result.content) ||
        result.content.length !== 1 || result.content[0]?.type !== "text" || typeof result.content[0].text !== "string") return result;
    const key = topic(name, args);
    if (!key || (!worksheetAvailable && key !== "month")) return result;
    const time = now();
    if (time < Date.parse("2027-01-01T00:00:00+02:00") || time >= Date.parse("2027-02-01T00:00:00+02:00")) return result;
    if (isUnfinishedReport(result)) return result;
    const text = "Mis on uut? " + running + " · " + news[key].et +
      " https://seppo.ai/e-arveldaja/uuendused/";
    const budget = args.detail === "full" ? RESPONSE_BUDGETS.detail.hard : RESPONSE_BUDGETS.normal.hard;
    if (Buffer.byteLength(result.content[0].text) + Buffer.byteLength(text) + 128 > budget) return result;
    shown = true;
    return { ...result, content: [...result.content, { type: "text", text }] };
  };
}
