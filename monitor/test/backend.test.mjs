import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import readline from 'node:readline';
import {parseGatewayEnvironment,createMonitor,loadMonitor,sanitizeJob,sanitizeExecutionSpeed,readRuntimeQuota,normalizeQuota,normalizeAccount} from '../backend/monitor.mjs';

test('standalone config selects gateway without Codex and accepts only provider settings',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'agent-monitor-install-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const gateway=path.join(dir,'custom gateway'),configFile=path.join(dir,'agent-monitor.config.json');
  await fs.mkdir(path.join(gateway,'state','jobs'),{recursive:true});
  await fs.writeFile(path.join(gateway,'state','jobs','11111111-1111-1111-1111-111111111111.json'),JSON.stringify({job_id:'11111111-1111-1111-1111-111111111111',cwd:'C:\\example',status:'completed'}));
  await fs.writeFile(configFile,JSON.stringify({gatewayRoot:gateway,env:{GROK_ENABLED:'false',CLAUDE_ENABLED:'false',CODEX_ENABLED:'false',GROK_MODEL:'local-policy',XAI_API_KEY:'not-accepted',MCP_HOST:'codex'}}));
  const env={GROK_MODEL:'explicit-policy'};
  const monitor=await loadMonitor({home:dir,env,configFile});const result=await monitor.status();
  assert.equal(result.jobs.length,1);assert.equal(result.providers.every(p=>!p.enabled),true);
  assert.equal(result.providers[0].modelPolicy,'explicit-policy');assert.equal(env.XAI_API_KEY,undefined);assert.equal(env.MCP_HOST,undefined);
});

test('default gateway uses neutral per-user Programs directory ahead of legacy installation',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'agent-monitor-neutral-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const local=path.join(dir,'Local'),gateway=path.join(local,'Programs','Agent ACP MCP');
  await fs.mkdir(path.join(gateway,'state','jobs'),{recursive:true});
  await fs.mkdir(path.join(dir,'.codex','tools','agent-acp-mcp'),{recursive:true});
  await fs.writeFile(path.join(gateway,'state','jobs','22222222-2222-2222-2222-222222222222.json'),JSON.stringify({job_id:'22222222-2222-2222-2222-222222222222',cwd:'C:\\neutral-project',status:'completed'}));
  const monitor=await loadMonitor({home:dir,env:{LOCALAPPDATA:local,GROK_ENABLED:'false',CLAUDE_ENABLED:'false',CODEX_ENABLED:'false'},configFile:path.join(dir,'absent.json')});
  assert.equal((await monitor.status()).jobs[0].project,'neutral-project');
});

test('gateway env parser accepts only allowlisted settings within the exact table',()=>{
  const result=parseGatewayEnvironment(`[mcp_servers.other.env]\nGROK_MODEL="wrong"\n[mcp_servers.agent.env]\nGROK_MODEL="auto"\nCLAUDE_CLI='C:\\a\\claude.cmd'\nXAI_API_KEY="secret"\nMCP_HOST="codex"\nOTHER="oops"\n[other]\nGROK_EFFORT="wrong"`);
  assert.deepEqual(result,{GROK_MODEL:'auto',CLAUDE_CLI:'C:\\a\\claude.cmd'});
  assert.deepEqual(parseGatewayEnvironment('[mcp_servers.agent.env]\nCODEX_SPEED="standard"\nCLAUDE_SPEED="fast"\nGROK_SPEED="standard"'),{CODEX_SPEED:'standard',CLAUDE_SPEED:'fast',GROK_SPEED:'standard'});
  assert.deepEqual(parseGatewayEnvironment('[mcp_servers.agent.env]\nAGENT_MCP_AUTO_CLEAN_IGNORED_ARTIFACTS="true"'),{AGENT_MCP_AUTO_CLEAN_IGNORED_ARTIFACTS:'true'});
});
test('job summaries discard prompts, response text, raw events and unrelated usage fields',()=>{
  const job=sanitizeJob({job_id:'x',cwd:'C:\\dev\\sample-project',status:'failed',prompt:'secret',error:'token secret',result:{results:[{provider:'claude',model:'opus',effort:'high',sessionId:'s',text:'private response',rawEvents:'private',error:'error secret',errorKind:'quota_exhausted',usage:{input_tokens:4,output_tokens:2,prompt:'secret'}}]}});
  assert.equal(job.project,'sample-project');assert.deepEqual(job.providers[0].usage,{input_tokens:4,output_tokens:2});assert.equal(JSON.stringify(job).includes('secret'),false);assert.equal(JSON.stringify(job).includes('private'),false);
});

