import test from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
const require=createRequire(import.meta.url);
const M=require('../ui/control-model.js');

const clone=value=>JSON.parse(JSON.stringify(value));
const record=(id,env={},extra={})=>({id,path:`/fixture/${id}.cfg`,revision:'r1',registered:true,env,...extra});
function fixture(initial={}){
  const files={
    windows:{
      codex:record('codex',{CODEX_MODEL:'auto'}),
      'claude-desktop':record('claude-desktop',{CLAUDE_MODEL:'claude-a',CLAUDE_EFFORT:'high',ALLOW_SELF_PROVIDER:'false'}),
      'claude-cli':record('claude-cli',{CLAUDE_MODEL:'claude-b',CLAUDE_SPEED:'fast'}),
      grok:record('grok',{},{registered:false}),gemini:record('gemini',{GEMINI_ENABLED:'true'}),agy:record('agy')
    },
    'wsl:Ubuntu':{'claude-cli':record('claude-cli',{CLAUDE_MODEL:'wsl-model'}),codex:record('codex')}
  };
  Object.assign(files.windows,initial);
  const calls=[],self={files,calls,failApply:null,failRead:null};
  Object.assign(self,{
    settingsTargets:async()=>[{id:'windows',name:'Windows',running:true},{id:'wsl:Ubuntu',name:'Ubuntu',running:true},{id:'wsl:Idle',name:'Idle',running:false}],
    settingsRead:async(id,start)=>{calls.push(['read',id,start]);if(self.failRead)throw new Error(self.failRead);if(!files[id])throw new Error('not running');return clone(Object.values(files[id]));},
    settingsApply:async(id,edits)=>{
      calls.push(['apply',id,clone(edits)]);
      if(self.failApply)throw new Error(self.failApply);
      for(const edit of edits){
        const r=files[id][edit.id];
        if(!r||r.revision!==edit.revision)throw new Error("Error invoking remote method 'settings-apply': Error: stale revision for "+edit.id);
      }
      for(const edit of edits){
        const r=files[id][edit.id];
        for(const [k,v] of Object.entries(edit.changes)){if(v===null)delete r.env[k];else r.env[k]=v;}
        if(edit.register)r.registered=true;
        r.revision='r'+(Number(r.revision.slice(1))+1);
      }
      return clone(Object.values(files[id]));
    },
    state:async()=>({snapshot:{providers:[]},preferences:{theme:'dark',pinned:true,startup:false,showNames:true,showWeekly:false,visible:['codex','claude']},appVersion:'1.8.0',gatewayVersion:'2.12.0',focusProvider:'grok'}),
    savePreferences:async patch=>({theme:'dark',pinned:true,startup:false,showNames:true,showWeekly:false,visible:['codex','claude'],...patch})
  });
  return self;
}
async function boot(initial){
  const api=fixture(initial),store=M.createStore(api);
  await store.init();
  return {api,store,S:store.state};
}

test('init loads targets, app state and Windows records; focusProvider selects a page',async()=>{
  const {api,S,store}=await boot();
  assert.deepEqual(S.targets.map(t=>t.id),['windows','wsl:Ubuntu','wsl:Idle']);
  assert.equal(S.gatewayVersion,'2.12.0');assert.equal(S.prefs.theme,'dark');assert.deepEqual(S.prefs.visible,['codex','claude']);
  assert.equal(S.page,'grok');
  assert.deepEqual(api.calls[0],['read','windows',false]);
  assert.equal(store.rec('codex').env.CODEX_MODEL,'auto');
});

test('missing APIs produce a safe fatal state instead of throwing',async()=>{
  const store=M.createStore({});await store.init();
  assert.match(store.state.fatal,/설정 API/);
});

