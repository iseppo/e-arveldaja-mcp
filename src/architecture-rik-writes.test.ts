import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { moduleFiles } from "../scripts/architecture-ast.js";
import { rikWriteViolations } from "../scripts/check-rik-writes.js";

it("routes production RIK mutations through the writer", () => {
  const files = moduleFiles("src", ".ts");
  expect(files).toContain("api/rik-write.ts");
  expect(files.flatMap(file => rikWriteViolations(file, readFileSync(join("src", file), "utf8")))).toEqual([]);
});

it.each([
  "httpClient['sendRequest']('/journals', {method:'POST'})",
  "function f(h: HttpClient | null) { h?.post }",
  "function f(h: Readonly<HttpClient>) { h.patch }",
  "function f(h: Pick<HttpClient, 'post'>) { const {post} = h }",
  "function f({post: send}: HttpClient) { send('/transactions', {}) }",
  "const f = ({patch}: Pick<HttpClient, 'patch'>) => patch",
  "function f(h: HttpClient & Trace) { h.delete }",
  "function f(h: (HttpClient | null)) { h?.['sendRequest'] }",
  "function f(h: HttpClient) { const {futureWrite} = h }",
  "function f(h: Transport) { h.post } type Transport = Pick<HttpClient, 'post'>",
  "function f(h: HttpClient) { const {get, ...rest} = h; rest.post }",
  "this.client.post('/journal', {})",
  "this.client?.['patch']?.('/journal', {})",
  "const send = this.client[`request`].bind(this.client)",
  "const {delete: remove} = (this.client! as HttpClient)",
  "const a = this.client; let b; b = a; b[method](path)",
  "const x = this.client; ({['request']: send} = x)",
  "const {client: transport} = this; transport.delete('/journals/2')",
  "const {client: {post: send}} = this",
  "import type { HttpClient as H } from '../http-client.js'; function run(h: H) { return h.delete }",
  "function run(httpClient: HttpClient) { const clientAlias = httpClient; return clientAlias.patch }",
  "class Adapter { constructor(private raw: HttpClient) {} bypass() { return this.raw.delete } }",
  "class Adapter { constructor(c: HttpClient) { this.transport = c } bypass() { return this.transport.post } }",
  "const send = (transport as HttpClient).patch",
  "new HttpClient(config)",
  "import {HttpClient as H} from '../http-client.js'; new H(config)",
  "import * as net from '../http-client.js'; new net.HttpClient(config)",
  "export * from '../http-client.js'",
  "import {resourceWriter as send} from './rik-write.js'",
  "export {resourceWriter} from './rik-write.js'",
  "await import('./rik-write.js')",
  "require('./rik-write.js')",
])("rejects transport access outside the adapters: %s", source => {
  expect(rikWriteViolations("api/example.ts", source).length).toBeGreaterThan(0);
});

it("allows resource deletes and reads without granting the rebuild a general write exemption", () => {
  expect(rikWriteViolations("api/example.ts", `
    import { HttpError, type HttpClient } from "../http-client.js";
    const snapshot = client.get("/journals");
    cache.delete(key);
    const seen = new Set();
    seen.delete(key);
    const customer = record.client;
    customer.is_active;
    api.journals.delete(id);
    const text = "this.client.patch()"; // client.post
  `)).toEqual([]);
  expect(rikWriteViolations("lightyear/rebuild.ts",
    "class GetOnlyHttpClient extends HttpClient { request() { return super.request(path, {method: 'POST'}) } }"
  )).toHaveLength(1);
  expect(rikWriteViolations("lightyear/rebuild.ts",
    "class GetOnlyHttpClient extends HttpClient { request(path, options) { return super.request(path, options) } }"
  )).toHaveLength(1);
});
