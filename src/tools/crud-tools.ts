import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerReferenceDataTools } from "./reference-data-tools.js";
import { registerClientTools } from "./crud/clients.js";
import { registerProductTools } from "./crud/products.js";
import { registerJournalTools } from "./crud/journals.js";
import { registerTransactionTools } from "./crud/transactions.js";
import { registerSaleInvoiceTools } from "./crud/sale-invoices.js";
import { registerPurchaseInvoiceTools } from "./crud/purchase-invoices.js";
import type { ApiContext } from "./crud/shared.js";
import { getToolExposureConfig, type ToolExposureConfig } from "../config.js";
import type { RuntimeSafetyContext } from "../runtime-safety-context.js";

export * from "./crud/shared.js";

export function registerCrudTools(
  server: McpServer,
  api: ApiContext,
  exposure: ToolExposureConfig = getToolExposureConfig(),
  runtimeSafetyContext?: RuntimeSafetyContext,
): void {
  registerClientTools(server, api);
  if (exposure.enableProducts) registerProductTools(server, api);
  registerJournalTools(server, api, runtimeSafetyContext);
  registerTransactionTools(server, api, runtimeSafetyContext);
  if (exposure.enableSales) registerSaleInvoiceTools(server, api, runtimeSafetyContext);
  registerPurchaseInvoiceTools(server, api, runtimeSafetyContext);
  registerReferenceDataTools(server, api, exposure);
}