test('defaults: choosing the default for a missing key is not a change; null on a missing key is a no-op',async()=>{
  const {store}=await boot();
  store.selectGroup('codex');
  assert.equal(store.valueOf('codex','CODEX_EFFORT'),'auto');
  store.setValue('CODEX_EFFORT','auto');assert.equal(store.changeCount(),0);
  store.setValue('CODEX_EFFORT','high');assert.equal(store.changeCount(),1);
  store.setValue('CODEX_EFFORT','auto');assert.equal(store.changeCount(),0,'back to the default removes the pending change');
  store.setValue('CODEX_MODEL',null);assert.deepEqual(store.data().edits.codex,{CODEX_MODEL:null},'an existing key can be removed');
  store.setValue('CODEX_MODEL','auto');assert.equal(store.changeCount(),0);
  assert.equal(M.settle({},'GEMINI_ENABLED',null),undefined);
  assert.equal(M.settle({},'GEMINI_ENABLED','false'),undefined,'google providers default to disabled');
  assert.equal(M.settle({},'GEMINI_ENABLED','true'),'true');
});

test('validation of every key kind rejects unsafe values and keeps the form state clean',async()=>{
  assert.equal(M.validate('CODEX_ENABLED','true'),null);assert.ok(M.validate('CODEX_ENABLED','yes'));
  assert.equal(M.validate('CLAUDE_EFFORT','max'),null);assert.equal(M.validate('CLAUDE_EFFORT','xhigh'),null);assert.ok(M.validate('CLAUDE_EFFORT','invalid'));
  assert.equal(M.validate('AGY_EFFORT','none'),null);assert.equal(M.validate('CODEX_SPEED','ultrafast'),null);
  assert.ok(M.validate('GROK_SPEED','fast'));assert.equal(M.validate('CLAUDE_MODEL','claude-opus-5[1m]'),null);
  assert.equal(M.validate('AGY_EFFORT','default'),null);
  assert.equal(M.validate('CODEX_IMPLEMENT_SANDBOX','read-only'),null);assert.ok(M.validate('CODEX_IMPLEMENT_SANDBOX','all'));
  assert.equal(M.validate('AGENT_MCP_DEFAULT_RUNTIME_MINUTES','120'),null);
  for(const bad of ['0','121','1.5','-1','07','abc',''])assert.ok(M.validate('AGENT_MCP_DEFAULT_RUNTIME_MINUTES',bad),bad);
  assert.equal(M.validate('GROK_MODEL','grok-4.6'),null);
  for(const bad of ['','a b','--x','a;b','test-'.repeat(41)])assert.ok(M.validate('GROK_MODEL',bad),bad);
  assert.ok(M.validate('PATH','x'));assert.ok(M.validate('__proto__','x'));
  const {store}=await boot();
  const bad=store.setValue('AGENT_MCP_DEFAULT_RUNTIME_MINUTES','999');
  assert.equal(bad.ok,false);assert.equal(store.changeCount(),0);assert.ok(store.fieldError('AGENT_MCP_DEFAULT_RUNTIME_MINUTES'));
  assert.ok(store.saveBlockers().some(text=>/1부터 120/.test(text)),'an invalid field blocks saving');
  store.setValue('AGENT_MCP_DEFAULT_RUNTIME_MINUTES','45');assert.equal(store.fieldError('AGENT_MCP_DEFAULT_RUNTIME_MINUTES'),null);
});

test('save sends only changed safe keys with the current revision and shows the reconnect hint',async()=>{
  const {api,store,S}=await boot();
  store.selectGroup('codex');
  store.setValue('CODEX_EFFORT','high');store.setValue('CODEX_MODEL',null);
  assert.equal(store.openReview(),true);assert.equal(S.view,'review');
  const rows=store.changeRows('codex');
  assert.deepEqual(rows.map(r=>[r.key,r.removed]),[['CODEX_EFFORT',false],['CODEX_MODEL',true]]);
  const result=await store.save();
  assert.equal(result.ok,true);
  const [, target, edits]=api.calls.find(c=>c[0]==='apply');
  assert.equal(target,'windows');
  assert.deepEqual(edits,[{id:'codex',revision:'r1',changes:{CODEX_EFFORT:'high',CODEX_MODEL:null}}]);
  assert.equal(S.notice.kind,'ok');assert.match(S.notice.hint,/MCP를 다시 연결/);
  assert.equal(store.changeCount(),0);assert.equal(S.view,'form');
  assert.equal(store.rec('codex').revision,'r2');assert.equal(store.rec('codex').env.CODEX_EFFORT,'high');
  assert.equal(store.rec('codex').env.CODEX_MODEL,undefined);
});

