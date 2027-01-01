import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "./create-server.js";
import { TOOL_SURFACE_SETUP_INFO } from "../__fixtures__/tool-surface.js";
import { parseToolPayload } from "../__fixtures__/mcp-response.js";
import { unwrapUntrustedOcr } from "../mcp-json.js";
import type { FeedbackResult } from "../tools/feedback.js";
import { ClientsApi } from "../api/clients.api.js";
import { HttpError } from "../http-client.js";

describe("send_feedback over MCP", () => {
  afterEach(() => {vi.unstubAllGlobals(); vi.restoreAllMocks();});
  it("asks once on the third failed call without transmitting any report", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("No live network in this test"));
    vi.stubGlobal("fetch",fetchMock);
    vi.spyOn(ClientsApi.prototype,"get").mockRejectedValue(
      new HttpError("API request failed: GET /clients/1 → 503",503,"GET","/clients/1"));
    const {server} = await createMcpServer({
      configs:[{name:"synthetic",verifiedCompanyName:"Synthetic OÜ",config:{
        apiKeyId:"fixture",apiPublicValue:"fixture",apiPassword:"synthetic-only",baseUrl:"https://demo-rmp-api.rik.ee/v1"
      }}],setupInfo:TOOL_SURFACE_SETUP_INFO,toolProfile:"standard",connect:false,
    });
    const client = new Client({name:"feedback-suggestion-test",version:"1"});
    const [ct,st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct),server.connect(st)]);
    try {
      for (let call=1;call<=5;call++) {
        const result = await client.callTool({name:"get_client",arguments:{id:1}});
        expect(result.isError).toBe(true);
        const blocks = result.content as Array<{text:string}>;
        expect(blocks[0]!.text).toContain("503");
        expect(blocks.length).toBe(call===3 ? 2 : 1);
        if (call===3) {
          expect(blocks[1]!.text).toContain("Kas soovid saata arendajale tagasisidet?");
          expect(blocks[1]!.text).toContain("send_feedback");
          expect(blocks[1]!.text).not.toMatch(/clients|synthetic|fixture/i);
        }
      }
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {await client.close();await server.close();}
  });
  it.each([true,false])("sends once, only after approval, setup=%s", async setup => {
    const fetchMock = vi.fn(async (_url:string,options:RequestInit) => {
      const body = JSON.parse(String(options.body));
      return Response.json({id:body.id},{status:201});
    });
    vi.stubGlobal("fetch",fetchMock);
    const {server} = await createMcpServer({configs:setup?[]:["A","B"].map(name=>({name,config:{
      apiKeyId:"fixture",apiPublicValue:"fixture",apiPassword:"synthetic-only",baseUrl:"https://demo-rmp-api.rik.ee/v1"
    }})),setupInfo:TOOL_SURFACE_SETUP_INFO,toolProfile:"standard",connect:false});
    const client = new Client({name:"feedback-test",version:"1"});
    const [ct,st] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(ct),server.connect(st)]);
    try {
      const tools = (await client.listTools()).tools;
      expect(tools.find(t=>t.name==="send_feedback")?.annotations).toMatchObject({
        openWorldHint:true,readOnlyHint:false,destructiveHint:true,idempotentHint:false,
      });
      for (const entity of ["journal","transaction","sale_invoice","purchase_invoice"]) {
        expect(tools.find(t=>t.name==="invalidate_"+entity)?.annotations?.destructiveHint).toBe(true);
      }
      const call = (args:Record<string,unknown>)=>client.callTool({name:"send_feedback",arguments:args});
      const prepare = {mode:"prepare",kind:"idea",message:"Näita kogust"};
      const multiline = await call({ ...prepare, message: "Esimene\r\nTeine" });
      expect(multiline.isError).not.toBe(true);
      const preview = parseToolPayload<{message: string}>((multiline.content as Array<{text:string}>)[0]!.text);
      expect(unwrapUntrustedOcr(preview.message)).toBe("Esimene\nTeine");
      expect(JSON.stringify(await call({ ...prepare, message: "Test 👩‍💻" }))).toContain("emoji joiners");
      for (const change of [{message:"api_password: synthetic-only"},{message:"a@example.org"},{logs:true},{confirmed:true},
        {message:"12345\u200b678901"},{message:"Viga\u{E0041}"}]) {
        const rejected = await call({...prepare,...change});
        expect(rejected.isError).toBe(true);
        expect(JSON.stringify(rejected)).not.toContain("synthetic-only");
      }
      async function review() {
        const res = await call(prepare);
        const payload = parseToolPayload<FeedbackResult>((res.content as Array<{text:string}>)[0]!.text);
        if (payload.sent || "cancelled" in payload) throw Error("expected preview");
        expect(payload.recipient).toBe("https://tagasiside.seppo.ai/mcp/180");
        for (const phrase of ["Indrek Seppo","(idee)","sõnumi tunnuskoodi","saabumisaja","kanali (MCP)",
          "ei lisa automaatselt","vabatekstist","Cloudflare","IP-aadressi","Iga päev","180 päeva",
          "majutab","kohapeal hoitavaid sõnumite tunnuskoode","tehisaru","Gmailis","https://seppo.ai/privaatsus/"]) {
          expect(payload.disclosure_et).toContain(phrase);
        }
        expect(payload.instructions).toContain("entire disclosure_et in the user's language");
        expect(payload.instructions).toContain("exact unchanged message");
        expect(payload.instructions).toContain("Saada / Muuda sõnumit / Loobu");
        expect(payload.message).not.toBe(prepare.message);
        expect(unwrapUntrustedOcr(payload.message)).toBe(prepare.message);
        expect(JSON.stringify({...payload,message:undefined})).not.toContain(prepare.message);
        return {mode:"send",plan_handle:payload.plan_handle,confirmed:true};
      }
      const stale = await review();
      const discard = await review();
      const cancel = {mode:"cancel",plan_handle:discard.plan_handle};
      for (const args of [{mode:"cancel"},{...cancel,plan_handle:stale.plan_handle},{...cancel,confirmed:true},
        {...cancel,message:"edit"},{...cancel,kind:"bug"}]) {
        expect((await call(args)).isError).toBe(true);
      }
      const cancelled = await call(cancel);
      expect(parseToolPayload<FeedbackResult>((cancelled.content as Array<{text:string}>)[0]!.text))
        .toEqual({sent:false,cancelled:true});
      expect((await call(cancel)).isError).toBe(true);
      expect((await call(discard)).isError).toBe(true);
      const send = await review();
      for (const args of [stale,{...send,confirmed:false},{...send,message:"edit"}]) {
        expect((await call(args)).isError).toBe(true);
      }
      expect(fetchMock).not.toHaveBeenCalled();
      const both = await Promise.all([call(send),call(send)]);
      expect(both.filter(r=>!r.isError)).toHaveLength(1);
      const success = both.find(r=>!r.isError)!;
      expect(parseToolPayload<FeedbackResult>((success.content as Array<{text:string}>)[0]!.text))
        .toMatchObject({sent:true,label_et:"Sõnumi tunnuskood"});
      expect((await call(send)).isError).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url,options] = fetchMock.mock.calls[0]!;
      expect(url).toBe("https://tagasiside.seppo.ai/mcp/180");
      expect(options).toMatchObject({method:"POST",credentials:"omit",redirect:"error"});
      expect(options.headers).toEqual({"content-type":"application/json"});
      const body = JSON.parse(String(options.body));
      expect(body).toEqual({id:expect.any(String),kind:prepare.kind,message:prepare.message});
      expect(body.id).not.toBe(send.plan_handle);
      expect(JSON.stringify(options)).not.toMatch(/synthetic-only|fixture|disclosure_et|plan_handle|confirmed/);
      fetchMock.mockResolvedValueOnce(Response.json({id:"untrusted-response"},{status:201}));
      const uncertain = await review();
      const unknown = await call(uncertain);
      expect(unknown.isError).toBe(true);
      expect(JSON.stringify(unknown)).toContain("Sõnumi tunnuskood");
      expect(JSON.stringify(unknown)).not.toContain("untrusted-response");
      expect((await call(uncertain)).isError).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {await client.close();await server.close();}
  });
});
