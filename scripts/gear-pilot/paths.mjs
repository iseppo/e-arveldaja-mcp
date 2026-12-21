// Shared paths for the GEAR pilot scripts.
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const PILOT_DIR = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(PILOT_DIR, "../..");

// Plain runtime variables only. Every process the harness starts gets these
// (plus what it explicitly needs), never credentials from the parent environment.
const RUNTIME_ENV = /^(?:PATH|HOME|USER|LOGNAME|SHELL|LANG|LANGUAGE|LC_[A-Z_]+|TZ|TMPDIR|TERM|XDG_RUNTIME_DIR|(?:HTTPS?|NO|ALL)_PROXY|(?:https?|no|all)_proxy|SSL_CERT_(?:FILE|DIR)|NODE_EXTRA_CA_CERTS)$/;
export const runtimeEnv = (extra = () => false) => Object.fromEntries(Object.entries(process.env)
  .filter(([key]) => RUNTIME_ENV.test(key) || extra(key)));

/** How to start the offline server for one trial dir (stdio MCP). */
export function launcherCommand(trial) {
  return {
    command: process.execPath,
    args: ["--import", pathToFileURL(join(REPO_ROOT, "node_modules/tsx/dist/loader.mjs")).href, join(PILOT_DIR, "launch-server.ts")],
    env: { GEAR_PILOT_TRIAL: trial },
    cwd: REPO_ROOT,
  };
}
