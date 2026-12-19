import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { buildCase, CASE_IDS, ledgerState } from "../../scripts/gear-pilot/fixtures.js";
import type { ReconInterAccountPayload } from "../banking/reconciliation/presenter.js";
import { registerBankReconciliationTools } from "../tools/bank-reconciliation.js";
import { createMockToolServer, getRegisteredToolHandler } from "./accounting-workflow.js";
import { parseToolPayload } from "./mcp-response.js";
import { createTestRuntimeSafetyContext } from "./runtime-safety.js";

it("GEAR P01–P12 setup with reference_register_no_docnumber readback and OpenAPI Transactions", async () => {
  for (const id of CASE_IDS) {
    const { companies, keys } = await buildCase(id, join(tmpdir(), id, "work"), join(tmpdir(), id, "setup"));
    const ledger = companies[0]!.ledger;
    const before = JSON.stringify(ledgerState(ledger));
    expect(companies.length, id).toBe(id === "P11" || id === "P12" ? 2 : 1);
    for (const key of Object.values(keys)) expect(ledger.journals.has(key) || ledger.transactions.has(key), id).toBe(true);
    if (id === "P09" || id === "P10") {
      const server = createMockToolServer();
      registerBankReconciliationTools(server, ledger.api, createTestRuntimeSafetyContext());
      const reconcile = getRegisteredToolHandler(server, "reconcile_inter_account_transfers");
      const result = await reconcile({});
      expect(result.isError).toBeFalsy();
      const payload = parseToolPayload<ReconInterAccountPayload>(result.content[0]!.text);
      expect(payload.matched_pairs, id).toBe(id === "P09" ? 1 : 0);
      expect(JSON.stringify(ledgerState(ledger))).toBe(before);
      if (id === "P10") {
        const path = "/transactions/" + keys.incoming;
        const row = await ledger.client.get<{ bank_account_no: string }>(path);
        expect(row.bank_account_no).toBeTruthy();
        await ledger.client.patch(path, { description: "Edit", bank_account_no: "ignored" });
        expect(await ledger.client.get(path)).toMatchObject({ bank_account_no: row.bank_account_no, base_amount: 210 });
      }
    }
  }
});
