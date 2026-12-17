import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {createHash,randomUUID} from 'node:crypto';
import {acquireMaintenanceLock} from './maintenance-lock.js';
import {parseAppDocument} from './app-settings-document.js';
import {runningClaudeDesktopDirs} from './claude-desktop-process.js';

const appIds=['codex','claude-desktop','claude-cli','grok','gemini','agy'] as const;
export type AppId=typeof appIds[number];
export type AppOptions={home?:string;platform?:'win32'|'linux';env?:NodeJS.ProcessEnv;gatewayRoot:string;nodePath:string;claudeDesktopDirs?:()=>Promise<string[]>};
export type AppRecord={id:AppId;path:string;revision:string;registered:boolean;env:Record<string,string>;error?:string};
export type AppEdit={id:AppId;revision:string;changes:Record<string,string|null>;register?:boolean};
const messages={
 CONFIG_INVALID:'지원하지 않는 설정 형식이나 값입니다. 원본 설정을 확인하세요.',
 CONFIG_BUSY:'다른 설정 저장이 진행 중입니다. 완료된 후 다시 확인하세요.',
 CONFIG_STALE:'설정 파일이 변경되었습니다. 새로고침 후 다시 확인하세요.',
 CONFIG_UNSAFE:'설정 파일이나 상위 폴더의 경로를 안전하게 확인하지 못했습니다.',
 CONFIG_IO:'설정 파일을 읽거나 저장하지 못했습니다. 파일 권한을 확인하세요.',
 CONFIG_ROLLBACK:'설정 복원에 실패했습니다. 같은 폴더의 .agent-acp-*.bak 백업과 현재 파일을 비교하세요.'
};
class ConfigError extends Error {
 constructor(readonly code:keyof typeof messages,reason?:string){super(reason??messages[code]);}
}
function fail(code:keyof typeof messages):never{throw new ConfigError(code);}
function cleanError(e:unknown){return e instanceof ConfigError?e:new ConfigError('CONFIG_IO');}
function missing(e:unknown){return (e as NodeJS.ErrnoException).code==='ENOENT';}
function object(v:unknown){return !!v&&typeof v==='object'&&!Array.isArray(v)&&[Object.prototype,null].includes(Object.getPrototypeOf(v));}

