import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {applyAppSettings,readAppSettings,type AppEdit,type AppId,type AppOptions,type AppRecord} from '../src/app-settings.js';
import {parseAppDocument} from '../src/app-settings-document.js';
const gatewayRoot=path.join(os.tmpdir(),'Agent ACP MCP');
const entry=path.join(gatewayRoot,'dist','src','index.js');

async function fixture(t:TestContext,platform:'win32'|'linux'='win32'){
 const home=await fs.mkdtemp(path.join(os.tmpdir(),'settings-isolated-'));
 t.after(()=>fs.rm(home,{recursive:true,force:true,maxRetries:3}));
 const o:AppOptions={home,platform,env:{},gatewayRoot,nodePath:process.execPath};
 const list=()=>readAppSettings(o);
 const row=(id:AppId,records:AppRecord[])=>records.find(r=>r.id===id)!;
 const get=async(id:AppId)=>row(id,await list());
 const write=async(id:AppId,text:string)=>{
  const record=await get(id);
  await fs.mkdir(path.dirname(record.path),{recursive:true});
  await fs.writeFile(record.path,text);
  return get(id);
 };
 const apply=(...edits:AppEdit[])=>applyAppSettings(o,edits);
 return {home,o,list,get,write,apply,row};
}
const item=(row:AppRecord,changes:AppEdit['changes'],register=false):AppEdit=>({id:row.id,revision:row.revision,changes,register});
const config=(speed:string)=>'{"projects":{"old":{"history":[12345678901234567899]}},"mcpServers":{"unrelated":{"url":"private-url"},"agent":{"command":"node","args":'+JSON.stringify([entry])+',"env":{"CODEX_SPEED":"'+speed+'","CODEX_CLI":"private-path","INTERNAL":"private-text"}}}}\r\n';

test('settings enumerate locations, register six local hosts, re-read managed values and retain opaquely owned keys',async t=>{
 const {o,list,apply,row}=await fixture(t);
 const initial=await list();
 assert.equal(initial.length,6);assert.ok(initial.every(r=>!r.registered&&!r.error));
 for(const entry of initial){
  const after=row(entry.id,await apply(item(entry,{GROK_ENABLED:'true',CODEX_MODEL:'gpt-6-astra',ALLOW_SELF_PROVIDER:'false'},true)));
  assert.equal(after.registered,true);assert.equal(after.env.CODEX_MODEL,'gpt-6-astra');assert.notEqual(after.revision,entry.revision);
  const text=await fs.readFile(after.path,'utf8');
  const expected=path.join(o.gatewayRoot,'dist','src','index.js');
  if(after.path.endsWith('.json')){
   const agent=JSON.parse(text).mcpServers.agent;
   assert.equal(agent.command,o.nodePath);assert.deepEqual(agent.args,[expected]);
  }else{
   assert.ok(text.includes('command = '+JSON.stringify(o.nodePath)));
   assert.ok(text.includes(JSON.stringify([expected])));
  }
 }
 const linux=await readAppSettings({...o,platform:'linux'});
 assert.equal(linux.length,5);assert.ok(linux.every(r=>r.id!=='claude-desktop'));
});

test('Claude sync is scoped, preserves private paths, BOM, large numbers, revisions, and exact backups',async t=>{
 const {write,apply,row}=await fixture(t);
 const before=['\uFEFF'+config('standard'),config('fast')];
 const a=await write('claude-desktop',before[0]),b=await write('claude-cli',before[1]);
 assert.deepEqual(a.env,{CODEX_SPEED:'standard'});assert.equal(JSON.stringify([a,b]).includes('private-'),false);
 const changes={CODEX_SPEED:'standard',AGENT_MCP_DEFAULT_WORKSPACE_MODE:'isolated',AGENT_MCP_DEFAULT_RUNTIME_MINUTES:'110'};
 const records=await apply(item(a,changes),item(b,changes));
 for(const [index,old] of [a,b].entries()){
  const current=row(old.id,records);
  assert.deepEqual(current.env,changes);
  const doc=await fs.readFile(old.path,'utf8');
  assert.equal(doc.startsWith('\uFEFF'),index===0);
  assert.ok(doc.includes('12345678901234567899'));
  const raw=JSON.parse(doc.replace(/^\uFEFF/,''));
  assert.equal(raw.mcpServers.agent.command,'node');assert.equal(raw.mcpServers.agent.env.INTERNAL,'private-text');
  assert.equal(raw.mcpServers.agent.env.CODEX_CLI,'private-path');assert.equal(raw.mcpServers.unrelated.url,'private-url');
  const names=await fs.readdir(path.dirname(old.path));
  const backups=names.filter(n=>n.startsWith(path.basename(old.path)+'.agent-acp-')&&n.endsWith('.bak'));
  assert.equal(backups.length,1);assert.equal(await fs.readFile(path.join(path.dirname(old.path),backups[0]),'utf8'),before[index]);
 }
 await assert.rejects(apply(item(a,{})),{code:'CONFIG_STALE'});
 const updated=await apply(item(row(b.id,records),{CODEX_SPEED:null}));
 assert.equal(row(b.id,updated).env.CODEX_SPEED,undefined);
});

