// Match complete Unicode words. In particular neither müügiarve nor e-arveldaja
// is evidence for booking a purchase invoice.
export function normalizeGoal(goal = ""): string {
  return goal.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

type Route =
  | { id: string; variant?: "wise_mcp" | "wise_drafts" | "lhv_mcp" | "lightyear_mcp" | "lightyear_review" | "csv_review" }
  | { gap: "sales" | "dividend" | "invoice_direction" | "provider" | "review" | "source" };

const MONTH = "(?:(?:jaanuar|veebruar|märts|aprill?|juuni?|juuli?|august|septemb|oktoob|novemb|detsemb|januar|februar|octob|decemb)\\p{L}*|mai(?:kuu|s|st|le)?|march|june|july)";
const MANAGER = "(?:juhi|juhile|juhtkon\\p{L}*|juhat\\p{L}*)";
const FILLER = "(?: (?:palun|tee|koosta|anna|näita|mulle|meile|please|make|prepare|give|show|me|us|an?|the))*";
const monthOverviewGoal = new RegExp(` (?:kuu ?ülevaa[dt]e\\p{L}*|${MANAGER} ülevaa[dt]e\\p{L}*|ülevaa[dt]e\\p{L}* ${MANAGER}|` +
  `(?:${MANAGER} )kuu ?aruan(?:ne|de)\\p{L}*|kuu ?aruan(?:ne|de)\\p{L}* ${MANAGER}|month(?:ly)? (?:management |manager s )?overview|` +
  "manage(?:ment|r|r s) (?:monthly )?overview|monthly (?:management|manager s) report) " +
  `|^${FILLER} ${MONTH}(?: kuu)?(?: \\d{4}(?: aasta)?)? (?:ülevaa[dt]e\\p{L}*|overview) $|^${FILLER} (?:\\d{4} (?:aasta )?)?${MONTH} ülevaa[dt]e\\p{L}* $|` +
  `^${FILLER} ülevaa[dt]e\\p{L}* (?:\\d{4} (?:aasta )?)?${MONTH}(?: \\d{4})?(?: kohta)? $|^${FILLER} overview (?:of|for) ${MONTH}(?: \\d{4})? $`, "u");
const wholeYearGoal = / (?:(?:19|20)\d\d|\p{L}*aasta\p{L}*|years?|yearly|annual|quarter\p{L}*|\p{L}*kvartal\p{L}*|q[1-4]) /u;
const oneMonthGoal = new RegExp(` (?:${MONTH}|(?:for|of|in) may|may \\d{4}|(?:eelmi|möödunu|viima|sel|last|previous|this)\\p{L}* (?:kuu|month)|(?:0?[1-9]|1[0-2]) (?:19|20)\\d\\d|(?:19|20)\\d\\d (?:0[1-9]|1[0-2])) `, "u");

function withoutNegatedFiles(words: string): string {
  return words
    .replace(/ (?:without|no)(?: using| downloading)?(?: an?)?(?: wise| lightyear)? (?:csv(?: file| export)?|file|export|statement|(?:camt )?xml(?: file)?|camt(?: file)?)(?= )/g, " ")
    .replace(/ (?:ilma )?(?:csv(?: failita| ta)?|failita|csvta|ekspordita|väljavõtteta|fileless)(?= )/g,
      phrase => phrase === " csv" ? phrase : " ");
}

// Strip source exclusions before interpreting the remaining verbs. For example
// "import Wise CSV without using Wise MCP" requests a file import, while
// "show Wise payments without using MCP" must not start any connection.
function statementSource(words: string) {
  const withFiles = withoutNegatedFiles(words);
  const positive = withFiles
    .replace(/ (?:without|no|never|do not|don t|not|ilma|ära|mitte)(?: using| use| connecting to| connecting| connect to| connect| kasuta| ühendu)?(?: the| an?| my)?(?: wise| lightyear| lhv)? (?:mcp|connection|connector|online|network|ühendus\p{L}*)(?= )/gu, " ")
    .replace(/ (?:without|never|do not|don t|ära) (?:using|use|access|accessing|connect to|connecting to|kasuta|ühendu) (?:wise\p{L}*|lightyear\p{L}*|lhv\p{L}*)(?= )/gu, " ")
    .replace(/ (?:offline|ühenduseta|ühendamata|mcp ta|mcp d kasutamata|without connecting|do not connect|don t connect)(?= )/g, " ");
  const noConnection = positive !== withFiles;
  const noFile = withFiles !== words;
  const file = / (?:csv|file|export|fail\p{L}*|transaction history|camt|xml) /u.test(positive);
  // e-arveldaja MCP itself also handles uploaded files.
  const connection = / (?:mcp|wisemcp|connection|connector|ühendus\p{L}*) /u.test(positive.replace(/ e arveldaja mcp /g, " "));
  const neither = / (?:without|no|ilma) (?:csv|file|mcp|connection) (?:or|and|või|ja) (?:mcp|connection|csv|file) /.test(words);
  const conflict = neither || (noConnection && noFile) || (connection && (file || noConnection)) || (file && noFile);
  return { positive, file, noFile, connection, noConnection, conflict };
}

// Explicit intent constrains selection *before* projecting onto the available
// surface. A hidden provider cannot turn another provider into a good match.
export function workflowIntent(goal: string): Route | undefined {
  const words = " " + goal + " ";
  const wise = / wise(?:mcp|i|is|ist|ile)? /.test(words);
  const lightyear = / lightyear\p{L}* /u.test(words);
  const lhv = / lhv(?:s|st|le|pank)? /.test(words);
  const bank = lhv || / (?:swedbank|seb|luminor|coop)(?:i|is|ist)? /.test(words);
  const invoice = / (?:invoices?|arve(?:t|d|id|le|st)?|müügiarve\p{L}*) /u.test(words);
  const purchase = / (?:ostuarve\p{L}*|(?:purchase|supplier|vendor|incoming) invoices?|(?:tarnija|ostu) arve\p{L}*) /u.test(words);
  const sale = / (?:müügiarve\p{L}*|(?:sales?|outgoing|customer|client) invoices?) /u.test(words) ||
    (purchase && words.includes(" müügi ")) ||
    (invoice && / (?:müügi|kliendile|kliendi|customer|client|send|issue|saada|väljasta|invoice (?:for|to)) /.test(words));
  if (sale && purchase) return { gap: "invoice_direction" };
  if (sale) return { gap: "sales" };
  if (/ dividend\p{L}* /u.test(words) &&
      / (?:owners?|shareholders?|omanik\p{L}*|osanik\p{L}*|aktsionär\p{L}*|maksa|väljamaks\p{L}*|pay|distribute|dividendipakett) /u.test(words)) {
    return { gap: "dividend" };
  }
  if ((wise && lightyear) || ((wise || lightyear) && bank)) return { gap: "provider" };
  const { positive, file, noFile, connection, noConnection, conflict } = statementSource(words);
  if ((wise || lightyear || bank) && conflict) return { gap: "source" };
  const prohibitBooking = / (?:no|never|don t|do not|without drafts|ära(?= \p{L})|mitte|ilma mustanditeta|read only|review only|only review|ainult|ilma kirjendamata) /u.test(positive);
  const booking = / (?:book|booking|import|drafts?|impordi\p{L}*|kirjenda\p{L}*|koondkan\p{L}*|raamatupidamis\p{L}*|mustand\p{L}*) /u.test(words);
  const review = / (?:view|review|show|check|list|inspect|vaata|näita|kontrolli|saldo\p{L}*|(?:konto)?jää[gk]\p{L}*|balances?) /u.test(words);
  const reviewOnly = prohibitBooking || (review && !booking);
  if (wise) {
    if (file) return reviewOnly ? { gap: "review" } : { id: "import-wise" };
    if (noConnection) return { gap: "source" };
    const draft = / (?:drafts?|mustand\p{L}*) /u.test(words) &&
      / (?:prepare|create|make|draft|koosta|loo|valmista) /.test(words);
    if (draft && !prohibitBooking) return { id: "import-wise", variant: "wise_drafts" };
    // Connected activity can only support review unless verified drafts were
    // requested explicitly. Full imports need a transaction-history export.
    if (reviewOnly || noFile || connection || !booking) {
      return { id: "import-wise", variant: "wise_mcp" };
    }
    return { id: "import-wise" };
  }
  if (lightyear) {
    const csv = file || noConnection || (!connection && !noFile && / (?:statement|väljavõt\p{L}*) /u.test(positive));
    if (reviewOnly) return { id: "lightyear-booking", variant: csv ? "csv_review" : "lightyear_review" };
    if (noConnection && !file) return { gap: "source" };
    return csv ? { id: "lightyear-booking" } : { id: "lightyear-booking", variant: "lightyear_mcp" };
  }
  const statement = / (?:bank statements?|(?:panga|konto)?väljavõt\p{L}*|camt|xml) /u.test(words) ||
    (bank && words.includes(" statement "));
  const reconcile = / (?:reconcile|match|sobita|ühilda|seosta) /.test(words);
  const classify = / (?:classify|liigita|klassifitseeri) /.test(words);
  const receipts = / (?:tšek\p{L}*|kviitung\p{L}*|ostuarved|ostuarveid|many invoices|receipts) /u.test(words);
  const bankMatch = reconcile && / (?:bank|transactions?|payments?|pank|panga\p{L}*|tehing\p{L}*|makse\p{L}*|laekumi\p{L}*) /u.test(words);
  if (!bank && !purchase && !statement && !bankMatch && !classify && !receipts &&
      / (?:annual reports?|annual financial statements?|(?:majandus)?aasta ?aruan(?:ne\p{L}*|de\p{L}*)|andmesil[dt]\p{L}*) /u.test(words)) {
    return { id: "annual-report-review" };
  }
  if (!bank && !purchase && !statement && !bankMatch && !classify && !receipts &&
      monthOverviewGoal.test(words) && (!wholeYearGoal.test(words) || oneMonthGoal.test(words))) {
    return { id: "month-overview" };
  }
  if (prohibitBooking || (bank && reviewOnly)) return { gap: "review" };
  if (bank && (statement || connection || / (?:import|impordi\p{L}*|loe sisse) /u.test(words))) {
    if (noConnection && !file) return { gap: "source" };
    if (lhv && !file) return { id: "import-camt", variant: "lhv_mcp" };
    return { id: "import-camt" };
  }
  if (reviewOnly && (statement || purchase || invoice)) return { gap: "review" };
  if (reconcile) return { id: "reconcile-bank" };
  if (classify) return { id: "classify-unmatched" };
  if (statement) return { id: "import-camt" };
  if (/ (?:csv|dividend\p{L}*) /u.test(words) && !/ (?:broker|investment|portfolio|trades|transaction history) /.test(words)) {
    return { gap: "source" };
  }
  if (receipts) return { id: "receipt-batch" };
  if (purchase) return { id: "book-invoice" };
  if (invoice && !/ (?:book|kirjenda|pdf|attach|sisesta) /.test(words)) return { gap: "invoice_direction" };
  if (/ (?:kuulõpp\p{L}*|kuu lõpp|kuu sulgemine) /u.test(words) ||
      (/ (?:lõpeta|sulge|close|finish) /.test(words) &&
       / (?:\p{L}*kuu|jaanuari|veebruari|märtsi|aprilli|mai|juuni|juuli|augusti|septembri|oktoobri|novembri|detsembri|month|january|february|march|april|may|june|july|august|september|october|november|december) /u.test(words))) {
    return { id: "month-end-close" };
  }
  if (/ (?:raamatupidamine|raamatupidamist|bookkeeping) /.test(words) && / (?:tee|alusta|korralda|do|start|handle) /.test(words)) return { id: "accounting-inbox" };
}