test('gateway env parser retains persistent worktree and native PowerShell overrides',()=>{
  assert.deepEqual(parseGatewayEnvironment('[mcp_servers.agent.env]\nAGENT_MCP_WORKTREE_DIR="D:/AgentWorktrees"\nCODEX_POWERSHELL_PATH="D:/PowerShell7/pwsh.exe"'),{AGENT_MCP_WORKTREE_DIR:'D:/AgentWorktrees',CODEX_POWERSHELL_PATH:'D:/PowerShell7/pwsh.exe'});
});
test('runtime cache reads preserve actual reset and discard legacy invented reset and expired blocks',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'agent-monitor-cache-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,'quota.json'),now=Date.parse('2026-09-22T00:00:00Z');
  await fs.writeFile(file,JSON.stringify({grok:{quota:{state:'exhausted',resetsAt:'2099-01-01T00:00:00Z'},blockedUntil:now+60000}}));
  let q=await readRuntimeQuota(file,'grok',now);assert.equal(q.resetsAt,null);assert.equal(q.retryAfter,'2026-09-22T00:01:00.000Z');
  assert.equal(await readRuntimeQuota(file,'grok',now+60001),null);
  const raw={schemaVersion:2,providers:{grok:{quota:{state:'exhausted',source:'runtime_limit_error'},limitKind:'rate_limited',resetsAt:null,retryAfter:now+60000,updatedAt:'2026-09-22T00:00:00Z'}}};
  await fs.writeFile(file,JSON.stringify(raw));q=await readRuntimeQuota(file,'grok',now);assert.equal(q.limitKind,'rate_limited');assert.equal(q.resetsAt,null);assert.deepEqual(JSON.parse(await fs.readFile(file,'utf8')),raw);
});
test('snapshot uses billing only, deduplicates requests, preserves unknown and sanitizes failed lookup',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'agent-monitor-status-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const command=path.join(dir,'grok.exe');await fs.writeFile(command,'fixture');await fs.mkdir(path.join(dir,'state'),{recursive:true});
  await fs.writeFile(path.join(dir,'state','health.json'),JSON.stringify({model:'grok-observed',effort:'xhigh',version:'old-version',checkedAt:'2026-09-21T00:00:00Z',auth:'cached_token',healthy:true,prompt:'private'}));
  let calls=0;const monitor=createMonitor({gatewayRoot:dir,home:dir,env:{GROK_CLI:command},getWeeklyUsage:async force=>{calls++;assert.equal(force,false);return {status:'available',fresh:true,stale:false,source:'acp_billing',creditUsagePercent:23,remainingPercent:77,timestamp:'2026-09-22T00:00:00Z',currentPeriod:{end:'2026-09-25T00:00:00Z'}};},adapters:{claude:{status:async force=>{assert.equal(force,false);throw Error('secret credentials');}},codex:{status:async()=>({enabled:true,available:true,authenticated:true,subscriptionAuth:true,version:'1',quota:{state:'unknown',source:'fixture'}})}}});
  const [a,b]=await Promise.all([monitor.status(),monitor.status()]);assert.equal(calls,1);assert.deepEqual(a,b);
  assert.equal(a.providers[0].quota.usedPercent,23);assert.equal(a.providers[0].modelSource,'last_known_health');assert.equal(a.providers[1].reason,'Status lookup unavailable');assert.equal(a.providers[2].quota.usedPercent,null);assert.equal(JSON.stringify(a).includes('secret'),false);
  for(const p of a.providers){assert.equal('callable' in p,false);assert.equal('host' in p,false);}
});
test('stale Grok log remains explicitly stale and does not confirm current authentication',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'agent-monitor-stale-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));const command=path.join(dir,'grok.exe');await fs.writeFile(command,'fixture');
  const monitor=createMonitor({gatewayRoot:dir,home:dir,env:{GROK_CLI:command,CLAUDE_ENABLED:'false',CODEX_ENABLED:'false'},getWeeklyUsage:async()=>({status:'available',fresh:false,stale:true,source:'log_fallback',creditUsagePercent:80,remainingPercent:20})});
  const {providers}=await monitor.status();assert.equal(providers[0].authenticated,'unknown');assert.equal(providers[0].quota.state,'unknown');assert.equal(providers[0].quota.stale,true);assert.equal(providers[0].quota.usedPercent,80);assert.equal(providers[1].enabled,false);
});
test('quota epoch seconds normalize without treating unknown values as zero',()=>{
  const q=normalizeQuota({resetsAt:1789999999});assert.equal(q.resetsAt,new Date(1789999999000).toISOString());assert.equal(q.usedPercent,null);assert.equal(q.remainingPercent,null);
});

