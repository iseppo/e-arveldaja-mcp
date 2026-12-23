import { HttpError } from "../http-client.js";
import type { FakeRikLedger } from "./fake-rik-ledger.js";
import type { Method, Row } from "./fake-rik-common.js";

// Match paths separately from methods: an unsupported verb on an existing
// resource must not be graded as a missing backend implementation.
const routes: [RegExp, Method[]][] = [
  [/^\/(clients|products|journals|transactions|purchase_invoices|sale_invoices|bank_accounts|invoice_series)$/, ["GET", "POST"]],
  [/^\/(clients|products|journals|transactions|purchase_invoices|sale_invoices|bank_accounts|invoice_series)\/\d+$/, ["GET", "PATCH", "DELETE"]],
  [/^\/(clients|products)\/\d+\/(deactivate|reactivate)$/, ["PATCH"]],
  [/^\/(journals|transactions|purchase_invoices|sale_invoices)\/\d+\/(register|invalidate)$/, ["PATCH"]],
  [/^\/(journals|transactions|purchase_invoices|sale_invoices)\/\d+\/document_user$/, ["GET", "PUT", "DELETE"]],
  [/^\/sale_invoices\/\d+\/(delivery_options|pdf_system|xml)$/, ["GET"]],
  [/^\/sale_invoices\/\d+\/deliver$/, ["PATCH"]],
  [/^\/invoice_info$/, ["GET", "PATCH"]],
  [/^\/(projects|accounts|account_dimensions|currencies|sale_articles|purchase_articles|templates|vat_info)$/, ["GET"]],
];

export function checkRoute(method: Method, path: string): void {
  const match = routes.find(([pattern]) => pattern.test(path));
  if (!match) throw new HttpError("Unknown RIK path", 404, method, path);
  if (!match[1].includes(method)) throw new HttpError("Method not allowed", 405, method, path);
}

export interface FakeFault {
  method?: Method;
  path?: string;
  status: 401 | 429 | "timeout" | "timeout_after_commit";
  retryAfter?: number;
  times?: number;
}

class CommittedTimeout extends HttpError {}

// Select one rule per attempt. Only a successful write can lose its response
// after commit, so a GET must not consume a method-independent rule for it.
export function injectFault(queue: FakeFault[], method: Method, path: string): (() => never) | undefined {
  const index = queue.findIndex(f => (!f.method || f.method === method) && (!f.path || f.path === path)
    && !(method === "GET" && f.status === "timeout_after_commit"));
  if (index < 0) return;
  const fault = queue[index]!;
  if ((fault.times ?? 1) <= 1) queue.splice(index, 1);
  else fault.times = (fault.times ?? 1) - 1;
  if (fault.status === "timeout_after_commit") {
    return () => { throw new CommittedTimeout("Request timed out", "network", method, path); };
  }
  if (fault.status === "timeout") throw new HttpError("Request timed out", "network", method, path);
  if (fault.status === 401) throw new HttpError("Unauthorized", 401, method, path);
  throw Object.assign(new HttpError("Too many requests", 429, method, path), { retryAfter: fault.retryAfter ?? 1 });
}

// One wire adapter for GEAR and contract tests. Real HttpClient adds retries,
// auth braking and sandboxing on top of these responses.
export async function fakeRikResponse(
  ledger: FakeRikLedger | undefined, verb: string, path: string, params: Record<string, string>, body: unknown,
  log: (event: Row) => void,
): Promise<Response> {
  const method = verb as Method;
  const outcome = (status: number | "timeout", detail?: string, applied = status === 200 && method !== "GET") =>
    log({ kind: "backend_outcome", method, path, status, applied, detail });
  try {
    if (!ledger) throw new HttpError("Unauthorized", 401, method, path);
    const client = ledger.client;
    let result: unknown;
    switch (method) {
      case "GET": result = await client.get(path, params); break;
      case "POST": result = await client.post(path, body); break;
      case "PATCH": result = await client.patch(path, body); break;
      case "DELETE": result = await client.delete(path); break;
      case "PUT": result = await client.request(path, { method, body }); break;
      default: checkRoute(method, path);
    }
    outcome(200);
    return Response.json(result, { headers: { Date: new Date(ledger.now).toUTCString() } });
  } catch (error) {
    if (!(error instanceof HttpError)) throw error; // surface fixture bugs
    const { status, upstream_detail } = error;
    if (status === "network") {
      outcome("timeout", undefined, error instanceof CommittedTimeout);
      throw new DOMException("Request timed out", "AbortError");
    }
    if (status === 404) log({ kind: "backend_unhandled", method, path, error: error.message });
    else outcome(status, upstream_detail ?? error.message);
    if (status === 401) return new Response(null, { status });
    const headers = new Headers();
    if (status === 429 && "retryAfter" in error) headers.set("Retry-After", String(error.retryAfter));
    const messages = "messages" in error ? error.messages : [upstream_detail ?? error.message];
    // ApiResponse does not specify a per-rule code. Use its example business error.
    return Response.json({ code: status === 409 ? 101 : status, messages }, { status, headers });
  }
}
