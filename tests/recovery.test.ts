import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFile } from 'node:child_process';
import { once } from 'node:events';
import { promisify } from 'node:util';
import { existsSync, mkdtempSync, rmSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { startRuntime } from '../src/runtime.js';
import { sessionCall } from '../src/client.js';
const exec=promisify(execFile);

test('SIGKILL preserves committed data and the next daemon replaces the dead marker', async t => {
  const dir=mkdtempSync(join(tmpdir(),'durebak-crash-'));
  const data=join(dir,'data');
  const args=['--import','tsx',resolve('src/cli.ts')];
  const child=spawn(process.execPath,[...args,'serve','--data-dir',data],{stdio:['ignore','ignore','pipe']});
  let runtime: Awaited<ReturnType<typeof startRuntime>> | undefined;
  t.after(async()=>{
    if(child.exitCode===null && child.signalCode===null){const exited=once(child,'exit');child.kill('SIGKILL');await exited;}
    await runtime?.close();rmSync(dir,{recursive:true,force:true});
  });
  await new Promise<void>((resolve,reject)=>{
    const timer=setTimeout(()=>reject(new Error('start timeout')),10000);
    child.once('exit',()=>{clearTimeout(timer);reject(new Error('unexpected exit'));});
    child.stderr.on('data',chunk=>{if(chunk.toString().includes('Durebak listening')){clearTimeout(timer);resolve();}});
  });
  const file=join(dir,'session-worker.json');
  const result=JSON.parse((await exec(process.execPath,[...args,'register','--data-dir',data,'--workspace',dir,'--alias','worker','--provider','codex','--out',file])).stdout);
  await exec(process.execPath,[...args,'call','send','--session',file,'--json',JSON.stringify({to:result.session.id,body:'committed before crash',key:'k'})]);
  const exited=once(child,'exit');child.kill('SIGKILL');await exited;
  assert.equal(JSON.parse(readFileSync(join(data,'runtime.lock'),'utf8')).pid,child.pid);
  runtime=await startRuntime(data);
  assert.equal(JSON.parse(readFileSync(join(data,'runtime.lock'),'utf8')).pid,process.pid);
  await new Promise(resolve=>setTimeout(resolve,5100));
  const inbox=JSON.parse((await exec(process.execPath,[...args,'call','receive','--session',file])).stdout);
  assert.equal(inbox.items[0].body,'committed before crash');
});

test('only markers of this fence file are replaced; live, legacy and foreign owners stay locked', async t => {
  const root=mkdtempSync(join(tmpdir(),'durebak-owner-')),data=join(root,'data');
  const lock=join(data,'runtime.lock'),fence=join(data,'runtime-owner.lock.sqlite');
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const first=await startRuntime(data);
  const marker=readFileSync(lock,'utf8');
  try{
    // The fence alone keeps a second daemon out, even when someone deletes the marker.
    unlinkSync(lock);
    await assert.rejects(startRuntime(data),/runtime_locked/);
    writeFileSync(lock,marker,{mode:0o600});
    // A replaced fence file can be locked again, but the marker still names the original.
    renameSync(fence,fence+'.held');
    await assert.rejects(startRuntime(data),/runtime_locked/);
    unlinkSync(fence);renameSync(fence+'.held',fence);
  }finally{await first.close();}
  assert.equal(existsSync(lock),false);
  for(const old of [JSON.stringify({pid:1,instance:'legacy'}),'']){
    writeFileSync(lock,old,{mode:0o600});
    await assert.rejects(startRuntime(data),/runtime_locked/);
    assert.equal(readFileSync(lock,'utf8'),old);
  }
  writeFileSync(lock,marker,{mode:0o600});
  // A failed start above must have released the fence.
  await (await startRuntime(data)).close();
});

test('register revokes the new session when its credential cannot be saved', async t => {
  const root=mkdtempSync(join(tmpdir(),'durebak-register-')),data=join(root,'data'),out=join(root,'lost.json');
  const runtime=await startRuntime(data);
  t.after(async()=>{await runtime.close();rmSync(root,{recursive:true,force:true});});
  // A zero file-size limit lets the CLI create the credential file but not write it.
  const attempt=exec('/bin/sh',['-c','ulimit -f 0; exec "$0" "$@"',process.execPath,'--no-warnings',resolve('dist/cli.js'),'register','--data-dir',data,'--workspace',root,'--alias','lost','--harness','codex','--out',out]);
  await assert.rejects(attempt,(error:{stderr:string})=>{assert.deepEqual(JSON.parse(error.stderr),{error:'credential_write_failed'});return true;});
  assert.equal(existsSync(out),false);
  const file=join(root,'observer.json');
  await exec(process.execPath,[resolve('dist/cli.js'),'register','--data-dir',data,'--workspace',root,'--alias','observer','--harness','codex','--out',file]);
  const {items}=await sessionCall(file,'sessions',{}) as {items:{alias:string}[]};
  assert.deepEqual(items.map(s=>s.alias),['observer']);
});