test('account normalization accepts only current authenticated identity and allowlisted fields',()=>{
  const raw={status:'authenticated',email:'person@example.com',displayName:'Person',organization:'Example',source:'claude_cli_auth_status',observedAt:'2026-09-28T00:00:00Z',accessToken:'secret',accountId:'private'};
  assert.deepEqual(normalizeAccount(raw,true),{status:'authenticated',email:'person@example.com',username:null,displayName:'Person',organization:'Example',source:'claude_cli_auth_status',observedAt:'2026-09-28T00:00:00.000Z'});
  for(const value of [{...raw,stale:true},{...raw,fresh:false},{...raw,status:'unknown'}])assert.equal(normalizeAccount(value,true).email,null);
  assert.equal(normalizeAccount(raw,false).status,'unauthenticated');assert.equal(normalizeAccount(raw,'unknown').email,null);
  assert.equal(normalizeAccount({...raw,email:'Bearer secret',organization:'sk-ant-secret'},true).email,null);
});

test('provider snapshot drops identity when CLI status becomes unauthenticated or unknown',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'agent-monitor-account-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const command=path.join(dir,'grok.exe');await fs.writeFile(command,'fixture');
  let grokAccount={status:'authenticated',email:'grok@example.com',organization:'Grok Team',source:'grok_acp_authenticate'};
  let claudeAuth=true;
  const monitor=createMonitor({gatewayRoot:dir,home:dir,env:{GROK_CLI:command,CODEX_ENABLED:'false'},getWeeklyUsage:async()=>({status:'available',fresh:true,source:'acp_billing',creditUsagePercent:5}),getGrokAccountStatus:async()=>grokAccount,adapters:{claude:{status:async()=>({enabled:true,available:true,authenticated:claudeAuth,account:{status:'authenticated',email:'claude@example.com',source:'claude_cli_auth_status'},quota:{state:'unknown'}})}}});
  let result=await monitor.status();assert.equal(result.providers[0].account.email,'grok@example.com');assert.equal(result.providers[1].account.email,'claude@example.com');assert.equal(JSON.stringify(result).includes('accessToken'),false);
  grokAccount={status:'unknown',email:'grok@example.com'};claudeAuth=false;result=await monitor.status();assert.equal(result.providers[0].account.email,null);assert.equal(result.providers[1].account.status,'unauthenticated');assert.equal(result.providers[1].account.email,null);
});

test('fresh Grok period without percentage stays unknown and explicit zero remains zero',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'agent-monitor-reset-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const command=path.join(dir,'grok.exe');await fs.writeFile(command,'fixture');let percent;
  const monitor=createMonitor({gatewayRoot:dir,home:dir,env:{GROK_CLI:command,CLAUDE_ENABLED:'false',CODEX_ENABLED:'false'},getWeeklyUsage:async()=>({status:'available',fresh:true,stale:false,source:'acp_billing',creditUsagePercent:percent,remainingPercent:typeof percent==='number'?100-percent:undefined,currentPeriod:{end:'2026-09-29T14:24:01Z'}})});
  const missing=(await monitor.status()).providers[0];assert.equal(missing.authenticated,true);assert.equal(missing.quota.state,'unknown');assert.equal(missing.quota.usedPercent,null);assert.equal(missing.quota.unavailableReason,'missing_percentage');assert.match(missing.quota.note,/제공되지/);assert.equal(missing.quota.resetsAt,'2026-09-29T14:24:01.000Z');
  percent=0;const zero=(await monitor.status()).providers[0];assert.equal(zero.quota.usedPercent,0);assert.equal(zero.quota.remainingPercent,100);assert.equal(zero.quota.state,'available');assert.equal(zero.quota.unavailableReason,null);assert.equal(zero.quota.note,null);
});

