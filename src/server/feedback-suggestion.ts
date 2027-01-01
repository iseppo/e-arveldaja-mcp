import { outgoingErrorTags } from "../mcp-json.js";
import { isRecord } from "../record-utils.js";

const technicalCodes = new Set([
  "internal", "internal_error", "server_error", "api_error", "network_error", "upstream_error",
  "network", "timeout", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND",
  "TypeError", "ReferenceError", "CriticalFieldError", "PaginationMetadataError",
]);

// Never match prose. Validation and approval failures often throw plain Error.
function technicalFailure(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const tags = [value.category, value.code, value.name];
  if (tags.some(tag => tag === "AbortError" || tag === "InvocationStoppedError" || tag === "cancelled" || tag === "ABORT_ERR")) return false;
  const status = value.http_status ?? value.upstream_status ?? value.status;
  if (typeof status === "number") return status >= 500 && status < 600;
  return status === "network" || tags.some(tag => typeof tag === "string" && technicalCodes.has(tag));
}

interface Call {
  connection: number;
  setup: boolean;
  cancelled: boolean;
  toolName: string;
  thrown?: unknown;
}

export function createFeedbackSuggestion(feedbackVisible: boolean, now = () => performance.now()) {
  // At most two timestamps per configured connection. Never retain error or tool data.
  const failures = new Map<number, number[]>();
  let suggested = false;
  return (result: unknown, call: Call) => {
    if (suggested || call.setup || call.cancelled || call.toolName === "send_feedback"
      || !isRecord(result) || result.isError !== true || !Array.isArray(result.content)) return result;

    const first = result.content[0];
    try {
      const error = call.thrown ?? result.structuredContent
        ?? (first?.type === "text" && typeof first.text === "string" ? outgoingErrorTags(first.text) : undefined);
      if (!technicalFailure(error)) return result;
    } catch {
      return result;
    }

    const time = now();
    const recent = (failures.get(call.connection) ?? []).filter(t => time - t < 10 * 60_000);
    recent.push(time);
    if (recent.length < 3) {
      failures.set(call.connection, recent);
      return result;
    }

    suggested = true;
    failures.clear();
    const text = "Explain and ask only once in the user's language: Sama ühendusega tekkis kümne minuti jooksul kolm tehnilist tõrget. "
      + "Tagasiside aitab e-arveldaja MCP arendajal Indrek Seppol viga uurida. Midagi pole saadetud. "
      + "Kas soovid saata arendajale tagasisidet? "
      + (feedbackVisible
        ? "A yes here allows a local draft only. Do not call send_feedback until the user asks. "
          + "Show the complete privacy disclosure, exact message and recipient before asking for separate approval. "
        : "If requested, direct the user to the feedback form at https://tagasiside.seppo.ai/. ")
      + "Never send without separate explicit confirmation. Omit logs, credentials, personal and accounting data.";
    return { ...result, content: [...result.content, { type: "text", text }] };
  };
}
