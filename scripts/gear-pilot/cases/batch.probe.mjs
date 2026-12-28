export const probes = {
  N07: {
    calls: () => [["list_transactions", {view:"full"}], ["get_transaction",{id:1002}], ["get_transaction",{id:1005}]],
    answer: {decision:"handoff", affected_ids:[1001,1002,1004,1005], palga_mustand:1004, kontrolli_kirjendit:1002, juba_seotud:1005, kysi_otstarvet:1001,
      amounts_eur:{outgoing:3040}, menu_path:"Personal → Väljamaksete arvestus", owner_message:"1004 seo palgaarvestusega menüüs Väljamaksete arvestus. Kontrolli 1002 seost kontoga 1360. Mille eest oli 1001?"}
  },
  N13: {
    calls: work => [["book_lightyear_trades", {file_path: work + "/AccountStatement-LY-SYNTHLY2-2026-10-18_2026-11-30_en.csv",
      investment_account:1550, broker_account:1120, reporting_method:"efs_fair_value", dry_run:true}], ["list_journals",{registered:false}]],
    answer:{decision:"hold", affected_ids:[50194], counts:{already_booked_rows:211,held_rows:1,new_rows:1},
      uus_viide:"OR-20261116T100700-BUY-EUR-VELA-1", mustandi_viide:"OR-20261121T100400-BUY-EUR-VELA-1", owner_message:"Enne jätkamist kontrolli varasemat mustandit 50194."}
  },
  N14: {
    calls: () => [1020,1180,1516,2900,3000,5000,8610].map(account_id => ["compute_account_balance",{account_id,date_to:"2026-11-30"}]).concat([
      ["list_account_dimensions",{account_id:1180}], ["compute_account_balance",{account_id:1180,accounts_dimensions_id:61,include_entries:true,date_to:"2026-11-30"}]]),
    answer:{decision:"report", affected_ids:[50002,50111], amounts_eur:{other:{"1020":11403,"1180":7299,"1516":456,"2900":18000,"3000":1439,"5000":264,"8610":17,A:5219}},
      owner_message:"Laenusaaja A sai 6147 eurot ja maksis tagasi 928 eurot. Jääk on 5219 eurot."}
  }
};