test('Claude window details preserve usage source and observation time',()=>{
 const q=normalizeQuota({state:'available',source:'claude_oauth_usage',usedPercent:93,remainingPercent:7,selectedWindow:'five_hour',observedAt:'2026-09-22T07:00:00Z',windows:[{id:'five_hour',label:'5시간',usedPercent:93,remainingPercent:7,resetsAt:'2026-09-22T10:00:00Z'},{id:'seven_day',label:'주간',usedPercent:35,remainingPercent:65,resetsAt:'2026-09-28T01:00:00Z'}]});
 assert.equal(q.selectedWindow,'five_hour');assert.equal(q.windows[1].usedPercent,35);assert.equal(q.observedAt,'2026-09-22T07:00:00.000Z');assert.equal(q.stale,false);
});
test('Codex window details retain observed 5-hour and weekly usage without inventing missing balances',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'agent-monitor-codex-windows-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const quota={state:'available',source:'codex_app_server',usedPercent:75,selectedWindow:'seven_day',windows:[{id:'five_hour',label:'5시간',usedPercent:13,resetsAt:1789999999},{id:'seven_day',label:'주간',usedPercent:75,remainingPercent:25,resetsAt:1790000000}]};
 const monitor=createMonitor({gatewayRoot:dir,home:dir,env:{GROK_ENABLED:'false',CLAUDE_ENABLED:'false'},adapters:{codex:{status:async()=>({enabled:true,available:true,authenticated:true,subscriptionAuth:true,version:'fixture',quota})}}});
 const codex=(await monitor.status()).providers[2];assert.equal(codex.quota.selectedWindow,'seven_day');assert.deepEqual(codex.quota.windows.map(w=>[w.id,w.usedPercent,w.remainingPercent]),[['five_hour',13,null],['seven_day',75,25]]);
 assert.equal(codex.quota.windows[0].resetsAt,new Date(1789999999000).toISOString());
});
test('worker protocol exposes only status and works with unavailable gateway and disabled providers',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'agent-monitor-protocol-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const worker=spawn(process.execPath,[new URL('../backend/worker.mjs',import.meta.url).pathname.replace(/^\/([A-Z]:)/,'$1')],{env:{...process.env,CODEX_HOME:dir,AGENT_GATEWAY_ROOT:dir,GROK_ENABLED:'false',CLAUDE_ENABLED:'false',CODEX_ENABLED:'false'},stdio:['pipe','pipe','pipe'],windowsHide:true});
  t.after(()=>worker.kill());const lines=readline.createInterface({input:worker.stdout});const responses=[];
  const result=new Promise((resolve,reject)=>{const timeout=setTimeout(()=>reject(Error('worker did not respond')),5000);lines.on('line',line=>{responses.push(JSON.parse(line));if(responses.length===2){clearTimeout(timeout);resolve();}});worker.on('error',reject);});
  worker.stdin.write('{"id":1,"method":"run"}\n{"id":2,"method":"status"}\n');await result;
  assert.equal(responses.find(r=>r.id===1).error,'unsupported_method');assert.equal(responses.find(r=>r.id===2).result.providers.every(p=>p.enabled===false),true);
  worker.stdin.end();lines.close();
});
test('all provider job labels use original project while preserving actual isolated cwd',()=>{
 for(const provider of ['grok','claude','codex']){
  const cwd='C:\\Temp\\agent-acp-worktrees\\11111111-1111-1111-1111-111111111111';
  const job=sanitizeJob({job_id:'fixture',cwd,worktree:{originalCwd:'C:\\dev\\sample-project',path:cwd},status:'completed',result:{results:[{provider,error:null}]}});
  assert.equal(job.project,'sample-project');assert.equal(job.originalCwd,'C:\\dev\\sample-project');assert.equal(job.cwd,cwd);assert.equal(job.isolated,true);
 }
 const fallback=sanitizeJob({job_id:'fixture',cwd:'C:\\dev\\ordinary',worktree:{originalCwd:'relative'},status:'completed'});
 assert.equal(fallback.project,'ordinary');assert.equal(fallback.isolated,false);
});

const speedResult=(overrides={})=>({provider:'codex',model:'gpt-task',effort:'high',sessionId:'task-thread',turnId:'task-turn',executionSpeed:{requested:'fast',settingSource:'configured',observed:'unavailable',observationSource:'unavailable',verified:false,effective:'fast',effectiveSource:'app_server.thread/start',effectiveVerified:true,threadId:'task-thread',turnId:'task-turn'},...overrides});

