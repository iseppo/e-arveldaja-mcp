import { isRecord } from "../record-utils.js";

// Keep completion state local to the exact response. No extra wire fields,
// payload decoding or process-wide "last report" shared across requests.
const unfinished = new WeakSet<object>();

export function trackReportCompletion<T extends object>(result: T, report: Record<string, unknown>, completeRead: boolean): T {
  if (report.balance_progress != null || (report.report === "year_check" &&
      (!report.ledger_fingerprint || (completeRead && (!isRecord(report.coverage) || report.coverage.status !== "complete"))))) {
    unfinished.add(result);
  }
  return result;
}

export function isUnfinishedReport(result: object): boolean {
  return unfinished.has(result);
}
