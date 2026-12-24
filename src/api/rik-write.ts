import type { AuditEntityType } from "../audit-log.js";
import { isCompletedWriteStatus } from "../connection-safety.js";
import { noteUncertainWrite } from "../invocation-stop.js";
import { writeResponseStatus, type HttpClient } from "../http-client.js";
import {
  classifyMutationFailure, isMutationIndeterminate, MutationIndeterminateError,
  type MutationOperation, type MutationFailureClass,
} from "../mutation-outcome.js";
import type { ApiResponse, SaleInvoiceDeliveryRequest, TransactionDistribution } from "../types/api.js";
import { journalPostingsAfterWrite } from "./journal-postings-cache.js";
import { listBasesAfterWrite } from "./list-base.js";

/** Callers retain the read surface. Only this module dispatches writes. */
export type RikReader = Pick<HttpClient, "get" | "assertReadAllowed" | "cacheNamespace" | "apiBaseUrl" | "connectionFingerprint">;

/** Do not leave a raw write-capable client on a resource instance. */
export function rikReader(client: HttpClient): RikReader {
  return {
    get: (...args) => client.get(...args),
    assertReadAllowed: () => client.assertReadAllowed(),
    get cacheNamespace() { return client.cacheNamespace; },
    get apiBaseUrl() { return client.apiBaseUrl; },
    get connectionFingerprint() { return client.connectionFingerprint; },
  };
}

const resources = {
  "/clients": "client", "/products": "product", "/journals": "journal",
  "/transactions": "transaction", "/purchase_invoices": "purchase_invoice", "/sale_invoices": "sale_invoice",
} as const satisfies Record<string, AuditEntityType>;
const references = {
  "/invoice_info": "invoice_info", "/invoice_series": "invoice_series", "/bank_accounts": "bank_account",
} as const satisfies Record<string, AuditEntityType>;

type Crud =
  | { action: "create"; body: unknown }
  | { action: "update"; id: number; body: unknown }
  | { action: "delete"; id: number };
type ReferenceWrite =
  | ({ resource: "/bank_accounts" | "/invoice_series" } & Crud)
  | { resource: "/invoice_info"; action: "update"; body: unknown };
type ResourceWrite = Crud
  | { action: "upload"; id: number; body: { name: string; contents: string } }
  | { action: "deleteDocument"; id: number }
  | { action: "deactivate" | "reactivate" | "invalidate"; id: number; nextAction: string }
  | { action: "register"; id: number; nextAction: string; beforeSend?: () => void }
  | { action: "deliver"; id: number; body: SaleInvoiceDeliveryRequest; nextAction: string };
type WireRequest =
  | { method: "PATCH" | "POST" | "PUT"; path: string; body: unknown; beforeSend?: () => void }
  | { method: "DELETE"; path: string };
type Attempt =
  | { status: "success"; response: ApiResponse }
  | { status: MutationFailureClass; error: unknown };
type Invalidate = (prefix: string) => void;

// Keep dispatch synchronous up to the transport call. No implicit retries or
// preflight awaits between the caller's final domain check and this request.
function dispatch(client: HttpClient, wire: WireRequest): Promise<ApiResponse> {
  switch (wire.method) {
    case "POST": return client.post<ApiResponse>(wire.path, wire.body);
    case "PATCH": return wire.beforeSend
      ? client.patch<ApiResponse>(wire.path, wire.body, { beforeSend: wire.beforeSend })
      : client.patch<ApiResponse>(wire.path, wire.body);
    case "DELETE": return client.delete<ApiResponse>(wire.path);
    case "PUT": return client.request<ApiResponse>(wire.path, { method: "PUT", body: wire.body });
  }
}

async function attempt(client: HttpClient, wire: WireRequest, invalidate: Invalidate, caches: readonly string[]): Promise<Attempt> {
  let response: ApiResponse;
  let status: number | undefined;
  try {
    response = await dispatch(client, wire);
    status = writeResponseStatus(response);
    // Live RIK answers a successful write with HTTP 200 and body code 0
    // (2026-12-14: {"code":0,"created_object_id":…,"messages":["Outgoing payment has been saved."]}).
    // 204 is the client's own empty-body answer; 200/201 are kept as transport-style codes.
    // HTTP 202 (accepted, maybe never applied) or another unexpected 2xx is an unknown outcome.
    if ((status !== undefined && !isCompletedWriteStatus(wire.method, status)) ||
        !response || !(response.code === 0 || response.code === 200 || response.code === 204 ||
        (wire.method === "POST" && response.code === 201)) ||
        (wire.method === "POST" && response.created_object_id != null &&
          (!Number.isSafeInteger(response.created_object_id) || response.created_object_id <= 0)) ||
        (response.messages !== undefined && !Array.isArray(response.messages))) {
      throw new Error("Unrecognized RIK write response. Verify the result before retrying.");
    }
  } catch (error) {
    const status = classifyMutationFailure(error);
    if (status === "indeterminate") {
      noteUncertainWrite(wire.method, wire.path);
      caches.forEach(invalidate);
      journalPostingsAfterWrite(client.cacheNamespace, wire.path);
      listBasesAfterWrite(client.cacheNamespace, wire.method, wire.path, false);
    }
    return { status, error };
  }
  caches.forEach(invalidate);
  journalPostingsAfterWrite(client.cacheNamespace, wire.path);
  listBasesAfterWrite(client.cacheNamespace, wire.method, wire.path, true);
  // A create without a valid returned ID is still ambiguous to its caller
  // (booking-guard verifies it by re-reading): it does not count as a write.
  if (wire.method !== "POST" || isCreatedId(response.created_object_id)) client.onWriteSucceeded?.(wire.method, status);
  return { status: "success", response };
}