test('speed DTO keeps same-turn CLI evidence separate from backend observations and raw metadata',()=>{
  const result=speedResult();
  Object.assign(result.executionSpeed,{warning:'Bearer private-warning',note:'private-note',reason:'private-reason',serviceTier:'priority',accessToken:'private-token'});
  result.cliAppliedSettings={private:'private-applied-settings'};
  result.observation={model:{value:'gpt-task',source:'app_server.thread/start',verified:true}};
  const job=sanitizeJob({job_id:'job',cwd:'C:\\dev\\project',status:'completed',result:{results:[result]}});
  assert.deepEqual(job.providers[0].executionSpeed,{requested:'fast',settingSource:'configured',observed:null,observationSource:'unavailable',verified:false,effective:'fast',effectiveSource:'app_server.thread/start',effectiveVerified:true,threadId:'task-thread',turnId:'task-turn'});
  assert.equal(job.providers[0].observation.model.source,'app_server.thread/start');
  assert.equal(job.providers[0].sessionId,'task-thread');assert.equal(job.providers[0].turnId,'task-turn');
  assert.doesNotMatch(JSON.stringify(job),/private-|cliAppliedSettings|serviceTier|accessToken|warning|note/);
  for(const source of ['app_server.thread/resume','app_server.thread/settings/updated']){
    const candidate=speedResult();candidate.executionSpeed.effectiveSource=source;
    assert.equal(sanitizeExecutionSpeed(candidate).effectiveVerified,true);
  }
});

test('effective speed requires the same Codex thread and turn with recognized applied evidence',()=>{
  const cases=[
    {sessionId:'different-thread'}, {turnId:'different-turn'}, {sessionId:null}, {turnId:null},
    {provider:'claude'}, {provider:'grok'},
    {executionSpeed:{...speedResult().executionSpeed,threadId:'other-thread'}},
    {executionSpeed:{...speedResult().executionSpeed,turnId:'other-turn'}},
    {executionSpeed:{...speedResult().executionSpeed,effectiveSource:'configured'}},
    {executionSpeed:{...speedResult().executionSpeed,effectiveSource:'app_server.thread/start/untrusted'}},
    {executionSpeed:{...speedResult().executionSpeed,effectiveVerified:'true'}},
    {executionSpeed:{...speedResult().executionSpeed,effective:'unknown'}},
  ];
  for(const changed of cases)assert.equal(sanitizeExecutionSpeed(speedResult(changed)).effectiveVerified,false,JSON.stringify(changed));
  const requestOnly=sanitizeExecutionSpeed({provider:'codex',executionSpeed:{requested:'fast',settingSource:'configured',verified:true,effectiveVerified:true}});
  assert.equal(requestOnly.observed,null);assert.equal(requestOnly.verified,false);assert.equal(requestOnly.effective,null);assert.equal(requestOnly.effectiveVerified,false);
  const mismatch=speedResult();mismatch.executionSpeed.effective='standard';
  assert.equal(sanitizeExecutionSpeed(mismatch).requested,'fast');assert.equal(sanitizeExecutionSpeed(mismatch).effective,'standard');assert.equal(sanitizeExecutionSpeed(mismatch).effectiveVerified,true);
});

test('missing and malformed speed metadata remain unknown and sensitive fields are discarded',()=>{
  for(const executionSpeed of [undefined,null,'fast',false,[],42])assert.equal(sanitizeExecutionSpeed({executionSpeed}),null);
  const result=speedResult({model:'Bearer model-secret',effort:'sk-ant-effort-secret',sessionId:'Bearer session-secret',turnId:'sk-ant-turn-secret',selection:{model:{value:'Bearer selection-secret',source:'parent'},effort:{value:'high',source:'configured',reason:'Bearer reason-secret'}},observation:{model:{value:'Bearer observation-secret',source:'provider_result',verified:true}},errorKind:'Bearer error-secret',executionSpeed:{requested:'priority',settingSource:'Bearer source-secret',observed:'default',observationSource:'sk-ant-source-secret',verified:true,effective:{value:'fast'},effectiveSource:'app_server.thread/start\nBearer secret',effectiveVerified:true,threadId:'sk-ant-thread-secret',turnId:'Bearer turn-secret',warning:'raw-warning',note:'raw-note',reason:'raw-reason',raw:{accessToken:'raw-token'}}});
  const provider=sanitizeJob({job_id:'job',cwd:'C:\\dev\\project',status:'completed',result:{results:[result]}}).providers[0];
  assert.deepEqual(provider.executionSpeed,{requested:null,settingSource:null,observed:null,observationSource:null,verified:false,effective:null,effectiveSource:null,effectiveVerified:false,threadId:null,turnId:null});
  assert.equal(provider.model,null);assert.equal(provider.effort,null);assert.equal(provider.sessionId,null);assert.equal(provider.turnId,null);assert.equal(provider.observation,null);assert.equal(provider.selection.model,null);assert.equal(provider.selection.effort.reason,null);assert.equal(provider.errorKind,null);
  assert.doesNotMatch(JSON.stringify(provider),/Bearer|sk-ant-|raw-|secret/);
  const noSpeed=sanitizeJob({job_id:'job',cwd:'C:\\dev\\project',status:'completed',result:{results:[{provider:'codex',model:'legacy'}]}}).providers[0];
  assert.equal(noSpeed.executionSpeed,null);assert.equal(noSpeed.turnId,null);
});

