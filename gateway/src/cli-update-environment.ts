import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {processIdentityAsync,matchesWindowsCimCreation} from './process-identity.js';
import {readProcessInventory,type ProcessInventory} from './process-inventory.js';
import {home} from './process.js';
import {resolveClaudeExecutable} from './claude-launch.js';
import {providerNames,isGoogle,type ProviderName} from './types.js';
import {resolveGoogleExecutable} from './google-launch.js';

// The registry intentionally captures only executable selection and opt-in flags, never arbitrary MCP env.
const pathKeys = ['PATH','GROK_CLI','CLAUDE_CLI','CODEX_CLI','CODEX_CLI_PATH','GEMINI_CLI','AGY_CLI','GEMINI_ENABLED','AGY_ENABLED'] as const;
type Paths = Partial<Record<typeof pathKeys[number], string>>;
export function cliHostPaths(env: NodeJS.ProcessEnv): Paths {
  return Object.fromEntries(pathKeys.flatMap(key => typeof env[key]==='string' ? [[key,env[key]]] : []));
}
const equivalent = (value:string) => process.platform==='win32'?path.win32.normalize(value).toLowerCase():value;

async function optionalFile(file:string):Promise<string|undefined> {
  try{return await fs.readFile(file,'utf8');}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return;throw error;}
}
function object(value:unknown):value is Record<string,unknown>{
  return value!==null&&typeof value==='object'&&!Array.isArray(value);
}

function configuredPaths(value:unknown):Paths {
  if(value===undefined)return {};
  if(!object(value))throw Error('Invalid MCP server environment.');
  const paths:Paths={};
  for(const key of pathKeys){
    if(!Object.hasOwn(value,key))continue;
    const setting=value[key];
    if(typeof setting!=='string'||setting.includes('\0'))throw Error('Invalid MCP path setting.');
    paths[key]=setting;
  }
  return paths;
}

// The name "agent" is not unique to this Gateway. Only accept a local Node
// command for the same entrypoint that the settings store would recognize.
function matchesGateway(platform:NodeJS.Platform,installRoot:string,command:unknown,firstArg:unknown,remote:boolean){
  const paths=platform==='win32'?path.win32:path.posix;
  if(remote||typeof command!=='string'||typeof firstArg!=='string'||!paths.isAbsolute(firstArg))return false;
  const node=command==='node'||platform==='win32'&&command.toLowerCase()==='node.exe'||
    paths.isAbsolute(command)&&(/^(node|nodejs|node\.exe)$/i.test(paths.basename(command))||paths.relative(command,process.execPath)==='');
  return node&&paths.relative(firstArg,paths.join(installRoot,'dist','src','index.js'))==='';
}

