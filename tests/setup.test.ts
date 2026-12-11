import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,readFileSync,statSync,realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startRuntime} from '../src/runtime.js';
import {adminCall,sessionCall} from '../src/client.js';
import {createSetup} from '../src/setup.js';
import {doctor} from '../src/doctor.js';

test('setup preserves per-session identity and private paths without embedding tokens',async t=>{
 const root=mkdtempSync(join(tmpdir(),'durebak setup '));const data=join(root,'data');
 const runtime=await startRuntime(data);t.after(async()=>{await runtime.close();rmSync(root,{recursive:true,force:true});});
 const outputs:string[]=[];
 for(const alias of ['a','b']){
  const registered:any=await adminCall(data,'/v1/register',{workspace:'w',alias,provider:'codex'});
  const file=join(root,`session-${alias}.json`);writeFileSync(file,JSON.stringify({data_dir:data,...registered}),{mode:0o600});
  for(const host of ['codex','claude','opencode']as const){
   const out=join(root,`${host}-${alias}.config`);const setup=createSetup(host,file,out);
   assert.equal(setup.scope,'config_fragment');assert.equal(setup.native_session_isolation,'unverified');assert.equal(setup.isolation_evidence,'renderer_tested');
   const text=readFileSync(out,'utf8');assert.ok(text.includes(file));assert.ok(!text.includes(registered.token));assert.equal(statSync(out).mode&0o777,0o600);
   assert.throws(()=>createSetup(host,file,out),/EEXIST/);
   if(host==='claude')assert.deepEqual(JSON.parse(text).mcpServers.durebak.args.slice(-2),['--session',realpathSync(file)]);
   if(host==='opencode')assert.equal(JSON.parse(text).mcp.durebak.type,'local');
   outputs.push(text);
  }
  assert.equal((await doctor(file)).ok,true);
  await fetch(runtime.url+'/v1/revoke',{method:'POST',headers:{authorization:`Bearer ${runtime.adminToken}`,'content-type':'application/json'},body:JSON.stringify({id:registered.session.id})});
  assert.equal((await doctor(file)).code,'unauthorized');
 }
 assert.notEqual(outputs[0],outputs[3]);
});

test('doctor distinguishes missing credentials and stopped daemon',async t=>{
 const root=mkdtempSync(join(tmpdir(),'durebak-doctor-'));t.after(()=>rmSync(root,{recursive:true,force:true}));
 assert.equal((await doctor(join(root,'missing'))).code,'credential_unavailable');
 const runtime=await startRuntime(join(root,'data'));
 const registered:any=await adminCall(join(root,'data'),'/v1/register',{workspace:'w',alias:'a',provider:'other'});
 const file=join(root,'session.json');writeFileSync(file,JSON.stringify({data_dir:join(root,'data'),...registered}),{mode:0o600});
 await runtime.close();assert.equal((await doctor(file)).code,'daemon_unavailable');
 await assert.rejects(sessionCall(file,'runtime_info',{}),{message:'daemon_unavailable'});
});