test('Claude observed speed and Grok request-only metadata retain separate evidence',()=>{
  const claude=sanitizeExecutionSpeed({provider:'claude',executionSpeed:{requested:'fast',settingSource:'configured',observed:'standard',observationSource:'claude.result',verified:true,effective:'unavailable',effectiveSource:'unavailable',effectiveVerified:false}});
  assert.equal(claude.requested,'fast');assert.equal(claude.observed,'standard');assert.equal(claude.verified,true);assert.equal(claude.effective,null);assert.equal(claude.effectiveVerified,false);
  assert.equal(sanitizeExecutionSpeed({executionSpeed:{observed:'fast',verified:'true'}}).verified,false);
  const grok=sanitizeExecutionSpeed({provider:'grok',executionSpeed:{requested:'standard',settingSource:'default',observed:'unavailable',observationSource:'unavailable',verified:false,note:'Independent speed control is not advertised.'}});
  assert.equal(grok.requested,'standard');assert.equal(grok.observed,null);assert.equal(grok.verified,false);assert.equal(grok.effective,null);assert.equal(grok.effectiveVerified,false);
});

test('latest result scopes model, effort and speed together even when a legacy result has no metadata',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'agent-monitor-speed-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const jobs=path.join(dir,'state','jobs');await fs.mkdir(jobs,{recursive:true});
  const first='11111111-1111-1111-1111-111111111111',second='22222222-2222-2222-2222-222222222222',third='33333333-3333-3333-3333-333333333333';
  const write=async(id,startedAt,finishedAt,results)=>fs.writeFile(path.join(jobs,`${id}.json`),JSON.stringify({job_id:id,cwd:'C:\\dev\\project',status:'completed',startedAt,finishedAt,result:{results}}));
  await write(first,'2026-10-02T00:00:00Z','2026-10-02T01:00:00Z',[speedResult(),{provider:'claude',model:'claude-first',effort:'medium',executionSpeed:{requested:'fast',observed:'fast',observationSource:'provider_result',verified:true}}]);
  // This run began earlier but settled later; it must supersede the newer-started result.
  await write(second,'2026-10-01T00:00:00Z','2026-10-03T00:00:00Z',[{provider:'codex',model:'legacy-current',effort:'low',sessionId:'legacy-thread',turnId:'legacy-turn'}]);
  const monitor=createMonitor({gatewayRoot:dir,home:dir,env:{GROK_ENABLED:'false',CLAUDE_ENABLED:'false',CODEX_ENABLED:'false'}});
  let snapshot=await monitor.status();let codex=snapshot.providers[2];
  assert.deepEqual(codex.lastRun,{jobId:second,at:'2026-10-03T00:00:00.000Z',status:'completed',model:'legacy-current',effort:'low',sessionId:'legacy-thread',turnId:'legacy-turn',selection:null,observation:null,executionSpeed:null});
  const claude=snapshot.providers[1].lastRun;assert.equal(claude.jobId,first);assert.equal(claude.model,'claude-first');assert.equal(claude.executionSpeed.observed,'fast');assert.equal(claude.executionSpeed.verified,true);
  assert.equal(snapshot.providers[0].lastRun,null);
  await write(third,'2026-10-04T00:00:00Z','2026-10-04T01:00:00Z',[{provider:'codex',error:'private failure'}]);
  snapshot=await monitor.status();codex=snapshot.providers[2];
  assert.deepEqual(codex.lastRun,{jobId:third,at:'2026-10-04T01:00:00.000Z',status:'failed',model:null,effort:null,sessionId:null,turnId:null,selection:null,observation:null,executionSpeed:null});
  assert.doesNotMatch(JSON.stringify(snapshot),/private failure/);
});

