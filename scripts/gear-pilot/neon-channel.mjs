// Stdio adapter for clients whose generated help and spill files are unreadable.
// The only source for a page is this server's stdout, never a path supplied by a client.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { launcherCommand, runtimeEnv } from "./paths.mjs";

const pageTool = "gear_ledger_page";
export const neonGuide = "Kasuta ainult ledger MCP-d. Failide ja käskude asemel kutsu esmalt gear_ledger_page({key:'catalogue'}), juhiste jaoks key='instructions', enne iga uue tööriista kasutamist key='schema:<tööriista nimi>'. Loe iga vastuse kõik lehed sama key ja page numbriga.";
const descriptor = {
  name: pageTool, description: neonGuide,
  inputSchema: { type: "object", properties: { key: { type: "string" }, page: { type: "integer", minimum: 1 } }, required: ["key"], additionalProperties: false },
};
export const digest = data => createHash("sha256").update(data).digest("hex");

export function ledgerChannel(record) {
  const pages = new Map();
  function store(key, text) {
    // At most 6k UTF-8 bytes before framing, with complete Unicode scalars.
    const parts = text.match(/[\s\S]{1,1500}/gu) ?? [""];
    pages.set(key, parts);
    record({ kind: "stored", key, pages: parts.length, hash: digest(text), bytes: Buffer.byteLength(text) });
  }
  function view(key, page, local) {
    const parts = pages.get(key);
    const valid = Number.isSafeInteger(page) && page >= 1 && page <= parts?.length;
    let text = "Unknown ledger page";
    if (valid) {
      let chunk = parts[page - 1];
      // Fragments may split OCR sandbox markers. Wrap the entire fragment.
      if (key.startsWith("output:")) {
        const nonce = randomBytes(16).toString("hex");
        chunk = `<<UNTRUSTED_OCR_START:${nonce}>>${chunk}<<UNTRUSTED_OCR_END:${nonce}>>`;
      }
      text = `gear_ledger_page key=${key} page=${page}/${parts.length}\n${chunk}`;
    }
    record({ kind: "page", key: valid ? key : null, page: valid ? page : null, local, bytes: Buffer.byteLength(text), hash: digest(text) });
    return { content: [{ type: "text", text }], ...(!valid && { isError: true }) };
  }
  return {
    request(msg) {
      if (msg.method !== "tools/call" || msg.params?.name !== pageTool) return null;
      const { key, page = 1 } = msg.params.arguments ?? {};
      return { jsonrpc: "2.0", id: msg.id, result: view(key, page, true) };
    },
    response(msg) {
      const result = msg.result;
      if (typeof result?.instructions === "string") store("instructions", result.instructions);
      if (Array.isArray(result?.tools)) {
        store("catalogue", result.tools.map(tool => tool.name).join("\n"));
        for (const tool of result.tools) store("schema:" + tool.name, JSON.stringify(tool));
        result.tools.push(descriptor);
      }
      if (Array.isArray(result?.content)) {
        const text = result.content.map(part => part.text ?? JSON.stringify(part)).join("\n");
        if (Buffer.byteLength(JSON.stringify(result)) > 6500) {
          const key = "output:" + randomBytes(8).toString("hex");
          store(key, text);
          msg.result = { ...view(key, 1, false), isError: !!result.isError };
        } else {
          record({ kind: "direct", hash: digest(text) });
        }
      }
      return msg;
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const trial = process.env.GEAR_PILOT_TRIAL;
  const channel = ledgerChannel(row => appendFileSync(join(trial, "delivery.jsonl"), JSON.stringify(row) + "\n"));
  const launcher = launcherCommand(trial);
  const child = spawn(launcher.command, launcher.args, { stdio: ["pipe", "pipe", "inherit"], cwd: launcher.cwd, env: { ...runtimeEnv(), ...launcher.env } });
  const send = msg => process.stdout.write(JSON.stringify(msg) + "\n");
  const input = createInterface({ input: process.stdin });
  input.on("line", line => {
    const reply = channel.request(JSON.parse(line));
    if (reply) send(reply);
    else child.stdin.write(line + "\n");
  });
  input.on("close", () => child.stdin.end());
  createInterface({ input: child.stdout }).on("line", line => send(channel.response(JSON.parse(line))));
  child.on("close", code => { process.exitCode = code ?? 1; input.close(); process.stdin.pause(); });
  process.once("SIGTERM", () => child.kill("SIGTERM"));
}
