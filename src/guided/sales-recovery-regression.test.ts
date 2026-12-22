import { describe, expect, it, vi } from 'vitest';
import { invoiceSeries } from '../__fixtures__/invoice-series.js';
import { registerManageSaleInvoiceTool } from './manage-sale-invoice.ts';
import { SaleInvoicesApi } from '../api/sale-invoices.api.ts';
import { HttpError } from '../http-client.ts';
import { MutationIndeterminateError } from '../mutation-outcome.js';
import { captureSaleCreateScope, saleCreateIntent, saleCreateRecoveryFor, saleLedgerScope } from '../sales/create-recovery.js';
import { createTestRuntimeSafetyContext } from '../__fixtures__/runtime-safety.ts';
import { parseMcpResponse } from '../mcp-json.ts';
import { registerRunAccountingReportTool } from './run-accounting-report.ts';
import { registerAgingTools } from '../tools/aging-analysis.ts';
vi.mock('../audit-log.ts', () => ({ logAudit: vi.fn() }));

async function salesFixture(failureMode: string, responseId?: unknown, existing = false) {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ok:false, headers:{get:()=> '0'},text:async()=>''}));
  const committed: any[] = [];
  const clients: any[] = [];
  if (existing) clients.push({id:77,name:'New Buyer OÜ',code:'17133416',cl_code_country:'EST',is_deleted:false,is_client:true,is_supplier:false});
  const account=(id:number,name:string,balance_type:string,account_type_est:string,is_vat_account=false)=>({id,name_est:name,name_eng:name,balance_type,account_type_est,account_type_eng:account_type_est,is_valid:true,allows_dimensions:false,allows_deactivation:true,is_vat_account,is_fixed_asset:false,transaction_in_bindable:true,transaction_out_bindable:true,transaction_in_user_bindable:true,transaction_out_user_bindable:true,cl_account_groups:[],default_disabled:false,is_product_account:false});
  const accounts=[account(1210,'Nõuded ostjate vastu','D','Varad'),account(3100,'Teenuste müük','C','Tulud'),account(2510,'Müügi käibemaks','C','Kohustused',true)];
  const article={id:7,name_est:'Teenuste müük 24%',name_eng:'Services 24%',group_est:'Müük',group_eng:'Sales',accounts_id:3100,vat_accounts_id:2510,vat_rate:24,vat_type:1,is_valid:true,start_date:'2025-07-01',cl_account_groups:[]};
  const product={id:9,name:'Consulting service',code:'CONSULT',cl_sale_articles_id:7,sale_accounts_id:3100,sales_price:100,unit:'h',is_deleted:false};
  const post = vi.fn(async (_path:string, body: any) => {
   expect(_path).toBe('/sale_invoices');
   expect(body).toMatchObject({sale_invoice_type:'INVOICE',cl_templates_id:1,cl_currencies_id:'EUR',cl_countries_id:'EST',receivable_accounts_id:1210,number_prefix:'ARV',number_suffix:'7',create_date:'2026-10-18',journal_date:'2026-10-18',term_days:14,net_price:100,vat20_price:24,gross_price:124,base_net_price:100,base_vat20_price:24,base_gross_price:124});
   expect(body.client).toBeUndefined();
   expect(body.items).toEqual([{products_id:product.id,cl_sale_articles_id:article.id,sale_accounts_id:article.accounts_id,vat_accounts_id:article.vat_accounts_id,vat_rate:article.vat_rate,custom_title:'Consulting service',amount:1,unit:'h',unit_net_price:100,total_net_price:100,base_total_net_price:100,vat_amount:24,discount_percent:0,discount_amount:0}]);
   expect(body.items[0].amount*body.items[0].unit_net_price).toBe(body.net_price);
   expect(body.items[0].total_net_price*body.items[0].vat_rate/100).toBe(body.vat20_price);
   expect(body.net_price+body.vat20_price).toBe(body.gross_price);
   expect(clients.find(c=>c.id===body.clients_id)).toMatchObject({name:'New Buyer OÜ',code:'17133416',cl_code_country:'EST',is_deleted:false});
   const id=500+committed.length;
   committed.push({ id, status:'PROJECT', ...body });
   if(committed.length>1)return {code:201,messages:[],created_object_id:id};
   if(failureMode==='network')throw new HttpError('response lost after backend commit', 'network', 'POST', '/sale_invoices');
   if(failureMode==='generic')throw new Error('unknown POST result');
   if(failureMode==='500'||failureMode==='408')throw new HttpError('ambiguous backend failure',Number(failureMode),'POST','/sale_invoices');
   if(failureMode==='indeterminate')throw new MutationIndeterminateError({operation:'create',entity:'sale_invoice',businessKey:'invoice intent',affectedCaches:['/sale_invoices'],cause:new Error('unknown commit'),nextAction:'Read invoices'});
   if(failureMode==='decoder')return {code:201,messages:[],get created_object_id(){throw new Error('response decoder failed after commit');}};
   return {code:201,messages:[],created_object_id:responseId};
  });
  const namespace = `control-probe-${Math.random()}`;
  const http:any = { post, getCacheNamespace:()=> namespace, get: vi.fn(async (path:string) => path === '/sale_invoices' ? {current_page:1,total_pages:1,items:committed} : committed.find(i=>path === `/sale_invoices/${i.id}`)) };
  const deactivate = vi.fn(async (id:number)=>{clients.find(c=>c.id===id).is_deleted=true;return {};});
  const api:any = {
   saleInvoices:new SaleInvoicesApi(http),
   readonly:{getInvoiceSeries:async()=>[invoiceSeries()],getAccounts:async()=>accounts, getAccountDimensions:async()=>[],getSaleArticles:async()=>[article], getVatInfo:async()=>({vat_number:'EE123456789',tax_refnumber:'12345678'}),getInvoiceInfo:async()=>({invoice_company_name:'Seller OÜ'})},
   products:{get:async(id:number)=>id===product.id?product:undefined},
   clients:{invalidateListCache:vi.fn(),listAll:async()=>clients.map(c=>({...c})),create:async(body:any)=>{const id=77+clients.length;clients.push({id,...body,is_deleted:false});return {created_object_id:id};},get:async(id:number)=>clients.find(c=>c.id===id),deactivate},
  };
  const server:any={registerTool:vi.fn()};
  const runtime = createTestRuntimeSafetyContext();
  registerManageSaleInvoiceTool(server,api,runtime);
  const handler=server.registerTool.mock.calls.find((c:any)=>c[0]==='manage_sale_invoice')[2];
  const parse=(r:any)=>parseMcpResponse(r.content[0].text) as any;
  const payload={client:{name:'New Buyer OÜ',reg_code:'17133416',country:'EST'},sale_invoice_type:'INVOICE',cl_templates_id:1,cl_countries_id:'EST',cl_currencies_id:'EUR',receivable_accounts_id:1210,number_prefix:'ARV',number_suffix:'7',term_days:14,show_client_balance:false,create_date:'2026-10-18',journal_date:'2026-10-18',net_price:100,vat20_price:24,gross_price:124,base_net_price:100,base_vat20_price:24,base_gross_price:124,items:[{products_id:9,cl_sale_articles_id:7,sale_accounts_id:3100,vat_accounts_id:2510,vat_rate:24,custom_title:'Consulting service',amount:1,unit:'h',unit_net_price:100,total_net_price:100,base_total_net_price:100,vat_amount:24,discount_percent:0,discount_amount:0}]};
  return {handler,parse,payload,post,http,committed,clients,deactivate,runtime,api};
}

