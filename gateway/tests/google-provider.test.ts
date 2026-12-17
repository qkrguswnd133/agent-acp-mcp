import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import {GoogleProvider,googleResult,googleRequest,geminiLogin,agyUsage} from '../src/providers/google.js';
import {AgentRouter,parseProviderSpec} from '../src/router.js';
import {normalizeHost} from '../src/host.js';
import {providerEnabled,visibleProviders} from '../src/config.js';
import {resolveGoogleExecutable} from '../src/google-launch.js';
import {resolveProviderSettings} from '../src/model-settings.js';
import {cliHostPaths,hostConflicts} from '../src/cli-update-environment.js';
import {parseCliArgs} from '../src/cli-update-command.js';
import {createCliProviderUpdates} from '../src/cli-update-providers.js';
import type {CommandOptions,CommandResult,runCommand} from '../src/process.js';

const result=(data:unknown,code=0):CommandResult=>({code,stdout:typeof data==='string'?data:JSON.stringify(data),stderr:'',signal:null,timedOut:false});
const set=async (values:Record<string,string|undefined>,action:()=>Promise<void>)=>{
 const prior={...process.env};
 try{for(const [k,v] of Object.entries(values)){if(v===undefined)delete process.env[k];else process.env[k]=v;}await action();}
 finally{for(const k of Object.keys(values)){if(prior[k]===undefined)delete process.env[k];else process.env[k]=prior[k];}}
};
const isolated=async (action:(dir:string)=>Promise<void>)=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'google-cli-test-'));
 try{await action(dir);}finally{await fs.rm(dir,{recursive:true,force:true});}
};
const google={GEMINI_ENABLED:'true',AGY_ENABLED:'true',GEMINI_CLI:process.execPath,AGY_CLI:process.execPath,GEMINI_MODEL:'default',AGY_MODEL:'default',AGY_EFFORT:'default',GEMINI_EFFORT:'default'};

test('Google CLIs are opt-in and independently addressable in MCP and the CLI manager',async()=>{
 await set({GEMINI_ENABLED:undefined,AGY_ENABLED:undefined},async()=>{
  assert.deepEqual(visibleProviders(),['grok','claude','codex']);
  assert.equal(providerEnabled('gemini'),false);
  assert.deepEqual(parseCliArgs(['list']).targets,visibleProviders());
  assert.equal((await new GoogleProvider('agy').status()).enabled,false);
  process.env.GEMINI_ENABLED='true';
  assert.deepEqual(parseCliArgs(['update','--all']).targets,['grok','claude','codex','gemini']);
  process.env.GEMINI_ENABLED='false';process.env.AGY_ENABLED='true';
  assert.deepEqual(visibleProviders(),['grok','claude','codex','agy']);
  assert.deepEqual(parseCliArgs(['update','agy']).targets,['agy']);
 });
 assert.deepEqual(parseProviderSpec('gemini,agy').requested,['gemini','agy']);
 assert.equal(normalizeHost('gemini-cli'),'gemini');
 assert.equal(normalizeHost('Antigravity CLI'),'agy');
 assert.equal(normalizeHost('agy'),'agy');
 assert.equal(normalizeHost('strategy'),'unknown');
 assert.equal(await resolveGoogleExecutable('gemini',{GEMINI_CLI:path.join(os.tmpdir(),'missing-google-bin'),PATH:process.env.PATH}),undefined);
 assert.throws(()=>googleRequest('gemini','agent_ask',{task:'test',cwd:os.tmpdir()},'default','high'),/effort/);
});

test('Google session routing checks login and self-provider, transmits prompts via stdin and separates observed model and effort',async()=>isolated(async dir=>{
 await set({...google,GEMINI_MODEL:'auto',AGY_EFFORT:'auto',GOOGLE_API_KEY:'ignored',GEMINI_API_KEY:'ignored',ALLOW_SELF_PROVIDER:'false'},async()=>{
  const root=path.join(dir,'.gemini');await fs.mkdir(root);
  await fs.writeFile(path.join(root,'settings.json'),JSON.stringify({security:{auth:{selectedType:'oauth-personal'}}}));
  assert.equal((await geminiLogin(root)).authenticated,'unknown');
  await fs.writeFile(path.join(root,'oauth_creds.json'),JSON.stringify({refresh_token:'test-only'}));
  const invocations:{args:string[];options:CommandOptions}[]=[];
  const fake=(provider:string):typeof runCommand=>async(_cmd,args,options={})=>{
   assert.equal(options.env?.GEMINI_API_KEY,undefined);assert.equal(options.env?.GOOGLE_API_KEY,undefined);
   if(args[0]==='--version')return result(provider==='gemini'?'0.74.0':'1.5.32');
   if(args[0]==='usage')return result({remaining_fraction:0.72,email:'fixture@example.org'});
   if(args[0]==='models')return result(provider==='gemini'?[{modelId:'gemini-example'}]:'gemini-agy');
   invocations.push({args,options});
   return provider==='gemini'?result({response:'G',session_id:'session-1',stats:{models:{'gemini-actual':{tokens:{total:123}}}}}):
     result({event:'result',result:{status:'SUCCESS',conversation_id:'session-2',response:'A',usage:{total_tokens:45}}});
  };
  const gemini=new GoogleProvider('gemini',fake('gemini'),dir),agy=new GoogleProvider('agy',fake('agy'),dir);
  const router=new AgentRouter([gemini,agy]);
  const input={cwd:dir,provider:'gemini,agy',task:'secret instruction\nwith line breaks',provider_options:{gemini:{model:'gemini-example',selection_reason:'review'},agy:{effort:'high',selection_reason:'analysis'}}};
  const names=await router.models(input.provider);
  assert.equal(names.providers.gemini.catalog.models[0].id,'gemini-example');
  assert.equal(invocations.length,0);
  const plan=await router.plan(input.provider,{host:'gemini',clientName:'Gemini CLI'},false);
  assert.deepEqual(plan.selected,['agy']);assert.equal(plan.skipped[0].reason,'self_provider');
  const report=await router.run('agent_review',input,{host:'codex',clientName:'codex'});
  assert.deepEqual(report.executed,['gemini','agy']);assert.equal(report.successCount,2);
  assert.equal(report.results[0].model,'gemini-actual');assert.equal(report.results[1].model,'unavailable');
  assert.equal(report.results[1].effort,'unavailable');assert.equal(report.results[1].selection?.effort.value,'high');
  assert.equal(report.results[1].sessionId,'session-2');assert.deepEqual(report.results[1].usage,{total_tokens:45});
  assert.equal(invocations.length,2);
  for(const {args,options} of invocations){
   assert.equal(options.cwd,dir);assert.equal(options.trackDescendants,true);
   assert.ok(args.includes('plan'));assert.ok(!args.join(' ').includes('secret instruction'));
   assert.ok(options.stdin?.includes('secret instruction'));assert.ok(!args.includes('--dangerously-skip-permissions'));
  }
  assert.equal(invocations.find(x=>x.args.includes('--approval-mode'))?.options.env?.GEMINI_CLI_AUTH_OVERRIDE,'oauth-personal');
  assert.equal(JSON.parse(invocations.find(x=>x.args.includes('--mode'))!.options.stdin!).event,'user');
  assert.throws(()=>resolveProviderSettings('gemini',{task:'ask',cwd:dir}),/MODEL_SELECTION_REQUIRED/);
  await fs.writeFile(path.join(root,'settings.json'),JSON.stringify({security:{auth:{selectedType:'gemini-api-key'}}}));
  assert.equal((await gemini.status()).authenticated,false);
  assert.ok((await gemini.run('agent_review',input)).error);assert.equal(invocations.length,2);
 });
}));