test('a lost write response requires reconciliation and the same key recovers the committed request',async t=>{
 const root=mkdtempSync(join(tmpdir(),'durebak-lost-response-'));
 const data=join(root,'data'),runtime=await startRuntime(data);
 t.after(async()=>{await runtime.close();rmSync(root,{recursive:true,force:true});});
 const a=await adminCall(data,'/v1/register',{workspace:'w',alias:'a',provider:'codex'}) as {session:{id:string};token:string};
 const b=await adminCall(data,'/v1/register',{workspace:'w',alias:'b',provider:'claude'}) as {session:{id:string}};
 const file=join(root,'session.json');
 writeFileSync(file,JSON.stringify({data_dir:data,...a}),{mode:0o600});
 const send={to:b.session.id,body:'Synthetic request',key:'lost-response'};
 const realFetch=globalThis.fetch;
 let committedId:string|undefined;
 let transportError:Error|undefined;
 const fetchMock=t.mock.method(globalThis,'fetch',async(...args:Parameters<typeof fetch>)=>{
  // The server identity check is not the call under test.
  if(String(args[0]).endsWith('/v1/hello'))return realFetch(...args);
  if(transportError)throw transportError;
  const response=await realFetch(...args);
  if(committedId)return response;
  committedId=(await response.json() as {id:string}).id;
  return new Response('{"id":');
 });
 await assert.rejects(sessionCall(file,'request_create',send),{message:'response_uncertain'});
 assert.ok(committedId);
 const recovered=await sessionCall(file,'request_get',{id:committedId}) as {id:string};
 const retry=await sessionCall(file,'request_create',send) as {id:string};
 assert.equal(recovered.id,committedId);
 assert.equal(retry.id,committedId);
 await assert.rejects(sessionCall(file,'request_create',{...send,body:'Changed'}),{message:'idempotency_conflict'});
 transportError=new DOMException('timed out','TimeoutError');
 const diagnosis=await doctor(file);
 assert.equal(diagnosis.code,'response_uncertain');
 assert.match(diagnosis.checks.find(x=>x.name==='runtime')!.action,/re-read/i);
 transportError=new TypeError('fetch failed',{cause:Object.assign(new Error('refused'),{code:'ECONNREFUSED'})});
 assert.equal((await doctor(file)).code,'daemon_unavailable');
 // A non-OK status is a definite rejection even when its body is unreadable.
 for(const body of ['<html>bad gateway</html>','{"unexpected":true}']){
  fetchMock.mock.mockImplementation(async(...args:Parameters<typeof fetch>)=>String(args[0]).endsWith('/v1/hello')?realFetch(...args):new Response(body,{status:502}));
  await assert.rejects(sessionCall(file,'request_create',send),{message:'invalid_response'});
 }
});

test('a stale connection descriptor never sends a bearer token to an impostor listener',async t=>{
 const {createServer}=await import('node:http');
 const root=mkdtempSync(join(tmpdir(),'durebak-impostor-'));
 const data=join(root,'data'),runtime=await startRuntime(data);
 const seen:{url:string|undefined;authorization:string|undefined}[]=[];
 const impostor=createServer((req,res)=>{seen.push({url:req.url,authorization:req.headers.authorization});res.setHeader('Content-Type','application/json');res.end(JSON.stringify({proof:'0'.repeat(64)}));});
 await new Promise<void>(resolve=>impostor.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{await runtime.close();await new Promise<void>(resolve=>impostor.close(()=>resolve()));rmSync(root,{recursive:true,force:true});});
 const a=await adminCall(data,'/v1/register',{workspace:'w',alias:'a',provider:'codex'}) as {token:string};
 const file=join(root,'session.json');writeFileSync(file,JSON.stringify({data_dir:data,...a}),{mode:0o600});
 assert.ok(await sessionCall(file,'runtime_info',{}));
 // Simulate a crashed daemon whose port another local user now holds.
 const descriptor=join(data,'connection.json');
 const real=JSON.parse(readFileSync(descriptor,'utf8'));
 const address=impostor.address();assert.ok(address&&typeof address!=='string');
 writeFileSync(descriptor,JSON.stringify({...real,url:`http://127.0.0.1:${address.port}`}));
 await assert.rejects(sessionCall(file,'runtime_info',{}),{message:'daemon_unavailable'});
 await assert.rejects(adminCall(data,'/v1/register',{workspace:'w',alias:'b',provider:'codex'}),{message:'daemon_unavailable'});
 assert.ok(seen.length>0);
 assert.ok(seen.every(request=>request.url==='/v1/hello'&&request.authorization===undefined));
 writeFileSync(descriptor,JSON.stringify(real));
});

