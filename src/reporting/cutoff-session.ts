import { createHash, randomUUID } from "node:crypto";
import { getBundleRecordIdentity } from "../accounting-rules.js";
import { canonicalPlanJson } from "../plan-canonicalization.js";
import type { ApiContext } from "../tools/crud/shared.js";
import type { Transaction } from "../types/api.js";

export interface BalanceRead {
  scope: string;
  handle?: string;
  progress?: BalanceProgress;
  documentSource?: string;
  /** The lists may come from the cache, so this call must not finish the check. */
  interim?: boolean;
  retainForDocuments?: (source: string) => void;
}
export interface BalanceProgress {
  status: "pending" | "restart_required" | "incomplete";
  balance_handle?: string;
  total: number;
  verified: number;
  remaining: number;
  unverified?: number;
}

// Only retain verified allocations, settlement IDs and failure codes. Their indexes are
// meaningful only against exactly the same ordered lists on every call.
interface Session {
  previous?: string;
  retry: Map<number, string>;
  api: ApiContext;
  connection: ApiContext["transactions"];
  identity: string;
  scope: string;
  total: number;
  digest: string;
  expires: number;
  bytes: number;
  items: Map<number, NonNullable<Transaction["items"]>>;
  offsets: Map<number, number[]>;
  failures: Map<number, string>;
}
const sessions = new Map<string, Session>();
const maxBytes = 8 * 1024 * 1024;
const lifetime = 30 * 60_000;

// A response can be lost after the page is read. Accept the immediately
// preceding token for the same in-progress read, never a completed session.
function currentKey(handle: string) {
  for (const [key, session] of sessions) if (session.previous === handle) return key;
  return handle;
}

/** Detail reads per call. */
export const balanceBatch = 100;

/** True when this continuation has more to read than one call may. Its lists
 * may then come from the cache. Decide this once per call and pass it on as
 * `BalanceRead.interim`: details remembered from another report can fill in the
 * rest, and only a call that refreshed the lists may finish the check. */
export function isInterimBalanceRead(handle: string | undefined): boolean {
  const session = handle === undefined ? undefined : sessions.get(currentKey(handle));
  return session !== undefined && session.expires > performance.now() && counts(session).remaining > balanceBatch;
}

function counts(session: Session) {
  const verified = session.items.size + session.offsets.size;
  const unverified = session.failures.size;
  return { total: session.total, verified, remaining: session.total - verified - unverified, ...(unverified && { unverified }) };
}

// No fresh headers yet: expose only the last progress for the same owner.
// The handle is neither claimed nor extended until the full digest is checked.
export function waitForBalance(api: ApiContext, read: BalanceRead, warnings: string[]) {
  const session = read.handle && sessions.get(currentKey(read.handle));
  if (!session || session.expires <= performance.now() || session.api !== api ||
    session.connection !== api.transactions || session.scope !== read.scope ||
    session.identity !== getBundleRecordIdentity().stableIdentity) {
    read.progress = { status: "restart_required", total: 0, verified: 0, remaining: 0 };
    warnings.push("Rate limited. Wait for the cooldown and restart without the expired or unavailable balance_handle.");
    return;
  }
  read.progress = { status: "pending", balance_handle: read.handle, ...counts(session) };
  warnings.push("Rate limited while refreshing the ledger. Wait for the cooldown and repeat run_accounting_report with the same balance_handle. Counts reflect the last page only.");
}

export function balanceSession(api: ApiContext, read: BalanceRead, total: number,
  lists: (readonly unknown[] | null)[], warnings: string[]): Session | undefined {
  const now = performance.now();
  for (const [key, session] of sessions) if (session.expires <= now) sessions.delete(key);
  const hash = createHash("sha256");
  const identity = getBundleRecordIdentity().stableIdentity;
  hash.update(canonicalPlanJson([identity, read.scope, total]));
  for (const list of lists) {
    hash.update("\nlist:" + (list?.length ?? "absent"));
    for (const row of list ?? []) hash.update("\n" + canonicalPlanJson(row));
  }
  const digest = hash.digest("hex");
  if (read.handle === undefined) {
    // A later document page can reuse the finished read only against the
    // same ordered ledger. The original balance handles remain consumed.
    const saved = read.documentSource && sessions.get("documents:" + read.documentSource);
    if (saved && saved.api === api && saved.connection === api.transactions && saved.digest === digest) {
      warnings.push("Document continuation uses the verified payment details of the first page. Start again from page one after any edits.");
      return saved;
    }
    return { api, connection: api.transactions, identity, scope: read.scope, total, digest, expires: now + lifetime, bytes: 0,
      items: new Map(), offsets: new Map(), failures: new Map(), retry: new Map() };
  }
  const key = currentKey(read.handle);
  const session = sessions.get(key);
  if (!session || session.api !== api || session.connection !== api.transactions || session.digest !== digest) {
    read.progress = { status: "restart_required", total, verified: 0, remaining: total };
    warnings.push("Balance handle expired, unavailable or inconsistent with the current scope or ledger. Restart the report without balance_handle. Historical balances remain unverified.");
    return;
  }
  // Claim synchronously before fetching details. Parallel continuations
  // cannot share mutable state, and a completed handle cannot be reused.
  sessions.delete(key);
  session.previous = key;
  return session;
}

// Keep completed allocations within the same four-slot budget. Do not
// displace a pending balance check or renew the lifetime on page access.
export function offerDocumentSnapshot(session: Session, read: BalanceRead) {
  if (read.documentSource || session.failures.size || counts(session).remaining) return;
  read.retainForDocuments = source => {
    if (sessions.size >= 4) return;
    sessions.set("documents:" + source, { ...session, previous: undefined, expires: performance.now() + lifetime });
  };
}

export function storeDetail<T extends unknown[] | string>(session: Session, target: Map<number, T>, index: number, value: T): boolean {
  const json = JSON.stringify(value);
  const bytes = Buffer.byteLength(json) + 64;
  if (session.bytes + bytes > maxBytes) return false;
  session.bytes += bytes;
  target.set(index, JSON.parse(json) as T);
  return true;
}

export function pauseBalance(session: Session, read: BalanceRead, priorVerified: number, warnings: string[],
  limited: boolean, sizeLimit: boolean) {
  const progress = counts(session);
  const now = performance.now();
  if (priorVerified < progress.verified) session.expires = now + lifetime;
  if (sizeLimit || session.expires <= now) {
    read.progress = { status: "incomplete", ...progress };
    warnings.push("Balance details could not be verified or the session limit was reached. Historical balances and advances remain unverified. Review the source before restarting without balance_handle.");
    return;
  }
  while (sessions.size >= 4) sessions.delete(sessions.keys().next().value!);
  const handle = randomUUID();
  sessions.set(handle, session);
  read.progress = { status: "pending", balance_handle: handle, ...progress };
  warnings.push((limited ? "Rate limited. Wait for the cooldown before continuing. " : "") +
    "Historical balances and advances are not verified yet. Repeat run_accounting_report with the same arguments and the latest balance_progress.balance_handle as balance_handle. The session expires after 30 minutes without verified progress.");
}