// The unscoped projection is for discovery only. Before using these paths for
// CLI execution or installation, loadCliEnvironment supplies its installation root.
export async function savedCliConfiguration(env=process.env,platform=process.platform,installRoot?:string):Promise<Paths[]> {
  const home=(platform==='win32'?env.USERPROFILE:env.HOME)||os.homedir(),settings:Paths[]=[];
  const tomlFiles=[path.join(env.CODEX_HOME||path.join(home,'.codex'),'config.toml'),path.join(home,'.grok','config.toml')];
  const claudeCli=path.join(home,'.claude.json');
  const jsonFiles=[claudeCli,path.join(home,'.gemini','settings.json'),path.join(home,'.gemini','config','mcp_config.json')];
  if(platform==='win32'){
    if(env.APPDATA)jsonFiles.push(path.join(env.APPDATA,'Claude','claude_desktop_config.json'));
    if(env.LOCALAPPDATA){
      const packages=path.join(env.LOCALAPPDATA,'Packages');
      let names:string[]=[];
      try{names=await fs.readdir(packages);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
      for(const n of names.filter(n=>/^Claude_[a-z\d]+$/i.test(n)))jsonFiles.push(path.join(packages,n,'LocalCache','Roaming','Claude','claude_desktop_config.json'));
    }
  }
  const {parseAppDocument}=await import('./app-settings-document.js');
  for(const file of [...tomlFiles,...jsonFiles]){
    const raw=(await optionalFile(file))?.replace(/^\uFEFF/,'');
    if(!raw?.trim())continue;
    try{
      const doc=parseAppDocument(raw,file.endsWith('.toml')?'toml':'json');
      if(doc.registered&&(installRoot===undefined||matchesGateway(platform,installRoot,doc.command,doc.firstArg,doc.remote))){
        settings.push(configuredPaths(doc.env));
      }
      // Only Claude Code persists per-project registrations in the user file.
      if(file!==claudeCli)continue;
      const projects=JSON.parse(raw).projects;
      if(!object(projects))continue;
      for(const scope of Object.values(projects)){
        if(!object(scope)||!object(scope.mcpServers)||!object(scope.mcpServers.agent))continue;
        const agent=scope.mcpServers.agent;
        const remote=['url','httpUrl','serverUrl'].some(k=>Object.hasOwn(agent,k));
        if(installRoot!==undefined&&!matchesGateway(platform,installRoot,agent.command,Array.isArray(agent.args)?agent.args[0]:undefined,remote))continue;
        settings.push(configuredPaths(agent.env));
      }
    }catch{
      // Parser messages may contain unrelated credentials or config snippets.
      throw Error('Cannot verify saved MCP settings. Check the host configuration or reconnect the Gateway.');
    }
  }
  return settings;
}

type HostRecord = {pid:number;startIdentity?:string;cliPaths?:Paths};
type ResolveHost = (provider:ProviderName, env:Paths)=>Promise<string|undefined>;

async function resolveHost(provider:ProviderName, env:Paths):Promise<string|undefined> {
  if(isGoogle(provider))return resolveGoogleExecutable(provider,env);
  if(provider==='grok')return env.GROK_CLI||path.join(home,'.grok','bin',process.platform==='win32'?'grok.exe':'grok');
  if(provider==='claude')return resolveClaudeExecutable({explicit:env.CLAUDE_CLI,executablePath:env.PATH});
  const {resolveCodexExecutable}=await import('./providers/codex.js');
  return resolveCodexExecutable(env);
}

const googleEnabled=(env:Paths,name:'gemini'|'agy')=>/^(true|1|yes|on|enabled)$/i.test(env[name==='agy'?'AGY_ENABLED':'GEMINI_ENABLED']?.trim()??'');

// Compare creation identities before trusting registry paths. Protected Windows
// services often reuse Gateway PIDs and cannot be probed with process.kill(pid,0).
export async function liveCliHosts(records:HostRecord[],platform=process.platform,
  inventory:()=>Promise<ProcessInventory>=()=>readProcessInventory({platform:'win32'})):Promise<Paths[]> {
  if(!records.length)return [];
  let processes:Map<number,string|null|undefined>|undefined;
  if(platform==='win32'){
    const snapshot=await inventory().catch(()=>{throw Error('CLI_INVENTORY_UNAVAILABLE');});
    if(!snapshot.complete)throw Error('CLI_INVENTORY_UNAVAILABLE');
    processes=new Map(snapshot.processes.map(row=>[row.pid,row.creationKey]));
  }
  const hosts:Paths[]=[];
  for(const record of records){
    if(processes){
      if(!processes.has(record.pid))continue;
      const key=processes.get(record.pid);
      if(!key||!/^windows:\d{15,20}$/.test(key)||!/^\d{15,20}$/.test(record.startIdentity??''))throw Error('CLI_IDENTITY_UNKNOWN');
      if(!matchesWindowsCimCreation(key.slice(8),record.startIdentity!))continue;
    }else{
      const identity=await processIdentityAsync(record.pid);
      if(!identity){
        try{process.kill(record.pid,0);}catch(error){
          if((error as NodeJS.ErrnoException).code==='ESRCH')continue;
        }
        throw Error('CLI_IDENTITY_UNKNOWN');
      }
      if(!record.startIdentity)throw Error('CLI_IDENTITY_UNKNOWN');
      if(identity!==record.startIdentity)continue;
    }
    if(typeof record.cliPaths?.PATH!=='string')throw Error('CLI_HOST_PATHS_MISSING');
    hosts.push(record.cliPaths);
  }
  return hosts;
}

// Resolve each distinct search context without changing the parent process PATH
// or executing the CLI. Only a single shared target permits unattended updates.
export async function hostConflicts(hosts:Paths[],resolve:ResolveHost=resolveHost){
  const conflicts=new Map<ProviderName,string>();
  for(const provider of providerNames){
    const relevant=isGoogle(provider)?hosts.filter(h=>googleEnabled(h,provider)):hosts;
    if(!relevant.length)continue;
    const key=(provider.toUpperCase()+'_CLI') as keyof Paths;
    const contexts=new Map<string,Paths>();
    for(const env of relevant){
      const explicit=env[key]??(provider==='codex'?env.CODEX_CLI_PATH:undefined);
      if(explicit!==undefined&&(typeof explicit!=='string'||!path.isAbsolute(explicit))){
        conflicts.set(provider,'CLI 실행 경로 설정에 절대 경로를 지정하세요.');
        break;
      }
      contexts.set(JSON.stringify([explicit,env.PATH]),env);
    }
    if(conflicts.has(provider)||contexts.size<2)continue;
    try{
      const targets=new Set<string|undefined>();
      for(const env of contexts.values()){
        const file=await resolve(provider,env);
        if(file===undefined)targets.add(undefined);
        else{
          const real=await fs.realpath(file).catch(error=>{
            if(error.code==='ENOENT')return file;
            throw error;
          });
          targets.add(equivalent(real));
        }
        if(targets.size>1){
          conflicts.set(provider,'Gateway 호스트별 CLI 실행 파일이 다릅니다. 각 호스트의 CLI 경로 설정을 확인하세요.');
          break;
        }
      }
    }catch{conflicts.set(provider,'Gateway 호스트별 CLI 실행 경로를 확인할 수 없습니다. 경로와 읽기 권한을 확인하세요.');}
  }
  return conflicts;
}

export async function loadCliEnvironment(installRoot:string,stateRoot:string) {
  const folder=path.join(stateRoot,'gateways');
  let names:string[]=[];
  try{names=await fs.readdir(folder);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  const records:HostRecord[]=[];
  for(const name of names.filter(n=>/^\d+\.json$/.test(n))){
    const raw=await optionalFile(path.join(folder,name));
    if(!raw)continue;
    let record;
    try{record=JSON.parse(raw);}catch{throw Error('CLI_REGISTRY_INVALID');}
    if(record.installRoot===installRoot&&record.pid===Number.parseInt(name,10))records.push(record);
  }
  const hosts=await liveCliHosts(records);
  if(!hosts.length){
    const current=cliHostPaths(process.env);
    for(const configured of await savedCliConfiguration(process.env,process.platform,installRoot))hosts.push({...current,...configured});
  }
  const conflicts=await hostConflicts(hosts);
  // This runs only in the short-lived CLI management process.
  if(hosts.length){
    // Optional CLIs may be enabled on only one host. Resolve against its
    // search path before applying the first host's environment.
    const selected={...hosts[0]};
    for(const name of ['gemini','agy'] as const){
      const host=hosts.find(h=>googleEnabled(h,name));
      if(!host)continue;
      selected[name==='agy'?'AGY_ENABLED':'GEMINI_ENABLED']='true';
      const key=name==='agy'?'AGY_CLI':'GEMINI_CLI';
      selected[key]=host[key];
      if(host.PATH!==selected.PATH&&!conflicts.has(name)){
        try{
          const executable=await resolveGoogleExecutable(name,host);
          if(executable)selected[key]=executable;
          else conflicts.set(name,'활성화된 Gateway 호스트에서 CLI를 찾을 수 없습니다.');
        }catch{conflicts.set(name,'CLI 실행 경로를 확인할 수 없습니다.');}
      }
    }
    for(const key of pathKeys){
      const value=selected[key];
      if(typeof value==='string')process.env[key]=value;
      else delete process.env[key];
    }
  }
  return conflicts;
}