describe('public sales create transport-loss recovery', () => {
 it.each<[string, unknown]>([['network',undefined],['generic',undefined],['500',undefined],['408',undefined],['indeterminate',undefined],['decoder',undefined],['missing',undefined],['zero',0],['negative',-1],['fractional',1.5],['unsafe',Number.MAX_SAFE_INTEGER+1],['string','500']])('a committed invoice POST keeps its customer and prevents a second create (%s)', async (failureMode, responseId) => {
  const {handler,parse,payload,post,committed,deactivate} = await salesFixture(failureMode,responseId);
  const prepared=parse(await handler({mode:'prepare',action:'create',payload}));
  expect(prepared.status).toBe('ready_for_approval');
  const output=parse(await handler({mode:'execute',action:'create',payload,plan_handle:prepared.plan_handle}));
  expect(committed).toHaveLength(1);
  expect(committed[0].clients_id).toBe(77);
  expect(deactivate).not.toHaveBeenCalled();
  expect(output.category).toBe('sale_invoice_create_indeterminate');
  expect(output.retry).toBe('never');
  expect(output.mutation_may_have_occurred).toBe(true);
  expect(output.mutated_objects).toEqual([{type:'client',id:77}]);
  expect(output.recovery.related_objects).toContainEqual({type:'client',id:77});
  const retryPrepared=parse(await handler({mode:'prepare',action:'create',payload}));
  expect(retryPrepared.plan_handle).toBeUndefined();
  expect(retryPrepared.category).toBe('sale_invoice_create_indeterminate');
  expect(retryPrepared.recovery.related_objects).toContainEqual({type:'sale_invoice',id:500});
  expect(committed).toHaveLength(1);
  expect(post).toHaveBeenCalledTimes(1);
  vi.unstubAllGlobals();
 });
});

