// Preloaded (node --import) into every spawned server except the opt-in live
// one. The first tool outside the setup and connection groups resolves the
// company name with a hidden GET /invoice_info, so without this a test that
// only reads a local file waits for the real demo API: about 49 s when that is
// unreachable (four 10 s connection attempts and the pauses between them).
//
// Answers what the API answers to the synthetic key, and records each request
// so that the test can tell that the server sent nothing anywhere else.
import { appendFileSync } from "node:fs";

globalThis.fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  appendFileSync(process.env.OFFLINE_FETCH_LOG, `${init?.method ?? "GET"} ${url}\n`);
  return new Response(JSON.stringify({ messages: ["Unauthorized"] }), {
    status: 401,
    headers: { "content-type": "application/json" },
  });
};