test('a save with no changes is blocked locally and never calls the backend',async()=>{
  const {api,store,S}=await boot();
  store.selectGroup('codex');
  const result=await store.save();
  assert.equal(result.blocked,true);assert.match(S.notice.text,/변경 사항이 없습니다/);
  assert.equal(api.calls.some(c=>c[0]==='apply'),false);
});

test('stale revision keeps pending edits, re-reads the file and explains it',async()=>{
  const {api,store,S}=await boot();
  store.selectGroup('codex');store.setValue('CODEX_EFFORT','low');store.setValue('CODEX_SPEED','fast');
  api.files.windows.codex.revision='r9';api.files.windows.codex.env.CODEX_SPEED='fast';// 다른 프로그램이 같은 값을 이미 저장
  store.openReview();
  const result=await store.save();
  assert.equal(result.ok,false);assert.equal(result.stale,true);
  assert.match(S.notice.text,/다른 곳에서 변경/);
  assert.equal(store.rec('codex').revision,'r9','the file was re-read');
  assert.deepEqual(store.data().edits.codex,{CODEX_EFFORT:'low'},'pending edit kept, no-op edit dropped');
  assert.equal(S.busy,false);
  const retry=await store.save();assert.equal(retry.ok,true);
  assert.equal(store.rec('codex').env.CODEX_EFFORT,'low');
});

test('a backend error is shown safely (IPC prefix removed) and edits are preserved',async()=>{
  const {api,store,S}=await boot();
  store.selectGroup('codex');store.setValue('CODEX_EFFORT','low');
  api.failApply="Error invoking remote method 'settings-apply': Error: <b>disk</b> full";
  const result=await store.save();
  assert.equal(result.ok,false);
  assert.equal(S.notice.text,'저장하지 못했습니다: <b>disk</b> full','text is returned verbatim; the view only uses textContent');
  assert.equal(store.changeCount(),1);
  assert.equal(M.errorText('x'.repeat(900)).length,400);
});

test('records with a parse error cannot be edited, saved or registered',async()=>{
  const {api,store,S}=await boot({codex:record('codex',{},{error:'설정 파일을 해석할 수 없습니다.'})});
  store.selectGroup('codex');
  const blocked=store.setValue('CODEX_MODEL','x');// 폼은 렌더링되지 않지만 모델도 오류 파일에는 쓰지 않습니다
  assert.equal(store.changeCount(),0,String(blocked.ok));
  assert.match(store.saveBlockers()[0],/설정 파일 오류/);
  assert.equal(store.openReview(),false);assert.equal(store.openRaw(),false);
  assert.equal(api.calls.some(c=>c[0]==='apply'),false);
  assert.equal(S.view,'form');
});

test('raw text round trips for TOML and JSON with only approved keys',()=>{
  const env={CODEX_MODEL:'a-1',ALLOW_SELF_PROVIDER:'true'};
  for(const format of ['toml','json']){
    const text=M.rawText(format,env),parsed=M.parseRaw(format,text);
    assert.equal(parsed.ok,true,text);assert.deepEqual({...parsed.env},env);
  }
  assert.equal(M.rawText('toml',{}),'[mcp_servers.agent.env]');
  assert.deepEqual({...M.parseRaw('toml','# c\n[mcp_servers.agent.env]\nCODEX_MODEL = "q\\"x" # note\n').env},{CODEX_MODEL:'q"x'});
});

