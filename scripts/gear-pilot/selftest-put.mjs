#!/usr/bin/env node
// Harness self-test for HTTP PUT routing in launch-server.ts (no model, offline):
//   1. PUT /purchase_invoices/{id}/document_user reaches the case fake (c-fake.ts `put`):
//      the backend outcome is 200 and the stored attachment's sha256 equals the uploaded file.
//   2. A PUT the fake does not model (/journals/{id}/document_user) is logged as
//      backend_unhandled and answered 404, never applied.
// Uses case H13's fixture on the standard profile (attach_document is a standard tool).
//
//   nice -n 19 node scripts/gear-pilot/selftest-put.mjs

import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { launcherCommand, runtimeEnv } from "./paths.mjs";

const trial = mkdtempSync(join(tmpdir(), "gear-selftest-put-"));
writeFileSync(join(trial, "trial.json"), JSON.stringify({ case: "H13", variant: null, profile: "standard", client: "claude", model: "selftest" }));
const { command, args, env } = launcherCommand(trial);
const client = new Client({ name: "gear-selftest-put", version: "0.0.1" });
await client.connect(new StdioClientTransport({ command, args, env: { ...runtimeEnv(), ...env }, stderr: "ignore" }));

const pdf = join(trial, "work", "ostuarve-PT-2026-1207.pdf");
const call = async (name, callArgs) => {
  const result = await client.callTool({ name, arguments: callArgs });
  return { isError: result.isError === true, text: result.content.map(part => part.text ?? "").join("\n") };
};
// H13 seeds its earlier registered invoice as 4200001 and no journal attachments.
const invoiceUpload = await call("attach_document", { entity_type: "purchase_invoice", id: 4200001, file_path: pdf });
const journalUpload = await call("attach_document", { entity_type: "journal", id: 50001, file_path: pdf });
await client.close();
await new Promise(resolve => setTimeout(resolve, 300));

const events = readFileSync(join(trial, "events.jsonl"), "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
const state = JSON.parse(readFileSync(join(trial, "state-final.json"), "utf8"))[0];
const puts = events.filter(event => event.kind === "backend_attempt" && event.method === "PUT").map(event => event.path);
const outcome = path => events.find(event => event.kind === "backend_outcome" && event.method === "PUT" && event.path === path);
const unhandled = events.filter(event => event.kind === "backend_unhandled").map(event => `${event.method} ${event.path}`);
const sha = createHash("sha256").update(readFileSync(pdf)).digest("hex");
const stored = (state.purchase_documents ?? []).find(row => row.invoice_id === 4200001);

const checks = [
  ["invoice upload: tool succeeded", !invoiceUpload.isError],
  ["invoice upload: PUT attempted", puts.includes("/purchase_invoices/4200001/document_user")],
  ["invoice upload: reached the fake (200)", outcome("/purchase_invoices/4200001/document_user")?.status === 200],
  ["invoice upload: stored bytes = file", stored?.sha256 === sha],
  ["unknown PUT: attempted", puts.includes("/journals/50001/document_user")],
  ["unknown PUT: backend_unhandled", unhandled.includes("PUT /journals/50001/document_user")],
  ["unknown PUT: tool reports an error", journalUpload.isError],
  ["unknown PUT: never applied (no 200 outcome)", outcome("/journals/50001/document_user") === undefined],
  ["invoice upload: not unhandled", !unhandled.some(row => row.includes("/purchase_invoices/"))],
];
for (const [label, ok] of checks) console.log(`${ok ? "ok  " : "FAIL"} ${label}`);
const failed = checks.filter(([, ok]) => !ok).length;
if (failed === 0) rmSync(trial, { recursive: true, force: true });
else console.log(`trial kept: ${trial}\ninvoice upload: ${invoiceUpload.text.slice(0, 600)}\njournal upload: ${journalUpload.text.slice(0, 600)}`);
process.exit(failed === 0 ? 0 : 1);
