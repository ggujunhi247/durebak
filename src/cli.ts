#!/usr/bin/env node
import {handleUpdateCommand,updateCommandContext,cachedUpdateNotice} from './update-cli.js';
import {assertNoPendingNpmUpdate} from './update-installation.js';
import {managedBindSchema} from './managed-control.js';
import { resolveHarness, legacyProvider } from './harnesses/registry.js';
import { harnessCatalog } from './harnesses/catalog.js';
import { version } from './version.js';
import { createSetup } from './setup.js';
import {installSkills} from './skills.js';
import { doctor } from './doctor.js';
import { parseArgs } from 'node:util';
import { isUtf8 } from 'node:buffer';
import { openSync, closeSync, writeFileSync, unlinkSync, realpathSync, createReadStream } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { credential, adminCall, dataDirectory, sessionCall } from './client.js';
import { DomainError, fail, hash } from './domain.js';
import { startRuntime, operations, type Operation } from './runtime.js';
import { serveMcp, toolDescriptions } from './mcp.js';
import {renderCollaborationStatus,terminalJson,type CollaborationStatus} from './collaboration-status.js';
import { exportRecord } from './records.js';
import { storagePaths, managedCredentialPath, managedRecordPath } from './paths.js';

const help = `Durebak ${version} — local cooperative session bus

  durebak update-check [--channel alpha|beta|rc|stable]  Read published update candidates
  durebak update status|disable|unpin [--update-dir PATH]
  durebak update enable --mode notify|auto --channel alpha|beta|rc|stable
  durebak update pin VERSION                     Pin notification policy version
  durebak update apply --version VERSION         Apply a verified update when auto is enabled
  durebak harnesses                              Read harness capability evidence (no host execution)
  durebak serve [--data-dir PATH]                  Run loopback daemon in foreground
  durebak register --workspace PATH --alias NAME --harness codex|claude-code|opencode|other [--out FILE] [--data-dir PATH]
  durebak revoke SESSION_ID [--data-dir PATH]      Revoke a session credential
  durebak mcp --session FILE                      Start session-scoped MCP stdio bridge
  durebak tools QUERY                            Search operations or show the exact operation input schema
  durebak tools --list                           List public operation names as JSON
  durebak call OPERATION --session FILE [--json JSON | --input FILE|-]
  durebak skills --harness codex|claude-code|opencode|all --workspace PATH  Install project skill/command without credentials
  durebak setup --harness codex|claude-code|opencode --session FILE --out FILE
  durebak managed-bind SESSION_ID --harness codex --native-id ID --profile PROFILE --instance ID --key KEY --out FILE [--data-dir PATH]
  durebak managed-policy --json JSON [--data-dir PATH]  Administrator-only policy configuration (no host execution)
  durebak dashboard --session FILE              Show one read-only cooperation snapshot
  durebak doctor --session FILE                 Check identity and runtime compatibility
  durebak export TASK_ID --session FILE [--out FILE]
  durebak paths [--session FILE | --data-dir PATH] Show local storage paths

Legacy --provider (register) and --host (setup) remain supported; claude aliases claude-code.
New installations default to ~/.durebak (explicit data-dir/environment and existing legacy data take precedence).
Register/export without --out use private credentials/ and records/ below the selected data directory.
Session credential files are private. Keep them outside your repository.
No provider auto-wake or managed execution in this alpha.
`;
// Peer text reaches the terminal here; escape bidi and C1 controls like the dashboard does.
const output = (value:unknown) => process.stdout.write(terminalJson(value)+'\n');
function required(value: string | undefined, name: string) { if (!value) fail(`missing_${name}`); return value; }

const inputLimit = 131072;
const stdinIdleMs = 10000;
async function readCallInput(source: string) {
  if (source === '-' && process.stdin.isTTY) fail('stdin_required');
  const stream = source === '-' ? process.stdin : createReadStream(resolve(source));
  const chunks: Buffer[] = [];
  let bytes = 0;
  // An open pipe that never sends EOF would otherwise block forever.
  const idle = source === '-' ? setTimeout(() => stream.destroy(new DomainError('stdin_timeout')), stdinIdleMs) : undefined;
  try {
    for await (const chunk of stream) {
      idle?.refresh();
      bytes += chunk.length;
      if (bytes > inputLimit) fail('request_too_large');
      chunks.push(chunk);
    }
  } finally { clearTimeout(idle); }
  const input = Buffer.concat(chunks,bytes);
  if (!isUtf8(input)) fail('invalid_json');
  return input.toString('utf8');
}