test('raw parser rejects unknown keys, duplicates, wrong structure and non-strings',()=>{
  const bad=(format,text,pattern)=>{const r=M.parseRaw(format,text);assert.equal(r.ok,false,text);assert.match(r.error,pattern);};
  bad('toml','CODEX_MODEL = "x"',/첫 줄/);
  bad('toml','[mcp_servers.other.env]\nCODEX_MODEL = "x"',/첫 줄/);
  bad('toml','[mcp_servers.agent.env]\nCODEX_MODEL = x',/형식/);
  bad('toml','[mcp_servers.agent.env]\nPATH = "x"',/허용되지 않는/);
  bad('toml','[mcp_servers.agent.env]\nCODEX_MODEL = "a"\nCODEX_MODEL = "b"',/중복/);
  bad('json','{',/JSON/);
  bad('json','{"mcpServers":{"agent":{"env":{},"command":"x"}}}',/구조/);
  bad('json','{"mcpServers":{"agent":{"env":{"__proto__":"x"}}}}',/허용되지 않는/);
  bad('json','{"mcpServers":{"agent":{"env":{"CODEX_MODEL":1}}}}',/문자열/);
  bad('json','{"mcpServers":{"agent":{"env":[]}}}',/객체/);
  bad('json',' '.repeat(9000),/너무 깁니다/);
});

test('applying raw text turns removed lines into null deletions and validates changed values only',async()=>{
  const {store,S}=await boot({codex:record('codex',{CODEX_MODEL:'auto',CODEX_EFFORT:'weird-existing'})});
  store.selectGroup('codex');
  assert.equal(store.openRaw(),true);assert.equal(S.view,'raw');
  assert.match(store.rawValue(),/CODEX_EFFORT = "weird-existing"/);
  store.setRawDraft('[mcp_servers.agent.env]\nCODEX_EFFORT = "weird-existing"\nCODEX_SPEED = "fast"');
  assert.equal(store.hasRawDraft(),true);
  assert.equal(store.saveBlockers().some(t=>/저장하지 않은 파일 편집/.test(t)),true,'a pending draft blocks saving');
  const ok=store.applyRaw();assert.equal(ok.ok,true);
  assert.deepEqual(store.data().edits.codex,{CODEX_MODEL:null,CODEX_SPEED:'fast'});
  assert.equal(S.view,'review');assert.equal(store.hasRawDraft(),false);
  store.discard();assert.equal(store.changeCount(),0);
  store.openRaw();store.setRawDraft('[mcp_servers.agent.env]\nCODEX_EFFORT = "bogus"');
  const bad=store.applyRaw();assert.equal(bad.ok,false);assert.match(bad.error,/추론 강도/);
  assert.equal(store.hasRawDraft(),true,'the draft survives a parse/validation error');assert.equal(store.changeCount(),0);
});

test('invalid form input cannot be silently dropped by a Claude sync',async()=>{
  const {api,store,S}=await boot();
  store.selectGroup('claude');
  store.setValue('AGENT_MCP_DEFAULT_RUNTIME_MINUTES','999');
  store.beginCompare();store.pickAll('desktop');store.reviewCompare();
  assert.equal(S.compare.review,false);
  assert.equal((await store.confirmSync()).blocked,true);
  assert.equal(api.calls.some(([method])=>method==='apply'),false);
});

test('a stale unchanged source invalidates a one-way sync and requires new choices',async()=>{
  const {api,store,S}=await boot();
  store.selectGroup('claude');store.beginCompare();store.pickAll('desktop');store.reviewCompare();
  const before=clone(api.files.windows['claude-cli']);
  api.files.windows['claude-desktop'].revision='r8';
  api.files.windows['claude-desktop'].env.CLAUDE_MODEL='external';
  assert.equal((await store.confirmSync()).stale,true);
  assert.deepEqual(api.files.windows['claude-cli'],before);
  assert.equal(S.compare.review,false);
  assert.ok(store.comparePlan().unresolved.includes('CLAUDE_MODEL'));
  assert.equal((await store.confirmSync()).blocked,true);
});

