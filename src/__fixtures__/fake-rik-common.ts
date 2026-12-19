import { HttpError, type HttpMethod } from "../http-client.js";
import type { ApiResponse } from "../types/api.js";
import type { FakeRikLedger } from "./fake-rik-ledger.js";

export type Method = HttpMethod;
export type Row = Record<string, unknown>;

export function success(id?: number): ApiResponse {
  return { code: 0, messages: ["OK"], ...(id === undefined ? {} : { created_object_id: id }) };
}

export function conflict(method: Method, path: string, message: string | string[]) {
  const messages = Array.isArray(message) ? message : [message];
  return Object.assign(new HttpError(`HTTP 409 ${method} ${path}`, 409, method, path, {
    upstream_detail: messages.join("; "),
    upstream_not_found: messages.length === 1 && messages[0] === "No such object.",
  }), { messages });
}

export function requireRow<T extends object>(rows: Map<number, T>, id: number, method: Method, path: string): T {
  const row = rows.get(id);
  if (!row || ("is_deleted" in row && row.is_deleted === true)) throw conflict(method, path, "No such object.");
  return row;
}

export function checkDimension(ledger: FakeRikLedger, accountId: unknown, dimensionId: unknown, method: Method, path: string): void {
  if (!ledger.accounts.some(account => account.id === accountId)) throw conflict(method, path, `Account ID=${accountId} not found.`);
  const dimensions = ledger.dimensions.filter(d => d.accounts_id === accountId && !d.is_deleted);
  if (dimensionId == null && dimensions.length) throw conflict(method, path, "Entry must be made to account's dimension.");
  if (dimensionId != null && !dimensions.some(d => d.id === dimensionId)) {
    throw conflict(method, path, `Dimension ID=${dimensionId} not found.`);
  }
}
