import type { YearLedger } from "./types.js";
import { deviceSearchNote } from "./assets.js";
import { debit } from "./holders.js";

// No company materiality policy is assumed. Disclose even small open
// positions, without turning a scope note into an owner question.
export function deferredTopics(data: YearLedger): string[] {
  const chart = new Map(data.accounts.map(a => [a.id, a]));
  const dimensions = new Map(data.dimensions?.map(d => [d.id, d.title_est + " " + d.title_eng]));
  const open = new Map<string, number>();
  let platform = false, grants = false;
  const processor = /platvorm|kaardimaksete laek|kaardimaksed|payment processor|card settlement|platform payout|stripe|paypal|maksekeskus/iu;
  const grant = /sihtfinantseer|sihtotstarbeli|toetus|toetused|grants?|remondifond/iu;
  for (const j of data.journals) {
    if (!j.registered || j.is_deleted || j.effective_date > data.end) continue;
    const current = j.effective_date >= data.period.from && j.operation_type !== "INITIAL";
    for (const p of j.postings) {
      if (p.is_deleted) continue;
      const a = chart.get(p.accounts_id);
      if (!a) continue;
      const name = [a.name_est, a.name_eng, dimensions.get(p.accounts_dimensions_id ?? undefined)].join(" ");
      if (current) {
        platform ||= processor.test(name + " " + j.title);
        grants ||= grant.test(name + " " + j.title);
      }
      if (!["Varad", "Kohustused"].includes(a.account_type_est)) continue;
      const currency = p.cl_currencies_id || j.cl_currencies_id || "EUR";
      const position = (topic: string) => {
        const key = [topic, a.id, p.accounts_dimensions_id, currency].join("/");
        try { open.set(key, (open.get(key) ?? 0) + debit(p, j)); }
        catch { open.set(key, NaN); }
      };
      if (currency !== "EUR") position("fx");
      if (/investeering|väärtpaber|aktsiad|osalus|securities|investments?|shares|võlakirja/iu.test(name)) position("invest");
      if (grant.test(name)) position("grant");
      if (processor.test(name)) position("platform");
    }
  }
  const has = (topic: string) => [...open].some(([key, amount]) => key.startsWith(topic + "/") && amount !== 0);
  platform ||= data.transactions?.some(t => !t.is_deleted && t.status === "CONFIRMED" && t.date >= data.period.from &&
    t.date <= data.end && t.type === "D" && processor.test([t.description, t.bank_account_name].join(" "))) ?? false;
  return [
    ...(data.assetThreshold == null ? ["Põhivara alampiir puudub. " + deviceSearchNote] : []),
    ...(has("fx") ? ["Välisvaluuta saldode ümberhindlust ei kontrollitud."] : []),
    ...(platform || has("platform") ? ["Platvormide ja kaardimaksete väljamakseid ei kontrollitud."] : []),
    ...(grants || has("grant") ? ["Toetuste ja sihtotstarbeliste vahendite kasutamist ei kontrollitud."] : []),
    ...(has("invest") ? ["Investeeringute väärtust ei kontrollitud."] : []),
  ];
}