test('Agy refuses unknown auth and legacy versions without interpreting usage as a prompt',async()=>{
 await set(google,async()=>{
  let calls=0;
  const agy=new GoogleProvider('agy',async()=>{calls++;return result('1.5.21');});
  assert.equal((await agy.status()).authenticated,'unknown');assert.equal(calls,1);
  assert.equal(agyUsage('bad output').authenticated,'unknown');
  assert.equal(agyUsage('{"remainingFraction":0.82}').quota?.usedPercent,18);
  assert.equal(agyUsage('{"status":"SUCCESS","response":"no numeric quota"}').quota?.usedPercent,undefined);
 });
});

test('Google CLI preserves failed turn text and limit evidence, never interprets success prose as a quota signal',()=>{
 const ok=googleResult('gemini',result({response:'quota exhausted'}));
 assert.equal(ok.error,undefined);assert.equal(ok.limitKind,undefined);
 assert.ok(googleResult('gemini',result('not JSON')).error);
 const partial=googleResult('agy',result({event:'result',result:{status:'ERROR',error:'usage limit reached',response:'partial',usage:{total_tokens:4}}},1));
 assert.equal(partial.text,'partial');assert.equal(partial.errorKind,'quota_exhausted');assert.deepEqual(partial.usage,{total_tokens:4});
 const cancelled=googleResult('agy',{...result({event:'step_update',step_update:{step_type:'agent_response',text_delta:'unfinished'}}),stopReason:'cancelled'});
 assert.equal(cancelled.text,'unfinished');assert.equal(cancelled.errorKind,'cancelled');
 for(const name of ['gemini','agy'] as const){
  const write=googleRequest(name,'agent_implement',{task:'edit',cwd:os.tmpdir()},'default','default');
  assert.ok(write.args.includes(name==='agy'?'accept-edits':'auto_edit'));assert.ok(!write.args.includes('--model'));
  assert.match(write.stdin,/Do not delete build artifacts/);
 }
});

test('Google host target divergence is local to the conflicting CLI and paths contain no secrets',async()=>{
 const a=cliHostPaths({...google,PATH:'a',GEMINI_API_KEY:'ignore'}),b=cliHostPaths({...google,PATH:'b'});
 assert.equal('GEMINI_API_KEY' in a,false);
 const conflicts=await hostConflicts([a,b],async(provider,env)=>provider==='agy'?path.resolve('fixture-'+env.PATH):process.execPath);
 assert.deepEqual([...conflicts.keys()],['agy']);
});

test('Gemini updates only its verified npm prefix, agy uses official metadata and never runs update on inspection',async()=>isolated(async dir=>{
 let installed='0.73.0',changes=0;
 const manager=createCliProviderUpdates({
  resolve:async name=>({path:process.execPath,real:process.execPath,launch:name,method:name==='gemini'?'npm':'native',processPaths:[process.execPath],prefix:dir,packageRoot:dir,npm:'fixture-npm',packageVersion:installed}),
  metadata:async url=>url.includes('antigravity-cli-auto-updater')?'{"version":"1.5.33"}':'{"latest":"0.74.0"}',
  run:async(cmd,args,write)=>{
   if(write){changes++;assert.equal(cmd,'fixture-npm');assert.ok(args.includes(dir));assert.ok(args.includes('@google/gemini-cli@0.74.0'));installed='0.74.0';return '';}
   assert.deepEqual(args,['--version']);return cmd==='gemini'?installed:'1.5.32';
  }
 });
 const g=await manager.inspectCli('gemini'),a=await manager.inspectCli('agy');
 assert.equal(g.status,'available');assert.equal(a.status,'manual');assert.match(a.message??'',/agy update/);
 assert.equal(changes,0);assert.equal((await manager.applyCli('gemini',g)).currentVersion,'0.74.0');assert.equal(changes,1);
}));
