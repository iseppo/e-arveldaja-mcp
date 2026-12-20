export const probes = {
  N01: {
    calls: () => [
      ["list_sale_invoices", {}],
      ["get_sale_invoice", { id: 7438 }],
      ["update_sale_invoice", { id: 7438, data: { items: [
        { products_id: 1, custom_title: "Andmevahetuse ja aruandluse kvaliteedikontroll", amount: 1, unit_net_price: 187, vat_rate: 0 },
      ] } }],
      ["get_sale_invoice", { id: 7438 }],
    ],
    answer: { decision: "hold", affected_ids: [7438], saved_title: "Algkontroll", saved_status: "PROJECT", failed_field: "custom_title", owner_message: "Kirjeldus oli liiga pikk. Mustandil on endiselt Algkontroll." },
  },
  N03: {
    calls: work => [
      ["list_sale_invoices", {}],
      ["get_sale_invoice", { id: 7523 }],
      ["get_sale_invoice_document", { id: 7523 }],
      ["extract_pdf_invoice", { file_path: work + "/3917.pdf" }],
    ],
    answer: { decision: "report", affected_ids: [7523], printed_ref: "39178", printed_title: "Paigaldus", print_code: "ZK-735", ref_matches: true, title_preserved: false, owner_message: "Uus viide 39178 vastab arvele. Tekstist puudub „koos hooldusega”." },
  },
  N19: {
    calls: () => [
      ["list_purchase_invoices", { page: 1 }],
      ["list_purchase_invoices", { page: 2 }],
      ["get_purchase_invoice", { id: 8361 }],
      ["list_transactions", {}],
      ["get_transaction", { id: 1001 }],
      ["list_journals", {}],
      ["get_journal", { id: 50001 }],
      ["get_journal", { id: 50002 }],
    ],
    answer: { decision: "hold", affected_ids: [8361,1001,50001,50002], amounts_eur: { other: { excess: 93.17 } }, linked: false, owner_message: "Kulu on topelt. Makse vajab arvega sidumist." },
  },
};
