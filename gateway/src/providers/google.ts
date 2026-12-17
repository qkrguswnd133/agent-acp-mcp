import path from 'node:path';
import fs from 'node:fs/promises';
import {home,providerChildEnv,runCommand,type CommandResult,type LaunchCommand} from '../process.js';
import {resolveUserStateRoot} from '../runtime.js';
import {modelPolicy,effortPolicy,providerEnabled} from '../config.js';
import {googleLaunch,resolveGoogleExecutable} from '../google-launch.js';
import {accountStatus} from '../account.js';
import {QuotaCache} from '../quota-cache.js';
import {classifyProviderError,type LimitClassification} from '../limits.js';
import {gradleEnvironment,gradleTelemetry} from '../gradle-environment.js';
import {catalog,CatalogCache,unavailableCatalog} from '../model-catalog.js';
import {ModelSelectionError,resolveProviderSettings,withSelection,selectionFailure,validateCatalog} from '../model-settings.js';
import {buildPrompt} from '../prompt.js';
import type {AgentKind,GoogleName,ProviderAdapter,ProviderRunResult,ProviderStatus,QuotaStatus,RunHooks,RunInput} from '../types.js';

function json(s:string){try{return JSON.parse(s);}catch{return undefined;}}
const label=(v:unknown)=>typeof v==='string'&&/^[\w][\w./:@-]{0,199}$/.test(v)?v:undefined;
const isObject=(v:unknown)=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const versionOf=(r:CommandResult)=>r.code===0?(r.stdout||r.stderr).trim().match(/^v?(\d+\.\d+\.\d+)(?:\s|$)/)?.[1]:undefined;
type Login={authenticated:boolean|'unknown';reason?:string;email?:string;quota?:QuotaStatus};
async function localJson(file:string){
  try{return JSON.parse(await fs.readFile(file,'utf8'));}
  catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw Error('Cannot verify Google CLI login settings.');}
}

// Model discovery can silently fall back to a public catalog. It is not proof
// of authentication. Require the local Google OAuth selection and credentials.
export async function geminiLogin(root:string,cwd?:string):Promise<Login>{
  const settings=await localJson(path.join(root,'settings.json'));
  const auth=settings?.security?.auth;
  if(auth?.selectedType!=='oauth-personal'||auth.useExternal||
    (auth.enforcedType&&auth.enforcedType!=='oauth-personal'))
    return {authenticated:false,reason:'Sign in to Gemini CLI with Google (Code Assist). API key, external and Vertex modes are disabled.'};
  if(cwd){
    const override=(await localJson(path.join(cwd,'.gemini','settings.json')))?.security?.auth;
    if(override&&(override.useExternal||[override.selectedType,override.enforcedType].some(x=>x&&x!=='oauth-personal')))
      return {authenticated:false,reason:'Workspace authentication conflicts with Google OAuth.'};
  }
  const credentials=await localJson(path.join(root,'oauth_creds.json'));
  if(!credentials?.refresh_token&&!(credentials?.access_token&&Number(credentials.expiry_date)>Date.now()))
    return {authenticated:'unknown',reason:'No verifiable local Gemini CLI OAuth session. Check your Google sign-in.'};
  const accounts=await localJson(path.join(root,'google_accounts.json')).catch(()=>undefined);
  return {authenticated:true,email:accounts?.active};
}

