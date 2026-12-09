import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const run=(...args)=>spawnSync(process.execPath,['dist/cli.js',...args],{encoding:'utf8'});
test('general help points to discovery and the catalogue lists only public names on demand',()=>{
 const help=run('--help');
 assert.equal(help.status,0,help.stderr);
 assert.match(help.stdout,/durebak tools --list/);
 assert.doesNotMatch(help.stdout,/call operations:|bridge_touch|bridge_close/);
 const list=run('tools','--list');
 assert.equal(list.status,0,list.stderr);
 const {operations}=JSON.parse(list.stdout);
 assert.ok(operations.includes('ack')&&operations.includes('request_get'));
 assert.deepEqual(operations,[...new Set(operations)].sort());
 assert.ok(!operations.some(name=>name.startsWith('bridge_')));
 const conflict=run('tools','ack','--list');
 assert.equal(conflict.status,1);
 assert.deepEqual(JSON.parse(conflict.stderr),{error:'choose_query_or_list'});
 const wrongCommand=run('call','ack','--list');
 assert.equal(wrongCommand.status,1);
 assert.deepEqual(JSON.parse(wrongCommand.stderr),{error:'list_requires_tools'});
});
test('tool search returns public matches and loads only the exact operation input schema',()=>{
 const search=run('tools','private result revision');
 assert.equal(search.status,0,search.stderr);
 const {tools,total}=JSON.parse(search.stdout);
 assert.ok(tools.some(tool=>tool.operation==='request_revision'));
 assert.ok(tools.every(tool=>!Object.hasOwn(tool,'inputSchema')));
 assert.ok(total>=tools.length);
 const exact=run('tools','ACK');
 assert.equal(exact.status,0,exact.stderr);
 const {tools:[ack],total:exactTotal}=JSON.parse(exact.stdout);
 assert.equal(exactTotal,1);
 assert.equal(ack.operation,'ack');
 assert.deepEqual(ack.inputSchema.required,['id','receipt']);
 assert.deepEqual(JSON.parse(run('tools','bridge_touch').stdout),{tools:[],total:0});
 assert.deepEqual(JSON.parse(run('tools','__proto__').stdout),{tools:[],total:0});
 const broad=JSON.parse(run('tools','request').stdout);
 assert.ok(broad.total>broad.tools.length);
 assert.equal(broad.tools.length,8);
 assert.ok(broad.tools.every(tool=>tool.operation.startsWith('request_')));
});
test('tool search prioritizes the operation that performs a common collaboration action',()=>{
 for(const [query,operation] of [['acknowledge message','ack'],['read full message','message_read'],['receive message','receive'],['find peer','sessions'],['cancel request','request_transition'],['resume checkpoint','recovery_status']]){
  const result=run('tools',query);
  assert.equal(result.status,0,result.stderr);
  const {tools}=JSON.parse(result.stdout);
  assert.equal(tools[0]?.operation,operation,query);
  assert.ok(!Object.hasOwn(tools[0],'inputSchema'));
 }
});
test('explicit standard input keeps the JSON limit and rejects conflicting input flags',()=>{
 const call=(input,...args)=>spawnSync(process.execPath,['dist/cli.js','call','send','--session','unused.json','--input','-',...args],{encoding:'utf8',input,timeout:5000});
 for(const [result,error] of [
  [call('{"private-test-value":'),'invalid_json'],
  [call(Buffer.from([0x22,0xff,0x22])),'invalid_json'],
  [call(Buffer.alloc(131073,'x')),'request_too_large'],
  [call('{}','--json='),'choose_json_or_input'],
 ]){
  assert.equal(result.status,1,result.stderr);
  assert.deepEqual(JSON.parse(result.stderr),{error});
  assert.equal(result.stdout,'');
 }
});
test('every public operation has an exact input schema',()=>{
 const {operations}=JSON.parse(run('tools','--list').stdout);
 for(const operation of operations){
  const result=run('tools',operation);
  assert.equal(result.status,0,operation+': '+result.stderr);
  const {tools:[tool],total}=JSON.parse(result.stdout);
  assert.equal(total,1,operation);
  assert.equal(tool.inputSchema?.type,'object',operation);
 }
});
test('standard input that stays open without data fails instead of hanging',async()=>{
 const child=spawn(process.execPath,['dist/cli.js','call','send','--session','unused.json','--input','-'],{stdio:['pipe','pipe','pipe']});
 let stderr='';child.stderr.setEncoding('utf8').on('data',d=>{stderr+=d;});
 const kill=setTimeout(()=>child.kill(),20000);
 try{
  const [code]=await once(child,'exit');
  assert.equal(code,1);
  assert.deepEqual(JSON.parse(stderr),{error:'stdin_timeout'});
 }finally{clearTimeout(kill);child.stdin.destroy();}
});
test('unknown CLI commands report the command error before requiring a session',()=>{
 const result=run('typo');assert.equal(result.status,1);assert.deepEqual(JSON.parse(result.stderr),{error:'unknown_command'});
});
test('malformed JSON from arguments and files reports invalid_json without exposing input',()=>{
 const dir=mkdtempSync(join(tmpdir(),'durebak-invalid-input-'));
 try{
  const input=join(dir,'input.json');const body='{"private-test-value":';writeFileSync(input,body);
  for(const args of [['--json',body],['--input',input]]){
   const result=run('call','sessions','--session',join(dir,'unused.json'),...args);
   assert.equal(result.status,1);assert.deepEqual(JSON.parse(result.stderr),{error:'invalid_json'});assert.equal(result.stdout,'');
  }
 }finally{rmSync(dir,{recursive:true,force:true});}
});