const flags=/^(?:(?:GROK|CLAUDE|CODEX|GEMINI|AGY)_ENABLED|ALLOW_SELF_PROVIDER)$/;
const models=/^(?:GROK|CLAUDE|CODEX|GEMINI|AGY)_MODEL$/;
function rule(key:string):RegExp|undefined{
 if(flags.test(key))return /^(?:true|false|yes|no|0|1|on|off|enabled|disabled)$/i;
 if(models.test(key))return /^(?!sk-|gh[pousr]_|github_pat_|AIza|xai-|ya29\.|eyJ|(?:[A-Za-z\d_-]{45,})$)[a-zA-Z\d][a-zA-Z\d._:/@\[\]-]{0,199}$/i;
 switch(key){
  case 'GROK_EFFORT':case 'CODEX_EFFORT':case 'CLAUDE_EFFORT':case 'AGY_EFFORT':
   return /^(?:auto|default|none|minimal|low|medium|high|xhigh|max|ultra)$/;
  case 'GROK_SPEED':return /^standard$/;
  case 'CLAUDE_SPEED':return /^(?:standard|fast)$/;
  case 'CODEX_SPEED':return /^(?:standard|fast|ultrafast)$/;
  case 'CODEX_IMPLEMENT_SANDBOX':return /^(?:read-only|workspace-write|danger-full-access)$/;
  case 'AGENT_MCP_DEFAULT_WORKSPACE_MODE':return /^(?:auto|current|isolated)$/;
  case 'AGENT_MCP_DEFAULT_RUNTIME_MINUTES':return /^(?:[1-9]|[1-9]\d|1[01]\d|120)$/;
 }
}
function safeEnv(raw:Record<string,unknown>){
 const env:Record<string,string>={};
 for(const [k,v] of Object.entries(raw)){
  const pattern=rule(k.toUpperCase());
  if(!pattern)continue;
  if(k!==k.toUpperCase()||typeof v!=='string'||!pattern.test(v))fail('CONFIG_INVALID');
  env[k]=v;
 }
 return env;
}
function validate(edits:AppEdit[]){
 if(!Array.isArray(edits)||edits.length<1||edits.length>2)fail('CONFIG_INVALID');
 for(const item of edits){
  if(!object(item)||Object.keys(item).some(k=>!['id','revision','changes','register'].includes(k))||
    !appIds.includes(item.id)||typeof item.revision!=='string'||!/^[a-f0-9]{64}$/.test(item.revision)||
    (item.register!==undefined&&typeof item.register!=='boolean')||!object(item.changes))fail('CONFIG_INVALID');
  for(const [k,v] of Object.entries(item.changes)){
   const pattern=rule(k);
   if(!pattern||v!==null&&(typeof v!=='string'||!pattern.test(v)))fail('CONFIG_INVALID');
  }
 }
 if(edits.length>1&&(!edits.some(x=>x.id==='claude-desktop')||!edits.some(x=>x.id==='claude-cli')))fail('CONFIG_INVALID');
}
const platform=(o:AppOptions)=>o.platform??process.platform;
// A supplied profile is self-contained. Never fall through to the process user's
// Windows appdata directories when acting on an isolated/alternate profile.
const environment=(o:AppOptions)=>o.env??(o.home?{}:process.env);
function homeOf(o:AppOptions){
 const env=environment(o);
 const home=o.home||(platform(o)==='win32'?env.USERPROFILE:env.HOME)||os.homedir();
 if(!path.isAbsolute(home))fail('CONFIG_UNSAFE');
 return path.resolve(home);
}
function basePath(o:AppOptions,id:AppId){
 const home=homeOf(o),env=environment(o);
 switch(id){
  case 'codex':return path.join(env.CODEX_HOME||path.join(home,'.codex'),'config.toml');
  case 'grok':return path.join(home,'.grok','config.toml');
  case 'claude-cli':return path.join(home,'.claude.json');
  case 'gemini':return path.join(home,'.gemini','settings.json');
  case 'agy':return path.join(home,'.gemini','config','mcp_config.json');
  case 'claude-desktop':return path.join(roamingClaude(home,env),desktopFile);
 }
}
const maxBytes=16*1024*1024;
const samePath=(a:string,b:string)=>path.relative(a,b)==='';
async function inspect(file:string,kind:'dir'|'file',createDirs=false){
 if(!path.isAbsolute(file))fail('CONFIG_UNSAFE');
 const root=path.parse(file).root;
 const parts=file.slice(root.length).split(path.sep).filter(Boolean);
 let target=root;
 for(let i=0;i<parts.length;i++){
  target=path.join(target,parts[i]);
  const regular=i===parts.length-1&&kind==='file';
  let stat=await fs.lstat(target).catch(e=>{if(!missing(e))throw e;});
  if(!stat&&createDirs&&!regular){
   await fs.mkdir(target,{mode:0o700}).catch(e=>{if(e.code!=='EEXIST')throw e;});
   stat=await fs.lstat(target);
  }
  if(!stat)return undefined;
  if(stat.isSymbolicLink()||(regular?(!stat.isFile()||stat.nlink!==1||stat.size>maxBytes):!stat.isDirectory()))fail('CONFIG_UNSAFE');
  if(i===parts.length-1){
   if(!samePath(await fs.realpath(target),target))fail('CONFIG_UNSAFE');
   return stat;
  }
 }
 return fail('CONFIG_UNSAFE');
}
const desktopFile='claude_desktop_config.json';
const roamingClaude=(home:string,env:NodeJS.ProcessEnv)=>path.join(env.APPDATA||path.join(home,'AppData','Roaming'),'Claude');
function ambiguousDesktop():never{
 throw new ConfigError('CONFIG_UNSAFE','Claude Desktop 설정 경로가 여러 개입니다. 사용할 앱만 실행하고 다시 읽어 주세요.');
}

// The settings editor, Monitor and saved CLI lookup must resolve exactly the
// same profile. A process hint may select a known directory, never add one.
export async function resolveClaudeDesktopConfig(home:string,env:NodeJS.ProcessEnv,probe?:AppOptions['claudeDesktopDirs']){
 const local=env.LOCALAPPDATA||path.join(home,'AppData','Local');
 const roaming=roamingClaude(home,env);
 const roots:string[]=[];
 for(const [parent,suffix] of [['Claude-Data',''],['Packages','LocalCache/Roaming/Claude']] as const){
  const dir=path.join(local,parent);
  if(!await inspect(dir,'dir'))continue;
  for(const family of await fs.readdir(dir)){
   if(!/^claude_[a-z\d]+$/i.test(family))continue;
   const profile=path.join(dir,family,suffix);
   if(await inspect(profile,'dir'))roots.push(profile);
  }
 }
 if(await inspect(roaming,'dir'))roots.push(roaming);
 if(roots.length>1){
  // Isolated profiles must never borrow the signed-in user's active app.
  const observe=probe??(samePath(home,os.homedir())?runningClaudeDesktopDirs:undefined);
  const active=observe?await observe().catch(()=>[]):[];
  const selected=roots.filter(root=>active.some(dir=>path.isAbsolute(dir)&&samePath(dir,root)));
  if(selected.length>1)ambiguousDesktop();
  if(selected.length===1){
   const file=path.join(selected[0],desktopFile);
   await inspect(file,'file');
   return file;
  }
 }
 const files=roots.map(dir=>path.join(dir,desktopFile));
 const existing:string[]=[];
 for(const file of files)if(await inspect(file,'file'))existing.push(file);
 if(existing.length>1)ambiguousDesktop();
 if(existing.length===1)return existing[0];
 // Both app-data layouts can remain as empty directories after migration.
 // Require a live selection before creating a new file in that case.
 if(files.length>1)ambiguousDesktop();
 return files[0]??path.join(roaming,desktopFile);
}

