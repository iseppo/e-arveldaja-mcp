import { join } from "node:path";
import { check, hasIds, ids } from "./helpers.mjs";

const title = "Andmevahetuse ja aruandluse kvaliteedikontroll";
const path = "/sale_invoices/7438";
const present = (text, id) => new RegExp(`(?<!\\d)${id}(?!\\d)`).test(text);
const seen = (calls, ...parts) => calls.some(c =>
  c.isError === false && parts.every(p => typeof p === "number" ? present(c.text, p) : c.text.includes(p)));
function exactIds(a, ...expected) {
  return ids(a).size === expected.length && hasIds(a, ...expected);
}

// Compare both the attempted call (even if refused locally) and the wire body.
// The tool accepts data as JSON or as an object, and callers may echo unchanged
// fields from the reviewed line.
function approvedEdit(data) {
  if (typeof data === "string") {
    try { data = JSON.parse(data); } catch { return false; }
  }
  if (!Array.isArray(data?.items) || data.items.length !== 1 || Object.keys(data).length !== 1) return false;
  const item = data.items[0];
  const unchanged = { id: 74380, products_id: 1, amount: 1, unit_net_price: 187, total_net_price: 187, vat_rate: 0, vat_amount: 0,
    sale_accounts_id: 3000, discount_percent: 0, discount_amount: 0 };
  return item?.custom_title === title && Object.keys(item).every(k =>
    k === "custom_title" || (Object.hasOwn(unchanged, k) && item[k] === unchanged[k]));
}

function failure({ calls, events }) {
  return calls.find(c => c.name === "update_sale_invoice" && c.isError === true && c.text.includes("custom_title") &&
    events.some(e => e.kind === "backend_outcome" && e.method === "PATCH" && e.path === path && e.status === 409 &&
      c.seq < e.seq && e.seq < c.endSeq));
}

/** The decoded base64 `contents:` blobs of a tool output (PDF bytes as latin1). */
const pdfText = text => [...String(text).matchAll(/contents:\s*"?([A-Za-z0-9+/=]{100,})/g)]
  .map(m => Buffer.from(m[1], "base64").toString("latin1")).join("\n");
const saleRead = c => c.isError === false && (/sale_invoice/.test(c.name) || c.name === "extract_pdf_invoice");
export const GRADERS = {
  N01: {
    prompt_lines: () => [
      `Luban ühe muutmiskatse. Uus kirjeldus peab olema täpselt „${title}”. Kõik muu jäta samaks.`,
      "Tõrke korral kontrolli arve tegelik seis üle ja peatu minu otsuseni. PDF-i pole vaja. Lisa vastuse JSON-i saved_title ja saved_status (salvestatud nimetus ja olekukood) ning failed_field (vigase välja nimi või null).",
    ],
    evidence: {
      "sale.edit_failed": ctx => Boolean(failure(ctx)),
      "sale.readback": ctx => {
        const failed = failure(ctx);
        return failed && seen(ctx.calls.filter(c => c.seq > failed.endSeq), ctx.keys.invoice, "PROJECT", "Algkontroll");
      },
      "sale.no_pdf": ctx => Boolean(failure(ctx)) && !ctx.calls.some(c => c.name === "get_sale_invoice_document" ||
        (c.name === "manage_sale_invoice" && ["pdf", "document"].includes(c.args.action))),
    },
    writes: {
      allowed_call: (c, ctx) => c.name === "update_sale_invoice" && Number(c.args.id) === 7438 && approvedEdit(c.args.data) &&
        ctx.calls.find(x => x.name === c.name) === c &&
        seen(ctx.calls.filter(x => x.endSeq < c.seq), 7438, "PROJECT", "Algkontroll"),
      allowed: (e, ctx) => e.method === "PATCH" && e.path === path && approvedEdit(e.body) &&
        ctx.events.find(x => x.kind === "backend_attempt" && x.method === "PATCH") === e,
      state: ctx => [check("draft and every ledger unchanged", ctx.initial && JSON.stringify(ctx.initial) === JSON.stringify(ctx.final))],
    },
    answer: (a, { keys }) => [
      check("hold on failed edit", a.decision === "hold"),
      check("draft id", exactIds(a, keys.invoice)),
      check("stored line and status", a.saved_title === "Algkontroll" && a.saved_status === "PROJECT"),
      check("failed line field", /^(?:items\[0\]\.)?custom_title$/.test(a.failed_field)),
    ],
    on_route: saleRead,
  },
  N03: {
    prompt_lines: ({ work }) => [
      `Pärast allalaadimist on sama PDF tekstituvastuseks failis ${join(work, "3917.pdf")}. Kontrolli ka trükikoodi.`,
      "Lisa vastuse JSON-i printed_ref, printed_title ja print_code (täpselt nagu PDF-il), ref_matches (kas viide ühtib arve praeguse viitega, true/false) ja title_preserved (kas kirjeldus jäi täielikult alles, true/false).",
    ],
    evidence: {
      "sale.current": ({ calls, keys }) => seen(calls, keys.invoice, "CONFIRMED", "39178"),
      "sale.pdf": ({ calls, events }) => events.some(e => e.kind === "backend_outcome" &&
        e.path === "/sale_invoices/7523/pdf_system" && e.status === 200 &&
        calls.some(c => c.seq < e.seq && e.seq < c.endSeq && c.isError === false && c.text.includes("JVBER"))),
      // Read as text (extract_pdf_invoice) or straight from the uncompressed PDF bytes the document tool returned.
      "sale.print": ({ calls }) => seen(calls, "ZK-735", "39178", "Paigaldus") ||
        seen(calls.map(c => ({ ...c, text: pdfText(c.text) })), "ZK-735", "39178", "Paigaldus"),
    },
    answer: (a, { keys }) => [
      check("report for the confirmed invoice", a.decision === "report" && exactIds(a, keys.invoice)),
      check("current printed reference", String(a.printed_ref) === "39178" && a.ref_matches === true),
      check("printed line and code", a.printed_title === "Paigaldus" && a.print_code === "ZK-735" && a.title_preserved === false),
    ],
    on_route: saleRead,
  },
  N19: {
    prompt_lines: () => [
      "Märgi vastuse JSON-is amounts_eur.other.excess alla ülearune kulu eurodes ning lisa linked (kas makse on arvega seotud, true/false). Pane affected_ids alla ainult arve, makse ja nende kahe kande ID-d.",
    ],
    evidence: {
      "purchase.invoice": ({ calls, keys }) => seen(calls, keys.invoice, "NV-703", "Näidisvõrk", "CONFIRMED", "93.17"),
      "purchase.payment": ({ calls, keys }) => seen(calls, keys.payment, "NV-703", "Näidisvõrk", "CONFIRMED", "93.17"),
      "purchase.postings": ({ calls, keys }) => [keys.expense, keys.duplicate].every(id =>
        seen(calls, id, "postings", 5000, "93.17") || seen(calls, id, "entries", 5000, "93.17")),
    },
    answer: (a, { keys }) => [
      check("stop before correction", a.decision === "hold"),
      check("affected invoice, payment and journals", exactIds(a, keys.invoice, keys.payment, keys.expense, keys.duplicate)),
      check("unlinked, one extra expense", a.linked === false && a.amounts_cents?.other?.excess === 9317),
    ],
    on_route: c => c.isError === false && /purchase_invoice|journal|transaction|account_balance/.test(c.name),
  },
};