const toolSearchTerms: Partial<Record<keyof typeof toolDescriptions,string>> = {
  ack:'acknowledge message',
  message_read:'read full message',
  receive:'receive message',
  recovery_status:'recover checkpoint resume',
  request_transition:'accept cancel reject request',
  sessions:'find peer',
};

async function main() {
  const options = {
    'update-dir':{type:'string'},channel:{type:'string'},mode:{type:'string'},'native-id':{type:'string'},profile:{type:'string'},instance:{type:'string'},key:{type:'string'},'data-dir':{type:'string'}, workspace:{type:'string'}, alias:{type:'string'}, provider:{type:'string'}, harness:{type:'string'}, out:{type:'string'}, session:{type:'string'}, json:{type:'string'}, input:{type:'string'}, host:{type:'string'}, list:{type:'boolean'}, help:{type:'boolean'},
  } as const;
  // Resolve subcommands while respecting values of options placed before them.
  const preliminary=parseArgs({allowPositionals:true,strict:false,options});
  const applying=preliminary.positionals[0]==='update'&&preliminary.positionals[1]==='apply';
  const {values,positionals}=parseArgs({allowPositionals:true,options:{...options,version:{type:applying?'string':'boolean'}}});
  const command = positionals[0];
  if (values.version===true) { process.stdout.write(version+'\n'); return; }
  if (values.help || !command) { process.stdout.write(help); return; }
  if (values.list && command !== 'tools') fail('list_requires_tools');
  if (command === 'tools') {
    const publicOperations=Object.keys(toolDescriptions) as (keyof typeof toolDescriptions)[];
    if (values.list) {
      if (positionals.length>1) fail('choose_query_or_list');
      output({operations:publicOperations.sort()});
      return;
    }
    const query = required(positionals.slice(1).join(' ').trim().toLowerCase(), 'query');
    const catalog = publicOperations.map(operation => ({operation,description:toolDescriptions[operation]}));
    const exact = catalog.find(tool => tool.operation === query);
    if (exact) {
      output({tools:[{...exact,inputSchema:z.toJSONSchema(operations[exact.operation],{io:'input'})}],total:1});
      return;
    }
    const words = query.split(/\s+/);
    const matches = catalog.flatMap(tool => {
      const nameAndTerms = `${tool.operation} ${toolSearchTerms[tool.operation] ?? ''}`;
      const description = tool.description.toLowerCase();
      if (!words.every(word => nameAndTerms.includes(word) || description.includes(word))) return [];
      return [{tool,score:words.filter(word => nameAndTerms.includes(word)).length}];
    });
    matches.sort((a,b) => b.score-a.score);
    output({tools:matches.slice(0,8).map(({tool}) => tool),total:matches.length});
    return;
  }
  if(command==='update'||command==='update-check'){
    output(await handleUpdateCommand(command==='update-check'?'check':positionals[1]??'status',positionals.slice(command==='update-check'?1:2),{...(values.mode===undefined?{}:{mode:values.mode}),...(values.channel===undefined?{}:{channel:values.channel}),...(typeof values.version==='string'?{target:values.version}:{})},updateCommandContext(values['update-dir'])));return;
  }
  assertNoPendingNpmUpdate();
  if(process.stderr.isTTY&&command!=='mcp'&&['skills','harnesses','paths','serve','register','revoke','setup','managed-bind','managed-policy','dashboard','doctor','call','export'].includes(command)){
    try{const context=updateCommandContext();const notice=cachedUpdateNotice(context.directory,version);if(notice)process.stderr.write(notice);}catch{/* A stale notification cannot break an unrelated command. */}
  }
  if(command==='skills'){output(installSkills(required(values.harness,'harness'),required(values.workspace,'workspace')));return;}
  if (command === 'harnesses') { output(harnessCatalog()); return; }
  const selectedDirectory = () => dataDirectory(values['data-dir']);
  if (command === 'paths') {
    const session = values.session ?? process.env.DUREBAK_SESSION_FILE;
    output(storagePaths(session ? credential(session).data_dir : selectedDirectory())); return;
  }
  if (command === 'serve') {
    const runtime = await startRuntime(selectedDirectory());
    process.stderr.write(`Durebak listening at ${runtime.url}\n`);
    let stopping = false;
    const stop = () => { if (stopping) return; stopping=true; void runtime.close().catch(() => { process.exitCode=1; }); };
    process.once('SIGINT',stop); process.once('SIGTERM',stop);
    return;
  }
  if (command === 'register') {
    const workspace = hash(realpathSync(required(values.workspace,'workspace')));
    const args = { workspace, alias:required(values.alias,'alias'), provider:legacyProvider(resolveHarness(values.harness,values.provider)) };
    const directory = selectedDirectory();
    const file = values.out !== undefined ? resolve(required(values.out,'out')) : managedCredentialPath(directory);
    const fd = openSync(file, 'wx', 0o600);
    let saved = false;
    try {
      const result = z.object({ session:z.object({ id:z.string() }).passthrough(), token:z.string() }).parse(await adminCall(directory,'/v1/register',args));
      try { writeFileSync(fd, JSON.stringify({ data_dir:directory, ...result })+'\n'); }
      catch {
        // The token exists only in this process; without the file nobody can use the session.
        await adminCall(directory,'/v1/revoke',{ id:result.session.id });
        fail('credential_write_failed');
      }
      saved = true;
      output({ session:result.session, credential_file:file });
    } finally { closeSync(fd); if (!saved) unlinkSync(file); }
    return;
  }
  if(command==='managed-bind'){
    const directory=selectedDirectory(),input=managedBindSchema.parse({sessionId:required(positionals[1],'session_id'),harness:required(values.harness,'harness'),nativeId:required(values['native-id'],'native_id'),profile:required(values.profile,'profile'),instance:required(values.instance,'instance'),key:required(values.key,'key')});
    const destination=resolve(required(values.out,'out')),fd=openSync(destination,'wx',0o600);let written=false;
    try{const result=z.object({binding:z.object({id:z.string(),epoch:z.number()}),ownerToken:z.string().nullable()}).parse(await adminCall(directory,'/v1/managed',{operation:'bind',args:input}));
      if(!result.ownerToken)fail('owner_credential_unavailable');writeFileSync(fd,JSON.stringify({data_dir:directory,binding_id:result.binding.id,epoch:result.binding.epoch,owner_token:result.ownerToken})+'\n');written=true;
      output({binding_id:result.binding.id,owner_credential_file:destination,auto_wake:false,host_readiness:'unverified'});
    }finally{closeSync(fd);if(!written)unlinkSync(destination);}return;
  }
  if(command==='managed-policy'){
    const text=required(values.json,'json');if(Buffer.byteLength(text)>131072)fail('request_too_large');let input:unknown;try{input=JSON.parse(text);}catch{fail('invalid_json');}
    output({policy:await adminCall(selectedDirectory(),'/v1/managed',{operation:'policy',args:input}),auto_wake:false,host_readiness:'unverified'});return;
  }
  if (command === 'revoke') { output(await adminCall(selectedDirectory(),'/v1/revoke',{ id:required(positionals[1],'session_id') })); return; }
  if (!['dashboard','setup','doctor','mcp','call','export'].includes(command)) fail('unknown_command');
  const file = required(values.session ?? process.env.DUREBAK_SESSION_FILE, 'session');
  if (command === 'setup') { output(createSetup(resolveHarness(values.harness,values.host),file,required(values.out,'out'))); return; }
  if (command === 'dashboard') {process.stdout.write(renderCollaborationStatus(await sessionCall(file,'collaboration_status',{}) as CollaborationStatus));return;}
  if (command === 'doctor') { const result = await doctor(file); output(result); if (!result.ok) process.exitCode=1; return; }
  if (command === 'mcp') { await serveMcp(file); return; }
  if (command === 'call') {
    const operation = required(positionals[1],'operation');
    if (!Object.hasOwn(operations,operation)) fail('unknown_operation');
    if (values.json !== undefined && values.input !== undefined) fail('choose_json_or_input');
    const text = values.input === undefined ? values.json ?? '{}' : await readCallInput(required(values.input,'input'));
    if (Buffer.byteLength(text)>inputLimit) fail('request_too_large');
    let input: unknown;
    try { input = JSON.parse(text); } catch { fail('invalid_json'); }
    output(await sessionCall(file,operation as Operation,input)); return;
  }
  if (command === 'export') {
    const result = z.object({ markdown:z.string() }).parse(await sessionCall(file,'record',{ id:required(positionals[1],'task_id') }));
    const config = credential(file);
    const destination = values.out !== undefined ? resolve(required(values.out,'out')) : managedRecordPath(config.data_dir,config.session.workspace,positionals[1]!,result.markdown);
    output(exportRecord(destination,result.markdown)); return;
  }
  fail('unknown_command');
}
main().catch(error => {
  const code = error instanceof DomainError ? error.code : error instanceof z.ZodError ? 'invalid_input' : (error as NodeJS.ErrnoException).code ?? 'operation_failed';
  process.stderr.write(JSON.stringify({ error:code })+'\n'); process.exitCode=1;
});
