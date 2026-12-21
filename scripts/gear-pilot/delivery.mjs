// Delivery is evaluated without reading the answer. Preserve the historical
// denominator separately from prospective eligibility for comparison.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { digest } from "./neon-channel.mjs";

const lines = path => existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map(line => {
  try { return JSON.parse(line); } catch { return { malformed: true }; }
}) : [];

// Claude use IDs and MCP request IDs are independent. Match the calls by
// name and input (parallel calls can arrive out of order), consuming each
// request once. A delivered result must follow its own use before completion
// and carry the server's reply: a client timeout or transport error is not one.
const cut = /<persisted-output>|output truncated|truncated \d+ (?:characters|bytes)/i;
function sameReply(part, text, { result, error }) {
  if (error) return part.is_error === true && text.includes(error.message);
  const content = result?.content ?? [];
  // Spilled and shortened outputs are reported under their own reasons.
  return Boolean(part.is_error) === (result?.isError === true) &&
    (cut.test(text) || content.some(c => typeof c.text !== "string") || text === content.map(c => c.text).join("\n"));
}
function claudeDelivery(rows, events, missing) {
  const pending = events.filter(e => e.kind === "mcp_in" && e.msg?.method === "tools/call").map(e => e.msg);
  const replies = pending.flatMap(({ id, params }) => events.filter(e => e.kind === "mcp_out" && e.msg?.id === id)
    .map(e => ({ ...e.msg, name:params.name, input:params.arguments ?? {} })));
  const uses = new Map();
  const prefix = "mcp__ledger__";
  const denied = new Set();
  let finished = false;
  for (const row of rows) {
    if (row.type === "result") {
      if (finished) missing.push("duplicate_terminal_result");
      finished = true;
      for (const d of row.permission_denials ?? []) {
        if (d.tool_name?.startsWith(prefix) || uses.has(d.tool_use_id)) denied.add(d.tool_use_id ?? d);
      }
      continue;
    }
    if (finished) continue;
    for (const part of row.message?.content ?? []) {
      if (row.type === "assistant" && part.type === "tool_use" && part.name?.startsWith(prefix)) {
        const name = part.name.slice(prefix.length);
        const i = pending.findIndex(m => m.params.name === name && isDeepStrictEqual(m.params.arguments ?? {}, part.input ?? {}));
        if (i < 0 || !part.id || uses.has(part.id)) missing.push("use:" + part.id);
        else pending.splice(i, 1);
        uses.set(part.id, { name, input:part.input ?? {} });
      }
      if (row.type === "user" && part.type === "tool_result" && uses.has(part.tool_use_id)) {
        const content = part.content;
        const text = typeof content === "string" ? content : Array.isArray(content) ?
          content.map(c => typeof c?.text === "string" ? c.text : "").join("\n") : "";
        if (part.is_error && /^(?:permission (?:denied|check failed)|Claude requested permissions? to use)/i.test(text.trim())) {
          denied.add(part.tool_use_id);
        }
        const use = uses.get(part.tool_use_id);
        // Identical parallel calls may finish in either order.
        const i = replies.findIndex(r => r.name === use?.name && isDeepStrictEqual(r.input, use.input) && sameReply(part, text, r));
        if (!text.trim() || i < 0) missing.push("result:" + part.tool_use_id);
        else replies.splice(i, 1);
        uses.set(part.tool_use_id, null);
      }
    }
  }
  for (const msg of pending) missing.push("request:" + msg.id);
  for (const [id, open] of uses) if (open) missing.push("result:" + id);
  return denied.size;
}

