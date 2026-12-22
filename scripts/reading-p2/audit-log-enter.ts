// First of three imports (see batch-replay.ts): src/audit-log.ts fixes its folder to the working directory when it
// loads, so it is loaded from an empty temp folder and the mock bookings never reach the checkout's own log.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const originalCwd = process.cwd();
const folder = mkdtempSync(join(tmpdir(), "p2-audit-"));
process.on("exit", () => rmSync(folder, { recursive: true, force: true }));
process.chdir(folder);
