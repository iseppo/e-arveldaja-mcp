/** What the original names of Lightyear's exports show. */

/** Lightyear account id from `AccountStatement-LY-<ACCOUNT>-<from>_<to>_<lang>.csv`. */
export function lightyearAccountFromFileName(name: string | undefined): string | null {
  if (!name) return null;
  const base = name.split(/[\\/]/).pop() ?? "";
  const match = /^(?:Lightyear)?AccountStatement-LY-([A-Z0-9]{3,32})(?=-|(?: \(\d+\))?\.csv$)/i.exec(base);
  return match ? match[1]!.toUpperCase() : null;
}

/** Both broker export names occur, with and without the LY- account prefix. */
export function gainsAccountConflict(name: string | undefined, account: string | undefined): boolean {
  if (!name || !account || name.toLowerCase().startsWith("base64:")) return false;
  const base = name.split(/[\\/]/).pop() ?? "";
  const match = /^(?:Lightyear)?CapitalGainsStatement-LY-([A-Z0-9]{3,32})(?=-|(?: \(\d+\))?\.csv$)/i.exec(base)
    ?? /^(?:Lightyear)?CapitalGainsStatement-([A-Z0-9]{3,32})-(?=\d{4}(?:[-_.]|$))/i.exec(base);
  return !!match && match[1]!.toUpperCase() !== account.toUpperCase();
}

/** The cost method Lightyear writes at the end of the gains report's name. The content does not show it. */
export function gainsMethodFromFileName(name: string | undefined): "fifo" | "weighted_average" | null {
  const base = name?.split(/[\\/]/).pop() ?? "";
  const match = /^(?:Lightyear)?CapitalGainsStatement-.*,(FIFO|AVERAGE_COST)(?: \(\d+\))?\.csv$/i.exec(base);
  return match ? match[1]!.toUpperCase() === "FIFO" ? "fifo" : "weighted_average" : null;
}

/** Statement period from the file name (`…-YYYY-MM-DD_YYYY-MM-DD_…`). */
export function statementPeriodFromFileName(name: string | undefined): { from: string; to: string } | null {
  if (!name) return null;
  const base = name.split(/[\\/]/).pop() ?? "";
  const match = /-(\d{4}-\d{2}-\d{2})_(\d{4}-\d{2}-\d{2})(?:[_.]|$)/.exec(base);
  return match ? { from: match[1]!, to: match[2]! } : null;
}
