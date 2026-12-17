const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const ui=name=>fs.readFileSync(path.join(__dirname,'..','ui',name),'utf8');

class El{
  constructor(){this.classList={toggle(){}};this.children=[];this.listeners={};this.attributes={};this.dataset={};this.textContent='';this.title='';this.hidden=false;this.disabled=false;this.value=0;}
  setAttribute(name,value){this.attributes[name]=String(value);}
  removeAttribute(name){delete this.attributes[name];}
  addEventListener(type,fn){(this.listeners[type]??=[]).push(fn);}
  click(){if(this.disabled)return;for(const fn of this.listeners.click||[])fn();}
}
function bootBar(extra={}){
  const els={};for(const id of ['#pin','#menu','#settings','.bar','#updates','#update-progress','#update-stage','#update-percent','#update-meter','#update-cancel','#update-close'])els[id]=new El();
  els['#update-progress'].hidden=true;
  const calls=[],handlers={};
  const document={body:new El(),querySelectorAll:()=>[],querySelector:selector=>els[selector],addEventListener(){}};
  const monitor={open(){},onState(){},onProvider(){},state:async()=>({}),menu(){},togglePin(){},close(){},
    onUpdate:callback=>{handlers.update=callback;},updateState:async()=>({}),updateRun:async()=>{calls.push('run');return {started:true};},updateCancel:()=>{calls.push('cancel');},openUpdates:()=>calls.push('open'),dismissUpdateProgress:()=>calls.push('dismiss'),...extra};
  const context={document,console,Date,Number,Math,Array,Object,Promise,setTimeout:fn=>{fn();return 0;},clearTimeout(){},matchMedia:()=>({matches:true})};
  context.window=context;context.monitor=monitor;vm.createContext(context);
  vm.runInContext(ui('update-flow.js'),context);vm.runInContext(ui('bar.js'),context);
  return {els,calls,document,push:value=>handlers.update(value),el:id=>els['#'+id]};
}
const flush=async()=>{for(let i=0;i<8;i++)await Promise.resolve();};
const unified=(patch={})=>({active:false,status:'idle',phase:'idle',message:'',canCancel:false,targets:[],...patch});
const state=(patch={})=>({phase:'idle',barProgressOpen:true,installed:{version:'2.7.0'},selected:{version:'2.7.0'},updateAction:{available:true,canStart:true,active:false},...patch});

test('bar shows the update icon for WSL-only updates and starts the unified action',async()=>{
  const app=bootBar();await flush();
  app.push(state());
  assert.equal(app.el('updates').hidden,false);assert.equal(app.el('updates').disabled,false);assert.equal(app.el('updates').title,'전체 업데이트');
  app.el('updates').click();await flush();assert.deepEqual(app.calls,['run']);
  app.push(state({updateAction:{available:false,canStart:false,active:false}}));assert.equal(app.el('updates').hidden,true);
});

test('bar progress uses unified.message, keeps download progress and follows canCancel',async()=>{
  const app=bootBar();await flush();
  app.push(state({phase:'downloading',progress:{received:50,total:100},updateAction:{available:true,canStart:false,active:true},unified:unified({active:true,status:'running',phase:'downloading',message:'Windows 다운로드 중',canCancel:true})}));
  assert.equal(app.el('update-stage').textContent,'Windows 다운로드 중');assert.equal(app.el('update-percent').textContent,'50%');assert.equal(app.el('update-meter').value,50);
  assert.equal(app.el('update-meter').hidden,false);assert.equal(app.el('update-cancel').hidden,false);assert.equal(app.el('updates').disabled,true);
  app.push(state({phase:'idle',updateAction:{available:true,canStart:false,active:true},unified:unified({active:true,status:'running',message:'Ubuntu 업데이트 중',canCancel:false})}));
  assert.equal(app.el('update-stage').textContent,'Ubuntu 업데이트 중');assert.equal(app.el('update-percent').hidden,true);
  assert.equal(app.el('update-meter').hidden,false,'meter stays available (indeterminate) while WSL runs');assert.equal(app.el('update-cancel').hidden,true);
  assert.equal(app.el('update-close').hidden,true);
});

