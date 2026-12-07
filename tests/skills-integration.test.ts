import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,readFileSync,writeFileSync,existsSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {receiveReady} from './fixtures/receive-ready.js';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';
import {startRuntime} from '../src/runtime.js';
import {adminCall} from '../src/client.js';
import {createSetup} from '../src/setup.js';
const exec=promisify(execFile),cli=resolve('dist/cli.js');
test('two CLI-only identities exchange and acknowledge a result discovered through tool search',async t=>{
 const root=mkdtempSync(join(tmpdir(),'durebak-cli-cooperation '));
 const data=join(root,'data'),runtime=await startRuntime(data);
 t.after(async()=>{await runtime.close();rmSync(root,{recursive:true,force:true});});
 const run=async(...args:string[])=>JSON.parse((await exec(process.execPath,[cli,...args])).stdout);
 const sender=await run('register','--workspace',root,'--alias','builder','--harness','codex','--data-dir',data);
 const reviewer=await run('register','--workspace',root,'--alias','reviewer','--harness','claude-code','--data-dir',data);
 const input=join(root,'input.json');
 const call=async(file:string,op:string,args:unknown={})=>{
  writeFileSync(input,JSON.stringify(args));
  return run('call',op,'--session',file,'--input',input);
 };
 const found=await run('tools','request_preview');
 assert.equal(found.tools[0].operation,'request_preview');
 const request={to:reviewer.session.id,body:'Review this literal: $(echo ignored)\n검토',key:'cli-review',priority:'urgent',urgentReason:'immediate delivery in the test'};
 const preview=await call(sender.credential_file,found.tools[0].operation,{request});
 const requestCall=exec(process.execPath,[cli,'call','request_create','--session',sender.credential_file,'--input','-']);
 requestCall.child.stdin!.end(JSON.stringify({...request,previewId:preview.id}));
 const created=JSON.parse((await requestCall).stdout);
 const {items:[question]}=await call(reviewer.credential_file,'receive');
 assert.equal(question.request_id,created.id);
 assert.equal((await call(reviewer.credential_file,'message_read',{id:question.id})).content,request.body);
 await call(reviewer.credential_file,'ack',{id:question.id,receipt:question.receipt});
 assert.equal((await call(sender.credential_file,'message_status',{id:question.id})).status,'read');
 const pending=await call(reviewer.credential_file,'request_get',{id:created.id});
 assert.equal(pending.state,'pending');
 await call(reviewer.credential_file,'request_transition',{id:created.id,version:pending.version,state:'accepted'});
 const accepted=await call(reviewer.credential_file,'request_get',{id:created.id});
 assert.equal(accepted.state,'accepted');
 const submitted=await call(reviewer.credential_file,'request_message',{id:created.id,version:accepted.version,kind:'result',body:'Reviewed.',key:'cli-result'});
 const [result]=await receiveReady(()=>call(sender.credential_file,'receive'),1);
 assert.ok(result);
 assert.equal(result.id,submitted.id);
 assert.equal(result.request_id,created.id);
 assert.equal(result.sender,reviewer.session.id);
 assert.equal(result.message_kind,'result');
 await call(sender.credential_file,'ack',{id:result.id,receipt:result.receipt});
 assert.equal((await call(sender.credential_file,'request_get',{id:created.id})).state,'completed');
 assert.equal((await call(reviewer.credential_file,'message_status',{id:result.id})).status,'read');
 const recovery=await call(sender.credential_file,'recovery_status',{consumer:'builder',id:created.id});
 assert.equal(recovery.request.stored_state,'completed');
 assert.equal(recovery.inbox_has_more,true);
});
test('three MCP bridges exchange requests and read the same failure notice as the CLI',async t=>{
 const root=mkdtempSync(join(tmpdir(),'durebak-skill-protocol ')),data=join(root,'data'),runtime=await startRuntime(data),clients:Client[]=[];
 t.after(async()=>{for(const c of clients)await c.close();await runtime.close();rmSync(root,{recursive:true,force:true});});
 const installed=JSON.parse((await exec(process.execPath,[cli,'skills','--harness','all','--workspace',root])).stdout);assert.equal(installed.created.length,5);assert.equal(installed.mcp_connected,false);
 const repeated=JSON.parse((await exec(process.execPath,[cli,'skills','--harness','all','--workspace',root])).stdout);assert.deepEqual(repeated.created,[]);
 const peers:{id:string;file:string;client:Client}[]=[];
 for(const host of ['codex','claude-code','opencode'] as const){
  const registered=await adminCall(data,'/v1/register',{workspace:'same-workspace',alias:host,provider:host==='claude-code'?'claude':host}) as {session:{id:string};token:string};
  const file=join(root,host+'.session');writeFileSync(file,JSON.stringify({data_dir:data,...registered}),{mode:0o600});const config=join(root,host+'.config');createSetup(host,file,config);const text=readFileSync(config,'utf8');assert.ok(!text.includes(registered.token));
  const bridge=host==='codex'?{command:JSON.parse(text.match(/^command = (.+)$/m)![1]!),args:JSON.parse(text.match(/^args = (.+)$/m)![1]!)}:host==='claude-code'?JSON.parse(text).mcpServers.durebak:{command:JSON.parse(text).mcp.durebak.command[0],args:JSON.parse(text).mcp.durebak.command.slice(1)};
  const client=new Client({name:'skill-protocol-'+host,version:'1'});clients.push(client);await client.connect(new StdioClientTransport({...bridge,stderr:'pipe'}));peers.push({id:registered.session.id,file,client});
 }
 const call=async(peer:typeof peers[number],op:string,args:Record<string,unknown>={})=>{const response=await peer.client.callTool({name:'durebak_'+op,arguments:args});assert.ok(!response.isError,JSON.stringify(response));return JSON.parse((response.content as {text:string}[])[0]!.text);};
 for(const p of peers){assert.equal((await call(p,'runtime_info')).session_id,p.id);assert.equal((await call(p,'sessions')).items.length,3);}
 const routes=new Map<string,{sender:typeof peers[number];recipient:typeof peers[number];body:string}>();
 for(const sender of peers)for(const recipient of peers.filter(p=>p!==sender)){
  const body='Explicit review from '+sender.id+' to '+recipient.id,input={to:recipient.id,body,key:sender.id+'-'+recipient.id,priority:'urgent',urgentReason:'protocol fixture immediate delivery'};
  const preview=await call(sender,'request_preview',{request:input}),q=await call(sender,'request_create',{...input,previewId:preview.id});routes.set(q.id,{sender,recipient,body});
 }
 assert.equal(routes.size,6);
 for(const recipient of peers){const batch=await call(recipient,'receive');assert.equal(batch.items.length,2);for(const item of batch.items){
  const route=routes.get(item.request_id)!;assert.equal(route.recipient.id,recipient.id);assert.equal(item.sender,route.sender.id);assert.equal((await call(recipient,'message_read',{id:item.id})).content,route.body);
  await call(recipient,'ack',{id:item.id,receipt:item.receipt});const q=await call(recipient,'request_get',{id:item.request_id});await call(recipient,'request_transition',{id:q.id,version:q.version,state:'accepted'});const accepted=await call(recipient,'request_get',{id:q.id});await call(recipient,'request_message',{id:q.id,version:accepted.version,kind:'result',body:'Review findings for '+q.id,key:'result'});
 }}
 for(const sender of peers){const items=await receiveReady(()=>call(sender,'receive'),2);assert.equal(items.length,2);for(const item of items){assert.ok(item.request_id);const route=routes.get(item.request_id)!;assert.equal(item.sender,route.recipient.id);assert.equal(route.sender.id,sender.id);assert.equal(item.message_kind,'result');assert.equal((await call(sender,'request_get',{id:item.request_id})).state,'completed');await call(sender,'ack',{id:item.id,receipt:item.receipt});}}
 assert.ok(existsSync(join(root,'.agents/skills/durebak/references/operations.md')));assert.equal((await call(peers[0]!,'managed_status')).auto_wake,false);
 const requester=peers[0]!,recipient=peers[1]!;
 assert.ok((await call(requester,'runtime_info')).capabilities.includes('request_terminal_notices_v1'));
 const request={to:recipient.id,body:'Review before shutdown',key:'session-closing',priority:'urgent',urgentReason:'protocol fixture immediate delivery'};
 const preview=await call(requester,'request_preview',{request});
 const q=await call(requester,'request_create',{...request,previewId:preview.id});
 const {items:[delivery]}=await call(recipient,'receive');
 assert.equal(delivery.request_id,q.id);
 await call(recipient,'ack',{id:delivery.id,receipt:delivery.receipt});
 const accepted=await call(recipient,'request_transition',{id:q.id,version:q.version,state:'accepted'});
 await call(requester,'session_state',{state:'paused'});
 const terminal={id:q.id,version:accepted.version,state:'failed',reasonCode:'session_closing',detail:'Review stopped before completion.'};
 const closed=JSON.parse((await exec(process.execPath,[cli,'call','request_transition','--session',recipient.file,'--json',JSON.stringify(terminal)])).stdout);
 assert.equal(closed.state,'failed');
 assert.deepEqual((await call(requester,'receive')).items,[]);
 const {items:[notice]}=await call(requester,'request_controls');
 assert.equal(notice.request_id,q.id);
 assert.equal(notice.reason,'failed');
 assert.equal((await call(requester,'request_get',{id:q.id})).reason_code,terminal.reasonCode);
 assert.equal((await call(requester,'control_ack',{cursor:notice.cursor})).host_stopped,'unknown');
});
