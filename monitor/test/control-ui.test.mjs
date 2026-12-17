import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import {fileURLToPath} from 'node:url';
const here=path.dirname(fileURLToPath(import.meta.url));
const ui=name=>fs.readFileSync(path.join(here,'..','ui',name),'utf8');
const html=ui('control.html'),css=ui('control.css'),script=ui('control.js'),model=ui('control-model.js');

/* ---------- 최소 가짜 DOM (control.js가 쓰는 부분만) ---------- */
class Node{
  constructor(tag){this.tagName=tag.toUpperCase();this.children=[];this.attrs={};this.listeners={};this.parentNode=null;this.className='';this.style={};this._text='';this.value='';this.checked=false;this.disabled=false;this.open=false;this.hidden=false;this.selectionStart=null;this.selectionEnd=null;}
  append(...items){for(const item of items){if(typeof item==='string'){const t=new Node('#text');t._text=item;t.parentNode=this;this.children.push(t);}else{item.parentNode=this;this.children.push(item);}}}
  replaceChildren(...items){this.children=[];this.append(...items);}
  setAttribute(k,v){this.attrs[k]=String(v);if(k==='class')this.className=String(v);}
  getAttribute(k){return Object.hasOwn(this.attrs,k)?this.attrs[k]:null;}
  removeAttribute(k){delete this.attrs[k];}
  addEventListener(type,fn){(this.listeners[type]??=[]).push(fn);}
  get textContent(){return this.tagName==='#TEXT'?this._text:this.children.map(c=>c.textContent).join('');}
  set textContent(v){this.children=[];if(v)this.append(String(v));}
  all(){return this.children.flatMap(c=>[c,...c.all()]);}
  matches(sel){
    if(sel.startsWith('.'))return this.className.split(/\s+/).includes(sel.slice(1));
    const attr=sel.match(/^\[([\w-]+)(?:="(.*)")?\]$/);
    if(attr)return attr[2]===undefined?this.getAttribute(attr[1])!==null:this.getAttribute(attr[1])===attr[2];
    return this.tagName===sel.toUpperCase();
  }
  querySelectorAll(sel){return this.all().filter(n=>n.matches(sel));}
  querySelector(sel){return this.querySelectorAll(sel)[0]??null;}
  contains(node){for(let n=node;n;n=n.parentNode)if(n===this)return true;return false;}
  focus(){this.ownerDocument.activeElement=this;}
  blur(){if(this.ownerDocument.activeElement===this)this.ownerDocument.activeElement=this.ownerDocument.body;}
  setSelectionRange(a,b){this.selectionStart=a;this.selectionEnd=b;}
}
function createDom(){
  const doc={listeners:{}};
  const make=tag=>{const n=new Node(tag);n.ownerDocument=doc;return n;};
  Object.assign(doc,{createElement:make,createElementNS:(ns,tag)=>make(tag),body:make('body'),documentElement:make('html'),
    addEventListener(type,fn){(doc.listeners[type]??=[]).push(fn);},
    getElementById(id){return doc.root.all().find(n=>n.getAttribute('id')===id)??null;}});
  doc.activeElement=doc.body;
  const app=make('div');app.setAttribute('id','app');
  doc.root=make('html');doc.root.append(app);doc.root.append(doc.body);
  doc.appEl=app;
  return doc;
}
function fixtureApi(overrides={}){
  const rec=(id,env={},extra={})=>({id,path:`/fixture/${id}.cfg`,revision:'r1',registered:true,env,...extra});
  const files={windows:{codex:rec('codex',{CODEX_MODEL:'auto'}),'claude-desktop':rec('claude-desktop',{CLAUDE_MODEL:'claude-a'}),'claude-cli':rec('claude-cli',{CLAUDE_MODEL:'claude-b'}),grok:rec('grok',{},{registered:false}),gemini:rec('gemini'),agy:rec('agy')},
    'wsl:Dev':{'claude-cli':rec('claude-cli',{CLAUDE_MODEL:'wsl-x'}),codex:rec('codex')}};
  const calls=[],api={files,calls,listeners:{},
    settingsTargets:async()=>[{id:'windows',name:'Windows',running:true},{id:'wsl:Dev',name:'Dev',running:true}],
    settingsRead:async(id,start)=>{calls.push(['read',id,start]);return JSON.parse(JSON.stringify(Object.values(files[id])));},
    settingsApply:async(id,edits)=>{calls.push(['apply',id,JSON.parse(JSON.stringify(edits))]);for(const e of edits){const r=files[id][e.id];for(const [k,v] of Object.entries(e.changes)){if(v===null)delete r.env[k];else r.env[k]=v;}if(e.register)r.registered=true;r.revision='r2';}return JSON.parse(JSON.stringify(Object.values(files[id])));},
    state:async()=>({snapshot:{generatedAt:new Date().toISOString(),providers:[{provider:'codex',enabled:true,available:true,authenticated:true,version:'0.178.0',model:'gpt-fixture',quota:{windows:[{id:'five_hour',label:'5시간',usedPercent:36,resetsAt:Date.now()+3600e3},{id:'seven_day',label:'주간',usedPercent:92,resetsAt:null}],credits:{hasCredits:true,unlimited:false,balance:'12.40'}}}]},
      preferences:{theme:'system',pinned:true,startup:false,showNames:true,showWeekly:true,visible:['codex']},appVersion:'1.8.2',gatewayVersion:'2.12.2'}),
    onState:cb=>{api.listeners.state=cb;return()=>{};},onSettingsFocus:cb=>{api.listeners.focus=cb;return()=>{};},
    savePreferences:async patch=>{calls.push(['prefs',JSON.parse(JSON.stringify(patch))]);return {theme:'system',pinned:true,startup:false,showNames:true,showWeekly:true,visible:['codex'],...patch};},
    openUpdates:()=>calls.push(['openUpdates']),openCliUpdates:p=>calls.push(['openCliUpdates',p]),...overrides};
  return api;
}
const flush=async()=>{for(let i=0;i<30;i++)await new Promise(r=>setImmediate(r));};
async function boot(overrides){
  const doc=createDom(),api=fixtureApi(overrides);
  const context={document:doc,console,Date,queueMicrotask,setTimeout,clearTimeout};
  context.window=context;context.monitor=api;
  vm.createContext(context);
  vm.runInContext(ui('credits.js'),context);vm.runInContext(model,context);vm.runInContext(script,context);
  await flush();
  const app={doc,api,context,
    all:()=>doc.appEl.all(),
    text:()=>doc.appEl.textContent,
    byF:f=>app.all().find(n=>n.getAttribute('data-f')===f)??null,
    button:label=>app.all().find(n=>n.tagName==='BUTTON'&&n.textContent.trim()===label)??null,
    async fire(el,type,extra={}){
      assert.ok(el,'element to fire '+type+' on');
      if(type==='click'&&el.disabled)return;
      const event={type,target:el,key:'',preventDefault(){},stopPropagation(){},...extra};
      for(const fn of el.listeners[type]??[])fn(event);
      await flush();
    },
    click:async el=>app.fire(el,'click'),
    async change(el,value){if(el.tagName==='INPUT'&&el.getAttribute('type')==='checkbox')el.checked=value;else el.value=value;await app.fire(el,'change');}
  };
  return app;
}

