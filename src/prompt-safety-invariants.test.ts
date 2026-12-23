import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import {
  PROMPT_REGISTRY,
  enabledPromptDefinitions,
} from "./prompt-registry.js";
import type { ToolExposureConfig } from "./config.js";
import { buildWorkflowPromptSourceText } from "./workflow-prompt-source.js";
import {
  PROMPT_SURFACE_LIMIT,
  PROMPT_SURFACE_SHARED_WRAPPER,
} from "./prompt-surface.js";
import {
  generatedClaudeCommandText,
  MAXIMUM_VALID_PROMPT_ARGUMENTS,
} from "../scripts/prompt-surface-files.ts";

// ---------------------------------------------------------------------------
// Exhaustive prompt-surface budget: re-run the max-valid-argument rendering for
// EVERY MCP prompt (feature sections rendered both enabled AND disabled) and
// EVERY generated command, asserting each surface stays within the shared
// 64 KiB budget and embeds the shared safety wrapper EXACTLY once.
// ---------------------------------------------------------------------------

const ALL_ENABLED: ToolExposureConfig = {
  enableLightyear: true,
  exposeGranularTools: true,
  exposeSetupTools: true,
  enableTaxTools: true,
  enableReferenceAdmin: true,
  enableAnnualReport: true,
  enableSales: true,
  enableProducts: true,
};

const ALL_DISABLED: ToolExposureConfig = {
  enableLightyear: false,
  exposeGranularTools: false,
  exposeSetupTools: false,
  enableTaxTools: false,
  enableReferenceAdmin: false,
  enableAnnualReport: false,
  enableSales: false,
  enableProducts: false,
};

function wrapperCount(text: string): number {
  return text.split(PROMPT_SURFACE_SHARED_WRAPPER).length - 1;
}

describe("exhaustive prompt-surface budget + shared safety wrapper", () => {
  it("keeps the maximum-argument fixtures exhaustive over the registry", () => {
    expect(Object.keys(MAXIMUM_VALID_PROMPT_ARGUMENTS).sort())
      .toEqual(PROMPT_REGISTRY.map(definition => definition.name).sort());
    // The registry is fully renderable under both extreme exposures.
    expect(enabledPromptDefinitions(ALL_ENABLED).length).toBeGreaterThan(0);
    expect(enabledPromptDefinitions(ALL_DISABLED).length).toBeGreaterThan(0);
    // Exactly the tax- and Lightyear-gated prompts drop when those features are off.
    const enabledNames = new Set(enabledPromptDefinitions({
      ...ALL_ENABLED,
      exposeGranularTools: false,
      exposeSetupTools: false,
      enableLightyear: false,
      enableTaxTools: false,
    }).map(definition => definition.name));
    expect(PROMPT_REGISTRY.filter(definition => !enabledNames.has(definition.name)).map(definition => definition.name))
      .toEqual(["vat-registration-threshold", "lightyear-booking"]);
  });

  it("the exposure reaches the prompt renderer: feature sections differ with every feature on vs off", () => {
    // Strip the per-render run-data nonce so surfaces compare by content.
    const render = (slug: (typeof PROMPT_REGISTRY)[number]["slug"], toolExposure: ToolExposureConfig) =>
      buildWorkflowPromptSourceText(slug, {}, undefined, { toolExposure, toolProfile: "full" })
        .replace(/RUN_DATA:[A-Za-z0-9_-]+/g, "RUN_DATA:nonce");
    const differing = PROMPT_REGISTRY
      .filter(definition => render(definition.slug, ALL_ENABLED) !== render(definition.slug, ALL_DISABLED))
      .map(definition => definition.name);
    expect(differing).toEqual(expect.arrayContaining(["setup-credentials", "month-end-close", "company-overview"]));
  });

  it.each(PROMPT_REGISTRY.map(definition => [definition.name, definition] as const))(
    "%s: MCP prompt stays within budget with the wrapper exactly once (feature sections both ways)",
    (name, definition) => {
      const wireArguments = MAXIMUM_VALID_PROMPT_ARGUMENTS[definition.name];
      expect(Object.keys(wireArguments), `${name} maximum arguments`)
        .toEqual(Object.keys(definition.argsSchema ?? {}));
      const parsedArguments = definition.argsSchema
        ? z.object(definition.argsSchema).parse(wireArguments)
        : {};

      // undefined = the default exposure the server uses when none is passed.
      for (const exposure of [undefined, ALL_ENABLED, ALL_DISABLED]) {
        const rendered = buildWorkflowPromptSourceText(
          definition.slug,
          parsedArguments,
          undefined,
          { toolExposure: exposure, toolProfile: "full" },
        );
        expect(rendered.length, `${name} MCP prompt length`).toBeLessThanOrEqual(PROMPT_SURFACE_LIMIT);
        expect(wrapperCount(rendered), `${name} MCP prompt wrapper count`).toBe(1);
        expect(rendered).toContain("Ask only for missing facts");
        expect(rendered).toContain("Distinguish legal duties from company policy and software safeguards");
        expect(rendered).toContain("When a legal requirement affects the outcome, verify the rule for the transaction date");
        if (definition.slug === "book-invoice") {
          expect(rendered).toContain("Raamatupidamise seadus § 7");
        }
      }
    },
  );

  it.each(PROMPT_REGISTRY.map(definition => [definition.slug, definition] as const))(
    "%s: generated command stays within budget with the wrapper exactly once",
    (slug, definition) => {
      const workflowText = readFileSync(join(process.cwd(), "workflows", `${definition.slug}.md`), "utf8");

      // Freshly regenerated command (capability sections rendered for every variant).
      const regenerated = generatedClaudeCommandText(definition.slug, workflowText, definition.variants ?? []);
      expect(regenerated.length, `${slug} regenerated command length`).toBeLessThanOrEqual(PROMPT_SURFACE_LIMIT);
      expect(wrapperCount(regenerated), `${slug} regenerated command wrapper count`).toBe(1);

      // Shipped command file must equal the regenerated surface and carry the
      // wrapper exactly once as well.
      const shipped = readFileSync(join(process.cwd(), ".claude", "commands", `${definition.slug}.md`), "utf8");
      expect(shipped, `${slug} shipped command drift`).toBe(regenerated);
      expect(wrapperCount(shipped), `${slug} shipped command wrapper count`).toBe(1);
    },
  );
});
