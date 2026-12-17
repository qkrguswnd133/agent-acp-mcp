import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {createPreferences,displayWidth} from '../preferences.cjs';
import {barWidth} from '../geometry.cjs';
import {loadMonitorEnvironment} from '../backend/monitor.mjs';

async function temp(t){
  const folder=await fs.mkdtemp(path.join(os.tmpdir(),'monitor-preferences-'));
  t.after(()=>fs.rm(folder,{recursive:true,force:true}));
  return folder;
}
test('appearance persists independently of the login entry and the window coordinates',async t=>{
  const home=await temp(t),prefs=createPreferences(home);
  assert.equal(prefs.get().theme,'system');
  await fs.writeFile(path.join(home,'window.json'),'{"x":42,"pinned":false}');
  prefs.save({theme:'dark',visible:['codex','grok'],showNames:false,showWeekly:false,pinned:true,startup:true});
  assert.deepEqual(createPreferences(home).get(),{theme:'dark',visible:['grok','codex'],showNames:false,showWeekly:false});
  for(const bad of [{theme:'no'},{startup:'false'},{visible:['unknown']},{path:'unexpected'}])assert.throws(()=>prefs.save(bad));
  assert.equal(await fs.readFile(path.join(home,'window.json'),'utf8'),'{"x":42,"pinned":false}');
  const usual=displayWidth(barWidth,createPreferences(await temp(t)).get(),null,0);
  assert.ok(displayWidth(barWidth,prefs.get(),null,0)<usual);
  prefs.save({visible:[]});
  assert.ok(displayWidth(barWidth,prefs.get(),null,76)>=180);
  await fs.writeFile(path.join(home,'appearance.json'),'{');
  assert.equal(createPreferences(home).get().theme,'system');
});

test('enabled Google CLIs are discovered across managed hosts, while explicit process flags win',async t=>{
  const home=await temp(t);
  const moduleDir=path.join(home,'dist','src');
  await fs.mkdir(moduleDir,{recursive:true});
  await fs.writeFile(path.join(home,'package.json'),'{"type":"module"}');
  await fs.writeFile(path.join(moduleDir,'app-settings.js'),"export async function readAppSettings(){return [{registered:true,env:{GEMINI_ENABLED:'false'}},{registered:true,env:{GEMINI_ENABLED:'true',AGY_ENABLED:'true'}},{registered:false,env:{AGY_ENABLED:'true'}}];}");
  const configFile=path.join(home,'agent-monitor.config.json');
  await fs.writeFile(configFile,JSON.stringify({gatewayRoot:home,env:{GEMINI_ENABLED:'false'}}));
  await fs.mkdir(path.join(home,'.codex'));
  await fs.writeFile(path.join(home,'.codex','config.toml'),'[mcp_servers.agent.env]\nCODEX_CLI="untrusted"\n');
  const {env}=await loadMonitorEnvironment({home,configFile,env:{AGY_ENABLED:'false'},forCliUpdates:true});
  assert.equal(env.GEMINI_ENABLED,'true');
  assert.equal(env.AGY_ENABLED,'false');
  assert.equal(env.CODEX_CLI,undefined);
});