describe('public sales recovery controls', () => {
 it("cannot adopt a different service when items were supplied as JSON", async () => {
  const f = await salesFixture('network', undefined, true);
  const args = { mode: 'prepare', action: 'create', payload: { ...f.payload, items: JSON.stringify(f.payload.items) } };
  const p = f.parse(await f.handler(args));
  const failed = f.parse(await f.handler({ ...args, mode: 'execute', plan_handle: p.plan_handle }));
  const original = f.committed[0];
  f.committed.push({ ...original, id: 501, items: [{ ...original.items[0], custom_title: "Other service", products_id: 88 }] });
  const result = f.parse(await f.handler({ ...args, release_indeterminate: failed.recovery.marker, adopt_invoice_id: 501, unrelated_invoice_ids: [500] }));
  expect(result.category).toBe("invalid_recovery_release");
  expect(f.parse(await f.handler({ ...args, release_indeterminate: failed.recovery.marker, adopt_invoice_id: 500, unrelated_invoice_ids: [501] })).status).toBe("recovery_adopted");
 });

 it("requires a fresh plan when the existing inline client changes ID", async () => {
  const f = await salesFixture('network', undefined, true);
  const args = { mode: 'prepare', action: 'create', payload: f.payload };
  const p = f.parse(await f.handler(args));
  f.clients[0].id = 87;
  expect(f.parse(await f.handler({ ...args, mode: 'execute', plan_handle: p.plan_handle })).category).toBe("plan_drift");
  expect(f.post).not.toHaveBeenCalled();
 });

 it("preserves an earlier same-buyer release when another service is adopted", async () => {
  const f = await salesFixture("network", undefined, true);
  const a = { mode: "prepare", action: "create", payload: f.payload };
  const b = { ...a, payload: { ...f.payload, items: [{ ...f.payload.items[0], custom_title: "Training" }] } };
  const loseResponse = async (args: typeof a | typeof b) => {
   const prepared = f.parse(await f.handler(args));
   expect(prepared.status).toBe("ready_for_approval");
   const failed = f.parse(await f.handler({ ...args, mode: "execute", plan_handle: prepared.plan_handle }));
   return failed.recovery.marker;
  };
  const first = await loseResponse(a);
  const delayed = f.committed.pop();
  expect(f.parse(await f.handler({ ...a, release_indeterminate: first })).status).toBe("recovery_released");
  f.post.mockImplementationOnce(async (_path, body) => {
   f.committed.push({ ...body, id: 501, status: "PROJECT" });
   throw new HttpError("response lost", "network", "POST", "/sale_invoices");
  });
  const second = await loseResponse(b);
  expect(f.parse(await f.handler({ ...b, release_indeterminate: second, adopt_invoice_id: 501 })).status).toBe("recovery_adopted");
  expect(f.parse(await f.handler(a)).status).toBe("ready_for_approval");
  f.committed.push(delayed);
  const retry = f.parse(await f.handler(a));
  expect(retry.category).toBe("sale_invoice_create_indeterminate");
  expect(retry.recovery.marker).toBe(first);
  expect(f.post).toHaveBeenCalledTimes(2);
 });

 it("checks all overlapping releases when an inline retry has no explicit buyer ID", async () => {
  const f = await salesFixture('network', undefined, true);
  f.clients.push({ ...f.clients[0], id: 78 });
  const { client, ...payload } = f.payload;
  let delayed;
  for (const clients_id of [78, 77]) {
   const args = { mode: 'prepare', action: 'create', payload: { ...payload, clients_id } };
   const p = f.parse(await f.handler(args));
   const failed = f.parse(await f.handler({ ...args, mode: 'execute', plan_handle: p.plan_handle }));
   delayed = f.committed.pop();
   expect(f.parse(await f.handler({ ...args, release_indeterminate: failed.recovery.marker })).status).toBe("recovery_released");
  }
  f.clients.pop();
  f.committed.push(delayed);
  expect(f.parse(await f.handler({ mode: "prepare", action: "create", payload: f.payload })).category).toBe("sale_invoice_create_indeterminate");
  expect(f.post).toHaveBeenCalledTimes(2);
 });

 it.each(['inline','explicit'])('retains an existing client and binds the other alias (%s)', async alias => {
  const {handler,parse,payload,post,deactivate} = await salesFixture('network',undefined,true);
  const {client,...body} = payload;
  const explicit = {...body,clients_id:77};
  const first = alias === 'inline' ? payload : explicit;
  const alternate = alias === 'inline' ? explicit : payload;
  const prepared = parse(await handler({mode:'prepare',action:'create',payload:first}));
  const output = parse(await handler({mode:'execute',action:'create',payload:first,plan_handle:prepared.plan_handle}));
  expect(output.category).toBe('sale_invoice_create_indeterminate');
  expect(output.mutated_objects).toBeUndefined();
  expect(output.recovery.related_objects).toContainEqual({type:'client',id:77});
  const held = parse(await handler({mode:'prepare',action:'create',payload:alternate}));
  expect(held.plan_handle).toBeUndefined();
  expect(held.recovery.related_objects).toContainEqual({type:'sale_invoice',id:500});
  expect(deactivate).not.toHaveBeenCalled(); expect(post).toHaveBeenCalledTimes(1);
 });

 it('serializes two already prepared public handles across a pending POST', async () => {
  const f = await salesFixture('network',undefined,true);
  const p1=f.parse(await f.handler({mode:'prepare',action:'create',payload:f.payload}));
  const p2=f.parse(await f.handler({mode:'prepare',action:'create',payload:f.payload}));
  const original=f.post.getMockImplementation()! as (...args: any[]) => Promise<any>;
  let release!:()=>void; const gate=new Promise<void>(resolve=>{release=resolve;});
  let entered!:()=>void; const started=new Promise<void>(resolve=>{entered=resolve;});
  f.post.mockImplementation(async (...args:any[])=>{entered(); await gate; return original(...args);});
  const a=f.handler({mode:'execute',action:'create',payload:f.payload,plan_handle:p1.plan_handle});
  await started;
  const b=f.handler({mode:'execute',action:'create',payload:f.payload,plan_handle:p2.plan_handle});
  await Promise.resolve(); expect(f.post).toHaveBeenCalledTimes(1);
  release();
  const [ar,br]=await Promise.all([a,b]);
  expect(f.parse(ar).category).toBe('sale_invoice_create_indeterminate');
  expect(f.parse(br).category).toBe('sale_invoice_create_indeterminate');
  expect(f.post).toHaveBeenCalledTimes(1);
 });

 it('checks a late commit observed while loading the retry baseline', async () => {
  const f=await salesFixture('network',undefined,true);
  const args={mode:'prepare',action:'create',payload:f.payload};
  const execute=async (plan_handle:string)=>f.parse(await f.handler({...args,mode:'execute',plan_handle}));
  const failed=await execute(f.parse(await f.handler(args)).plan_handle);
  const saved=f.committed.splice(0);
  expect(f.parse(await f.handler({...args,release_indeterminate:failed.recovery.marker})).status).toBe('recovery_released');
  const plan=f.parse(await f.handler(args));
  const accounts=f.api.readonly.getAccounts;
  f.api.readonly.getAccounts=async()=>{f.committed.push(...saved);return accounts();};
  expect((await execute(plan.plan_handle)).category).toBe('sale_invoice_create_indeterminate');
  expect(f.post).toHaveBeenCalledTimes(1);
 });

 it('ignores pre-existing invoices and acknowledges the successful retry after release', async () => {
  const f=await salesFixture('network',undefined,true);
  f.committed.push({id:42,clients_id:77,create_date:"2026-10-18"});
  f.post.mockRejectedValueOnce(new HttpError('lost','network','POST','/sale_invoices'));
  const args={mode:'prepare',action:'create',payload:f.payload};
  const run=async()=>f.parse(await f.handler({...args,mode:'execute',plan_handle:f.parse(await f.handler(args)).plan_handle}));
  const failed=await run();
  expect(f.parse(await f.handler({...args,release_indeterminate:failed.recovery.marker})).status).toBe('recovery_released');
  expect((await run()).mutation_occurred).toBe(true);
  expect(f.parse(await f.handler({...args,payload:{...f.payload,term_days:30}})).plan_handle).toBeTruthy();
 });

 it('a create without create_date is refused at prepare, so no undated POST can need recovery', async () => {
  // GEAR S01: e-arveldaja requires create_date; the façade no longer issues a
  // plan for an undated create, so the server never assigns the date.
  const f=await salesFixture('network',undefined,true);
  const payload:Record<string,unknown>={...f.payload};
  delete payload.create_date;
  const p=f.parse(await f.handler({mode:'prepare',action:'create',payload}));
  expect(p.status).toBe('needs_input');
  expect(p.missing_fields).toEqual(['create_date']);
  expect(p.plan_handle).toBeUndefined();
  expect(f.post).not.toHaveBeenCalled();
 });

 // A guided create prepared before GEAR S01 may have left a pending marker for
 // an undated payload. The field check runs only where a fresh plan could be
 // issued, so the original payload still reaches the hold, adoption and release.
 async function legacyUndatedMarker(f:Awaited<ReturnType<typeof salesFixture>>) {
  const {client:_client,create_date:_date,...rest}=f.payload;
  const payload:Record<string,unknown>={...rest,clients_id:77};
  const intent=saleCreateIntent({action:'create',...payload} as never);
  let marker='';
  await saleCreateRecoveryFor(f.runtime).withLock(await saleLedgerScope(f.runtime,f.api),async s=>{
   marker=s.markIndeterminate(s.reserve(intent),{clientsId:77,intent}).publicContext.marker;
  });
  return {payload,marker};
 }

 it('a legacy undated pending create still holds and is adopted with its original payload', async () => {
  const f=await salesFixture('network',undefined,true);
  const {payload,marker}=await legacyUndatedMarker(f);
  f.committed.push({...payload,id:511,status:'PROJECT',create_date:'2026-10-19'});
  const args={mode:'prepare',action:'create',payload};
  const held=f.parse(await f.handler(args));
  expect(held.category).toBe('sale_invoice_create_indeterminate');
  expect(held.recovery.marker).toBe(marker);
  expect(held.recovery.related_objects).toContainEqual({type:'sale_invoice',id:511});
  const adopted=f.parse(await f.handler({...args,release_indeterminate:marker,adopt_invoice_id:511}));
  expect(adopted.status).toBe('recovery_adopted');
  expect(adopted.invoice_id).toBe(511);
  expect(f.post).not.toHaveBeenCalled();
 });

 it('a legacy undated pending create is released with its original payload; a fresh plan then needs the dates', async () => {
  const f=await salesFixture('network',undefined,true);
  const {payload,marker}=await legacyUndatedMarker(f);
  const args={mode:'prepare',action:'create',payload};
  const released=f.parse(await f.handler({...args,release_indeterminate:marker}));
  expect(released.status).toBe('recovery_released');
  const fresh=f.parse(await f.handler(args));
  expect(fresh.status).toBe('needs_input');
  expect(fresh.missing_fields).toEqual(['create_date']);
  expect(fresh.plan_handle).toBeUndefined();
  expect(f.post).not.toHaveBeenCalled();
 });

 it('adopts the matching candidate only after all other candidates are reviewed', async () => {
  const f=await salesFixture('network',undefined,true);
  const args={mode:'prepare',action:'create',payload:f.payload};
  const p=f.parse(await f.handler(args));
  const failed=f.parse(await f.handler({...args,mode:'execute',plan_handle:p.plan_handle}));
  const original=f.committed[0];
  f.committed.push({...original,id:501,items:[{...original.items[0],custom_title:"Other service"}]});
  const recover=(id:number, excluded:number[])=>f.handler({...args,release_indeterminate:failed.recovery.marker,adopt_invoice_id:id,unrelated_invoice_ids:excluded}).then(f.parse);
  expect((await recover(501,[500])).category).toBe('invalid_recovery_release');
  expect((await recover(500,[502])).category).toBe('invalid_recovery_release');
  expect((await recover(500,[501])).status).toBe('recovery_adopted');
  expect(f.post).toHaveBeenCalledOnce();
 });

 it('can exclude unrelated invoices before and after release without a second create', async () => {
  const f=await salesFixture('network',undefined,true);
  const args={mode:'prepare',action:'create',payload:f.payload};
  const p=f.parse(await f.handler(args));
  const failed=f.parse(await f.handler({...args,mode:'execute',plan_handle:p.plan_handle}));
  f.committed[0].items=[{...f.committed[0].items[0],custom_title:"Unrelated"}];
  const recover={...args,release_indeterminate:failed.recovery.marker,unrelated_invoice_ids:[500]};
  expect(f.parse(await f.handler(recover)).status).toBe("recovery_released");
  f.committed.push({...f.committed[0],id:501});
  const later={...args,payload:{...f.payload,term_days:45}};
  expect(f.parse(await f.handler(later)).category).toBe("sale_invoice_create_indeterminate");
  expect(f.parse(await f.handler({...recover,payload:undefined,unrelated_invoice_ids:[501]})).status).toBe("recovery_released");
  expect(f.parse(await f.handler(later)).plan_handle).toBeTruthy();
  expect(f.post).toHaveBeenCalledOnce();
 });

 it.each([true,false])("retains a pending hold when company evidence changes (starts verified=%s)",async strongFirst=>{
  const f=await salesFixture('network',undefined,true);
  const initial=f.api.readonly.getVatInfo;
  if (!strongFirst) f.api.readonly.getVatInfo=async()=>({});
  const args={mode:'prepare',action:'create',payload:f.payload};
  const p=f.parse(await f.handler(args));
  const failed=f.parse(await f.handler({...args,mode:'execute',plan_handle:p.plan_handle}));
  f.api.readonly.getVatInfo=strongFirst?async()=>({}):initial;
  expect(f.parse(await f.handler(args)).recovery?.marker).toBe(failed.recovery.marker);
  f.runtime.setScope({connectionFingerprint:"key-b",connectionGeneration:2});
  f.api.readonly.getVatInfo=initial;
  expect(f.parse(await f.handler(args)).recovery?.marker).toBe(failed.recovery.marker);
  f.runtime.setScope({connectionFingerprint:"test-fingerprint",connectionGeneration:3,verifiedCompanyIdentity:null});
  f.api.readonly.getVatInfo=async()=>({});
  expect(f.parse(await f.handler(args)).recovery?.marker).toBe(failed.recovery.marker);
  expect(f.post).toHaveBeenCalledOnce();
 });

 it("holds the same company after switching API key",async()=>{
  const f=await salesFixture('network',undefined,true);
  const args={mode:'prepare',action:'create',payload:f.payload};
  const p=f.parse(await f.handler(args));
  const failed=f.parse(await f.handler({...args,mode:'execute',plan_handle:p.plan_handle}));
  f.runtime.setScope({connectionFingerprint:"second-key",connectionGeneration:2});
  expect(f.parse(await f.handler(args)).recovery?.marker).toBe(failed.recovery.marker);
  f.api.readonly.getVatInfo=async()=>({tax_refnumber:'different-company'});
  f.runtime.setScope({connectionFingerprint:'other-company',connectionGeneration:3});
  expect(f.parse(await f.handler(args)).plan_handle).toBeTruthy();
 });

 it('adopts a persisted invoice without creating another and allows subsequent work', async () => {
  const f=await salesFixture('network',undefined,true);
  const args={mode:'prepare',action:'create',payload:f.payload};
  const p=f.parse(await f.handler(args));
  const failed=f.parse(await f.handler({...args,mode:'execute',plan_handle:p.plan_handle}));
  const adopted=f.parse(await f.handler({...args,release_indeterminate:failed.recovery.marker,adopt_invoice_id:500}));
  expect(adopted.status).toBe('recovery_adopted');
  expect(adopted.plan_handle).toBeUndefined();
  expect(f.parse(await f.handler({...args,payload:{...f.payload,term_days:30}})).plan_handle).toBeTruthy();
  expect(f.post).toHaveBeenCalledTimes(1);
 });

 it.each(['prepare','execute'])('released recovery keeps the client and late invoice discoverable before %s', async boundary => {
  const f=await salesFixture('network',undefined,true);
  const p=f.parse(await f.handler({mode:'prepare',action:'create',payload:f.payload}));
  const failed=f.parse(await f.handler({mode:'execute',action:'create',payload:f.payload,plan_handle:p.plan_handle}));
  const marker=failed.recovery.marker;
  const persisted=f.committed.splice(0);
  const held=f.parse(await f.handler({mode:'prepare',action:'create',payload:f.payload}));
  expect(held.plan_handle).toBeUndefined(); expect(held.recovery.marker).toBe(marker);
  const wrong=f.parse(await f.handler({mode:'prepare',action:'create',payload:f.payload,release_indeterminate:'wrong-marker'}));
  expect(wrong.plan_handle).toBeUndefined();
  const released=f.parse(await f.handler({mode:'prepare',action:'create',payload:f.payload,release_indeterminate:marker}));
  expect(released.status).toBe('recovery_released'); expect(released.plan_handle).toBeUndefined();
  const reads=f.http.get.mock.calls.length;
  if(boundary==='prepare')f.committed.push(...persisted);
  const fresh=f.parse(await f.handler({mode:'prepare',action:'create',payload:f.payload}));
  expect(f.http.get.mock.calls.length).toBeGreaterThan(reads);
  let late=fresh;
  if(boundary==='execute') {
    expect(fresh.plan_handle).toBeTypeOf('string');
    f.committed.push(...persisted);
    late=f.parse(await f.handler({mode:'execute',action:'create',payload:f.payload,plan_handle:fresh.plan_handle}));
  }
  expect(late.plan_handle).toBeUndefined(); expect(late.category).toBe('sale_invoice_create_indeterminate');
  expect(late.retry).toBe('never');
  expect(late.recovery.related_objects).toContainEqual({type:'sale_invoice',id:500});
  expect(late.recovery.related_objects).toContainEqual({type:'client',id:77});
  const guard=saleCreateRecoveryFor(f.runtime),scope=captureSaleCreateScope(f.runtime);
  await guard.withLock(scope,async s=>expect(s.findPending(saleCreateIntent({action:'create',...f.payload}))).toBeUndefined());
  const again=f.parse(await f.handler({mode:'prepare',action:'create',payload:f.payload,release_indeterminate:marker}));
  expect(again.category).toBe('invalid_recovery_release');expect(again.plan_handle).toBeUndefined();
  expect(f.post).toHaveBeenCalledTimes(1);
 });

 it('keeps the marker when list/detail reads fail or a matching draft prevents release', async () => {
  const f=await salesFixture('network',undefined,true);
  const p=f.parse(await f.handler({mode:'prepare',action:'create',payload:f.payload}));
  const failed=f.parse(await f.handler({mode:'execute',action:'create',payload:f.payload,plan_handle:p.plan_handle}));
  const marker=failed.recovery.marker;
  const refused=f.parse(await f.handler({mode:'prepare',action:'create',payload:f.payload,release_indeterminate:marker}));
  expect(refused.recovery.related_objects).toContainEqual({type:'sale_invoice',id:500}); expect(refused.plan_handle).toBeUndefined();
  f.http.get.mockRejectedValueOnce(new Error('list unavailable'));
  const unavailable=f.parse(await f.handler({mode:'prepare',action:'create',payload:f.payload,release_indeterminate:marker}));
  expect(unavailable.recovery.marker).toBe(marker); expect(unavailable.plan_handle).toBeUndefined();
  expect(f.post).toHaveBeenCalledTimes(1);
 });

 it.each(['execute','read'])('rejects release in %s without consuming an existing plan', async mode=>{
  const f=await salesFixture('positive',500,true);
  const p=f.parse(await f.handler({mode:'prepare',action:'create',payload:f.payload}));
  const invalid=f.parse(await f.handler({mode,action:'create',payload:f.payload,plan_handle:p.plan_handle,release_indeterminate:'marker'}));
  expect(invalid.status).not.toBe('completed'); expect(f.post).not.toHaveBeenCalled();
  const valid=f.parse(await f.handler({mode:'execute',action:'create',payload:f.payload,plan_handle:p.plan_handle}));
  expect(valid.mode).toBe('execute'); expect(valid.mutation_occurred).toBe(true); expect(f.post).toHaveBeenCalledTimes(1);
 });
 it.each([null,42,{},''])('rejects malformed release %j before consuming a public plan',async release=>{
  const f=await salesFixture('positive',500,true);
  const p=f.parse(await f.handler({mode:'prepare',action:'create',payload:f.payload}));
  const invalid=f.parse(await f.handler({mode:'prepare',action:'create',payload:f.payload,release_indeterminate:release}));
  expect(invalid.category).toBe('invalid_recovery_release');expect(f.post).not.toHaveBeenCalled();
  const done=f.parse(await f.handler({mode:'execute',action:'create',payload:f.payload,plan_handle:p.plan_handle}));
  expect(done.mutation_occurred).toBe(true);expect(f.post).toHaveBeenCalledTimes(1);
 });
 it('shares recovery across two public registrations with one runtime',async()=>{
  const f=await salesFixture('network',undefined,true);
  const p=f.parse(await f.handler({mode:'prepare',action:'create',payload:f.payload}));
  await f.handler({mode:'execute',action:'create',payload:f.payload,plan_handle:p.plan_handle});
  const second:any={registerTool:vi.fn()}; registerManageSaleInvoiceTool(second,f.api,f.runtime);
  const handler=second.registerTool.mock.calls.find((c:any)=>c[0]==='manage_sale_invoice')[2];
  const held=f.parse(await handler({mode:'prepare',action:'create',payload:f.payload}));
  expect(held.plan_handle).toBeUndefined();expect(held.recovery.related_objects).toContainEqual({type:'sale_invoice',id:500});expect(f.post).toHaveBeenCalledTimes(1);
 });
 it('rejects another company or material intent from releasing the marker',async()=>{
  const f=await salesFixture('network',undefined,true);
  const p=f.parse(await f.handler({mode:'prepare',action:'create',payload:f.payload}));
  const failure=f.parse(await f.handler({mode:'execute',action:'create',payload:f.payload,plan_handle:p.plan_handle}));
  const marker=failure.recovery.marker;
  const wrongIntent=f.parse(await f.handler({mode:'prepare',action:'create',payload:{...f.payload,gross_price:999},release_indeterminate:marker}));
  expect(wrongIntent.category).toBe('invalid_recovery_release');
  const scope={...f.runtime.getActiveScope()};
  f.runtime.setScope({connectionFingerprint:'other-company',baseUrl:'https://other-company.example/api',connectionGeneration:999});
  const wrongCompany=f.parse(await f.handler({mode:'prepare',action:'create',payload:f.payload,release_indeterminate:marker}));
  expect(wrongCompany.category).toBe('invalid_recovery_release');
  f.runtime.setScope(scope);
  const held=f.parse(await f.handler({mode:'prepare',action:'create',payload:f.payload}));
  expect(held.recovery.marker).toBe(marker);expect(f.post).toHaveBeenCalledTimes(1);
 });
 it('capacity refusal makes zero new client/invoice writes and preserves retained holds',async()=>{
  const f=await salesFixture('positive',500,true);
  const guard=saleCreateRecoveryFor(f.runtime),scope=captureSaleCreateScope(f.runtime);
  await guard.withLock(scope,async s=>{
    for(let i=0;i<128;i++) {
      const intent=saleCreateIntent({action:'create',clients_id:900+i,create_date:'2026-10-18',gross_price:1000+i,cl_currencies_id:'EUR',items:[]});
      const reservation=s.reserve(intent);s.markIndeterminate(reservation,{clientsId:900+i,intent});
    }
  });
  const p=f.parse(await f.handler({mode:'prepare',action:'create',payload:f.payload}));
  const failure=f.parse(await f.handler({mode:'execute',action:'create',payload:f.payload,plan_handle:p.plan_handle}));
  expect(failure.category).toBe('sale_invoice_create_recovery_unavailable');expect(failure.retry).toBe('never');
  expect(f.post).not.toHaveBeenCalled();expect(f.clients).toHaveLength(1);
 });
});