test('markup: strict CSP, local assets only, no inline script/style/handlers',()=>{
  assert.match(html,/Content-Security-Policy" content="default-src 'self'; style-src 'self'; script-src 'self'/);
  assert.doesNotMatch(html,/'unsafe-inline'|'unsafe-eval'/);
  assert.doesNotMatch(html,/\sstyle=|\son[a-z]+=|<style|https?:\/\//i);
  const scripts=[...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)];
  assert.deepEqual(scripts.map(s=>s[1].match(/src="([^"]+)"/)?.[1]),['credits.js','control-model.js','control.js']);
  assert.ok(scripts.every(s=>s[2].trim()===''),'scripts are external files only');
  for(const file of ['credits.js','control-model.js','control.js','control.css'])assert.ok(fs.existsSync(path.join(here,'..','ui',file)),file);
  assert.match(html,/<html lang="ko">/);
  assert.match(html,/id="app"/);
});

test('sources: no unsafe DOM sinks, no hard-coded user paths, no mock/Tweak/openai references',()=>{
  for(const [name,source] of [['control.js',script],['control-model.js',model]]){
    assert.doesNotMatch(source,/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|setAttribute\(\s*['"]style/,name);
    assert.doesNotMatch(source,/window\.openai|Tweak|\bmock\b|C:\\\\Users|\/home\/|AppData|%USERPROFILE%|\/Users\//i,name);
    assert.doesNotMatch(source,/require\(|ipcRenderer|nodeIntegration/,name);
  }
  assert.doesNotMatch(css,/@import|url\(\s*['"]?https?:/i);
  // 사용하는 window.monitor API는 계약에 명시된 것뿐이어야 한다.
  const used=new Set([...script.matchAll(/monitor\??\.(\w+)/g),...model.matchAll(/api\??\.(\w+)/g)].map(m=>m[1]));
  const allowed=new Set(['settingsTargets','settingsRead','settingsApply','state','onState','onSettingsFocus','savePreferences','openUpdates','openCliUpdates']);
  for(const name of used)assert.ok(allowed.has(name),'unexpected API '+name);
  assert.ok([...allowed].every(name=>used.has(name)),'every documented API is wired: '+[...allowed].filter(n=>!used.has(n)));
});

test('CSS: native title bar layout supports narrow heights and both themes without a repeated floating bar',()=>{
  assert.match(css,/body\{[^}]*overflow-y:auto/);
  assert.match(css,/color-scheme:light dark/);assert.match(css,/:root\[data-theme=dark\]/);assert.match(css,/:root\[data-theme=light\]/);
  assert.match(css,/@media\(max-width:660px\)/);assert.match(css,/prefers-reduced-motion/);
  assert.doesNotMatch(css+script,/a-rail|top floating|floating bar/);
});

test('first render shows the five apps, environments, categories and real versions',async()=>{
  const app=await boot();
  const text=app.text();
  for(const label of ['Codex','Claude','Grok Build','Gemini CLI','Antigravity CLI'])assert.ok(text.includes(label),label);
  assert.ok(text.includes('MCP 2.12.2 · 앱 1.8.2'));
  const target=app.byF('target');
  assert.deepEqual(target.children.map(o=>o.textContent),['Windows','WSL · Dev']);
  assert.equal(app.context.document.documentElement.getAttribute('data-theme'),null,'system theme leaves the attribute off');
  assert.equal(app.byF('theme:system').getAttribute('aria-pressed'),'true');
  assert.equal(app.doc.appEl.getAttribute('aria-busy'),'false');
  assert.ok(app.byF('picker'),'app dropdown exists');
  assert.equal(app.all().filter(n=>n.className.includes('choice')).length,5);
  assert.equal(app.byF('nav:codex').getAttribute('aria-current'),'page');
});

test('Claude-Data profile shows its full file on hover and unresolved profiles cannot register',async()=>{
  const app=await boot();
  const desktop=app.api.files.windows['claude-desktop'];
  desktop.path='/profile/AppData/Local/Claude-Data/claude_demo/claude_desktop_config.json';
  await app.click(app.byF('reload'));await app.click(app.byF('picker'));await app.click(app.byF('grp:claude'));
  assert.ok(app.text().includes('Claude-Data / claude_demo'));
  assert.ok(app.all().some(n=>n.getAttribute('title')===desktop.path));
  Object.assign(desktop,{error:'사용할 앱만 실행하고 다시 읽어 주세요.',registered:false,path:''});
  await app.click(app.byF('reload'));
  assert.ok(app.text().includes('경로 확인 필요'));assert.ok(app.text().includes(desktop.error));
  assert.ok(!app.byF('register'));assert.ok(!app.byF('compare-open'));
});

test('Windows telemetry from state is shown; WSL never receives it',async()=>{
  const app=await boot();
  assert.ok(app.text().includes('36%'));assert.ok(app.text().includes('92%'));assert.ok(app.text().includes('남은 크레딧')&&app.text().includes('12.4'));
  assert.ok(app.text().includes('로그인됨 · CLI 0.178.0'));
  const meters=app.all().filter(n=>n.getAttribute('role')==='meter');
  assert.deepEqual(meters.map(m=>m.getAttribute('aria-valuenow')),['36','92']);
  assert.equal(meters[0].children[0].style.width,'36%');
  const option=app.all().find(n=>n.tagName==='OPTION'&&n.textContent.includes('gpt-fixture'));
  assert.ok(option,'observed model is offered as a real choice');
  await app.change(app.byF('target'),'wsl:Dev');
  assert.ok(!app.text().includes('36%'));assert.ok(!app.text().includes('남은 크레딧'));assert.ok(!app.text().includes('CLI 0.178.0'));
  assert.ok(app.text().includes('WSL 환경에서는 Windows 사용량 정보를 표시하지 않습니다'));
});

test('untrusted text from records and errors is rendered as text, never as elements',async()=>{
  const evil='<img src=x onerror=alert(1)>';
  const app=await boot();
  app.api.files.windows.codex.path='/x/'+evil;
  await app.click(app.byF('reload'));
  assert.ok(app.text().includes(evil));
  assert.equal(app.all().some(n=>n.tagName==='IMG'),false);
  app.api.settingsApply=async()=>{throw new Error(evil);};
  await app.click(app.byF('seg:CODEX_EFFORT:high'));await app.click(app.byF('review'));await app.click(app.byF('save'));
  assert.ok(app.text().includes(evil),'backend error text is shown verbatim as text');
  assert.equal(app.all().some(n=>n.tagName==='IMG'),false);
});

test('editing a field, reviewing and saving calls settingsApply with only the changed key and shows the reconnect hint',async()=>{
  const app=await boot();
  await app.click(app.byF('seg:CODEX_EFFORT:high'));
  assert.equal(app.byF('seg:CODEX_EFFORT:high').getAttribute('aria-pressed'),'true');
  assert.ok(app.text().includes('1개 변경'));
  await app.click(app.byF('review'));
  assert.ok(app.text().includes('Codex 설정 확인'));assert.ok(app.text().includes('CODEX_EFFORT'));
  await app.click(app.byF('save'));
  const apply=app.api.calls.find(c=>c[0]==='apply');
  assert.deepEqual(apply.slice(1),['windows',[{id:'codex',revision:'r1',changes:{CODEX_EFFORT:'high'}}]]);
  assert.ok(app.text().includes('저장했습니다'));assert.ok(app.text().includes('MCP를 다시 연결'));
  assert.ok(app.text().includes('변경 없음'));
  assert.ok(app.doc.getElementById('live-region').textContent.includes('저장했습니다'),'announced to assistive tech');
});

test('revert drops pending changes; toggles, model presets and custom model ids work',async()=>{
  const app=await boot();
  await app.change(app.byF('sw:CODEX_ENABLED'),false);
  assert.ok(app.text().includes('이 에이전트를 켜면'));
  await app.change(app.byF('sw:CODEX_ENABLED'),true);
  assert.ok(app.text().includes('변경 없음'),'turning it back on restores the saved state');
  await app.change(app.byF('sel:CODEX_MODEL'),'__custom__');
  const input=app.byF('txt:CODEX_MODEL');assert.ok(input);
  input.value='bad value!';await app.fire(input,'change');
  assert.equal(app.byF('txt:CODEX_MODEL').getAttribute('aria-invalid'),'true');
  assert.ok(app.text().includes('영문자, 숫자'));
  assert.equal(app.byF('review').disabled,true,'no change recorded for invalid input');
  const fixed=app.byF('txt:CODEX_MODEL');fixed.value='my-model.v2';await app.fire(fixed,'change');
  assert.equal(app.byF('txt:CODEX_MODEL'),null);
  assert.ok(app.text().includes('1개 변경'));
  await app.click(app.byF('discard'));
  assert.ok(app.text().includes('변경 내용을 되돌렸습니다'));assert.ok(app.text().includes('변경 없음'));
});

test('a blocked save shows feedback instead of silently doing nothing; backend failures are visible',async()=>{
  const app=await boot();
  await app.click(app.byF('seg:CODEX_EFFORT:low'));
  app.api.settingsApply=async()=>{throw new Error('stale revision');};
  await app.click(app.byF('review'));await app.click(app.byF('save'));
  assert.ok(app.text().includes('다른 곳에서 변경'));
  assert.ok(app.doc.getElementById('alert-region').textContent.includes('다른 곳에서 변경'));
  assert.ok(app.text().includes('1개 변경')||app.text().includes('1개 변경 저장 대기'),'edits survive');
});

test('Claude scope: Desktop, CLI and both; differing files require a per-file confirmation',async()=>{
  const app=await boot();
  await app.click(app.byF('picker'));
  await app.click(app.byF('grp:claude'));
  for(const id of ['desktop','cli','both'])assert.ok(app.byF('scope:'+id),id);
  assert.equal(app.byF('scope:desktop').getAttribute('aria-pressed'),'true');
  assert.ok(app.text().includes('설정 1개 다름'));
  await app.click(app.byF('scope:both'));
  assert.ok(app.text().includes('Claude 설정 비교'));
  assert.equal(app.byF('review-sync').disabled,true);
  await app.click(app.byF('all:cli'));
  await app.click(app.byF('review-sync'));
  assert.ok(app.text().includes('동기화 전 확인'));
  assert.equal(app.api.calls.some(c=>c[0]==='apply'),false,'nothing is written before confirmation');
  await app.click(app.byF('confirm-sync'));
  const apply=app.api.calls.find(c=>c[0]==='apply');
  assert.deepEqual(apply[2],[{id:'claude-desktop',revision:'r1',changes:{CLAUDE_MODEL:'claude-b'}},{id:'claude-cli',revision:'r1',changes:{}}]);
  assert.equal(app.byF('scope:both').getAttribute('aria-pressed'),'true');
  assert.ok(app.text().includes('설정 일치'));
});

test('WSL Claude shows CLI only and a link back to the Windows settings',async()=>{
  const app=await boot();
  await app.change(app.byF('target'),'wsl:Dev');
  await app.click(app.byF('picker'));await app.click(app.byF('grp:claude'));
  assert.equal(app.byF('scope:both'),null);
  assert.ok(app.text().includes('WSL · Claude CLI'));assert.ok(app.text().includes('Windows 설정과 별도로 관리됩니다.'));
  await app.click(app.byF('to-windows'));
  assert.equal(app.byF('target').value,'windows');assert.ok(app.byF('scope:both'));
});

test('registering an unregistered app uses an explicit preview and confirm',async()=>{
  const app=await boot();
  await app.click(app.byF('picker'));await app.click(app.byF('grp:grok'));
  assert.ok(app.text().includes('MCP 미등록'));
  await app.click(app.byF('register'));
  assert.ok(app.text().includes('Grok Build 등록 미리보기'));
  assert.equal(app.api.calls.some(c=>c[0]==='apply'),false);
  await app.click(app.byF('confirm-register'));
  assert.deepEqual(app.api.calls.find(c=>c[0]==='apply')[2],[{id:'grok',revision:'r1',changes:{},register:true}]);
  assert.ok(app.text().includes('MCP 등록됨'));
});

test('raw editor: invalid text shows an error and keeps the draft; valid text leads to review',async()=>{
  const app=await boot();
  await app.click(app.byF('raw'));
  const area=app.byF('raw-text');
  assert.ok(area.value.startsWith('[mcp_servers.agent.env]'));
  area.value='[mcp_servers.agent.env]\nPATH = "x"';await app.fire(area,'input');
  await app.click(app.byF('raw-apply'));
  assert.ok(app.text().includes('허용되지 않는 항목입니다: PATH'));
  assert.equal(app.byF('raw-text').getAttribute('aria-invalid'),'true');
  assert.ok(app.byF('raw-text').value.includes('PATH'),'draft preserved');
  assert.equal(app.doc.activeElement,app.byF('raw-text'));
  const next=app.byF('raw-text');next.value='[mcp_servers.agent.env]\nCODEX_MODEL = "auto"\nCODEX_EFFORT = "xhigh"';await app.fire(next,'input');
  await app.click(app.byF('raw-apply'));
  assert.ok(app.text().includes('Codex 설정 확인'));assert.ok(app.text().includes('CODEX_EFFORT'));
});

test('monitor preferences save immediately and failed saves are reported',async()=>{
  const app=await boot();
  await app.click(app.byF('theme:dark'));
  assert.deepEqual(app.api.calls.find(c=>c[0]==='prefs')[1],{theme:'dark'});
  assert.equal(app.context.document.documentElement.getAttribute('data-theme'),'dark');
  await app.click(app.byF('nav:monitor'));
  await app.change(app.byF('sw:startup'),true);
  assert.deepEqual(app.api.calls.filter(c=>c[0]==='prefs').at(-1)[1],{startup:true});
  await app.change(app.byF('sw:visible:claude'),true);
  assert.deepEqual(app.api.calls.filter(c=>c[0]==='prefs').at(-1)[1],{visible:['codex','claude']});
  app.api.savePreferences=async()=>{throw new Error('nope');};
  await app.change(app.byF('sw:pinned'),false);
  assert.ok(app.text().includes('환경 설정을 저장하지 못했습니다: nope'));
  assert.equal(app.byF('sw:pinned').checked,true,'the control reverts to the stored value');
});

test('update links call openUpdates and openCliUpdates; focus events navigate to a provider',async()=>{
  const app=await boot();
  await app.click(app.byF('nav:update'));
  await app.click(app.byF('open-updates'));await app.click(app.byF('cli-update:gemini'));
  assert.deepEqual(app.api.calls.filter(c=>c[0].startsWith('open')),[['openUpdates'],['openCliUpdates','gemini']]);
  assert.ok(app.text().includes('2.12.2'));
  app.api.listeners.focus('agy');await flush();
  assert.equal(app.byF('nav:agy').getAttribute('aria-current'),'page');
  await app.click(app.byF('nav:codex'));await app.click(app.byF('cli-update:codex'));
  assert.deepEqual(app.api.calls.at(-1),['openCliUpdates','codex']);
});

test('state pushes refresh telemetry but never overwrite a field being edited',async()=>{
  const app=await boot();
  await app.click(app.byF('seg:CODEX_EFFORT:high'));
  app.api.listeners.state({snapshot:{generatedAt:new Date().toISOString(),providers:[{provider:'codex',enabled:true,available:true,authenticated:true,version:'0.179.0',quota:{windows:[{id:'five_hour',label:'5시간',usedPercent:50}]}}]},preferences:{theme:'light'}});
  await flush();
  assert.ok(app.text().includes('CLI 0.179.0'));assert.ok(app.text().includes('50%'));
  assert.equal(app.context.document.documentElement.getAttribute('data-theme'),'light');
  assert.equal(app.byF('seg:CODEX_EFFORT:high').getAttribute('aria-pressed'),'true','pending edit survives a push');
});

test('missing preload API renders a clear fatal state',async()=>{
  const doc=createDom();
  const context={document:doc,console,Date,queueMicrotask,setTimeout,clearTimeout,monitor:{}};context.window=context;
  vm.createContext(context);vm.runInContext(model,context);vm.runInContext(script,context);await flush();
  assert.ok(doc.appEl.textContent.includes('설정 API를 사용할 수 없습니다'));
});

test('every interactive control has an accessible name',async()=>{
  const app=await boot();
  for(const page of ['codex','route','monitor','update']){
    await app.click(app.byF('nav:'+(page==='route'?'route':page)));
    for(const el of app.all()){
      if(el.tagName==='SELECT'||el.tagName==='TEXTAREA'||(el.tagName==='INPUT'))assert.ok(el.getAttribute('aria-label'),page+' '+el.tagName+' needs aria-label');
      if(el.tagName==='BUTTON')assert.ok(el.textContent.trim()||el.getAttribute('aria-label'),page+' unnamed button');
    }
  }
});