test('bar never presents partial, blocked, cancelled or interrupted results as success',async()=>{
  const app=bootBar();await flush();
  const failed=[{id:'windows',status:'completed'},{id:'Ubuntu',status:'failed'}];
  for(const [status,message,targets] of [['partial','Ubuntu 업데이트 실패',failed],['completed','',failed],['blocked','업데이트 보류',[{id:'windows',status:'blocked'}]],['cancelled','',[]],['interrupted','',[]]]){
    app.push(state({unified:unified({status,message,targets})}));
    assert.equal(app.el('update-progress').dataset.mode,'error',status);assert.equal(app.el('update-meter').hidden,true,status);
    assert.equal(app.el('update-close').hidden,false,status);assert.notEqual(app.el('update-stage').textContent,'전체 업데이트 완료',status);assert.notEqual(app.el('update-stage').textContent,'업데이트 완료',status);
  }
  app.push(state({unified:unified({status:'partial',message:'Ubuntu 업데이트 실패',targets:failed})}));assert.equal(app.el('update-stage').textContent,'Ubuntu 업데이트 실패');
  app.push(state({unified:unified({status:'completed',message:'',targets:[{id:'windows',status:'completed'},{id:'Ubuntu',status:'up_to_date'}]})}));
  assert.equal(app.el('update-progress').dataset.mode,'success');assert.equal(app.el('update-stage').textContent,'전체 업데이트 완료');
});

test('bar handles missing or malformed unified data and stays text-only',async()=>{
  const app=bootBar();await flush();
  app.push(state());assert.equal(app.el('update-stage').textContent,'업데이트 상태 확인 중');
  app.push(state({unified:{active:'yes',status:'<x>',targets:'bad',message:{}}}));assert.equal(app.el('update-stage').textContent,'업데이트 상태 확인 중');
  const payload='<img src=x onerror=alert(1)>';
  app.push(state({unified:unified({active:true,status:'running',message:payload})}));assert.equal(app.el('update-stage').textContent,payload);
  assert.equal(app.el('update-stage').children.length,0);
});

test('bar cancel button calls updateCancel',async()=>{
  const app=bootBar();await flush();
  app.push(state({updateAction:{available:true,canStart:false,active:true},unified:unified({active:true,status:'preflight',canCancel:true,message:'확인 중'})}));
  app.el('update-cancel').click();assert.deepEqual(app.calls,['cancel']);
});

class Node extends El{
  constructor(tag){super();this.tagName=tag;this.dataset={};this.className='';this.open=false;}
  append(...nodes){this.children.push(...nodes);}
  replaceChildren(...nodes){this.children=[...nodes];}
  all(){return this.children.flatMap(child=>[child,...child.all()]);}
}
function bootPanel(){
  const html=ui('update.html'),elements=new Map();
  const document={body:new Node('body'),activeElement:null,getElementById:id=>elements.get(id)||null,createElement:tag=>new Node(tag)};
  for(const [,id] of html.matchAll(/\sid="([^"]+)"/g)){const el=new Node('div');el.id=id;elements.set(id,el);}
  let push;
  const monitor={onUpdate:callback=>{push=callback;return ()=>{};},updateState:async()=>({phase:'idle'}),updateCheck:async()=>{},updateRun:async()=>({started:true}),updateWindows:async()=>({started:true}),updateCancel(){}};
  const context={document,console,Date,Number,Math,Map,Array,Object,Promise,setTimeout,addEventListener(){}};
  context.window=context;context.monitor=monitor;vm.createContext(context);
  vm.runInContext(ui('update-flow.js'),context);vm.runInContext(ui('update.js'),context);
  return {el:id=>elements.get(id),push:value=>push({phase:'idle',installed:{version:'2.7.0'},selected:{version:'2.7.0',publishedAt:'2026-01-01',size:2097152,components:{gateway:'2',monitor:'1'},notes:{gateway:[],monitor:[]}},...value})};
}
const target=(patch={})=>({id:'windows',name:'Windows',kind:'windows',status:'pending',...patch});
const rowTexts=row=>row.children.map(node=>node.textContent);
const reasonPid='다른 Gateway 작업(PID 4242, job job-77)이 실행 중입니다. 작업이 끝난 뒤 다시 시도하세요.';