test('Claude pair refuses stale input before any write and rolls back a failure replacing the second file',async t=>{
 const {write,apply,get}=await fixture(t);
 const a=await write('claude-desktop',config('standard')),b=await write('claude-cli',config('fast'));
 const change={CODEX_MODEL:'test-model'};
 await fs.appendFile(b.path,' ');
 await assert.rejects(apply(item(a,change),item(b,change)),{code:'CONFIG_STALE'});
 assert.equal(await fs.readFile(a.path,'utf8'),config('standard'));
 const updated=await get(b.id);
 const original=fs.rename.bind(fs);
 t.mock.method(fs,'rename',async(from:string,to:string)=>{
  if(to===b.path)throw Error('simulated private text');
  return original(from,to);
 });
 await assert.rejects(apply(item(a,change),item(updated,change)),{code:'CONFIG_IO'});
 assert.equal(await fs.readFile(a.path,'utf8'),config('standard'));
 assert.equal(await fs.readFile(b.path,'utf8'),config('fast')+' ');
});

test('TOML edits distinguish multiline strings and quoted agent tables and preserve comments, BOM, CRLF and other sections',async t=>{
 const {write,apply,get}=await fixture(t,'linux');
 const config=['\uFEFFbanner = """','[mcp_servers.agent.env]','CODEX_SPEED = "fake"','"""','[mcp_servers."agent"]','command = "node"','args = '+JSON.stringify([entry]),'[mcp_servers."agent".env] # example',"  CODEX_SPEED = 'standard' # user note",'DO_NOT_COPY = "private-path"','[other]','CODEX_SPEED = "different"',''].join('\r\n');
 const old=await write('codex',config);
 assert.deepEqual(old.env,{CODEX_SPEED:'standard'});
 await apply(item(old,{CODEX_SPEED:'fast',GEMINI_ENABLED:'true'}));
 const text=await fs.readFile(old.path,'utf8');
 assert.equal(text,config.replace("'standard'",'"fast"').replace('[other]','GEMINI_ENABLED = "true"\r\n[other]'));
 await apply(item(await get('codex'),{CODEX_SPEED:null}));
 const after=await get('codex');
 assert.deepEqual(after.env,{GEMINI_ENABLED:'true'});
 assert.ok((await fs.readFile(old.path,'utf8')).includes('# user note'));
});

test('inline and dotted TOML env changes preserve other settings and never parse lookalike tables',()=>{
 const launch={command:'node',args:['server.js']};
 for(const text of [
  '[mcp_servers.agent]\ncommand="node"\nenv={ GROK_ENABLED="true", KEEP="private-value" } # note\n',
  '[mcp_servers.agent]\ncommand="node"\nenv.GROK_ENABLED = "true"\nenv.KEEP = "private-value"\n',
  '[mcp_servers.agent]\ncommand="node"\n[mcp_servers.agent.env]\nGROK_ENABLED="true"\nKEEP="private-value"\n']){
  const doc=parseAppDocument(text,'toml');
  const out=doc.edit({GROK_ENABLED:null,AGY_EFFORT:'high'},launch);
  const next=parseAppDocument(out,'toml');
  assert.equal(next.env.AGY_EFFORT,'high');assert.equal(next.env.KEEP,'private-value');assert.equal(next.env.GROK_ENABLED,undefined);
 }
 const other=parseAppDocument('[mcp_servers."agent.env"]\nGROK_ENABLED="true"\n','toml');
 assert.equal(other.registered,false);
});