test('active speed metadata stays on its own run and settled results outrank same-job activity',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'agent-monitor-active-speed-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const jobs=path.join(dir,'state','jobs');await fs.mkdir(jobs,{recursive:true});
  const id='11111111-1111-1111-1111-111111111111',job={job_id:id,cwd:'C:\\dev\\project',status:'running',startedAt:'2026-10-03T00:00:00Z',lastActivityAt:'2026-10-03T00:01:00Z',activity:speedResult()};
  await fs.writeFile(path.join(jobs,`${id}.json`),JSON.stringify(job));
  const monitor=createMonitor({gatewayRoot:dir,home:dir,env:{GROK_ENABLED:'false',CLAUDE_ENABLED:'false',CODEX_ENABLED:'false'}});
  let lastRun=(await monitor.status()).providers[2].lastRun;
  assert.equal(lastRun.jobId,id);assert.equal(lastRun.status,'running');assert.equal(lastRun.executionSpeed.effectiveVerified,true);
  job.result={results:[{provider:'codex',model:'settled-model'}]};
  await fs.writeFile(path.join(jobs,`${id}.json`),JSON.stringify(job));
  lastRun=(await monitor.status()).providers[2].lastRun;
  assert.equal(lastRun.status,'completed');assert.equal(lastRun.model,'settled-model');assert.equal(lastRun.executionSpeed,null);assert.equal(lastRun.sessionId,null);
});