test('panel shows a blocked reason with PID once, under its own target and apart from the version',async()=>{
  const app=bootPanel();await flush();
  app.push({unified:unified({status:'blocked',message:`Ubuntu: ${reasonPid}`,targets:[target({id:'win',name:'Windows',status:'completed',version:'2.7.0',latestVersion:'2.8.0'}),target({id:'Ubuntu',name:'Ubuntu',kind:'wsl',status:'blocked',version:'2.5.3',latestVersion:'2.5.4',message:reasonPid})]})});
  const header=app.el('unified-message').textContent;
  assert.match(header,/^Ubuntu 업데이트가 보류되었습니다\./);assert.ok(!header.includes('PID'),'reason is not repeated in the header');assert.ok(!header.includes('Ubuntu: '));
  const rows=app.el('unified-targets').children;
  assert.deepEqual(rowTexts(rows[0]),['Windows','완료','2.7.0 → 2.8.0']);
  assert.deepEqual(rowTexts(rows[1]),['Ubuntu','보류','2.5.3 → 2.5.4',reasonPid],'version and reason are separate lines');
  assert.equal(rows[1].children[3].className,'unified-reason');
  const everywhere=[app.el('unified-message'),...app.el('unified-targets').all()].filter(node=>node.textContent.includes('PID 4242'));
  assert.equal(everywhere.length,1,'PID appears exactly once in the panel');
  assert.equal(app.el('status').textContent,'업데이트 보류');
});

test('panel summarizes several duplicated failures and keeps unrelated errors',async()=>{
  const app=bootPanel();await flush();
  const failed=target({id:'Ubuntu',name:'Ubuntu',kind:'wsl',status:'failed',message:'Gateway 설치 중 오류가 발생했습니다. (job J-1)'});
  const blocked=target({id:'Debian',name:'Debian',kind:'wsl',status:'blocked',message:'PID 99 프로세스가 사용 중입니다.'});
  app.push({unified:unified({status:'partial',message:`Ubuntu: ${failed.message} / Debian: ${blocked.message} / 네트워크 연결이 끊어졌습니다.`,targets:[target({status:'completed'}),failed,blocked]})});
  const header=app.el('unified-message').textContent;
  assert.match(header,/^Ubuntu, Debian 업데이트에 실패했습니다\./);assert.ok(header.endsWith('네트워크 연결이 끊어졌습니다.'),'non-duplicate error is preserved');
  assert.ok(!header.includes('J-1')&&!header.includes('PID 99'));
  const rows=app.el('unified-targets').children;
  assert.deepEqual(rowTexts(rows[1]),['Ubuntu','실패',failed.message]);assert.deepEqual(rowTexts(rows[2]),['Debian','보류',blocked.message]);
  assert.equal(app.el('unified-status').textContent,'일부 업데이트 실패');
});

test('panel leaves headers untouched when they are not duplicates, active, or unrelated to a reason',async()=>{
  const app=bootPanel();await flush();
  app.push({unified:unified({status:'partial',message:'네트워크 오류로 중단되었습니다.',targets:[target({status:'failed',message:'설치 실패'})]})});
  assert.equal(app.el('unified-message').textContent,'네트워크 오류로 중단되었습니다.');
  assert.deepEqual(rowTexts(app.el('unified-targets').children[0]),['Windows','실패','설치 실패']);
  app.push({unified:unified({active:true,status:'running',message:'Ubuntu: 설치 중',currentTarget:'Ubuntu',targets:[target({id:'Ubuntu',name:'Ubuntu',status:'running',message:'설치 중'})]})});
  assert.equal(app.el('unified-message').textContent,'Ubuntu: 설치 중','active runs are not rewritten');
  assert.deepEqual(rowTexts(app.el('unified-targets').children[0]),['Ubuntu','업데이트 중','설치 중']);
});

test('panel handles a truncated header duplicate and stays text-only',async()=>{
  const app=bootPanel();await flush();
  const long='사유 '.repeat(120).trim();
  app.push({unified:unified({status:'blocked',message:`Ubuntu: ${long}`.slice(0,300),targets:[target({id:'Ubuntu',name:'Ubuntu',kind:'wsl',status:'blocked',message:long.slice(0,300)})]})});
  assert.match(app.el('unified-message').textContent,/^Ubuntu 업데이트가 보류되었습니다\./);assert.ok(app.el('unified-message').textContent.length<80);
  const payload='<img src=x onerror=alert(1)>';
  app.push({unified:unified({status:'blocked',message:`${payload}: ${payload}`,targets:[target({name:payload,status:'blocked',message:payload})]})});
  assert.ok(app.el('unified-message').textContent.startsWith(`${payload} 업데이트가 보류되었습니다.`));
  assert.ok(app.el('unified-targets').all().every(node=>node.tagName!=='img'&&node.children.length===0||node.tagName==='li'));
});
