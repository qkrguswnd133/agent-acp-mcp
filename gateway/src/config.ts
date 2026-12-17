import {providerNames,isGoogle,type ProviderName} from './types.js';

const truthy = new Set(['1','true','yes','on','enabled']);
const falsy = new Set(['0','false','no','off','disabled']);

export function envBool(name:string, fallback:boolean):boolean {
  const raw=process.env[name];
  if(raw===undefined)return fallback;
  const value=raw.trim().toLowerCase();
  if(truthy.has(value))return true;
  if(falsy.has(value))return false;
  return fallback;
}

export function providerEnabled(name:ProviderName):boolean {
  if(isGoogle(name))return envBool(name.toUpperCase()+'_ENABLED',false);
  if(name==='grok')return envBool('GROK_ENABLED',true);
  if(name==='claude')return envBool('CLAUDE_ENABLED',true);
  return envBool('CODEX_ENABLED',true);
}
// Keep legacy discovery and routing unchanged until Google providers are opted in.
export function visibleProviders():ProviderName[]{
  return providerNames.filter(name=>!isGoogle(name)||providerEnabled(name));
}
/** Per-call booleans override the persistent setting; unset/invalid defaults to false. */
export function allowSelfProvider(override?:boolean):boolean {
  return typeof override==='boolean'?override:envBool('ALLOW_SELF_PROVIDER',false);
}

export function modelPolicy(name:ProviderName):string {
  if(isGoogle(name)&&!process.env[name.toUpperCase()+'_MODEL']?.trim())return 'default';
  return (process.env[`${name.toUpperCase()}_MODEL`]??'auto').trim()||'auto';
}

export function effortPolicy(name:ProviderName):string {
  if(isGoogle(name)&&!process.env[name.toUpperCase()+'_EFFORT']?.trim())return 'default';
  return (process.env[`${name.toUpperCase()}_EFFORT`]??'auto').trim()||'auto';
}

/** Environment defaults never override explicit arguments from an MCP host. */
export function delegationDefaults(env:NodeJS.ProcessEnv=process.env){
  const raw=env.AGENT_MCP_DEFAULT_RUNTIME_MINUTES?.trim()??'';
  const minutes=/^[1-9]\d{0,2}$/.test(raw)&&Number(raw)<=120?Number(raw):120;
  const mode=env.AGENT_MCP_DEFAULT_WORKSPACE_MODE;
  const workspace:'auto'|'current'|'isolated'=mode==='isolated'||mode==='current'?mode:'auto';
  return {minutes,workspace};
}

export const quotaRetryMs=Math.max(60_000,Number(process.env.QUOTA_RETRY_MINUTES??15)*60_000||15*60_000);
