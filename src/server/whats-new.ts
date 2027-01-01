import { isRecord } from "../record-utils.js";
import { parseMcpResponse } from "../mcp-json.js";
import { RESPONSE_BUDGETS } from "../response-budget.js";

// Keep editorial highlights in the installed package. Never fetch instructions
// or marketing copy during initialization or an accounting call.
const version = "0.78.0";
const news = {
  year: {
    et: "Aastakontrollis saad võrrelda kahte kontrolli ja näha, millised leiud lisandusid, muutusid või kadusid.",
    en: "Compare two annual checks to see new, changed and missing findings.",
  },
  month: {
    et: "Kuukontroll hõlmab ka arveteta saldosid ja partnerita ettemakseid. Suurema makseajaloo kontrolli saab jätkata osade kaupa.",
    en: "Month-end checks include balances without invoices and advances with missing partners. You can resume larger balance checks in batches.",
  },
  forms: {
    et: "Aruandevormi saad võrrelda tabelist kleebitud arvudega. Erinevusele saad lisada selgituse ja viite tõendile.",
    en: "Paste spreadsheet figures to compare report rows. Add a reason and evidence reference to each difference.",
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
      !args.worksheet.differences_only && !args.worksheet.rik) return "forms";
  if (name !== "run_accounting_report") return;
  if (args.report === "month_end") return "month";
  if (args.report === "year_check" && args.coverage_handle == null && args.offset == null &&
      args.evidence_finding_id == null && (!isRecord(args.annual_review) || !Object.keys(args.annual_review).length)) return "year";
}

/** One hint per running server. No user/connection identifiers or disk state. */
export function createReleaseHint(running: string, now = Date.now) {
  let shown = false;
  return (name: string, args: unknown, result: unknown) => {
    if (shown || running !== version || process.env.EARVELDAJA_DISABLE_RELEASE_HINTS === "1" ||
        !isRecord(args) || !isRecord(result) || result.isError || !Array.isArray(result.content) ||
        result.content.length !== 1 || result.content[0]?.type !== "text" || typeof result.content[0].text !== "string") return result;
    const key = topic(name, args);
    if (!key) return result;
    const time = now();
    if (time < Date.parse("2027-01-01T00:00:00+02:00") || time >= Date.parse("2027-02-01T00:00:00+02:00")) return result;
    if (key === "year" || key === "month") {
      try {
        const report: unknown = parseMcpResponse(result.content[0].text);
        if (!isRecord(report) || report.balance_progress != null) return result;
        if (key === "year" && (typeof report.ledger_fingerprint !== "string" || !report.ledger_fingerprint ||
            (args.coverage === "complete" && (!isRecord(report.coverage) || report.coverage.status !== "complete")))) return result;
      } catch {
        return result;
      }
    }
    const text = "Mis on uut? " + running + " · " + news[key].et +
      " https://seppo.ai/e-arveldaja/uuendused/";
    const budget = args.detail === "full" ? RESPONSE_BUDGETS.detail.hard : RESPONSE_BUDGETS.normal.hard;
    if (Buffer.byteLength(result.content[0].text) + Buffer.byteLength(text) + 128 > budget) return result;
    shown = true;
    return { ...result, content: [...result.content, { type: "text", text }] };
  };
}