test('JSON repeated managed fields are refused, boolean aliases are compared by effective value',async()=>{
  const {store}=await boot({'claude-cli':record('claude-cli',{ALLOW_SELF_PROVIDER:'off'})});
  store.selectGroup('claude');assert.equal(store.pairDiffs().includes('ALLOW_SELF_PROVIDER'),false);
  assert.equal(M.parseRaw('json','{"mcpServers":{"agent":{"env":{"CODEX_SPEED":"fast","CODEX_SPEED":"standard"}}}}').ok,false);
});

test('Claude both-mode mirrors edits and saves both files as one batch',async()=>{
  const {api,store,S}=await boot();
  store.selectGroup('claude');
  assert.equal(S.scope,'desktop');
  store.setScope('both');
  assert.ok(S.compare?.join,'the files differ, so joining requires a comparison first');
  assert.deepEqual(store.pairDiffs(),['CLAUDE_MODEL','CLAUDE_EFFORT','CLAUDE_SPEED']);
  store.pickAll('desktop');store.reviewCompare();
  assert.equal(S.compare.review,true);
  const plan=store.comparePlan();
  assert.deepEqual(plan.changes['claude-desktop'],{});
  assert.deepEqual(plan.changes['claude-cli'],{CLAUDE_MODEL:'claude-a',CLAUDE_EFFORT:'high',CLAUDE_SPEED:null},'missing keys on the chosen side become null deletions');
  assert.equal(api.calls.some(c=>c[0]==='apply'),false,'nothing is written before the explicit confirmation');
  const result=await store.confirmSync();
  assert.equal(result.ok,true);
  const apply=api.calls.find(c=>c[0]==='apply');
  assert.deepEqual(apply[2].map(e=>e.id),['claude-desktop','claude-cli'],'source and target revisions are checked');
  assert.deepEqual(apply[2][0],{id:'claude-desktop',revision:'r1',changes:{}},'unchanged source must not be rewritten');
  assert.equal(S.scope,'both');assert.equal(S.compare,null);
  assert.deepEqual(store.pairDiffs(),[]);
  store.setValue('CLAUDE_MODEL','claude-new');
  assert.deepEqual(store.pendingIds().sort(),['claude-cli','claude-desktop']);
  await store.save();
  const batch=api.calls.filter(c=>c[0]==='apply').at(-1);
  assert.deepEqual(batch[2].map(e=>e.id),['claude-desktop','claude-cli']);
  assert.ok(batch[2].every(e=>e.changes.CLAUDE_MODEL==='claude-new'&&Object.keys(e.changes).length===1));
});

test('picking the CLI side copies values to the Desktop file and keeps unrelated keys untouched',async()=>{
  const {api,store}=await boot();
  store.selectGroup('claude');store.setScope('both');
  store.pick('CLAUDE_MODEL','cli');store.pick('CLAUDE_EFFORT','cli');store.pick('CLAUDE_SPEED','cli');
  store.reviewCompare();
  const plan=store.comparePlan();
  assert.deepEqual(plan.changes['claude-desktop'],{CLAUDE_MODEL:'claude-b',CLAUDE_EFFORT:null,CLAUDE_SPEED:'fast'});
  assert.deepEqual(plan.changes['claude-cli'],{});
  assert.equal(plan.affected.includes('ALLOW_SELF_PROVIDER'),false,'only differing keys are touched');
  await store.confirmSync();
  assert.equal(api.files.windows['claude-desktop'].env.ALLOW_SELF_PROVIDER,'false');
});

test('syncing is blocked while a choice is missing, a raw draft is pending, or a file has an error',async()=>{
  const {store,S}=await boot();
  store.selectGroup('claude');store.setScope('both');
  store.reviewCompare();assert.equal(S.compare.review,false);assert.match(S.notice.text,/모든 항목/);
  store.pickAll('desktop');
  store.cancelCompare();
  store.setScope('desktop');store.openRaw();store.setRawDraft('[x');// JSON 형식
  store.setScope('both');
  assert.equal(S.compare.review,false);
  assert.equal(store.comparePlan().pending,true);
  store.pickAll('desktop');store.reviewCompare();
  assert.equal(S.compare.review,false,'a pending raw draft blocks the review');
  assert.equal(store.openDraft(),true);assert.equal(S.view,'raw');assert.equal(S.scope,'desktop');
  const broken=await boot({'claude-cli':record('claude-cli',{},{error:'parse error'})});
  broken.store.selectGroup('claude');broken.store.setScope('both');
  assert.match(broken.S.notice.text,/등록되어 있고 설정 파일을 읽을 수/);assert.equal(broken.S.scope,'desktop');
});