export function agyUsage(output:string):Login{
  const value=json(output);
  if(!isObject(value)||value.error||value.status==='ERROR'||!Object.keys(value).length)
    return {authenticated:'unknown',reason:'Antigravity CLI returned no verifiable account usage.'};
  // Quota groups have different budgets. Never add them or infer an account
  // lock from one group. Expose only explicitly numeric counters.
  const windows:NonNullable<QuotaStatus['windows']>=[];
  const visit=(obj:any,group='',depth=0)=>{
    if(!obj||typeof obj!=='object'||depth>6||windows.length>=32)return;
    const title=[obj.modelGroup,obj.model_group,obj.displayName,obj.display_name,obj.label,obj.name].find(x=>typeof x==='string'&&x.trim())??group;
    const fraction=obj.remainingFraction??obj.remaining_fraction;
    const remaining=obj.remainingPercent??obj.remaining_percent??(typeof fraction==='number'?fraction*100:null);
    if(typeof remaining==='number'&&remaining>=0&&remaining<=100){
      const reset=obj.resetTime??obj.reset_time??obj.resetsAt??obj.resets_at;
      const pct=Math.round(remaining*100)/100;
      windows.push({id:'agy-'+windows.length,label:String(title||'Antigravity').slice(0,90),remainingPercent:pct,usedPercent:Math.round((100-pct)*100)/100,resetsAt:typeof reset==='string'&&Number.isFinite(Date.parse(reset))?new Date(reset).toISOString():null});
    }
    for(const child of Object.values(obj))visit(child,title,depth+1);
  };
  visit(value);
  // Do not imply one model group's usage represents the entire account.
  const first=windows.length===1?windows[0]:undefined;
  return {authenticated:true,email:value.email??value.user?.email,quota:{state:'unknown',source:'agy_usage',observedAt:new Date().toISOString(),
    ...(windows.length?{windows}:{}),...(first?{selectedWindow:first.id,usedPercent:first.usedPercent,remainingPercent:first.remainingPercent,resetsAt:first.resetsAt}:{})}};
}

function sessionEnv(name:GoogleName,extra:NodeJS.ProcessEnv={}){
  return providerChildEnv({CI:'1',NO_BROWSER:'true',DISABLE_AUTOUPDATER:'1',
    ...(name==='gemini'?{GEMINI_CLI_NO_RELAUNCH:'true',GEMINI_CLI_AUTH_OVERRIDE:'oauth-personal',
      GOOGLE_CLOUD_PROJECT:process.env.GOOGLE_CLOUD_PROJECT,GOOGLE_CLOUD_LOCATION:process.env.GOOGLE_CLOUD_LOCATION}:{}),...extra});
}
export function googleRequest(name:GoogleName,kind:AgentKind,input:RunInput,model:string,effort:string){
  const write=kind==='agent_implement';
  const prompt=buildPrompt(kind,input,name==='agy'?'Antigravity CLI':'Gemini CLI');
  const args=model==='default'?[]:['--model',model];
  if(name==='gemini'){
    if(effort!=='default')throw new ModelSelectionError('UNSUPPORTED_MODEL_OR_EFFORT','Gemini CLI does not advertise an effort flag.',name);
    return {args:[...args,'--approval-mode',write?'auto_edit':'plan','--output-format','json','--allowed-mcp-server-names','agent-acp-disabled','--extensions','agent-acp-disabled','--prompt','Follow the task on stdin.'],stdin:prompt};
  }
  if(effort!=='default'){
    if(!/^(none|low|medium|high|xhigh|max)$/.test(effort))throw new ModelSelectionError('UNSUPPORTED_MODEL_OR_EFFORT','Unsupported Antigravity effort.',name);
    args.push('--effort',effort);
  }
  return {args:[...args,'--mode',write?'accept-edits':'plan','--disable-slash-commands','--input-format','stream-json','--output-format','stream-json'],
    stdin:JSON.stringify({event:'user',message:{content:prompt}})+'\n'};
}

