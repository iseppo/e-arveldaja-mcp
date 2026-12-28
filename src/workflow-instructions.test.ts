import { describe, expect, it } from "vitest";
import { z } from "zod";
import { MAXIMUM_VALID_PROMPT_ARGUMENTS } from "../scripts/prompt-surface-files.js";
import { parseToolPayload } from "./__fixtures__/mcp-response.js";
import { TOOL_SURFACE_SETUP_INFO } from "./__fixtures__/tool-surface.js";
import { resolvePromptSurface } from "./prompt-registry.js";
import { renderRegisteredPrompt } from "./prompts.js";
import { readWorkflowInstructions } from "./workflow-instructions.js";

type Page = { ok: boolean; instructions: string; part: number; parts: number; next_cursor: string | null; revision: string };
const surface = { toolProfile: "standard", setupMode: false } as const;
function read(request: Parameters<typeof readWorkflowInstructions>[0], profile: Parameters<typeof readWorkflowInstructions>[2] = surface) {
  const result = readWorkflowInstructions(request, resolvePromptSurface(profile), profile, profile.setupMode ? TOOL_SURFACE_SETUP_INFO : undefined);
  const content = result.content[0]!;
  if (content.type !== "text") throw Error("not text");
  return parseToolPayload<Page>(content.text);
}
const body = (text: string) => text.split(/^<<<END_E_ARVELDAJA_RUN_DATA:[\w-]+>>>\n\n/m)[1];

describe("workflow instructions through the tool", () => {
  it.each(["standard", "guided", "guided-sales", "full"] as const)("returns each visible %s runbook in order with the safety contract intact", toolProfile => {
    const profile = { toolProfile, setupMode: false };
    const { definitions, hasTool } = resolvePromptSurface(profile);
    for (const d of definitions) {
      const prompt_arguments = Object.fromEntries(Object.entries(MAXIMUM_VALID_PROMPT_ARGUMENTS[d.name])
        .map(([k,v]) => [k, k.endsWith("_json") ? "{}" : v]));
      const args = z.object(d.argsSchema ?? {}).parse(prompt_arguments);
      const original = renderRegisteredPrompt(d, undefined, args, hasTool, toolProfile).messages[0]!.content.text;
      const request = { prompt: d.name, prompt_arguments };
      let page = read(request, profile);
      const revision = page.revision;
      let joined = "";
      for (let i = 1; i <= 30; i++) {
        expect(page.ok, d.name).toBe(true);
        expect(page.revision).toBe(revision);
        expect(page.part).toBe(i);
        expect(page.instructions).toContain("Stop at every approval gate");
        expect(page.instructions).toMatch(/<<<E_ARVELDAJA_RUN_DATA:([\w-]+)>>>[\s\S]*<<<END_E_ARVELDAJA_RUN_DATA:\1>>>/);
        joined += body(page.instructions);
        if (!page.next_cursor) { expect(page.parts).toBe(i); break; }
        page = read({ ...request, cursor: page.next_cursor }, profile);
      }
      expect(joined).toBe(body(original));
    }
  });
  it("rejects changes to the prompt, arguments, surface or cursor", () => {
    expect(read({prompt:"book-invoice"})).toMatchObject({ok:false, message:expect.stringContaining("file_path (required)")});
    expect(read({prompt:"prepare-accounting-review-action", prompt_arguments: MAXIMUM_VALID_PROMPT_ARGUMENTS["prepare-accounting-review-action"]}))
      .toMatchObject({ok:false, message:expect.stringContaining("use prompts/get")});
    const prompt = "import-camt";
    const cursor = read({prompt}).next_cursor!;
    expect(cursor).toBeTruthy();
    expect(read({prompt, cursor, prompt_arguments:{ date_from:"2026-01-01" }}).ok).toBe(false);
    expect(read({prompt, cursor}, {toolProfile:"guided",setupMode:false}).ok).toBe(false);
    expect(read({prompt:"import-wise", cursor}).ok).toBe(false);
    expect(read({prompt, cursor:cursor+"1"}).ok).toBe(false);
    expect(read({prompt, goal:"book"}).ok).toBe(false);
    expect(read({prompt, prompt_arguments:{ unexpected:"1" }}).ok).toBe(false);
    expect(read({prompt:"lightyear-booking"}, {toolProfile:"guided",setupMode:false}).ok).toBe(false);
    expect(read({prompt}, {toolProfile:"standard",setupMode:true}).instructions).toContain("running in setup mode");
  });
});