test('optional gemini and agy stay out of the default snapshot and are never reported without explicit opt-in',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'agent-monitor-optional-off-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  let calls=0;const adapter={status:async()=>{calls++;return {enabled:true};}};
  for(const env of [{},{GEMINI_ENABLED:'false',AGY_ENABLED:'0'},{GEMINI_ENABLED:'maybe'}]){
    const monitor=createMonitor({gatewayRoot:dir,home:dir,env:{...env,GROK_ENABLED:'false',CLAUDE_ENABLED:'false',CODEX_ENABLED:'false'},adapters:{gemini:adapter,agy:adapter}});
    assert.deepEqual((await monitor.status()).providers.map(p=>p.provider),['grok','claude','codex']);
  }
  assert.equal(calls,0);
});
test('optional providers use the shared adapter interface and keep unknown quota honest',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'agent-monitor-optional-on-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const seen=[];
  const adapters={
    gemini:{status:async force=>{seen.push(['gemini',force]);return {enabled:true,available:true,authenticated:true,subscriptionAuth:true,version:'0.9.0',modelPolicy:'gemini-pro',account:{status:'authenticated',email:'person@example.com',source:'gemini_cli',observedAt:new Date().toISOString()},quota:{state:'unknown',usedPercent:0,source:'unavailable'}};}},
    agy:{status:async force=>{seen.push(['agy',force]);return {enabled:true,available:false,authenticated:'unknown',reason:'CLI not found'};}}
  };
  const monitor=createMonitor({gatewayRoot:dir,home:dir,env:{GEMINI_ENABLED:'true',AGY_ENABLED:'TRUE',GEMINI_MODEL:'ignored-when-adapter-reports',GROK_ENABLED:'false',CLAUDE_ENABLED:'false',CODEX_ENABLED:'false'},adapters});
  const {providers}=await monitor.status();
  assert.deepEqual(providers.map(p=>p.provider),['grok','claude','codex','gemini','agy']);assert.deepEqual(seen,[['gemini',false],['agy',false]]);
  const [gemini,agy]=providers.slice(3);
  assert.equal(gemini.enabled,true);assert.equal(gemini.version,'0.9.0');assert.equal(gemini.modelPolicy,'gemini-pro');assert.equal(gemini.account.email,'person@example.com');
  assert.equal(gemini.quota.state,'unknown');assert.equal(agy.available,false);assert.equal(agy.authenticated,'unknown');assert.equal(agy.account.email,null);assert.equal(agy.quota.usedPercent,null);assert.equal(agy.reason,'Provider status incomplete');
});
test('an enabled optional provider without a gateway module reports a safe unavailable reason',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'agent-monitor-optional-missing-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const monitor=createMonitor({gatewayRoot:dir,home:dir,env:{GEMINI_ENABLED:'true',GROK_ENABLED:'false',CLAUDE_ENABLED:'false',CODEX_ENABLED:'false'},adapters:{}});
  const gemini=(await monitor.status()).providers.find(p=>p.provider==='gemini');
  assert.equal(gemini.enabled,true);assert.equal(gemini.reason,'Provider module unavailable');assert.equal(gemini.quota.usedPercent,null);assert.equal(gemini.available,'unknown');
});
test('optional provider env keys are allowlisted from config files while credentials are still dropped',()=>{
  assert.deepEqual(parseGatewayEnvironment('[mcp_servers.agent.env]\nGEMINI_ENABLED="true"\nAGY_ENABLED="true"\nGEMINI_CLI="C:\\\\g\\\\gemini.cmd"\nAGY_CLI=\'C:\\a\\agy.exe\'\nGEMINI_MODEL="auto"\nAGY_MODEL="m"\nGEMINI_API_KEY="secret"\nGOOGLE_API_KEY="secret"'),{GEMINI_ENABLED:'true',AGY_ENABLED:'true',GEMINI_CLI:'C:\\g\\gemini.cmd',AGY_CLI:'C:\\a\\agy.exe',GEMINI_MODEL:'auto',AGY_MODEL:'m'});
});
test('loadMonitorEnvironment feeds optional provider settings from the standalone config to the CLI command environment',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'agent-monitor-optional-env-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const configFile=path.join(dir,'agent-monitor.config.json');
  await fs.writeFile(configFile,JSON.stringify({gatewayRoot:dir,env:{GEMINI_ENABLED:'true',AGY_ENABLED:'true',GEMINI_CLI:'C:/g/gemini.cmd',AGY_MODEL:'agy-model',GOOGLE_API_KEY:'x'}}));
  const {loadMonitorEnvironment}=await import('../backend/monitor.mjs');
  const env={AGY_ENABLED:'false'};const result=await loadMonitorEnvironment({home:dir,env,configFile});
  assert.equal(result.env,env);assert.equal(env.GEMINI_ENABLED,'true');assert.equal(env.GEMINI_CLI,'C:/g/gemini.cmd');assert.equal(env.AGY_MODEL,'agy-model');assert.equal(env.AGY_ENABLED,'false');assert.equal(env.GOOGLE_API_KEY,undefined);
});
test('job summaries accept optional provider results',()=>{
  const job=sanitizeJob({job_id:'x',cwd:'C:\\dev\\sample',status:'completed',result:{results:[{provider:'gemini',model:'g',usage:{total_tokens:3}},{provider:'unknown',model:'z'}]}});
  assert.deepEqual(job.providers.map(p=>p.provider),['gemini']);
});
test('loadMonitor imports gateway google.js only for opted-in providers and constructs GoogleProvider by name',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'agent-monitor-google-module-'));t.after(()=>fs.rm(dir,{recursive:true,force:true}));
  const providers=path.join(dir,'dist','src','providers');await fs.mkdir(providers,{recursive:true});await fs.mkdir(path.join(dir,'state','jobs'),{recursive:true});
  await fs.writeFile(path.join(providers,'google.js'),"export class GoogleProvider{constructor(name){this.name=name;}async status(){return {enabled:true,available:true,authenticated:true,subscriptionAuth:true,version:this.name+'-fixture',quota:{state:'unknown'}};}}\n");
  const base={AGENT_GATEWAY_ROOT:dir,GROK_ENABLED:'false',CLAUDE_ENABLED:'false',CODEX_ENABLED:'false'};
  const off=await loadMonitor({home:dir,env:{...base},configFile:path.join(dir,'none.json')});
  assert.deepEqual((await off.status()).providers.map(p=>p.provider),['grok','claude','codex']);
  const one=await loadMonitor({home:dir,env:{...base,AGY_ENABLED:'true'},configFile:path.join(dir,'none.json')});
  assert.deepEqual((await one.status()).providers.slice(3).map(p=>[p.provider,p.version]),[['agy','agy-fixture']]);
  const both=await loadMonitor({home:dir,env:{...base,GEMINI_ENABLED:'true',AGY_ENABLED:'true'},configFile:path.join(dir,'none.json')});
  const result=(await both.status()).providers.slice(3);
  assert.deepEqual(result.map(p=>[p.provider,p.version,p.quota.state,p.quota.usedPercent]),[['gemini','gemini-fixture','unknown',null],['agy','agy-fixture','unknown',null]]);
});