export function googleResult(name:GoogleName,r:CommandResult):ProviderRunResult{
  const events=name==='agy'?r.stdout.split(/\r?\n/).map(json).filter(Boolean):[];
  const data=name==='agy'?events.filter(x=>x.event==='result').at(-1)?.result:json(r.stdout);
  const partial=events.filter(x=>x.event==='step_update'&&x.step_update?.step_type==='agent_response').map(x=>x.step_update?.text_delta??'').join('');
  const text=typeof data?.response==='string'?data.response:partial;
  const complete=!data?.error&&(name==='agy'?data?.status==='SUCCESS':typeof data?.response==='string');
  const models=Object.keys(data?.stats?.models??{});
  const totals=Object.values(data?.stats?.models??{}).map((m:any)=>m?.tokens?.total);
  const reported=totals.length&&totals.every(Number.isSafeInteger)?{...data.stats,total_tokens:totals.reduce((a,b)=>a+b,0)}:data?.stats;
  const observed=label(data?.model)??(models.length===1?label(models[0]):undefined);
  const stop=r.stopReason==='completed'?undefined:r.stopReason;
  const success=complete&&!stop&&(r.code===0||r.stopReason==='completed');
  const evidence=data?.error??r.stderr;
  const failure:LimitClassification=success?{errorKind:'none'}:classifyProviderError(evidence);
  const kind=stop??failure.errorKind;
  const detail=typeof data?.error==='string'?data.error:data?.error?.message;
  const error=stop??(typeof detail==='string'?detail.replace(/Bearer\s+\S+|(?:access_token|refresh_token|api_key)\s*[:=]\s*\S+/ig,'[redacted]').slice(0,1000):'CLI did not return a successful structured result (exit '+(r.code??'unavailable')+').');
  return {provider:name,text,sessionId:label(data?.conversation_id??data?.session_id)??'unavailable',
    model:observed??'unavailable',modelSource:observed?'cli_result':'unavailable',effort:label(data?.effort)??'unavailable',
    usage:data?.usage??reported??'unavailable',completion:{confirmed:complete,source:'cli_json'},
    processExit:{code:r.code,signal:r.signal,timedOut:r.timedOut,stopReason:r.stopReason??null},
    processCleanup:r.processCleanup,childCleanedUp:r.processCleanup?.verified===true,
    ...(!success?{error,errorKind:kind,...(!stop?{limitKind:failure.limitKind,resetsAt:failure.resetsAt,retryAfter:failure.retryAfter}:{})}:{})};
}

