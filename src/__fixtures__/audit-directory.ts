import { join } from "node:path";
import { vi } from "vitest";

/** Call before importing audit-log, including after a test resets its modules. */
export function useAuditDirectory(cwd: string): void {
  vi.doMock("../audit-log-directory.js", () => ({ LOGS_DIR: join(cwd, "logs") }));
}
