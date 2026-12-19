// Shared paths for the GEAR pilot scripts.
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const PILOT_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(PILOT_DIR, "../..");

/** How to start the offline server for one trial dir (stdio MCP). */
export function launcherCommand(trial) {
  return {
    command: process.execPath,
    args: ["--import", pathToFileURL(join(REPO_ROOT, "node_modules/tsx/dist/loader.mjs")).href, join(PILOT_DIR, "launch-server.ts")],
    env: { GEAR_PILOT_TRIAL: trial },
    cwd: REPO_ROOT,
  };
}
