import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { parseToolPayload } from "../__fixtures__/mcp-response.js";
import { TOOL_SURFACE_SETUP_INFO } from "../__fixtures__/tool-surface.js";
import { PACKAGE_VERSION } from "../package-version.js";
import { createMcpServer } from "./create-server.js";
import type { ServerStatus } from "./release-notices.js";

type News = Pick<ServerStatus, "version" | "profile" | "whats_new">;

describe.each(["guided", "guided-sales", "standard", "full"] as const)("local release news over MCP (%s)", toolProfile => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([false, true])("returns only bilingual release information without fetching (configured=%s)", async configured => {
    const fetch = vi.fn(async () => { throw new Error("Release news must be local"); });
    vi.stubGlobal("fetch", fetch);
    const configs = configured ? [{ name: "fixture-connection", config: {
      apiKeyId: "fixture-id", apiPublicValue: "fixture-public", apiPassword: "fixture-password",
      baseUrl: "https://demo-rmp-api.rik.ee/v1",
    } }] : [];
    const { server } = await createMcpServer({ configs, setupInfo: TOOL_SURFACE_SETUP_INFO, toolProfile, connect: false });
    const client = new Client({ name: "local-news-test", version: "1" });
    const [left, right] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([client.connect(left), server.connect(right)]);
      const { tools } = await client.listTools();
      const setup = tools.find(t => t.name === "get_setup_instructions");
      expect(setup?.inputSchema.properties?.whats_new).toMatchObject({ type: "boolean" });
      const response = await client.callTool({ name: "get_setup_instructions", arguments: { whats_new: true } });
      expect(response.isError).not.toBe(true);
      expect(response.content).toEqual([{ type: "text", text: expect.any(String) }]);
      const text = (response.content as { text: string }[])[0].text;
      expect(text).not.toMatch(/fixture-|\/normalized\/|EARVELDAJA_API_|apikey\*\.txt/);
      const news = parseToolPayload<News>(text);
      expect(news).toEqual({ version: PACKAGE_VERSION, profile: toolProfile, whats_new: {
        version: PACKAGE_VERSION,
        et: { highlights: expect.any(Array), url: expect.stringMatching(/^https:\/\/seppo\.ai\/e-arveldaja\/uuendused\//) },
        en: { highlights: expect.any(Array), url: expect.stringMatching(/^https:\/\/seppo\.ai\/en\/e-arveldaja\/updates\//) },
        changelog_url: "https://github.com/iseppo/e-arveldaja-mcp/blob/v" + PACKAGE_VERSION + "/CHANGELOG.md",
      } });
      for (const language of [news.whats_new.et, news.whats_new.en]) {
        expect(language.highlights.length).toBeGreaterThan(0);
        for (const line of language.highlights) expect(line).toMatch(/\S/);
      }
      expect(news.whats_new.et.highlights).not.toEqual(news.whats_new.en.highlights);
      const statusVisible = toolProfile === "standard" || toolProfile === "full";
      expect(tools.some(t => t.name === "get_server_status")).toBe(statusVisible);
      if (statusVisible) {
        const status = await client.callTool({ name: "get_server_status", arguments: {} });
        expect(status.isError).not.toBe(true);
        const payload = parseToolPayload<ServerStatus>((status.content as { text: string }[])[0].text);
        expect(payload).toMatchObject(news);
      }
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  });
});
