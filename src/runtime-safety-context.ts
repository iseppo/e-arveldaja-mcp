import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { types as utilTypes } from "node:util";
import { getBaseUrlForServer, TOOL_EXPOSURE_KEYS, type NamedConfig, type ToolExposureConfig } from "./config.js";
import { buildConnectionFingerprint } from "./connection-fingerprint.js";
import { assertCallMayWriteAfterSwitch, type ConnectionSnapshot } from "./connection-safety.js";
import { ExecutionPlanStore, type ExecutionPlanStoreOptions } from "./plan-store.js";
import { FileReferenceStore, type FileReferenceStoreOptions } from "./file-reference-store.js";
import { OperationResultStore, type OperationResultStoreOptions } from "./operation-result-store.js";
import { WorkflowStateStore, type WorkflowStateStoreOptions } from "./workflow-state-store.js";
import type { ToolProfile } from "./tool-profile.js";
import { TOOL_CATALOG_FINGERPRINT } from "./tool-catalog.js";

export type RuntimeEnvironmentKind = "live" | "demo" | "setup";

export interface RuntimeSafetyScope {
  readonly serverInstanceId: string;
  readonly connectionIndex: number | null;
  readonly connectionGeneration: number;
  readonly connectionName: string;
  readonly connectionFingerprint: string;
  readonly environmentKind: RuntimeEnvironmentKind;
  readonly baseUrl: string | null;
  readonly verifiedCompanyIdentity: string | null;
  readonly profile: ToolProfile;
  readonly catalogFingerprint: string;
  readonly features: Readonly<ToolExposureConfig>;
}

export interface RuntimeSafetyContext {
  readonly serverInstanceId: string;
  readonly planStore: ExecutionPlanStore;
  readonly fileReferenceStore: FileReferenceStore;
  readonly operationResultStore: OperationResultStore;
  readonly workflowStateStore: WorkflowStateStore;
  // Single shared signer for operation-result-page cursors. Every entrypoint
  // that pages an operation result — the public get_operation_result_page tool
  // and each guided façade's mode='show_details' path — MUST sign with this one
  // secret, so a cursor issued via one entrypoint stays valid at the other
  // (P3 §14.4). Minting a fresh per-registration secret split the same operation
  // handle across incompatible cursor spaces.
  readonly operationResultPageCursorSecret: Uint8Array;
  getActiveScope(): RuntimeSafetyScope;
}

export interface CreateRuntimeSafetyContextOptions {
  readonly invocationStorage: AsyncLocalStorage<ConnectionSnapshot>;
  readonly configs: readonly NamedConfig[];
  readonly toolExposure: ToolExposureConfig;
  readonly toolProfile?: ToolProfile;
  readonly catalogFingerprint?: string;
  readonly serverInstanceId?: string;
  readonly planStore?: Omit<ExecutionPlanStoreOptions, "getActiveScope">;
  readonly fileReferenceStore?: Omit<FileReferenceStoreOptions, "getActiveScope">;
  readonly operationResultStore?: Omit<OperationResultStoreOptions, "getActiveScope" | "assertConsumedPlan" | "retainConsumedPlan">;
  readonly workflowStateStore?: Omit<WorkflowStateStoreOptions, "getActiveScope">;
  readonly getVerifiedCompanyIdentity?: (connectionIndex: number) => string | null;
}

export function assertRuntimeSafetyContext(value: unknown): asserts value is RuntimeSafetyContext {
  if (typeof value !== "object" || value === null || utilTypes.isProxy(value)) {
    throw new Error("A valid runtime safety context is required.");
  }
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const required = ["serverInstanceId", "planStore", "fileReferenceStore", "operationResultStore", "workflowStateStore", "operationResultPageCursorSecret", "getActiveScope"] as const;
  if (required.some(key => {
    const descriptor = descriptors[key];
    return !descriptor || !("value" in descriptor) || !descriptor.enumerable;
  })) {
    throw new Error("A valid runtime safety context is required.");
  }
  const cursorSecret = descriptors.operationResultPageCursorSecret!.value;
  if (typeof descriptors.serverInstanceId!.value !== "string" ||
    !(descriptors.planStore!.value instanceof ExecutionPlanStore) ||
    !(descriptors.fileReferenceStore!.value instanceof FileReferenceStore) ||
    !(descriptors.operationResultStore!.value instanceof OperationResultStore) ||
    !(descriptors.workflowStateStore!.value instanceof WorkflowStateStore) ||
    !(cursorSecret instanceof Uint8Array) || cursorSecret.byteLength !== 32 ||
    typeof descriptors.getActiveScope!.value !== "function") {
    throw new Error("A valid runtime safety context is required.");
  }
}

function freezeFeatures(features: ToolExposureConfig): Readonly<ToolExposureConfig> {
  const expectedKeys: ReadonlyArray<keyof ToolExposureConfig> = TOOL_EXPOSURE_KEYS;
  if (utilTypes.isProxy(features)) {
    throw new Error("Runtime safety context requires a complete tool exposure configuration.");
  }
  const actualKeys = Reflect.ownKeys(features);
  const descriptors = Object.getOwnPropertyDescriptors(features);
  if (actualKeys.length !== expectedKeys.length ||
    actualKeys.some(key => typeof key !== "string" || !expectedKeys.includes(key as keyof ToolExposureConfig)) ||
    expectedKeys.some(key => {
      const descriptor = descriptors[key];
      return !descriptor || !("value" in descriptor) || !descriptor.enumerable || typeof descriptor.value !== "boolean";
    })) {
    throw new Error("Runtime safety context requires a complete tool exposure configuration.");
  }
  return Object.freeze(Object.fromEntries(expectedKeys.map(key => [key, descriptors[key]!.value]))) as unknown as
    Readonly<ToolExposureConfig>;
}