test('doctor rejects mismatched protocol, schema, identity and version without leaking tokens',async t=>{
 const {createServer}=await import('node:http');
 const {randomBytes}=await import('node:crypto');
 const {version,protocolVersion}=await import('../src/version.js');
 const {schemaVersion}=await import('../src/migrations.js');
 const root=mkdtempSync(join(tmpdir(),'durebak-compat-'));
 const token=randomBytes(32).toString('hex');
 const expected={version,protocol_version:protocolVersion,schema_version:schemaVersion,session_id:'session-a'};
 let payload:unknown=expected;
 const server=createServer((req,res)=>{assert.equal(req.headers.authorization,`Bearer ${token}`);res.setHeader('Content-Type','application/json');res.end(JSON.stringify(payload));});
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 t.after(async()=>{await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));rmSync(root,{recursive:true,force:true});});
 const address=server.address();assert.ok(address&&typeof address!=='string');
 writeFileSync(join(root,'connection.json'),JSON.stringify({url:`http://127.0.0.1:${address.port}`,instance:'test'}),{mode:0o600});
 const file=join(root,'session.json');writeFileSync(file,JSON.stringify({data_dir:root,token,session:{id:'session-a',workspace:'w',alias:'a',provider:'other'}}),{mode:0o600});
 for(const [overrides,code] of [
  [{protocol_version:999},'incompatible_runtime'],[{schema_version:999},'incompatible_runtime'],
  [{session_id:'session-b'},'identity_mismatch'],[{version:'0.0.0'},'version_mismatch'],
 ]as const){payload={...expected,...overrides};const result=await doctor(file);assert.equal(result.code,code);assert.ok(!JSON.stringify(result).includes(token));}
 payload={};assert.equal((await doctor(file)).code,'incompatible_runtime');
});
test('doctor preserves legacy codes and adds non-sensitive actionable checks',async t=>{
 const root=mkdtempSync(join(tmpdir(),'durebak-doctor-checks-'));const data=join(root,'data');const runtime=await startRuntime(data);t.after(async()=>{await runtime.close();rmSync(root,{recursive:true,force:true});});
 const missing=await doctor(join(root,'missing'));assert.equal(missing.code,'credential_unavailable');assert(missing.checks.some(x=>x.name==='credential'&&x.status==='fail'&&x.action.length>0));
 const a:any=await adminCall(data,'/v1/register',{workspace:'w',alias:'a',provider:'codex'});const file=join(root,'session');writeFileSync(file,JSON.stringify({data_dir:data,...a}),{mode:0o600});
 const {request}=await import('../src/client.js');const {randomUUID}=await import('node:crypto');const call=async(operation:string,args:unknown={})=>await request(data,a.token,'/v1/session',{operation,args}) as any;
 const cliOnly=await doctor(file);
 assert.equal(cliOnly.ok,true);
 assert.equal(cliOnly.health?.bridge.state,'unknown');
 assert.match(cliOnly.checks.find(x=>x.name==='bridge')!.action,/durebak call.*only if you use MCP/);
 const info=await call('runtime_info'),instance=randomUUID();await call('bridge_touch',{instance,epoch:info.daemon_epoch});await call('session_state',{state:'paused'});
 const ready=await doctor(file);assert.equal(ready.code,'ready');assert.equal(ready.ok,true);assert.equal(ready.health?.bridge.state,'fresh');assert.equal(ready.health?.availability,'paused');assert.equal(ready.health?.readiness,'unknown');assert.equal(ready.health?.auto_wake,false);assert(ready.checks.some(x=>x.name==='bridge'&&x.status==='pass'));assert(ready.checks.every(x=>x.action&&x.reason_code));
 assert(!JSON.stringify(ready).includes(root));assert(!JSON.stringify(ready).includes(a.token));
 await call('bridge_close',{instance,epoch:info.daemon_epoch});
 const closed=await doctor(file);
 assert.equal(closed.ok,true);
 assert.equal(closed.health?.bridge.state,'offline');
 assert.match(closed.checks.find(x=>x.name==='bridge')!.action,/durebak call.*only if you use MCP/);
 await adminCall(data,'/v1/revoke',{id:a.session.id});const revoked=await doctor(file);assert.equal(revoked.code,'unauthorized');assert.equal(revoked.ok,false);assert.equal(revoked.health,undefined);
});
