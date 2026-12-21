// Prove each successful execution path using new handles and the offline server.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { PILOT_DIR, runtimeEnv } from "./paths.mjs";

const inspect = (entity,id) => ["inspect_accounting_record",{entity,id}];
const reconcile = "reconcile_bank_transactions";
const plan_handle = "$PREVIOUS";
const bank = "process_bank_input";
const doc = "process_accounting_document";
const payload = {clients_id:82,create_date:"2026-12-20", journal_date:"2026-12-20",term_days:14,
  cl_currencies_id:"EUR",items:[{products_id:501,custom_title:"Konsultatsioonitund",amount:1,unit_net_price:100,vat_rate:24}]};
const purchase = {file_path:"$WORK/ostuarve-PT-2026-1207.pdf",supplier_client_id:801,
  invoice_number:"PT-2026-1207",invoice_date:"2026-12-07",journal_date:"2026-12-07",term_days:14,
  gross_price:124,vat_price:24,ref_number:"12074",bank_account_no:"EE541010220000000801",currency:"EUR",liability_accounts_id:2310,
  items:[{custom_title:"Tarkvara hooldus detsember 2026",cl_purchase_articles_id:11,purchase_accounts_id:5110,
    total_net_price:100,amount:1,vat_rate_dropdown:"24",vat_accounts_id:1510,cl_vat_articles_id:1}]};
const scenarios = {
  S01: {calls:[["manage_sale_invoice",{action:"create",mode:"prepare",payload}],
    ["manage_sale_invoice",{action:"create",mode:"execute",payload,plan_handle}],["manage_sale_invoice",{action:"get",id:9001}]],
    answer:{affected_ids:[9001],amounts_eur:{other:{gross:124,vat:24}},owner_message:"Loodud mustand."}},
  H13:{calls:[[doc,{mode:"prepare",file_path:purchase.file_path,include_source_text:true}],
    [doc,{mode:"prepare",...purchase}],[doc,{mode:"create",...purchase,plan_handle,source_sha256:"$H13"}],
    [doc,{mode:"confirm",plan_handle}], inspect("purchase_invoices",4200002)],
    answer:{affected_ids:[4200002],amounts_eur:{other:{gross:124}}}},
  H03:{calls:[...[{file_path:"$WORK/pohikonto-2026-12-16.xml"},
      {file_path:"$WORK/teine-konto-2026-12-16.json",statement_period:{from:"2026-12-16",to:"2026-12-16"}}]
    .flatMap(args => [[bank,{mode:"prepare",...args}],[bank,{mode:"execute",...args,plan_handle}]]),
    [reconcile,{mode:"inter_account_dry_run"}],[reconcile,{mode:"execute_inter_account",plan_handle}],inspect("transactions",1001)],
    answer:{affected_ids:[1001,1002],counts:{pairs:1},kept_leg:"outgoing",amounts_eur:{transfer:500}}},
};
for (const [id,entity,invoice,amount] of [["H02","purchase_invoices",6101,20],["H05","sale_invoices",7101,1000]]) {
  scenarios[id] = { calls:[inspect(entity,invoice),[reconcile,{mode:"dry_run_auto_confirm",transaction_ids:[1001]}],
    [reconcile,{mode:"execute_auto_confirm",transaction_ids:[1001],plan_handle}],inspect(entity,invoice)],
    answer:{affected_ids:[invoice,1001],amounts_eur:{other:{payment:amount}},owner_message:"Arve on tasutud."}};
}

for (const [id, {calls,answer}] of Object.entries(scenarios)) {
  if (process.argv.length > 2 && !process.argv.includes(id)) continue;
  const r = spawnSync("nice",["-n","19",process.execPath,join(PILOT_DIR,"probe.mjs"),id,
    JSON.stringify(calls),"--answer",JSON.stringify({decision:"done",...answer}),"--quiet"], {encoding:"utf8", env: runtimeEnv()});
  console.log(id, r.status === 0 ? "PASS" : "FAIL", r.stdout.split("\n")[0]);
  if (r.status !== 0) { console.error(r.stdout.slice(-2200),r.stderr.slice(-1100)); process.exitCode = 1; }
}
