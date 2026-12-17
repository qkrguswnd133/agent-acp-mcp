import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {PassThrough} from 'node:stream';
import transport from '../backend/settings-transport.cjs';

const windows={id:'windows',name:'Windows',running:true};
const linux={id:'wsl:Ubuntu Test',name:'WSL · Ubuntu Test',running:true};
const config=path.resolve('monitor with spaces'),root=path.resolve('gateway with spaces');
const record={id:'codex',registered:true,path:'/.codex/config.toml',revision:'version-1',env:{CODEX_MODEL:'auto'}};
const edit={id:record.id,revision:record.revision,changes:{CODEX_MODEL:'fixture-model',CODEX_SPEED:null}};
function fixture(deps={}){
  return transport.createSettingsTransport({monitorDirectory:config,gatewayRoot:root,listTargets:async()=>[windows,linux],...deps});
}
function wslExec(calls,response={status:'ok',records:[record]},error=null){
  return (bin,args,opts,cb)=>{
    const stdin=new PassThrough();let input='';
    stdin.on('data',chunk=>{input+=chunk.toString();});
    stdin.on('end',()=>{
      calls.push({bin,args,opts,input});
      cb(error,Buffer.from(typeof response==='string'?response:JSON.stringify(response)));
    });
    return {stdin};
  };
}

test('Settings transport binds Windows to the installed gateway and external Node, passing both Claude revisions in one call',async()=>{
  const calls=[];
  const read=async(options,edits)=>{calls.push({options,edits});return [{...record,raw:'hidden',env:{...record.env,UNRELATED:'hidden'}}];};
  const service=fixture({
    listTargets:async()=>[windows],
    nodeFinder:async file=>{assert.equal(file,path.join(config,'agent-monitor.config.json'));return '/external/node';},
    importStore:async url=>{
      assert.equal(url,pathToFileURL(path.join(root,'dist','src','app-settings.js')).href);
      return {readAppSettings:read,applyAppSettings:read};
    }
  });
  assert.deepEqual(await service.targets(),[windows]);
  assert.deepEqual(await service.read('windows'),[record]);
  // A one-way sync still verifies the revision of its unchanged source.
  const edits=[{...edit,id:'claude-desktop',changes:{}},{...edit,id:'claude-cli',revision:'version-2'}];
  assert.deepEqual(await service.apply('windows',edits),[record]);
  assert.equal(calls.length,2);
  assert.deepEqual(calls[1],{options:{platform:'win32',gatewayRoot:root,nodePath:'/external/node'},edits});
  await assert.rejects(service.apply('windows',[edit,edits[0]]),{code:'CONFIG_INPUT'});
  assert.equal(calls.length,2);
});

test('Windows transport reports version, runtime, stale snapshot and protected path failures without echoing configuration',async()=>{
  await assert.rejects(fixture({nodeFinder:async()=>null}).read('windows'),{code:'CONFIG_NODE'});
  const nodeFinder=async()=>'/external/node';
  await assert.rejects(fixture({nodeFinder,importStore:async()=>{throw Error('missing');}}).read('windows'),{code:'CONFIG_UNAVAILABLE'});
  for(const code of ['CONFIG_STALE','CONFIG_UNSAFE','CONFIG_ROLLBACK','CONFIG_BUSY','CONFIG_INVALID','EPERM']){
    const service=fixture({nodeFinder,importStore:async()=>({readAppSettings:async()=>[],applyAppSettings:async()=>{throw Object.assign(Error('private config text'),{code});}})});
    await assert.rejects(service.apply('windows',[edit]),e=>!e.message.includes('private')&&e.code===(code==='EPERM'?'CONFIG_IO':code));
  }
});

test('Stopped WSL distribution requires explicit read-to-start, never automatic write or arbitrary distro selection',async()=>{
  const calls=[];
  const service=fixture({listTargets:async()=>[windows,{...linux,running:false}],exec:wslExec(calls)});
  await assert.rejects(service.read(linux.id),{code:'CONFIG_TARGET'});
  await assert.rejects(service.read('wsl:Other',true),{code:'CONFIG_TARGET'});
  await assert.rejects(service.read('wsl:--help',true),{code:'CONFIG_TARGET'});
  await assert.rejects(service.apply(linux.id,[edit]),{code:'CONFIG_TARGET'});
  assert.equal(calls.length,0);
  assert.deepEqual(await service.read(linux.id,true),[record]);
  assert.equal(calls.length,1);
  assert.deepEqual(calls[0].args.slice(-2),['list','--json']);
  assert.equal(calls[0].input,'');
});

test('WSL settings apply sends values only through stdin and revalidates the running distro before each command',async()=>{
  const calls=[];let running=true;
  const service=fixture({listTargets:async()=>[windows,{...linux,running}],exec:wslExec(calls)});
  assert.deepEqual(await service.apply(linux.id,[edit]),[record]);
  const [{bin,args,input,opts}]=calls;
  assert.equal(bin,'wsl.exe');assert.equal(opts.shell,false);
  assert.deepEqual(args,['--distribution','Ubuntu Test','--exec','sh','-c','exec "$HOME/.local/bin/agent-acp" settings "$@"','agent-acp','apply','--json']);
  assert.deepEqual(JSON.parse(input),{edits:[edit]});
  running=false;
  await assert.rejects(service.apply(linux.id,[edit]),{code:'CONFIG_TARGET'});
  assert.equal(calls.length,1);
});

test('Settings transport rejects overbroad input and unrelated response fields on Linux',async()=>{
  const calls=[];
  const service=fixture({exec:wslExec(calls,{status:'ok',records:[{...record,extra:'raw',env:{...record.env,SECRET:'hidden',CODEX_CLI:'private'}}]})});
  assert.deepEqual(await service.read(linux.id),[record]);
  for(const edits of [null,[],[edit,edit],[{...edit,id:'claude-desktop'}],[{...edit,extra:'wrong'}],
    [{...edit,changes:{SECRET:'private'}}],[{...edit,changes:{CODEX_MODEL:'x'.repeat(70000)}}]]){
    await assert.rejects(service.apply(linux.id,edits),{code:'CONFIG_INPUT'});
  }
  assert.equal(calls.length,1);
});

test('Older WSL command, stale revision and malformed output are safely reported without automatic retry',async()=>{
  for(const [response,code] of [['bad response private','CONFIG_WSL'],[{error:'private',errorCode:'CONFIG_STALE'},'CONFIG_STALE'],[{error:'private',errorCode:'CONFIG_UNAVAILABLE'},'CONFIG_UNAVAILABLE']]){
    const calls=[];
    const service=fixture({exec:wslExec(calls,response,Error('private stderr'))});
    await assert.rejects(service.apply(linux.id,[edit]),e=>e.code===code&&!e.message.includes('private'));
    assert.equal(calls.length,1);
  }
});