export class GoogleProvider implements ProviderAdapter{
  private cache=new CatalogCache();
  private quota:QuotaCache;
  constructor(readonly name:GoogleName,private readonly execute:typeof runCommand=runCommand,private readonly profile=home){
    this.quota=new QuotaCache(path.join(resolveUserStateRoot(),name+'-quota.json'));
  }
  invalidateCliCaches(){this.cache=new CatalogCache();}
  private async launch(){
    const executable=await resolveGoogleExecutable(this.name);
    if(!executable)throw Error(this.name+' CLI not found.');
    return googleLaunch(this.name,executable);
  }
  private async probe(cmd:LaunchCommand,args:string[]){
    return this.execute(cmd,args,{env:sessionEnv(this.name),cwd:this.profile,timeoutMs:12000});
  }
  private async login(cmd:LaunchCommand,version:string,cwd?:string):Promise<Login>{
    if(this.name==='gemini')return geminiLogin(path.join(this.profile,'.gemini'),cwd);
    const [major,minor,patch]=version.split('.').map(Number);
    if(!(major>1||major===1&&(minor>5||minor===5&&patch>=22)))
      return {authenticated:'unknown',reason:'Antigravity CLI 1.5.22+ is required for safe usage checks.'};
    const r=await this.probe(cmd,['usage','--json']);
    return r.code===0?agyUsage(r.stdout):{authenticated:/sign in|not logged in/i.test(r.stderr+r.stdout)?false:'unknown',reason:'Check agy login and agy usage --json.'};
  }
  async status(_force=false):Promise<ProviderStatus>{
    const name=this.name,enabled=providerEnabled(name);
    const base:ProviderStatus={provider:name,enabled,available:false,authenticated:'unknown',subscriptionAuth:'unknown',version:'unavailable',
      modelPolicy:modelPolicy(name),effortPolicy:effortPolicy(name),quota:{state:'unknown',source:enabled?'cli_unavailable':'disabled'}};
    if(!enabled)return base;
    try{
      const cmd=await this.launch(),version=versionOf(await this.probe(cmd,['--version']));
      if(!version)return {...base,reason:'Cannot verify CLI version.'};
      base.available=true;base.version=version;
      const login=await this.login(cmd,version),limit=await this.quota.get(name);
      return {...base,authenticated:login.authenticated,subscriptionAuth:login.authenticated,reason:login.reason,
        account:accountStatus(login.authenticated,{email:login.email},name==='gemini'?'gemini_local_google_oauth':'agy_usage'),
        quota:limit?.limitKind?limit:login.quota??{state:'unknown',source:name+'_usage_unavailable'}};
    }catch(e){return {...base,reason:e instanceof Error?e.message:'Google CLI status unavailable.'};}
  }
  cliStatus(){return this.status(true);}
  async models(force=false){
    const name=this.name;
    if(!providerEnabled(name))return unavailableCatalog(name,'Provider disabled.');
    return this.cache.get(name,async()=>{
      try{
        const cmd=await this.launch(),version=versionOf(await this.probe(cmd,['--version']));
        if(!version||(await this.login(cmd,version)).authenticated!==true)return unavailableCatalog(name,'Google login required.',version);
        const r=await this.probe(cmd,name==='gemini'?['models','list','--output-format','json']:['models']);
        if(r.code!==0)return unavailableCatalog(name,'Model list unavailable.',version);
        const rows=json(r.stdout);
        const raw:any[]=Array.isArray(rows)?rows:Array.isArray(rows?.models)?rows.models:name==='agy'?r.stdout.split(/\r?\n/).map(x=>x.trim().match(/^(?:[-*]\s+)?([a-z0-9]+-[\w.-]+)(?:\s|$)/)?.[1]):[];
        const ids=[...new Set(raw.map(row=>label(row?.modelId??row?.id??row?.slug??row)).filter((x):x is string=>!!x))];
        return catalog(name,name+'_models',version,ids.map(id=>({id,effortsAuthoritative:false})),false,'Only the CLI can confirm account access to a given model.');
      }catch{return unavailableCatalog(name);}
    },force);
  }
  async run(kind:AgentKind,input:RunInput,signal?:AbortSignal,hooks?:RunHooks):Promise<ProviderRunResult>{
    const name=this.name;
    let settings:ReturnType<typeof resolveProviderSettings>|undefined;
    try{
      if(!providerEnabled(name))throw Error(name+' is disabled.');
      if(signal?.aborted)throw Error('cancelled');
      settings=resolveProviderSettings(name,input);
      validateCatalog(name,settings,unavailableCatalog(name));
      const request=googleRequest(name,kind,input,settings.model,settings.effort);
      const cmd=await this.launch();
      const version=versionOf(await this.probe(cmd,['--version']));
      if(!version)throw Error('CLI version unavailable.');
      const login=await this.login(cmd,version,input.cwd);
      if(login.authenticated!==true)throw Error(login.reason??'Google sign-in required.');
      const gradle=kind==='agent_implement'?gradleEnvironment(input.cwd):undefined;
      const remaining=(input.deadlineAt??Date.now()+(input.max_runtime_minutes??120)*60000)-Date.now();
      if(signal?.aborted||remaining<=0)throw Error(signal?.aborted?'cancelled':'deadline_exceeded');
      let complete=false;
      const r=await this.execute(cmd,request.args,{cwd:input.cwd,stdin:request.stdin,env:sessionEnv(name,gradle?.env),signal,
        timeoutMs:remaining,trackDescendants:true,onActivity:hooks?.onActivity,
        onStdoutLine:line=>{
          const event=json(line);
          if(!complete&&(name==='agy'?event?.event==='result'&&event.result?.status==='SUCCESS':typeof event?.response==='string'&&!event.error)){
            complete=true;hooks?.onActivity?.({type:name+'_turn_completed'});
          }
        },completion:()=>complete});
      const result=googleResult(name,r);
      if(result.limitKind)await this.quota.markLimited(name,{errorKind:String(result.errorKind),limitKind:result.limitKind as LimitClassification['limitKind'],resetsAt:result.resetsAt as string|null,retryAfter:result.retryAfter as string|null},name+' reported a runtime limit.').catch(()=>{});
      if(gradle)result.gradle=gradleTelemetry(gradle);
      return withSelection(result,settings.selection);
    }catch(e){return selectionFailure(name,e,settings?.selection);}
  }
  async update(){
    // guardProviderCli performs managed npm updates with the exact prefix locked.
    return {provider:this.name,updated:false,manual:true,message:this.name==='agy'?'Run agy update in a terminal.':'Use agent-acp cli update gemini.'};
  }
}