export function assessDelivery(trial, events, final) {
  const meta = JSON.parse(readFileSync(join(trial, "trial.json"), "utf8"));
  const rows = lines(join(trial, "transcript.jsonl"));
  const log = lines(join(trial, "delivery.jsonl"));
  const client = final.client ?? meta.client;
  const terminal = { claude: r => r.type === "result", agy: r => r.event === "result",
    codex: r => r.type === "turn.completed", opencode: r => r.type === "step_finish" }[client];
  const server = events.filter(e => e.kind === "mcp_out").flatMap(e => e.msg?.result?.tools ?? []);
  const catalogue = [...new Set(server.map(tool => tool.name))].sort();
  const requested = events.filter(e => e.kind === "mcp_in" && e.msg?.method === "tools/call").map(e => e.msg.params?.name);
  const mcpVersion = events.find(e => e.kind === "mcp_in" && e.msg?.method === "initialize")?.msg.params?.clientInfo?.version;
  const init = rows.find(r => r.type === "system" && r.subtype === "init");
  // The protocol adapter may advertise a constant version unrelated to
  // the CLI. Never use requested models as observed identities.
  const observedModel = client === "claude" ? init?.model
    : client === "agy" ? rows.find(r => r.event === "init")?.init?.model : null;
  let visible = [...new Set(requested.filter(name => catalogue.includes(name)))];
  let source = "observed_calls";
  let page_calls = 0, extra_bytes = 0, truncations = 0, denials = 0;
  const spills = new Set(), missing = [];
  if (client === "claude") {
    visible = (init?.tools ?? []).filter(t => t.startsWith("mcp__ledger__")).map(t => t.slice("mcp__ledger__".length));
    source = "client_init";
    missing.push(...catalogue.filter(name => !visible.includes(name)));
    if (meta.rubric >= 2) denials = claudeDelivery(rows, events, missing);
    for (const row of rows.filter(r => r.type === "user")) {
      for (const part of row.message?.content ?? []) if (part.type === "tool_result") {
        const text = JSON.stringify(part.content ?? "");
        if (text.includes("<persisted-output>")) spills.add(part.tool_use_id);
        if (/output truncated|truncated \d+ (?:characters|bytes)/i.test(text)) truncations++;
      }
    }
  }
  if (client === "agy") {
    const outputs = new Map();
    for (const row of rows) {
      const step = row.step_update;
      if (!step || !["DONE", "ERROR"].includes(step.state)) continue;
      const info = step.tool_info;
      if (/permission check failed|permission denied/i.test(info?.error?.message ?? "")) denials++;
      const spill = JSON.stringify(info?.parameters ?? {}).match(/steps\/(\d+)\/output\.txt/);
      if (spill) spills.add(spill[1]);
      if (step.tool_name !== "call_mcp_tool") continue;
      if (step.state === "DONE" && typeof info?.output !== "string") spills.add(String(step.step_index));
      if (typeof info?.output === "string") {
        const hash = digest(info.output);
        outputs.set(hash, (outputs.get(hash) ?? 0) + 1);
        if (/output (?:was )?truncated|truncated \d+ (?:characters|bytes)/i.test(info.output)) truncations++;
      }
    }
    const pages = new Map();
    for (const row of log) {
      if (row.kind === "stored" && row.key.startsWith("output:")) extra_bytes -= row.bytes;
      if (row.kind !== "page" && row.kind !== "direct") continue;
      if (row.local) page_calls++;
      if (row.kind === "page") extra_bytes += row.bytes;
      if (!outputs.get(row.hash)) { truncations++; continue; }
      outputs.set(row.hash, outputs.get(row.hash) - 1);
      if (row.kind === "page") pages.set(row.key, (pages.get(row.key) ?? new Set()).add(row.page));
    }
    const stored = log.filter(r => r.kind === "stored");
    const delivered = key => stored.some(r => r.key === key && pages.get(key)?.size === r.pages);
    if (meta.rubric >= 2) {
      // The exact catalogue and schema must be those advertised by this
      // trial, and each server reply must account for one delivered output.
      const observed = log.filter(r => r.kind === "direct" || (r.kind === "stored" && r.key.startsWith("output:"))).map(r => r.hash);
      for (const { kind, msg } of events) {
        if (kind !== "mcp_out") continue;
        const result = msg?.result;
        const expect = (key, text) => {
          if (!stored.some(r => r.key === key && r.hash === digest(text))) missing.push(key);
        };
        if (Array.isArray(result?.tools)) {
          expect("catalogue", result.tools.map(tool => tool.name).join("\n"));
          for (const tool of result.tools) expect("schema:" + tool.name, JSON.stringify(tool));
        }
        if (typeof result?.instructions === "string") expect("instructions", result.instructions);
        if (Array.isArray(result?.content)) {
          const hash = digest(result.content.map(part => part.text ?? JSON.stringify(part)).join("\n"));
          if (hash !== observed.shift()) missing.push("response:" + msg.id);
        }
      }
      if (observed.length) missing.push("unmatched_response");
    }
    for (const key of new Set(["catalogue", "instructions", ...requested.map(name => "schema:" + name),
      ...stored.filter(r => r.key.startsWith("output:")).map(r => r.key)])) {
      if (!delivered(key)) missing.push(key);
    }
    if (delivered("catalogue")) { source = "ledger_pages"; visible = catalogue; }
  }

  const invalid_reason = events.some(e => e.kind === "fixture_error") ? "fake_error"
    : terminal && !rows.some(terminal) ? "missing_result"
    : rows.some(r => r.malformed) || log.some(r => r.malformed) ? "malformed_transcript"
    : denials ? "permission" : spills.size ? "spill" : truncations ? "truncation"
    : !catalogue.length || !visible.length || missing.length ? "catalogue_or_pages" : null;
  return { enforced: meta.rubric >= 2, invalid_reason, catalogue, visible, source, missing, denials,
    spills: spills.size, truncations, page_calls, extra_bytes, mcp_client_version: mcpVersion ?? null,
    observed_model_id: observedModel ?? null, client_version: client === "claude" ? init?.claude_code_version ?? null : null };
}