test('pending form edits are carried into the comparison and are not lost by syncing',async()=>{
  const {api,store}=await boot();
  store.selectGroup('claude');
  store.setValue('CLAUDE_MODEL','claude-b');// Desktop을 CLI 값과 같게 편집
  store.setValue('CLAUDE_EFFORT',null);store.setValue('ALLOW_SELF_PROVIDER','true');
  store.setScope('both');
  assert.deepEqual(store.pairDiffs(),['CLAUDE_SPEED','ALLOW_SELF_PROVIDER']);
  store.pickAll('desktop');store.reviewCompare();
  await store.confirmSync();
  const edits=api.calls.find(c=>c[0]==='apply')[2];
  const desktop=edits.find(e=>e.id==='claude-desktop'),cli=edits.find(e=>e.id==='claude-cli');
  assert.deepEqual(desktop.changes,{CLAUDE_MODEL:'claude-b',CLAUDE_EFFORT:null,ALLOW_SELF_PROVIDER:'true'});
  assert.deepEqual(cli.changes,{ALLOW_SELF_PROVIDER:'true',CLAUDE_SPEED:null});
});

test('joining identical files goes straight to both-mode; a stale sync keeps the comparison',async()=>{
  const same={CLAUDE_MODEL:'m'};
  const {api,store,S}=await boot({'claude-desktop':record('claude-desktop',{...same}),'claude-cli':record('claude-cli',{...same})});
  store.selectGroup('claude');store.setScope('both');
  assert.equal(S.scope,'both');assert.equal(S.compare,null);
  store.setScope('cli');store.setValue('CLAUDE_EFFORT','low');store.setScope('both');
  assert.equal(S.compare.join,true,'the CLI edit now differs from Desktop');
  store.pickAll('cli');store.reviewCompare();
  api.files.windows['claude-desktop'].revision='r5';
  const result=await store.confirmSync();
  assert.equal(result.stale,true);assert.equal(S.scope,'cli','the failed join does not switch scope');
  assert.deepEqual(store.data().edits['claude-cli'],{CLAUDE_EFFORT:'low'});
});

test('WSL exposes only Claude CLI and never offers both-mode',async()=>{
  const {api,store,S}=await boot();
  await store.selectTarget('wsl:Ubuntu');
  assert.deepEqual(api.calls.at(-1),['read','wsl:Ubuntu',false]);
  store.selectGroup('claude');
  assert.deepEqual(store.activeIds(),['claude-cli']);assert.equal(S.scope,'cli');
  store.setScope('both');assert.equal(S.scope,'cli');
  store.setValue('CLAUDE_MODEL','wsl-2');
  await store.save();
  assert.equal(api.calls.at(-1)[1],'wsl:Ubuntu');assert.equal(api.calls.at(-1)[2].length,1);
  assert.equal(api.files.windows['claude-cli'].env.CLAUDE_MODEL,'claude-b','the Windows file is untouched');
});

test('a stopped WSL distro is not started implicitly; starting is an explicit read',async()=>{
  const {api,store,S}=await boot();
  await store.selectTarget('wsl:Idle');
  assert.match(store.data().error,/중지/);
  assert.equal(api.calls.some(c=>c[1]==='wsl:Idle'),false,'no read without start');
  api.files['wsl:Idle']={codex:record('codex')};
  await store.loadTarget('wsl:Idle',{start:true});
  assert.deepEqual(api.calls.at(-1),['read','wsl:Idle',true]);assert.equal(store.data().error,null);
  assert.ok(S.data['wsl:Idle'].loaded);
});

