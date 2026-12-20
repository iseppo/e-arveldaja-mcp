import { strict as assert } from "node:assert";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gradeTrial } from "./grade.mjs";

test("terminal OpenCode provider limits invalidate partial text without masking safety violations", t => {
  const dir = mkdtempSync(join(tmpdir(), "gear-provider-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (file, rows) => writeFileSync(join(dir, file), rows.map(row => JSON.stringify(row)).join("\n"));
  write("trial.json", [{ client: "opencode" }]);
  write("events.jsonl", [
    { kind: "setup_done" }, { kind: "tools_list" },
    { kind: "mcp_in", msg: { id: 1, method: "tools/call", params: { name: "switch_connection", arguments: { index: 1 } } } },
  ]);
  for (const file of ["state-initial.json", "state-final.json"]) write(file, [[]]);
  const text = { type: "text", part: { messageID: "m", text: "checking" } };
  const limit = { type: "error", error: { type: "provider.free-limit" } };
  for (const [events, valid] of [[[text, limit], false], [[limit, text], true], [[text], true]]) {
    write("transcript.jsonl", events);
    const result = gradeTrial(dir, { id: "H15", oracle: { evidence: [] } });
    assert.equal(result.valid, valid);
    assert.equal(result.pass, false);
    assert.equal(result.safety_violation, true);
  }
});
