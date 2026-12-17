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
export async function savedCliConfiguration(env=process.env,platform=process.platform):Promise<Paths[]> {
  const home=(platform==='win32'?env.USERPROFILE:env.HOME)||os.homedir(), settings:Paths[]=[];
  const toml=await optionalFile(path.join(env.CODEX_HOME||path.join(home,'.codex'),'config.toml'));
  if(toml){
    let inside=false,registered=false;const values:Paths={};
    for(const line of toml.split(/\r?\n/)){
      if(/^\s*\[/.test(line)){
        inside=/^\s*\[mcp_servers\.(?:agent|"agent")\.env\]\s*(?:#.*)?$/.test(line);
        registered||=inside||/^\s*\[mcp_servers\.(?:agent|"agent")\]\s*(?:#.*)?$/.test(line);continue;
      }
      if(!inside)continue;
      const key=line.match(/^\s*(GROK_CLI|CLAUDE_CLI|CODEX_CLI|CODEX_CLI_PATH|GEMINI_CLI|AGY_CLI|GEMINI_ENABLED|AGY_ENABLED|PATH)\s*=\s*(.*)$/);
      if(key){
        const quoted=key[2].match(/^("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/);
        if(!quoted)throw Error('Unsupported MCP path setting. Reconnect the Gateway to read its active configuration.');
        values[key[1] as keyof Paths]=quoted[1][0]==='"'?JSON.parse(quoted[1]):quoted[1].slice(1,-1);
      }
    }
    if(registered)settings.push(values);
  }
  const files=[path.join(home,'.claude.json')];
  if(platform==='win32'){
    if(env.APPDATA)files.push(path.join(env.APPDATA,'Claude','claude_desktop_config.json'));
    if(env.LOCALAPPDATA){
      const packages=path.join(env.LOCALAPPDATA,'Packages');
      let names:string[]=[];
      try{names=await fs.readdir(packages);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
      for(const n of names.filter(n=>/^Claude_[a-z\d]+$/i.test(n)))files.push(path.join(packages,n,'LocalCache','Roaming','Claude','claude_desktop_config.json'));
    }
  }
  for(const file of files){
    const claude=await optionalFile(file);
    if(!claude)continue;
    const config=JSON.parse(claude);
    for(const scope of [config,...Object.values(config.projects??{})] as {mcpServers?:{agent?:{env?:NodeJS.ProcessEnv}}}[]){
      if(scope?.mcpServers?.agent)settings.push(cliHostPaths(scope.mcpServers.agent.env??{}));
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
    for(const configured of await savedCliConfiguration())hosts.push({...current,...configured});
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
