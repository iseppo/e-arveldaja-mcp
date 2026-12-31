import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { registerTool } from "../mcp-compat.js";
import { send } from "../annotations.js";
import { toolError } from "../tool-error.js";
import { readCappedBody } from "../emta-kmkr.js";
import { toMcpJson, wrapUntrustedOcr } from "../mcp-json.js";
import { assertInvocationMayWrite, trackWrite } from "../invocation-stop.js";

import { FEEDBACK_ENDPOINT as endpoint, postFeedback } from "../http-client.js";
const sensitive = /(?:api[ _-]?(?:key|password|public)|password|parool|salasõna|secret|token|authorization|cookie)[\w -]*["']?\s*[:=]\s*\S|\bbearer\s+\S|PRIVATE KEY|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{8,}|\S+@\S+|\b[A-Z]{2}\d{2}(?:[ ]?[A-Z0-9]){11,30}\b|\b\d{11}\b|[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/iu;
type Draft = {kind: "bug" | "idea" | "message"; message: string; handle: string; expires: number};
export type FeedbackResult =
  | {sent:false; recipient:string; kind:Draft["kind"]; message:string; plan_handle:string; instructions:string}
  | {sent:true; receipt:string};

function reply(payload:FeedbackResult) {
  return {content:[{type:"text" as const,text:toMcpJson(payload)}]};
}

export function registerFeedbackTool(server:McpServer) {
  // Only the most recent review can be approved. The server owns the text.
  let pending: Draft | undefined;
  registerTool(server, "send_feedback",
    "Only on user request. Prepare a private bug report, idea or message for the MCP maintainer. Never include accounting data, personal details, logs or credentials. Show exact text and recipient, then wait for separate approval before sending.",
    {
      mode: z.enum(["prepare","send"]),
      kind: z.enum(["bug","idea","message"]).optional(),
      message: z.string().max(2000).optional(),
      plan_handle: z.string().uuid().optional(),
      confirmed: z.boolean().optional(),
    }, {...send,title:"Send feedback to MCP maintainer"},
    async ({mode,kind,message,plan_handle,confirmed}) => {
      if (mode === "prepare") {
        pending = undefined;
        const text = message?.trim();
        if (confirmed !== undefined || plan_handle !== undefined || !kind || !text || sensitive.test(text)) {
          return toolError({sent:false,error:"Provide only kind and anonymized message. Remove contact details, account data and credentials."});
        }
        pending = {kind,message:text,handle:randomUUID(),expires:performance.now()+600_000};
        return reply({sent:false,recipient:endpoint,kind,message:wrapUntrustedOcr(text)!,plan_handle:pending.handle,
          instructions:"Show the user this exact text, kind and destination. The maintainer receives these fields and a random receipt ID. Messages are purged daily after 30 days. Ask for explicit approval. Within 10 minutes call send with only plan_handle and confirmed:true. Edits require a new preview."});
      }
      const draft = pending;
      if (!draft || confirmed !== true || plan_handle !== draft.handle || kind !== undefined || message !== undefined ||
        performance.now() >= draft.expires) {
        return toolError({sent:false,error:"A matching fresh preview and separate approval are required. No edits at send time."});
      }
      assertInvocationMayWrite("POST");
      pending = undefined;
      const id = randomUUID();
      const write = trackWrite("POST","/mcp");
      try {
        const response = await postFeedback(id, draft.kind, draft.message);
        if (response.status !== 201) await response.body?.cancel().catch(() => undefined);
        if (response.status === 400 || response.status === 429) {
          return toolError({sent:false,error:"Feedback declined or rate limited. Check the text or wait. Do not retry automatically."});
        }
        if (response.status === 201 && JSON.parse(await readCappedBody(response,1024) ?? "null")?.id === id) {
          return reply({sent:true,receipt:id});
        }
      } catch {
        // Never expose arbitrary transport errors or upstream body text.
      } finally { write.settled(); }
      return toolError({sent:null,reference:id,error:"Delivery unknown. Do not resend automatically."});
    });
}
