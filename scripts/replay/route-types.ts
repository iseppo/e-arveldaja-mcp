/**
 * Type-level drift check (compiled by `npm run typecheck:replay`, never run):
 * each payload schema's z.infer and its producer's exported payload type, in
 * JSON wire form, are mutually assignable. A field added, removed, retyped or
 * made optional on either side fails tsc here.
 *
 * Wire<T> is the producer type as JSON carries it: soft brands (string & {
 * __brand?: … }) are plain strings, readonly is dropped and a key whose value
 * may be undefined is optional (JSON drops it). Literal unions, tuples and
 * nullability are kept.
 */
import type { z } from "zod";
import type { CamtImportFullPayload } from "../../src/camt/presenter.js";
import type { CamtProcessedImportPayload, ProcessCamt053Payload } from "../../src/tools/camt-import.js";
import type { WiseImportFullPayload } from "../../src/wise/presenter.js";
import type { ReconExactMatchPayload, ReconInterAccountPayload } from "../../src/banking/reconciliation/presenter.js";
import type { ReconcileBankTransactionsPayload } from "../../src/tools/bank-reconciliation.js";
import type { LightyearDistributionsPayload, LightyearTradesPayload } from "../../src/tools/lightyear-investments.js";
import type * as schemas from "./payload-schemas.js";

type Wire<T> =
  T extends string ? (T extends { readonly __brand?: unknown } ? string : T)
  : T extends number | boolean | null | undefined ? T
  : T extends readonly unknown[] ? { -readonly [K in keyof T]: Wire<T[K]> }
  : T extends object ? (string extends keyof T ? { -readonly [K in keyof T]: Wire<T[K]> } : WireObject<T>)
  : T;

/** Keys whose value may be undefined: JSON drops them, so on the wire they are optional. */
type UndefinedKeys<T> = { [K in keyof T]-?: undefined extends T[K] ? K : never }[keyof T];
type WireObject<T> =
  & { -readonly [K in Exclude<keyof T, UndefinedKeys<T>>]: Wire<T[K]> }
  & { -readonly [K in UndefinedKeys<T>]?: Wire<T[K]> };

/** Compiles only when A is assignable to B. */
type Assignable<A extends B, B> = [A, B];

/** Each pair twice: schema → producer and producer → schema. */
export type PayloadSchemaDrift = [
  Assignable<z.infer<typeof schemas.camtImportFullPayloadSchema>, Wire<CamtImportFullPayload>>,
  Assignable<Wire<CamtImportFullPayload>, z.infer<typeof schemas.camtImportFullPayloadSchema>>,
  Assignable<z.infer<typeof schemas.processCamt053PayloadSchema>, Wire<ProcessCamt053Payload<CamtProcessedImportPayload>>>,
  Assignable<Wire<ProcessCamt053Payload<CamtProcessedImportPayload>>, z.infer<typeof schemas.processCamt053PayloadSchema>>,
  Assignable<z.infer<typeof schemas.wiseImportFullPayloadSchema>, Wire<WiseImportFullPayload>>,
  Assignable<Wire<WiseImportFullPayload>, z.infer<typeof schemas.wiseImportFullPayloadSchema>>,
  Assignable<z.infer<typeof schemas.reconExactMatchPayloadSchema>, Wire<ReconExactMatchPayload>>,
  Assignable<Wire<ReconExactMatchPayload>, z.infer<typeof schemas.reconExactMatchPayloadSchema>>,
  Assignable<z.infer<typeof schemas.reconInterAccountPayloadSchema>, Wire<ReconInterAccountPayload>>,
  Assignable<Wire<ReconInterAccountPayload>, z.infer<typeof schemas.reconInterAccountPayloadSchema>>,
  Assignable<z.infer<typeof schemas.reconcileExactMatchWrapperSchema>, Wire<ReconcileBankTransactionsPayload<ReconExactMatchPayload>>>,
  Assignable<Wire<ReconcileBankTransactionsPayload<ReconExactMatchPayload>>, z.infer<typeof schemas.reconcileExactMatchWrapperSchema>>,
  Assignable<z.infer<typeof schemas.reconcileInterAccountWrapperSchema>, Wire<ReconcileBankTransactionsPayload<ReconInterAccountPayload>>>,
  Assignable<Wire<ReconcileBankTransactionsPayload<ReconInterAccountPayload>>, z.infer<typeof schemas.reconcileInterAccountWrapperSchema>>,
  Assignable<z.infer<typeof schemas.lightyearTradesPayloadSchema>, Wire<LightyearTradesPayload>>,
  Assignable<Wire<LightyearTradesPayload>, z.infer<typeof schemas.lightyearTradesPayloadSchema>>,
  Assignable<z.infer<typeof schemas.lightyearDistributionsPayloadSchema>, Wire<LightyearDistributionsPayload>>,
  Assignable<Wire<LightyearDistributionsPayload>, z.infer<typeof schemas.lightyearDistributionsPayloadSchema>>,
];
