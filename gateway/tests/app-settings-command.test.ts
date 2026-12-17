import assert from 'node:assert/strict';
import test from 'node:test';
import os from 'node:os';
import path from 'node:path';
import {Readable} from 'node:stream';
import {handleSettingsCommand} from '../src/app-settings-command.js';
import type {AppEdit,AppOptions,AppRecord} from '../src/app-settings.js';

type Inputs=Parameters<typeof handleSettingsCommand>[2];
const root=path.join(os.tmpdir(),'gateway-settings-command-fixture');
const options:AppOptions={gatewayRoot:root,nodePath:process.execPath,platform:'linux',env:{AGENT_MCP_STATE_DIR:'/fixture/state'}};
const record:AppRecord={id:'claude-cli',revision:'first',registered:true,path:'/.claude.json',env:{GROK_MODEL:'auto'}};
const edit:AppEdit={id:record.id,revision:record.revision,changes:{GROK_MODEL:'grok-4.6',GROK_SPEED:null}};
const request=JSON.stringify({edits:[edit]});
function fixture(input:string|Buffer=request,overrides:Partial<Inputs>={}){
  const calls:string[]=[];
  const io:Inputs={
    stdin:Readable.from([Buffer.from(input).subarray(0,8),Buffer.from(input).subarray(8)]),
    delegated:false,
    async lock(state){assert.equal(state,'/fixture/state');calls.push('lock');return async()=>{calls.push('release');};},
    async read(opts){assert.equal(opts,options);calls.push('read');return [record];},
    async apply(opts,edits){assert.equal(opts,options);assert.deepEqual(edits,[edit]);calls.push('apply');return [record];},
    ...overrides
  };
  return {calls,run:(args:string[]= ['apply','--json'])=>handleSettingsCommand(args,options,io)};
}

test('settings list is read-only, and apply locks only while committing the decoded stdin edits',async()=>{
  let f=fixture('not read');
  assert.deepEqual(await f.run(['list','--json']),{status:'ok',records:[record]});
  assert.deepEqual(f.calls,['read']);
  f=fixture();
  assert.deepEqual(await f.run(),{status:'ok',records:[record]});
  assert.deepEqual(f.calls,['lock','apply','release']);
});

test('settings command rejects malformed requests, oversized stdin, Desktop on Linux, arbitrary args and nested writes',async()=>{
  for(const payload of [Buffer.from([0x80]),'',request+'x',' '.repeat(65536)+request,JSON.stringify({edits:[edit,edit]}),JSON.stringify({edits:[{...edit,id:'claude-desktop'}]}),JSON.stringify({edits:[edit],path:'/invalid'})]){
    const {run,calls}=fixture(payload);
    assert.equal((await run()).status,'error');assert.deepEqual(calls,[]);
  }
  for(const args of [[],['list','--debug'],['apply',request],['apply','--json','--path']]){
    const {run,calls}=fixture();assert.equal((await run(args)).status,'error');assert.deepEqual(calls,[]);
  }
  const {run,calls}=fixture(request,{delegated:true});
  const blocked=await run();
  assert.equal(blocked.status,'error');assert.equal(blocked.errorCode,'CONFIG_DELEGATED');
  assert.deepEqual(calls,[]);
});

test('settings command refuses a busy install and sanitizes storage errors while releasing the update lock',async()=>{
  const busy=fixture(request,{lock:async()=>{throw Error('private');}});
  const result=await busy.run();assert.equal(result.status,'error');assert.equal(result.errorCode,'CONFIG_BUSY');assert.deepEqual(busy.calls,[]);
  const stale=fixture(request,{apply:async()=>{throw Object.assign(Error('private'),{code:'CONFIG_STALE'});}});
  const response=await stale.run();
  assert.equal(response.status,'error');assert.equal(response.errorCode,'CONFIG_STALE');
  assert.doesNotMatch(JSON.stringify(response),/private/);assert.deepEqual(stale.calls,['lock','release']);
});
