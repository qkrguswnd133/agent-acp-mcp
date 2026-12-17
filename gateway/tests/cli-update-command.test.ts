import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {executeCli,parseCliArgs} from '../src/cli-update-command.js';
import type {CliInspection} from '../src/cli-update-providers.js';
import type {ProviderName} from '../src/types.js';
import {cliHostPaths,loadCliEnvironment,savedCliConfiguration,liveCliHosts,hostConflicts} from '../src/cli-update-environment.js';
import {processIdentityAsync} from '../src/process-identity.js';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
const row=(p:ProviderName):CliInspection=>({provider:p,status:'available',currentVersion:'1.2.3',latestVersion:'1.2.4',path:'/bin/'+p,method:'native'});
const updateLock=async<T>(_p:ProviderName,action:()=>Promise<T>)=>action();
function fixture(directory:string){
 return {journal:directory,inspect:async(p:ProviderName)=>row(p),lock:updateLock,apply:async(_p:ProviderName,item:CliInspection,verify:()=>Promise<void>)=>{
   await verify();return {...item,status:'current' as const,currentVersion:item.latestVersion};
 }};
}
test('CLI inventory action cannot mutate or create journals; rejects unsupported arguments',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'agent-acp-cli-test-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const never=async()=>{throw Error('unexpected update');};
 const state=await executeCli(parseCliArgs(['list','--json']),{...fixture(dir),lock:never,apply:never});
 assert.equal(state.rows.length,3);assert.deepEqual(await fs.readdir(dir),[]);
 for(const args of [['update','../codex'],['status','--operation-id','../../a'],['list','--all'],['update','--all','--expected-version','1.0.0']])assert.throws(()=>parseCliArgs(args));
});
test('same operation ID is never replayed, and offline polling observes the verify phase after monitor restart',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'agent-acp-cli-test-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const id=randomUUID(),opts=parseCliArgs(['update','codex','--operation-id',id]), deps=fixture(dir);
 const read=()=>executeCli(parseCliArgs(['status','--operation-id',id]),deps);
 assert.equal((await read()).operationId,null);
 let applies=0;
 deps.apply=async(p,item,verify)=>{
   applies++;assert.equal((await read()).rows[0].status,'updating');await verify();
   assert.equal((await read()).rows[0].status,'verifying');assert.equal((await executeCli(opts,deps)).busy,true);
   return {...item,status:'current',currentVersion:'1.2.4'};
 };
 const result=await executeCli(opts,deps);
 assert.equal(result.rows[0].status,'updated');assert.equal(result.rows[0].previousVersion,'1.2.3');assert.equal(result.rows[0].verifiedVersion,'1.2.4');
 assert.equal((await read()).busy,false);assert.deepEqual(await executeCli(opts,deps),result);assert.equal(applies,1);
});
test('batch skips busy and unavailable targets, and continues to verify eligible upgrades',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'agent-acp-cli-test-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const deps=fixture(dir),mutations:ProviderName[]=[];
 const res=await executeCli(parseCliArgs(['update','--all']),{...deps,inspect:async p=>p==='codex'?{...row(p),status:'error',message:'offline'}:row(p),lock:async (p,fn)=>{
   if(p==='grok')throw Object.assign(Error('active session'),{code:'CLI_UPDATE_BUSY'});mutations.push(p);return fn();
 }});
 assert.deepEqual(res.rows.map(r=>r.status),['blocked','updated','error']);assert.deepEqual(mutations,['claude']);assert.equal(res.rows[0].retryable,true);
});
test('displayed target or version drift and fresh locked inspection prevent updating the wrong copy',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'agent-acp-cli-test-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const deps=fixture(dir);let applies=0,inspections=0;
 const apply=async(p:ProviderName)=>{applies++;return row(p);};
 const inspect=async(p:ProviderName)=>({...row(p),path:++inspections===1?'/bin/grok':'/other/grok'});
 for(const args of [['--expected-path','/different/grok'],['--expected-version','0.0.0'],['--expected-latest','1.2.5'],[]]){
   inspections=0;const s=await executeCli(parseCliArgs(['update','grok',...args]),{...deps,apply,inspect});
   assert.equal(s.rows[0].status,'blocked');
 }
 assert.equal(applies,0);
});
test('offline Gateway path discovery reads registered CLI overrides exclusively',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'agent-acp-config-test-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const conf=path.join(dir,'.codex');await fs.mkdir(conf);
 const codexConfig=path.join(conf,'config.toml');const sample={HOME:dir,CODEX_HOME:conf,APPDATA:path.join(dir,'roaming'),LOCALAPPDATA:path.join(dir,'local'),USERPROFILE:dir};
 await fs.writeFile(codexConfig,'model="other"\n');assert.deepEqual(await savedCliConfiguration(sample,'linux'),[]);
 await fs.writeFile(codexConfig,'[mcp_servers.agent.env]\nCLAUDE_CLI="/fixtures/sample/claude"\nOPENAI_API_KEY="never"\n');
 await fs.writeFile(path.join(dir,'.claude.json'),JSON.stringify({projects:{'/project':{mcpServers:{agent:{env:{CODEX_CLI:'/opt/codex',SECRET:'x'}}}}}}));
 assert.deepEqual(await savedCliConfiguration(sample,'linux'),[{CLAUDE_CLI:'/fixtures/sample/claude'},{CODEX_CLI:'/opt/codex'}]);
 const msix=path.join(sample.LOCALAPPDATA,'Packages','Claude_example','LocalCache','Roaming','Claude');await fs.mkdir(msix,{recursive:true});
 await fs.writeFile(path.join(msix,'claude_desktop_config.json'),JSON.stringify({mcpServers:{agent:{env:{GROK_CLI:'/opt/grok',TOKEN:'secret'}}}}));
 assert.deepEqual((await savedCliConfiguration(sample,'win32')).at(-1),{GROK_CLI:'/opt/grok'});
 assert.deepEqual(cliHostPaths({PATH:'C:/cli',TOKEN:'secret'}),{PATH:'C:/cli'});
});
test('CLI updater reads only the selected Claude Desktop profile and never scans it on Linux',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'agent-acp-desktop-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const env={HOME:dir,USERPROFILE:dir,APPDATA:path.join(dir,'roaming'),LOCALAPPDATA:path.join(dir,'local')};
 const data=path.join(env.LOCALAPPDATA,'Claude-Data','claude_test123');
 const old=path.join(env.LOCALAPPDATA,'Packages','Claude_test123','LocalCache','Roaming','Claude');
 const root='D:/Apps/Agent ACP MCP',entry=path.win32.join(root,'dist/src/index.js');
 const write=async(folder:string,exe:string)=>fs.writeFile(path.join(folder,'claude_desktop_config.json'),
  JSON.stringify({mcpServers:{agent:{command:'node',args:[entry],env:{CLAUDE_CLI:exe,SECRET:'private-value'}}}}));
 await Promise.all([old,data].map(folder=>fs.mkdir(folder,{recursive:true})));
 await write(data,'current');
 assert.deepEqual(await savedCliConfiguration(env,'win32',root),[{CLAUDE_CLI:'current'}]);
 await write(old,'legacy');
 await assert.rejects(savedCliConfiguration(env,'win32',root,async()=>[]));
 assert.deepEqual(await savedCliConfiguration(env,'win32',root,async()=>[data]),[{CLAUDE_CLI:'current'}]);
 assert.deepEqual(await savedCliConfiguration(env,'win32',root,async()=>[old]),[{CLAUDE_CLI:'legacy'}]);
 let probes=0;
 assert.deepEqual(await savedCliConfiguration(env,'linux',undefined,async()=>{probes++;return [data];}),[]);
 assert.equal(probes,0);
});
for(const platform of ['win32','linux'] as const){
 test('offline '+platform+' excludes other same-name MCP servers before trusting CLI overrides',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'agent-acp-owner-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const sample={HOME:dir,USERPROFILE:dir,APPDATA:path.join(dir,'roaming'),LOCALAPPDATA:path.join(dir,'local')};
  const windows=platform==='win32',paths=windows?path.win32:path.posix;
  const root=windows?'D:/Apps/Agent ACP MCP':'/opt/agent-acp-mcp';
  const entry=paths.join(root,'dist','src','index.js');
  const valid={command:windows?'node.exe':'node',args:[entry],env:{GROK_CLI:'accepted'}};
  const foreign={...valid,args:[paths.join(root,'other','dist','src','index.js')],env:{PATH:'foreign'}};
  const server=(agent:unknown)=>({mcpServers:{agent}});
  await Promise.all(['.codex','.grok','.gemini/config'].map(p=>fs.mkdir(path.join(dir,p),{recursive:true})));
  await Promise.all([
   fs.writeFile(path.join(dir,'.codex','config.toml'),'[mcp_servers.agent]\ncommand="node"\nargs='+JSON.stringify(foreign.args)+'\n[mcp_servers.agent.env]\nCODEX_CLI="foreign"'),
   fs.writeFile(path.join(dir,'.grok','config.toml'),'[mcp_servers.agent]\ncommand="node"\nargs='+JSON.stringify([windows?entry.toLowerCase().replaceAll('\\','/'):entry])+'\n[mcp_servers.agent.env]\nCODEX_CLI="accepted"'),
   fs.writeFile(path.join(dir,'.claude.json'),JSON.stringify({...server(foreign),projects:{own:server(valid),other:server(foreign),remote:server({...valid,url:'other',env:{PATH:'foreign'}})}})),
   fs.writeFile(path.join(dir,'.gemini','settings.json'),JSON.stringify(server({...valid,command:'not-node',env:{GEMINI_ENABLED:'true'}}))),
   fs.writeFile(path.join(dir,'.gemini','config','mcp_config.json'),JSON.stringify(server({...valid,serverUrl:'other',env:{AGY_ENABLED:'true'}})))
  ]);
  assert.deepEqual(await savedCliConfiguration(sample,platform,root),[{CODEX_CLI:'accepted'},{GROK_CLI:'accepted'}]);
 });
 test('offline '+platform+' discovery uses only the six supported apps and registered agent launch keys',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'agent-acp-offline-'));
  t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const sample={HOME:dir,USERPROFILE:dir,APPDATA:path.join(dir,'roaming'),LOCALAPPDATA:path.join(dir,'local')};
  const write=async(rel:string,contents:string)=>{
    const file=path.join(dir,rel);await fs.mkdir(path.dirname(file),{recursive:true});await fs.writeFile(file,contents);
  };
  const reg=(env:Record<string,string>)=>({mcpServers:{agent:{env}}});
  const pathA=path.join(dir,'cli-a'),pathB=path.join(dir,'cli-b');
  const codex={GROK_CLI:pathA};
  const grok={CODEX_CLI:pathA,AGY_ENABLED:'true',AGY_CLI:pathA};
  const cli={CLAUDE_CLI:pathA};
  const gemini={GEMINI_ENABLED:'true',GEMINI_CLI:pathA};
  const agy={AGY_ENABLED:'true',AGY_CLI:pathB};
  const desktop={CODEX_CLI_PATH:pathA};
  await Promise.all([
   write('.codex/config.toml','[mcp_servers.agent.env]\nGROK_CLI='+JSON.stringify(pathA)+'\n'),
   write('.grok/config.toml','\uFEFF[mcp_servers."agent"]\r\nenv = { CODEX_CLI = '+JSON.stringify(pathA)+', AGY_CLI = '+JSON.stringify(pathA)+', AGY_ENABLED = "true", SECRET = "ignored" }\r\n'),
   write('.claude.json',JSON.stringify(reg(cli))),
   write('.gemini/settings.json','\uFEFF'+JSON.stringify({...reg({...gemini,GOOGLE_API_KEY:'ignored'}),projects:{private:reg({AGY_CLI:'not-a-project-scope'})}})),
   write('.gemini/config/mcp_config.json',JSON.stringify(reg({...agy,TOKEN:'ignored'}))),
   write('roaming/Claude/claude_desktop_config.json',JSON.stringify(reg(desktop)))
  ]);
  const hosts=await savedCliConfiguration(sample,platform);
  assert.deepEqual(hosts,[codex,grok,cli,gemini,agy,...(platform==='win32'?[desktop]:[])]);
  const conflicts=await hostConflicts(hosts,async(provider,env)=>provider==='agy'?env.AGY_CLI:pathA);
  assert.deepEqual([...conflicts.keys()],['agy']);
  await Promise.all([
   write('.grok/config.toml','notes = """\n[mcp_servers.agent.env]\nAGY_ENABLED="true"\n"""\n[mcp_servers.other.env]\nGROK_CLI="unused"\n'),
   write('.gemini/settings.json',JSON.stringify({mcpServers:{other:{env:gemini}},GEMINI_CLI:'unused'})),
   write('.gemini/config/mcp_config.json',JSON.stringify({projects:{p:reg(agy)},env:agy}))
  ]);
  assert.deepEqual(await savedCliConfiguration(sample,platform),[codex,cli,...(platform==='win32'?[desktop]:[])]);
 });
}
test('offline malformed settings fail closed without disclosing config values',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'agent-acp-malformed-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 await fs.mkdir(path.join(dir,'.gemini'));
 const file=path.join(dir,'.gemini','settings.json');
 for(const raw of ['{"mcpServers":private-settings-content}',JSON.stringify({mcpServers:{agent:{env:{AGY_CLI:['private-settings-content']}}}})]){
  await fs.writeFile(file,raw);
  await assert.rejects(savedCliConfiguration({HOME:dir},'linux'),(e:Error)=>/Cannot verify saved MCP settings/.test(e.message)&&!e.message.includes('private-settings-content'));
 }
});
test('verified live hosts override the caller and ambiguous contexts cannot select a different executable',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'agent-acp-cli-hosts-'));
 const state=path.join(dir,'state'),folder=path.join(state,'gateways');
 await fs.mkdir(folder,{recursive:true});
 const child=spawn(process.execPath,['-e','setInterval(()=>{},60000)'],{stdio:'ignore',windowsHide:true});
 const stopped=once(child,'close');await once(child,'spawn');
 const keys=['PATH','CLAUDE_CLI','CODEX_CLI','CODEX_CLI_PATH','GROK_CLI'];
 const old=Object.fromEntries(keys.map(key=>[key,process.env[key]]));
 t.after(async()=>{child.kill();await stopped;for(const key of keys){if(old[key]===undefined)delete process.env[key];else process.env[key]=old[key];}await fs.rm(dir,{recursive:true,force:true});});
 const host=async(pid:number,paths:Record<string,string>,start=processIdentityAsync(pid))=>{
   const startIdentity=await start;assert.ok(startIdentity);
   await fs.writeFile(path.join(folder,pid+'.json'),JSON.stringify({pid,startIdentity,installRoot:dir,cliPaths:paths}));
 };
 const basePath=process.env.PATH!;
 const binary=path.join(dir,'codex');
 await fs.writeFile(binary,'fixture');await fs.writeFile(path.join(dir,'other'),'fixture');
 process.env.CODEX_CLI=path.join(dir,'other');
 await host(process.pid,{PATH:basePath,CODEX_CLI:binary});
 assert.equal((await loadCliEnvironment(dir,state)).size,0);assert.equal(process.env.CODEX_CLI,binary);
 await host(child.pid!,{PATH:basePath+path.delimiter+dir,CODEX_CLI:binary});
 assert.equal((await loadCliEnvironment(dir,state)).size,0);
 await host(child.pid!,{PATH:basePath,CODEX_CLI:path.join(dir,'other')});
 assert.deepEqual([...(await loadCliEnvironment(dir,state)).keys()],['codex']);
 await host(child.pid!,{PATH:basePath,CODEX_CLI:path.join(dir,'other')},Promise.resolve(process.platform==='win32'?'638700000000000000':'stale-generation'));
 assert.equal((await loadCliEnvironment(dir,state)).size,0);
});

