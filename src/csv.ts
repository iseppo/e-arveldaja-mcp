const CSV_MAX_SIZE_DEFAULT = 10_485_760; // 10 MB — CSV exports (bank statements, Lightyear) can be large

export function parseCSV(content: string, delimiter = ",", maxSize = CSV_MAX_SIZE_DEFAULT): string[][] {
  // Strip UTF-8 BOM if present (common in Windows/Excel exports)
  if (content.charCodeAt(0) === 0xFEFF) {
    content = content.slice(1);
  }
  if (content.length > maxSize) {
    throw new Error(`CSV input exceeds ${maxSize} characters (got ${content.length})`);
  }
  const rows: string[][] = [];
  let fields: string[] = [];
  let current = "";
  let inQuotes = false;
  // The current field was quoted (its closing quote has been read): only a
  // delimiter or a line end may follow, and `""` still counts as a field.
  let quotedField = false;
  let line = 1;
  let quoteStartLine = 1;

  const syntaxError = (atLine: number, problem: string): Error =>
    new Error(`CSV syntax error at line ${atLine}: ${problem}. The file is not valid CSV; re-export it from the source.`);

  const pushField = () => {
    fields.push(current);
    current = "";
    quotedField = false;
  };

  const pushRow = () => {
    pushField();
    rows.push(fields);
    fields = [];
  };

  for (let i = 0; i < content.length; i++) {
    const ch = content[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < content.length && content[i + 1] === '"') {
          current += '"';
          i++;
        } else {
          inQuotes = false;
          quotedField = true;
        }
      } else {
        if (ch === "\n" || (ch === "\r" && content[i + 1] !== "\n")) line++;
        current += ch;
      }
    } else if (ch === delimiter) {
      pushField();
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && i + 1 < content.length && content[i + 1] === "\n") {
        i++;
      }
      pushRow();
      line++;
    } else if (quotedField) {
      // Spaces or tabs may pad a quoted field up to the delimiter or line end.
      if (ch !== " " && ch !== "\t") throw syntaxError(line, "unexpected text after a closing quote");
    } else if (ch === '"') {
      // Spaces or tabs may pad the field before its opening quote; they are not part of the value.
      if (current.length > 0 && !/^[ \t]+$/.test(current)) throw syntaxError(line, "quote inside an unquoted field");
      current = "";
      inQuotes = true;
      quoteStartLine = line;
    } else {
      current += ch;
    }
  }

  if (inQuotes) throw syntaxError(quoteStartLine, "unterminated quoted field");
  if (current.length > 0 || fields.length > 0 || quotedField) {
    pushRow();
  }

  return rows;
}

export function parseCSVLine(line: string, delimiter = ","): string[] {
  return parseCSV(line, delimiter)[0] ?? [""];
}