function normalizeBaseUrl(baseUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error("Runtime safety context received an invalid connection URL.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Runtime safety context requires an HTTP(S) connection URL.");
  }
  parsed.hash = "";
  parsed.search = "";
  parsed.pathname = parsed.pathname.replace(/\/+$/, "") || "/";
  return parsed.href.replace(/\/$/, "");
}

function environmentKind(baseUrl: string): Exclude<RuntimeEnvironmentKind, "setup"> {
  if (baseUrl === normalizeBaseUrl(getBaseUrlForServer("demo"))) return "demo";
  if (baseUrl === normalizeBaseUrl(getBaseUrlForServer("live"))) return "live";
  throw new Error("Runtime safety context received an unknown live/demo connection URL.");
}

function createServerInstanceId(): string {
  return randomBytes(32).toString("base64url");
}

export function normalizeVerifiedCompanyIdentity(companyName: string | null | undefined): string | null {
  if (typeof companyName !== "string") return null;
  const normalized = companyName.normalize("NFKC").replace(/\s+/g, " ").trim().toLocaleLowerCase("et-EE");
  return normalized || null;
}

/**
 * Build the one server-owned safety context. Active scope is derived only from
 * the AsyncLocalStorage invocation snapshot and immutable startup config. It
 * intentionally has no mutable-active-connection fallback.
 */
export function createRuntimeSafetyContext(
  options: CreateRuntimeSafetyContextOptions,
): RuntimeSafetyContext {
  const serverInstanceId = options.serverInstanceId ?? createServerInstanceId();
  if (!/^[A-Za-z0-9_-]{16,256}$/.test(serverInstanceId)) {
    throw new Error("Runtime safety context received an invalid server instance identity.");
  }

  const features = freezeFeatures(options.toolExposure);
  const profile = options.toolProfile ?? "standard";
  const catalogFingerprint = options.catalogFingerprint ?? TOOL_CATALOG_FINGERPRINT;
  const connections = Object.freeze(options.configs.map((entry, index) => {
    const baseUrl = normalizeBaseUrl(entry.config.baseUrl);
    return Object.freeze({
      index,
      name: entry.name,
      fingerprint: buildConnectionFingerprint(entry.config),
      baseUrl,
      environmentKind: environmentKind(baseUrl),
      verifiedCompanyIdentity: normalizeVerifiedCompanyIdentity(entry.verifiedCompanyName),
    });
  }));

  const getActiveScope = (): RuntimeSafetyScope => {
    const snapshot = options.invocationStorage.getStore();
    if (!snapshot) {
      throw new Error("Runtime safety scope is unavailable outside an MCP invocation.");
    }
    const connection = connections[snapshot.index];
    if (!connection) {
      if (connections.length === 0 && snapshot.index === 0) {
        return Object.freeze({
          serverInstanceId,
          connectionIndex: null,
          connectionGeneration: snapshot.generation,
          connectionName: "setup",
          connectionFingerprint: "setup",
          environmentKind: "setup" as const,
          baseUrl: null,
          verifiedCompanyIdentity: null,
          profile,
          catalogFingerprint,
          features,
        });
      }
      throw new Error("Runtime safety scope references an unknown connection.");
    }
    return Object.freeze({
      serverInstanceId,
      connectionIndex: connection.index,
      connectionGeneration: snapshot.generation,
      connectionName: connection.name,
      connectionFingerprint: connection.fingerprint,
      environmentKind: connection.environmentKind,
      baseUrl: connection.baseUrl,
      verifiedCompanyIdentity: normalizeVerifiedCompanyIdentity(
        options.getVerifiedCompanyIdentity?.(connection.index) ?? connection.verifiedCompanyIdentity,
      ),
      profile,
      catalogFingerprint,
      features,
    });
  };

  const planStore = new ExecutionPlanStore({
    ...options.planStore,
    getActiveScope,
    // After switch_connection an unconfirmed execute stops before its plan is spent.
    beforeConsume: () => {
      const snapshot = options.invocationStorage.getStore();
      if (snapshot) assertCallMayWriteAfterSwitch(snapshot);
    },
    afterIssue: () => {
      const snapshot = options.invocationStorage.getStore();
      if (snapshot) snapshot.issuedPlanHandle = true;
    },
  });
  const fileReferenceStore = new FileReferenceStore({
    ...options.fileReferenceStore,
    getActiveScope,
  });
  const operationResultStore = new OperationResultStore({
    ...options.operationResultStore,
    getActiveScope,
    assertConsumedPlan: (handle, domain) => planStore.assertConsumed(handle, domain),
    retainConsumedPlan: (handle, domain) => planStore.retainConsumed(handle, domain),
  });
  const workflowStateStore = new WorkflowStateStore({
    ...options.workflowStateStore,
    getActiveScope,
  });
  const operationResultPageCursorSecret = randomBytes(32);
  return Object.freeze({ serverInstanceId, planStore, fileReferenceStore, operationResultStore, workflowStateStore, operationResultPageCursorSecret, getActiveScope });
}