async function locate(o:AppOptions,id:AppId){
 if(id!=='claude-desktop')return basePath(o,id);
 if(platform(o)!=='win32')fail('CONFIG_INVALID');
 return resolveClaudeDesktopConfig(homeOf(o),environment(o),o.claudeDesktopDirs);
}
function hash(file:string,raw:Buffer|undefined){
 return createHash('sha256').update(file).update(raw?'\0present':'\0absent').update(raw??'').digest('hex');
}
async function bytes(file:string):Promise<Buffer|undefined>{
 const stat=await inspect(file,'file');
 if(!stat)return;
 const handle=await fs.open(file,'r');
 try{
  const opened=await handle.stat();
  if(!opened.isFile()||opened.nlink!==1||stat.dev!==opened.dev||stat.ino!==opened.ino||opened.size>maxBytes)fail('CONFIG_UNSAFE');
  const data=await handle.readFile();
  if(data.length>maxBytes)fail('CONFIG_UNSAFE');
  return data;
 }finally{await handle.close();}
}
const bom=Buffer.from([0xef,0xbb,0xbf]);
function document(file:string,raw:Buffer|undefined){
 try{
  const format=file.endsWith('.toml')?'toml':'json';
  const input=raw===undefined?(format==='toml'?'':'{}\n'):new TextDecoder('utf-8',{fatal:true}).decode(raw);
  return parseAppDocument(input,format);
 }catch{fail('CONFIG_INVALID');}
}
async function snapshot(o:AppOptions,id:AppId,selected?:string){
 const file=selected??await locate(o,id),raw=await bytes(file),doc=document(file,raw);
 // A different service can legitimately own the generic name "agent".
 // Never reveal its env, replace its launch command or assume equivalence.
 if(doc.registered){
  const {command,firstArg}=doc;
  const node=typeof command==='string'&&(command==='node'||platform(o)==='win32'&&command.toLowerCase()==='node.exe'||
   path.isAbsolute(command)&&(/^(node|nodejs|node\.exe)$/i.test(path.basename(command))||samePath(command,o.nodePath)));
  if(doc.remote||!node||typeof firstArg!=='string'||!path.isAbsolute(firstArg)||
    !samePath(firstArg,path.join(o.gatewayRoot,'dist','src','index.js'))){
   throw new ConfigError('CONFIG_INVALID','기존 agent 서버의 실행 경로가 이 Gateway와 다릅니다. 원본 등록을 확인하세요.');
  }
 }
 const record:AppRecord={id,path:file,revision:hash(file,raw),registered:doc.registered,env:safeEnv(doc.env)};
 return {record,raw,doc};
}
export async function readAppSettings(o:AppOptions):Promise<AppRecord[]>{
 const ids=appIds.filter(id=>id!=='claude-desktop'||platform(o)==='win32');
 return Promise.all(ids.map(async id=>{
  let file='';
  try{file=await locate(o,id);return (await snapshot(o,id,file)).record;}
  catch(error){return {id,path:file,revision:'',registered:false,env:{},error:cleanError(error).message};}
 }));
}
async function durableNew(file:string,data:Buffer){
 const handle=await fs.open(file,'wx',0o600);
 try{await handle.writeFile(data);await handle.sync();}finally{await handle.close();}
}
interface Prepared {
 file:string;id:AppId;raw?:Buffer;data:Buffer;revision:string;temp:string;backup:string;
}
async function prepare(o:AppOptions,edit:AppEdit,transaction:string):Promise<Prepared|undefined>{
 const {record,doc,raw}=await snapshot(o,edit.id);
 if(record.revision!==edit.revision)fail('CONFIG_STALE');
 if(!record.registered&&!edit.register)fail('CONFIG_INVALID');
 if(!record.registered&&(!path.isAbsolute(o.nodePath)||!path.isAbsolute(o.gatewayRoot)))fail('CONFIG_INVALID');
 const file=record.path;
 const changes=Object.fromEntries(Object.entries(edit.changes).filter(([k,v])=>(record.env[k]??null)!==v));
 if(record.registered&&!Object.keys(changes).length)return;
 let rendered:string;
 try{rendered=doc.edit(changes,{command:o.nodePath,args:[path.join(o.gatewayRoot,'dist','src','index.js')]});}
 catch{fail('CONFIG_INVALID');}
 const data=Buffer.concat([raw?.subarray(0,3).equals(bom)?bom:Buffer.alloc(0),Buffer.from(rendered)]);
 if(data.length>maxBytes)fail('CONFIG_UNSAFE');
 const after=document(file,data);
 if(!after.registered)fail('CONFIG_INVALID');
 for(const k of new Set([...Object.keys(doc.env),...Object.keys(after.env),...Object.keys(changes)])){
  const expected=Object.hasOwn(changes,k)?changes[k]??undefined:doc.env[k];
  if(expected!==after.env[k])fail('CONFIG_INVALID');
 }
 const prefix=file+'.agent-acp-'+transaction;
 return {file,id:edit.id,raw,data,revision:record.revision,temp:prefix+'.tmp',backup:prefix+'.bak'};
}

