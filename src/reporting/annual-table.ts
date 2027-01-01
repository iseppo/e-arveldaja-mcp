import { z } from "zod";

// Spreadsheet paste only. No path, URL, formula evaluation or delimiter inference.
// Validate the parsed rows through the very same schema as structured input.
export function withTable<T extends z.ZodType>(schema: T, header: string) {
  const columns = header.split("\t");
  const table = z.string().max(160_000).describe(
    "Paste TSV with header " + header + ". Signed EUR, no grouping, decimal point or comma. Blank comparative means unknown."
  ).transform((text, ctx) => {
    function reject(message: string) {
      ctx.addIssue({ code: "custom", message });
      return z.NEVER;
    }
    if (text.length > 160_000) return reject("Table too long.");
    const lines = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
    if (lines[0] !== header || lines.length < 2 || lines.length > 401)
      return reject("Expected header " + header + " followed by 1–400 rows.");
    const rows = [];
    for (let n = 1; n < lines.length; n++) {
      const cells = lines[n].split("\t");
      if (cells.length !== columns.length || /[\r"\u0000]/.test(lines[n]))
        return reject("Check TSV columns on line " + (n + 1));
      const row: Record<string, string | number> = {};
      for (const [i, key] of columns.entries()) {
        const value = cells[i].trim();
        if (key === "comparative" && !value) continue;
        if (key === "account_id") {
          if (!/^[1-9]\d{0,14}$/.test(value)) return reject("Invalid account on line " + (n + 1));
          row[key] = Number(value);
        } else if (key === "amount" || key === "closing_eur" || key === "comparative") {
          if (!/^-?\d{1,13}([.,]\d{1,2})?$/.test(value)) return reject("Invalid EUR amount on line " + (n + 1));
          row[key] = Number(value.replace(",", "."));
        } else row[key] = value;
      }
      rows.push(row);
    }
    const parsed = schema.safeParse(rows);
    if (!parsed.success) {
      const index = parsed.error.issues[0]?.path[0];
      return reject(typeof index === "number" ? "Invalid table line " + (index + 2) : "Invalid table.");
    }
    return parsed.data;
  });
  return z.union([schema, table]);
}
