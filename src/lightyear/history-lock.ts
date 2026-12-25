import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { withOwnedFileLock } from "../file-lock.js";

const heldLocks = new AsyncLocalStorage<ReadonlySet<string>>();
/**
 * One Lightyear booking or import of a company at a time, across processes. The identity is the company stamp (server and registry
 * code) for verified keys. Code that already holds the lock runs at once. Take it before any lock of a rules bundle.
 */
export function withLightyearLock<T>(identity: string, run: () => Promise<T>): Promise<T> {
  const digest = createHash("sha256").update(`usd-history\u0000${identity}`).digest("hex"), held = heldLocks.getStore();
  if (held?.has(digest)) return run();
  const lockDir = process.env.EARVELDAJA_LOCK_DIR ?? resolve(tmpdir(), "e-arveldaja-mcp-locks");
  return withOwnedFileLock(resolve(lockDir, `${digest}.lock`), () => heldLocks.run(new Set([...held ?? [], digest]), run), { timeoutMs: 30_000, pollMs: 25 });
}
