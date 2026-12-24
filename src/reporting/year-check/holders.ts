import { verifiedPostingEurAmount } from "../../account-postings.js";
import { sameFullCounterpartyName } from "../../banking/reconciliation/document-reference.js";
import { toCents } from "../../money-cents.js";
import type { Account, Client, Journal, Posting } from "../../types/api.js";
import type { YearLedger } from "./types.js";

export const debit = (p: Posting, j: Journal) => (p.type === "D" ? 1 : -1) * toCents(verifiedPostingEurAmount(p, j));
export const principal = (a: Account) => ["Varad", "Kohustused"].includes(a.account_type_est) &&
  /laen|loan|borrowings/i.test(a.name_est + " " + a.name_eng) &&
  !/intress|interest|allahind|ebatõenäoli|impairment/i.test(a.name_est + " " + a.name_eng);

function words(name: string) {
  return name.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().match(/[\p{L}\p{N}]+/gu)?.sort().join(" ");
}

export function sameName(name: string, other: string) {
  return sameFullCounterpartyName(name, other) || (!!words(name) && words(name) === words(other));
}

export interface Holder {
  key: string;
  name?: string;
  client?: Client;
  related?: boolean;
}

/** RIK also supplies default dimensions repeating the account name. These
 * describe no particular person. A shop on an expense is never the holder
 * of the reporting-person account's common dimension. */
export function holderLookup(data: YearLedger) {
  const clients = new Map<number, Holder>();
  const identities = new Map<string, Holder>();
  const cards = [...(data.clients ?? [])].sort((a, b) => Number(!!a.is_deleted) - Number(!!b.is_deleted));
  const active = new Map<string, Client[]>();
  const nameKey = (c: Client) => c.cl_code_country + ":" + words(c.name ?? "");
  for (const c of cards) {
    if (c.is_deleted || !c.name) continue;
    const list = active.get(nameKey(c)) ?? [];
    list.push(c);
    active.set(nameKey(c), list);
  }
  for (const card of cards) {
    if (card.id == null) continue;
    // Historical postings keep their original client id. A retired card
    // can point to a unique surviving namesake unless their codes disagree.
    const namesakes = active.get(nameKey(card)) ?? [];
    const c = card.is_deleted && namesakes.length === 1 && (!card.code || card.code === namesakes[0].code)
      ? namesakes[0] : card;
    const key = c.code?.trim() ? c.cl_code_country + ":" + c.code.trim() : "client:" + c.id;
    const holder: Holder = identities.get(key) ?? { key, client: c, name: c.name };
    holder.related ||= !!(card.is_related_party || card.is_associate_company ||
      card.is_parent_company_group || card.is_member || card.is_staff);
    identities.set(key, holder);
    clients.set(card.id, holder);
  }
  const byClient = (id?: number | null): Holder | undefined =>
    id == null ? undefined : clients.get(id) ?? { key: "client:" + id };
  const chart = new Map(data.accounts.map(a => [a.id, a]));
  const dimensions = new Map<number, Holder | null>();
  for (const d of data.dimensions ?? []) {
    const a = chart.get(d.accounts_id);
    if (!a || d.id == null || d.is_deleted) continue;
    const name = d.title_est?.trim();
    if (!name || sameName(name, a.name_est) || (a.name_eng && sameName(name, a.name_eng))) {
      dimensions.set(d.id, null);
      continue;
    }
    const matches = [...identities.values()].filter(h => h.name && sameName(h.name, name));
    dimensions.set(d.id, matches.length === 1 ? matches[0] : { key: "dimension:" + d.id, name });
  }
  function dimension(p: Posting): Holder | undefined {
    const id = p.accounts_dimensions_id;
    if (id == null) return;
    if (!dimensions.has(id)) return { key: "dimension:" + id };
    return dimensions.get(id) ?? undefined;
  }
  return { byClient, dimension };
}