test('one Windows inventory excludes absent and reused service PIDs before any permission probe',async()=>{
  const startIdentity='638713456789000000';
  const row=(pid:number,creationKey:string|null)=>({pid,creationKey,imageName:'svchost.exe',createdAt:null,observedAt:''});
  const records=[1,2,3].map(pid=>({pid,startIdentity,cliPaths:{PATH:'host'+pid}}));
  let scans=0;
  const live=await liveCliHosts(records,'win32',async()=>{
    scans++;
    return {complete:true,observedAt:'',processes:[row(1,'windows:638713456789000010'),row(3,'windows:'+startIdentity)]};
  });
  assert.deepEqual(live,[{PATH:'host3'}]);assert.equal(scans,1);
  await assert.rejects(liveCliHosts(records,'win32',async()=>({complete:true,observedAt:'',processes:[row(1,null)]})),/IDENTITY_UNKNOWN/);
  await assert.rejects(liveCliHosts(records,'win32',async()=>({complete:false,observedAt:'',processes:[]})),/INVENTORY_UNAVAILABLE/);
});
test('different host PATHs compare resolved files independently and isolate provider errors',async()=>{
  const hosts=[{PATH:'one'},{PATH:'two'}];
  const conflicts=await hostConflicts(hosts,async(p,env)=>{
    if(p==='grok')throw Error('denied');
    return p==='codex'?path.resolve(env.PATH!,'codex'):process.execPath;
  });
  assert.deepEqual([...conflicts.keys()],['grok','codex']);
  assert.match(conflicts.get('grok')!,/읽기 권한/);
  assert.match(conflicts.get('codex')!,/실행 파일이 다릅니다/);
});