function isCreatedId(id: unknown): boolean {
  return typeof id === "number" && Number.isSafeInteger(id) && id > 0;
}

function classified(error: unknown): error is MutationIndeterminateError {
  try { return isMutationIndeterminate(error); } catch { return false; }
}

async function write(
  client: HttpClient, invalidate: Invalidate, root: string, command: ResourceWrite | ReferenceWrite,
): Promise<ApiResponse> {
  const reference = "resource" in command;
  const entity = reference ? references[command.resource] :
    Object.hasOwn(resources, root) ? resources[root as keyof typeof resources] : undefined;
  const id = "id" in command ? command.id : undefined;
  // Only invoice_info is updated without an ID. A missing item ID must
  // never turn a malformed request into a collection PATCH or DELETE.
  const target = root === "/invoice_info" ? root : `${root}/${id}`;
  let businessKey = `${root}:${id ?? command.action}`;
  let caches = [root];
  let operation: MutationOperation;
  let wire: WireRequest;
  switch (command.action) {
    case "create":
      operation = "create";
      wire = { method: "POST", path: root, body: command.body };
      break;
    case "update":
      operation = "update";
      wire = { method: "PATCH", path: target, body: command.body };
      break;
    case "delete":
      operation = "delete";
      wire = { method: "DELETE", path: target };
      break;
    case "upload":
    case "deleteDocument":
      businessKey += ":document_user";
      operation = command.action === "upload" ? "upload" : "delete";
      wire = command.action === "upload"
        ? { method: "PUT", path: target + "/document_user", body: command.body }
        : { method: "DELETE", path: target + "/document_user" };
      break;
    case "register":
    case "invalidate":
      operation = command.action === "register" ? "confirm" : "invalidate";
      if (root === "/transactions") {
        if (command.action === "register") throw new Error("Transaction registration requires a distribution and recovery policy.");
        businessKey = "transaction:" + id;
        caches = [...transactionCaches];
      } else {
        businessKey += ":" + command.action;
        caches = root === "/journals" ? [root, "/transactions"] : [root, "/journals", "/transactions"];
      }
      wire = { method: "PATCH", path: target + "/" + command.action, body: {},
        ...(command.action === "register" && command.beforeSend ? { beforeSend: command.beforeSend } : {}) };
      break;
    case "deliver":
    case "deactivate":
    case "reactivate":
      operation = "update";
      businessKey += ":" + command.action;
      if (command.action === "deliver") caches.push("/journals");
      wire = { method: "PATCH", path: target + "/" + command.action, body: command.action === "deliver" ? command.body : {} };
      break;
  }
  const result = await attempt(client, wire, invalidate, caches);
  if (result.status === "success") return result.response;
  const { error } = result;
  if (result.status === "definitive") throw error;
  if (classified(error)) {
    // Transport-supplied cache hints can extend, never replace, mandatory
    // invalidation. Do not mix the reference and resource cache namespaces.
    if (!reference) {
      try {
        const extra = error.affectedCaches;
        if (Array.isArray(extra)) for (const prefix of new Set(extra)) {
          if (typeof prefix === "string" && Object.hasOwn(resources, prefix) && !caches.includes(prefix)) invalidate(prefix);
        }
      } catch { /* An unreadable hint must not replace the original failure. */ }
    }
    throw error;
  }
  if (!entity) throw error;
  throw new MutationIndeterminateError({
    operation, entity, entityId: id, businessKey, affectedCaches: caches, cause: error,
    nextAction: "nextAction" in command ? command.nextAction :
      `Re-read ${entity} state for business key "${businessKey}" before deciding whether to retry; do not repeat the mutation blindly.`,
  });
}

const transactionCaches = ["/transactions", "/journals", "/sale_invoices", "/purchase_invoices"] as const;

export function resourceWriter(client: HttpClient, root: string, invalidate: Invalidate) {
  return {
    write: (command: ResourceWrite) => write(client, invalidate, root, command),
    // The domain needs the original rejection for account binding and
    // compensation, and a fresh observation after an uncertain registration.
    async registerTransaction(id: number, body: TransactionDistribution[]) {
      if (root !== "/transactions") throw new Error("Expected the transaction resource.");
      const result = await attempt(client, { method: "PATCH", path: `/transactions/${id}/register`, body }, invalidate, transactionCaches);
      if (result.status === "definitive") invalidate(root);
      return result;
    },
    transactionCaches,
  };
}

export function referenceWriter(client: HttpClient, invalidate: Invalidate) {
  return (command: ReferenceWrite) => write(client, invalidate, command.resource, command);
}
