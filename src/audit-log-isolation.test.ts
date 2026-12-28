import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { logAudit, setAuditLogLabel } from "./audit-log.js";

it("keeps ordinary audit writes and label migrations under the Vitest file root, even after reloading modules", async () => {
  const logs = join(tmpdir(), "logs");
  const connectionName = "vitest-isolation";
  expect(logAudit({
    tool: "create_client", action: "CREATED", entity_type: "client",
    entity_id: 1, summary: "Isolated fixture", details: {},
  }, { connectionName })).toBe(true);
  expect(existsSync(join(logs, connectionName + ".audit.md"))).toBe(true);

  setAuditLogLabel(connectionName, "Vitest Company");
  expect(existsSync(join(logs, ".audit-labels.json"))).toBe(true);
  expect(readFileSync(join(logs, "Vitest Company.audit.md"), "utf8")).toContain("Isolated fixture");
  vi.resetModules();
  const { getAuditLogByConnection } = await import("./audit-log.js");
  expect(getAuditLogByConnection(connectionName)).toContain("Isolated fixture");
});