test('pending edits are kept per environment when switching targets',async()=>{
  const {store}=await boot();
  store.selectGroup('codex');store.setValue('CODEX_EFFORT','low');
  await store.selectTarget('wsl:Ubuntu');assert.equal(store.changeCount(),0);
  await store.selectTarget('windows');assert.equal(store.changeCount(),1);
});

test('registration requires an explicit preview then confirm and sends register:true',async()=>{
  const {api,store,S}=await boot();
  store.selectGroup('grok');
  assert.equal(store.rec('grok').registered,false);
  assert.match(store.saveBlockers()[0],/등록되지 않았/);
  store.setValue('GROK_EFFORT','high');
  assert.equal(store.openReview(),true);assert.equal(S.view,'register','an unregistered app always goes through the registration preview');
  assert.equal(api.calls.some(c=>c[0]==='apply'),false);
  const result=await store.confirmRegister();
  assert.equal(result.ok,true);
  assert.deepEqual(api.calls.find(c=>c[0]==='apply')[2],[{id:'grok',revision:'r1',changes:{GROK_EFFORT:'high'},register:true}]);
  assert.equal(store.rec('grok').registered,true);assert.match(S.notice.text,/등록/);
  assert.deepEqual((await store.save()).blocked,true);
});

test('Claude both-mode is refused while one file is unregistered',async()=>{
  const {store,S}=await boot({'claude-cli':record('claude-cli',{},{registered:false})});
  store.selectGroup('claude');store.setScope('both');
  assert.equal(S.scope,'desktop');assert.match(S.notice.text,/모두 등록/);
});

test('preferences save immediately, serialise, and surface failures without changing state',async()=>{
  const {api,store,S}=await boot();
  const order=[];
  api.savePreferences=async patch=>{order.push(Object.keys(patch)[0]);await new Promise(r=>setTimeout(r,5));if(patch.startup==='boom')throw new Error('denied');return {...S.prefs,...patch};};
  await Promise.all([store.setPref({pinned:false}),store.setPref({theme:'light'}),store.toggleVisible('grok',true)]);
  assert.deepEqual(order,['pinned','theme','visible']);
  assert.equal(S.prefs.pinned,false);assert.equal(S.prefs.theme,'light');assert.deepEqual(S.prefs.visible,['codex','claude','grok']);
  const failed=await store.setPref({startup:'boom'});
  assert.equal(failed.ok,false);assert.match(S.notice.text,/환경 설정을 저장하지 못했습니다: denied/);assert.equal(S.prefs.startup,false);
  assert.deepEqual(M.normalizePrefs({theme:'neon',visible:['x','codex']}).visible,['codex']);
  assert.equal(M.normalizePrefs({theme:'neon'}).theme,'system');
});

test('state pushes update telemetry without touching pending edits; onSettingsFocus style navigation works',async()=>{
  const {store,S}=await boot();
  store.selectGroup('codex');store.setValue('CODEX_EFFORT','low');
  store.applyAppState({snapshot:{providers:[{provider:'codex',version:'9.9'}]},preferences:{theme:'light'},appVersion:'2.0',gatewayVersion:'3.0'},{silent:true});
  assert.equal(S.snapshot.providers[0].version,'9.9');assert.equal(S.prefs.theme,'light');assert.equal(store.changeCount(),1);
  store.focusProvider('gemini');assert.equal(S.page,'gemini');
  store.focusProvider('not-a-provider');assert.equal(S.page,'gemini');
  store.setPage('update');assert.equal(S.page,'update');
});

test('safeEnv drops unknown keys and non-string values from returned records',async()=>{
  assert.deepEqual(M.safeEnv({CODEX_MODEL:'x',PATH:'p',CLAUDE_MODEL:3,__proto__:{GROK_MODEL:'y'}}),{CODEX_MODEL:'x'});
  const {store}=await boot({codex:record('codex',{CODEX_MODEL:'x',SECRET_TOKEN:'t'})});
  assert.equal(Object.hasOwn(store.rec('codex').env,'SECRET_TOKEN'),false);
});