async function unchanged(o:AppOptions,p:Pick<Prepared,'id'|'file'|'revision'>,revision=p.revision){
 if(await locate(o,p.id)!==p.file||hash(p.file,await bytes(p.file))!==revision)fail('CONFIG_STALE');
}
async function rollback(o:AppOptions,p:Prepared){
 // Do not overwrite a concurrent external change, even during recovery.
 const revision=hash(p.file,p.data);
 await unchanged(o,p,revision);
 if(!p.raw){await fs.unlink(p.file);return;}
 const restore=p.temp+'-'+randomUUID();
 await durableNew(restore,p.raw);
 try{
  await unchanged(o,p,revision);
  await fs.rename(restore,p.file);
 }finally{await fs.unlink(restore).catch(()=>{});}
}
async function transaction(o:AppOptions,edits:AppEdit[]){
 // Share native discovery during staging, then refresh immediately before
 // each replacement. Never reuse a previous settings screen's profile.
 let observed:Promise<string[]>|undefined;
 if(platform(o)==='win32'&&!o.claudeDesktopDirs&&samePath(homeOf(o),os.homedir())){
  o={...o,claudeDesktopDirs:()=>observed??=runningClaudeDesktopDirs()};
 }
 const folder=path.join(homeOf(o),'.agent-acp-mcp');
 await inspect(folder,'dir',true);
 const lease=await acquireMaintenanceLock(path.join(folder,'app-settings.lock'),{operation:'settings'}).catch(()=>fail('CONFIG_BUSY'));
 const committed:Prepared[]=[],staged:Prepared[]=[];
 const uuid=randomUUID();
 try{
  // Validate and reparse all documents before creating any backup or modifying a host file.
  const pending=await Promise.all(edits.map(edit=>prepare(o,edit,uuid)));
  // A read-only side of a Claude sync is still the source of the proposed
  // changes. Fence it together with every writable target, even on no-op edits.
  const watched=await Promise.all(edits.map(async({id,revision})=>({id,revision,file:await locate(o,id)})));
  async function recheck(){
   for(const entry of watched){
    const written=committed.find(p=>p.id===entry.id);
    await unchanged(o,entry,written?hash(entry.file,written.data):entry.revision);
   }
  }
  for(const p of pending){
   if(!p)continue;
   await lease.assertOwned();
   await inspect(path.dirname(p.file),'dir',true);
   await unchanged(o,p);
   if(p.raw)await durableNew(p.backup,p.raw);
   await durableNew(p.temp,p.data);
   staged.push(p);
  }
  for(const p of staged){
   observed=undefined;
   await lease.assertOwned();
   if(hash(p.temp,await bytes(p.temp))!==hash(p.temp,p.data))fail('CONFIG_STALE');
   await recheck();
   if(p.raw)await fs.rename(p.temp,p.file);
   else await fs.link(p.temp,p.file); // atomic create, never overwrite an externally created file
   committed.push(p);
   if(!p.raw)await fs.unlink(p.temp);
  }
  observed=undefined;
  const records=await readAppSettings(o);
  await recheck();
  return records;
 }catch(error){
  let failed=false;
  for(const p of committed.reverse()){
   try{await lease.assertOwned();await rollback(o,p);}catch{failed=true;}
  }
  if(failed)fail('CONFIG_ROLLBACK');
  throw error;
 }finally{
  for(const p of staged){
   try{if((await inspect(p.temp,'file'))&&hash(p.temp,await bytes(p.temp))===hash(p.temp,p.data))await fs.unlink(p.temp);}catch{/* preserve an unverified path */}
  }
  await lease.release().catch(()=>{});
 }
}
export async function applyAppSettings(o:AppOptions,edits:AppEdit[]):Promise<AppRecord[]>{
 try{validate(edits);return await transaction(o,edits);}
 catch(error){throw cleanError(error);}
}
