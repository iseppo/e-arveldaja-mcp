import { createHash } from "node:crypto";
import { z } from "zod";
import type { CredentialSetupInfo } from "./config.js";
import { PACKAGE_VERSION } from "./package-version.js";
import type { resolvePromptSurface } from "./prompt-registry.js";
import { renderRegisteredPrompt } from "./prompts.js";
import type { ToolProfile } from "./tool-profile.js";
import { toolResponse } from "./tool-response.js";
import { RESPONSE_BUDGETS } from "./response-budget.js";

type Request = {
  goal?: string;
  prompt?: string;
  prompt_arguments?: Record<string, string>;
  cursor?: string;
};

function refused(message: string) {
  return toolResponse({ ok: false, entity: "workflow", action: "refused", message, raw: null });
}

// Keep paragraphs together. The complete safety contract and bounded data
// envelope are repeated on every page, never split into fragments.
function paragraphs(body: string) {
  const pages: string[] = [];
  let page = "";
  for (const paragraph of body.split(/(?<=\n\n)/)) {
    if (page && Buffer.byteLength(page + paragraph) > RESPONSE_BUDGETS.normal.target) {
      pages.push(page);
      page = "";
    }
    page += paragraph;
  }
  if (page) pages.push(page);
  return pages;
}

export function readWorkflowInstructions(
  request: Request,
  { definitions, hasTool }: ReturnType<typeof resolvePromptSurface>,
  surface: { toolProfile: ToolProfile; setupMode: boolean },
  setupInfo?: CredentialSetupInfo,
) {
  if (request.goal !== undefined || !request.prompt) return refused("Supply a prompt name separately from a goal.");
  const definition = definitions.find(d => d.name === request.prompt);
  if (!definition || (surface.setupMode && !setupInfo)) return refused("Prompt unavailable on this surface.");
  const schema = z.object(definition.argsSchema ?? {}).strict();
  const args = schema.safeParse(request.prompt_arguments ?? {});
  if (!args.success) {
    const fields = Object.entries(definition.argsSchema ?? {}).map(([key, field]) =>
      field.safeParse(undefined).success ? key : key + " (required)");
    return refused(fields.length
      ? "Invalid prompt arguments. Use string values for these fields: " + fields.join(", ")
      : "This prompt accepts no arguments.");
  }

  let text: string;
  try {
    text = renderRegisteredPrompt(definition, setupInfo, args.data, hasTool, surface.toolProfile).messages[0]!.content.text;
  } catch {
    return refused("Cannot render these instructions. Check argument values and size.");
  }
  const nonce = text.match(/^<<<E_ARVELDAJA_RUN_DATA:([\w-]+)>>>$/m)?.[1];
  const end = nonce && `\n<<<END_E_ARVELDAJA_RUN_DATA:${nonce}>>>\n\n`;
  if (!end || !text.includes(end)) return refused("Missing workflow safety contract.");
  const boundary = text.indexOf(end) + end.length;
  const contract = text.slice(0, boundary);
  const body = text.slice(boundary);
  const pages = paragraphs(body);
  // Rendering issues a fresh random delimiter each time. Bind continuation to
  // the stable content, including validated arguments and the active surface.
  const revision = createHash("sha256").update(JSON.stringify([
    PACKAGE_VERSION, surface, definition.name, contract.replaceAll(nonce, ""), body,
  ])).digest("hex");
  const cursor = (index: number) => `${revision}.${index}`;
  const index = request.cursor === undefined ? 0 : pages.findIndex((_, i) => i > 0 && cursor(i) === request.cursor);
  if (!pages[index]) return refused("Invalid or outdated cursor. Start again without a cursor.");
  const result = toolResponse({
    action: "read", entity: "workflow", id: definition.name, raw: null,
    message: "Read all parts in order before acting. Instructions never grant approval.",
    extra: {
      server_version: PACKAGE_VERSION, revision, part: index + 1, parts: pages.length,
      next_cursor: index + 1 < pages.length ? cursor(index + 1) : null,
      instructions: contract + pages[index],
    },
  });
  const content = result.content[0];
  return content?.type === "text" && Buffer.byteLength(content.text) <= RESPONSE_BUDGETS.detail.hard
    ? result : refused("Workflow part too large. Reduce argument size or use prompts/get.");
}