test('invalid or sensitive inputs, malformed config, duplicate keys and unrelated multi-writes fail closed',async t=>{
 const {get,apply,write}=await fixture(t);
 const a=await get('codex'),b=await get('grok');
 for(const edit of [{CUSTOM_KEY:'1'},{CODEX_CLI:null},{GEMINI_EFFORT:'high'},{CODEX_MODEL:'malformed\nvalue'},
  {AGENT_MCP_DEFAULT_RUNTIME_MINUTES:'121'},{GROK_SPEED:'fast'},{CODEX_SPEED:'invalid'},{ALLOW_SELF_PROVIDER:'maybe'}] as AppEdit['changes'][]){
  await assert.rejects(apply(item(a,edit,true)),{code:'CONFIG_INVALID'});
 }
 await assert.rejects(apply(item(a,{},true),item(b,{},true)),{code:'CONFIG_INVALID'});
 await assert.rejects(apply(item(a,{})),{code:'CONFIG_INVALID'});
 await assert.rejects(fs.stat(a.path),{code:'ENOENT'});
 for(const text of ['{"private-value":','{"mcpServers":{},"mcpServers":{}}','{"mcpServers":{"agent":{"env":{"CODEX_MODEL":"private-value\\n"}}}}']){
  const broken=await write('claude-cli',text);
  assert.ok(broken.error);assert.ok(!JSON.stringify(broken).includes('private-value'));
  assert.equal(await fs.readFile(broken.path,'utf8'),text);
 }
});

test('MSIX desktop profile is detected and unsafe linked directories and hardlinked files cannot be edited',async t=>{
 const {home,get,apply,write}=await fixture(t);
 const msix=path.join(home,'AppData','Local','Packages','Claude_fixture','LocalCache','Roaming','Claude');
 await fs.mkdir(msix,{recursive:true});
 const desktop=await write('claude-desktop',config('fast'));
 assert.equal(path.dirname(desktop.path),msix);
 const destination=path.join(home,'outside');await fs.mkdir(destination);
 const missing=await get('gemini');
 await fs.symlink(destination,path.dirname(missing.path),process.platform==='win32'?'junction':'dir');
 await assert.rejects(apply(item(missing,{},true)),{code:'CONFIG_UNSAFE'});
 assert.deepEqual(await fs.readdir(destination),[]);
 const cli=await write('claude-cli',config('standard'));
 await fs.link(cli.path,path.join(destination,'other.json'));
 await assert.rejects(apply(item(cli,{GROK_ENABLED:'false'})),{code:'CONFIG_UNSAFE'});
});

test('concurrent saves based on the same revision cannot both commit',async t=>{
 const {write,apply}=await fixture(t);
 const old=await write('claude-cli',config('standard'));
 const outcome=await Promise.allSettled(['model-one','model-two'].map(CODEX_MODEL=>apply(item(old,{CODEX_MODEL}))));
 assert.equal(outcome.filter(s=>s.status==='fulfilled').length,1);
 const rejected=outcome.find(s=>s.status==='rejected');
 assert.ok(rejected&&['CONFIG_BUSY','CONFIG_STALE'].includes(rejected.reason.code));
});

test('Claude pair guards unchanged source even if an external writer edits it during the target replacement',async t=>{
 const {write,apply}=await fixture(t);
 const target=await write('claude-desktop',config('standard')),source=await write('claude-cli',config('fast'));
 const original=fs.rename.bind(fs);
 let external=false;
 t.mock.method(fs,'rename',async(from:string,to:string)=>{
  await original(from,to);
  if(to===target.path&&!external){
   external=true;
   await fs.appendFile(source.path,' ');
  }
 });
 await assert.rejects(apply(item(source,{}),item(target,{CODEX_SPEED:'fast'})),{code:'CONFIG_STALE'});
 assert.equal(external,true);
 assert.equal(await fs.readFile(target.path,'utf8'),config('standard'));
 assert.equal(await fs.readFile(source.path,'utf8'),config('fast')+' ');
});

test('foreign agent registration is read-only and no values are projected from it',async t=>{
 const {write,apply,get}=await fixture(t);
 for(const id of ['grok','claude-cli'] as const){
  const missing=await get(id);
  const text=id==='grok'?'[mcp_servers.agent]\ncommand="node"\nargs=["foreign.js"]\n[mcp_servers.agent.env]\nGROK_ENABLED="true"':config('fast').replace('"node"','"foreign"');
  const foreign=await write(id,text);
  assert.ok(foreign.error);assert.deepEqual(foreign.env,{});
  await assert.rejects(apply(item(missing,{GROK_ENABLED:'false'},true)),{code:'CONFIG_INVALID'});
  assert.equal(await fs.readFile(foreign.path,'utf8'),text);
 }
});
