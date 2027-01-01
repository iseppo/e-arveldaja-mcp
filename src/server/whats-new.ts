import { isRecord } from "../record-utils.js";
import { isUnfinishedReport } from "../reporting/report-completion.js";
import { RESPONSE_BUDGETS } from "../response-budget.js";

// Keep editorial highlights in the installed package. Never fetch instructions
// or marketing copy during initialization or an accounting call.
const version = "0.82.0";
const news = {
  year: {
    et: "Profiilides standard ja full saad koostada raamatupidajale aastaaruande võrdluse koos selgituste, tõendiviidete ja lahtiste küsimustega.",
    en: "On standard and full profiles, prepare an annual report handover for your accountant with explanations, evidence references and open questions.",
  },
  month: {
    et: "Küsi juhi kuuülevaadet: kuu tulemus, raha liikumine, tähtaja ületanud arved ja ebatavaliselt suured kulud ühes vastuses. Näed ka, mis võib neid arve veel muuta.",
    en: "Ask for a monthly overview for the manager: result, money in and out, overdue invoices and unusually high costs in one answer. It also shows what may still change the figures.",
  },
  forms: {
    et: "Profiilides standard ja full näed enne võrdlust, millistele aruanderidadele eelmise aasta tabeli summad paigutuvad.",
    en: "On standard and full profiles, preview how the previous year’s spreadsheet figures map to report rows before comparing years.",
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
