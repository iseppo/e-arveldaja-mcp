import { PassThrough } from "node:stream";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reportOversizedStdioMessage } from "./inline-input-limit.js";

async function connected() {
  const stdin = new PassThrough();
  const transport = new StdioServerTransport(stdin, new PassThrough());
  const server = new Server({ name: "probe", version: "1" });
  const serverError = vi.fn();
  server.onerror = serverError;
  const written = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  reportOversizedStdioMessage(transport);
  await server.connect(transport);
  return { stdin, written, serverError };
}

describe("reportOversizedStdioMessage", () => {
  afterEach(() => vi.restoreAllMocks());

  it("writes one stderr line when a message exceeds the SDK's buffer", async () => {
    const { stdin, written, serverError } = await connected();
    stdin.write(Buffer.alloc(10 * 1024 * 1024 + 1, "a"));
    expect(written).toHaveBeenCalledOnce();
    expect(String(written.mock.calls[0]![0])).toMatch(/^[^\n]*10 MiB stdio limit[^\n]*\n$/);
    expect(serverError).toHaveBeenCalledOnce();
  });

  it("stays silent on other transport errors", async () => {
    const { stdin, written, serverError } = await connected();
    stdin.write("not json\n");
    expect(serverError).toHaveBeenCalledOnce();
    expect(written).not.toHaveBeenCalled();
  });
});