describe('historical aging entrypoint equivalence',()=>{
 it('guided historical report preserves the standalone current-payment-state caveat',async()=>{
  const api:any={saleInvoices:{listAll:async()=>[{id:1,status:'CONFIRMED',payment_status:'PAID',create_date:'2026-09-01',journal_date:'2026-09-01',term_days:14,gross_price:100,base_gross_price:100,clients_id:10,client_name:'Buyer'}]},purchaseInvoices:{listAll:async()=>[]}};
  const server:any={registerTool:vi.fn()};
  registerRunAccountingReportTool(server,api,{enableSales:true});
  registerAgingTools(server,api,{enableSales:true} as any);
  const get=(name:string)=>server.registerTool.mock.calls.find((c:any)=>c[0]===name)[2];
  const parse=(r:any)=>parseMcpResponse(r.content[0].text) as any;
  const guided=parse(await get('run_accounting_report')({report:'aging',as_of_date:'2026-09-30'}));
  const granular=parse(await get('compute_receivables_aging')({as_of_date:'2026-09-30'}));
  expect(guided.receivables.total_unpaid_face_value).toBe(0);
  expect(guided.receivables.warnings.join(' ')).toContain('CURRENT state');
  expect(granular.warnings.join(' ')).toContain('CURRENT state');

 });
});
