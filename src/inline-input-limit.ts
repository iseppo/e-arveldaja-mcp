import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

/**
 * The SDK's stdio read buffer stops at 10 MiB, about 7.5 MiB of file once
 * base64-encoded. It closes the transport before any tool runs, so inline
 * input cannot be refused: the descriptions state the limit instead.
 */
export const INLINE_INPUT_LIMIT_NOTE = "Inline max ~7 MB.";

/** Says why the server is about to exit. Call before `connect`, which keeps this handler. */
export function reportOversizedStdioMessage(transport: Transport): void {
  transport.onerror = (error) => {
    if (!error.message.startsWith("ReadBuffer exceeded maximum size")) return;
    process.stderr.write(
      "e-arveldaja MCP server: an incoming message exceeded the 10 MiB stdio limit, so the connection is closing. " +
      "Keep inline file content under about 7 MB; give larger files as an absolute path on the server.\n",
    );
  };
}
