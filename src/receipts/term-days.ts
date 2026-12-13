export function dayDiff(dateA?: string, dateB?: string): number | undefined {
  if (!dateA || !dateB) return undefined;
  const tsA = Date.parse(`${dateA}T00:00:00Z`);
  const tsB = Date.parse(`${dateB}T00:00:00Z`);
  if (!Number.isFinite(tsA) || !Number.isFinite(tsB)) return undefined;
  return Math.round(Math.abs(tsA - tsB) / 86_400_000);
}

export function computeTermDays(invoiceDate?: string, dueDate?: string): number {
  if (!invoiceDate || !dueDate) return 0;
  const diff = dayDiff(invoiceDate, dueDate);
  // dayDiff is unsigned: a due date BEFORE the invoice date (OCR swap/misread)
  // must clamp to 0, not become a positive term. Callers surface the warning.
  if (diff === undefined || dueDate < invoiceDate) return 0;
  return diff;
}
