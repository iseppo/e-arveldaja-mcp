import { getBundleRecordIdentity } from "../accounting-rules.js";

/** Verified company stamps bind both the server and registry code. A
 * fingerprint outside this identity stays isolated, even on a shared host. */
export function poolConnectionIdentity(fingerprint: string): string {
  const identity = getBundleRecordIdentity();
  return identity.acceptedIdentities.includes(fingerprint) ? identity.stableIdentity : fingerprint;
}
