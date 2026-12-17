/* 통합 설정 창 렌더러. 모든 동적 값은 createElement/textContent로만 삽입하며 HTML 문자열 파싱 API는 사용하지 않습니다. */
(function(){
  'use strict';
  const M=window.ControlModel,monitor=window.monitor;
  const root=document.getElementById('app');
  const store=M.createStore(monitor);
  const S=store.state;
  const ui={menuOpen:false,custom:{},rawError:'',stale:false,lastNotice:null,announced:new Set()};

  /* ---------- DOM 헬퍼 ---------- */
  const SVGNS='http://www.w3.org/2000/svg';
  const PROPS=new Set(['disabled','checked','open','hidden']);
  function add(el,kids){
    for(const kid of kids){
      if(kid===null||kid===undefined||kid===false)continue;
      if(Array.isArray(kid))add(el,kid);else el.append(typeof kid==='object'?kid:String(kid));
    }
  }
  function h(tag,props,...kids){
    const el=document.createElement(tag);let value;
    for(const [name,v] of Object.entries(props||{})){
      if(v===undefined||v===null||v===false)continue;
      if(name==='class')el.className=v;
      else if(name==='text')el.textContent=v;
      else if(name==='value')value=v;
      else if(name.startsWith('on')&&typeof v==='function')el.addEventListener(name.slice(2),v);
      else if(PROPS.has(name))el[name]=!!v;
      else el.setAttribute(name,v===true?'':String(v));
    }
    add(el,kids);
    if(value!==undefined)el.value=value;
    return el;
  }
  const ICONS={
    brand:[['path','M3 13h4l3-8 4 14 3-8h4']],
    codex:[['rect',{x:3,y:4,width:18,height:16,rx:4}],['path','m7 9 3 3-3 3m6 0h4']],
    claude:[['path','M12 2v20M2 12h20M5 5l14 14M19 5 5 19M8.2 2.8l7.6 18.4M2.8 15.8l18.4-7.6M2.8 8.2l18.4 7.6M15.8 2.8 8.2 21.2']],
    grok:[['path','M18 7a8 8 0 0 0-12 11m13-9A8 8 0 0 1 8 20M3 21 20 4l-6 10']],
    gemini:[['path',{d:'M12 0C13.5 7.5 16.5 10.5 24 12C16.5 13.5 13.5 16.5 12 24C10.5 16.5 7.5 13.5 0 12C7.5 10.5 10.5 7.5 12 0Z',fill:'currentColor',stroke:'none'}]],
    agy:[['path','M2 18c5 0 6-13 10-13s5 13 10 13M8.5 15a5.8 5.8 0 0 0 7 0']],
    sync:[['path','M4 7h16m-5-5 5 5-5 5m5 5H4m5-5-5 5 5 5']],
    split:[['path','M3 7h13m-4-4 4 4-4 4m9 6H8m4-4-4 4 4 4']],
    edit:[['path','M4 16 16.5 3.5a2.8 2.8 0 0 1 4 4L8 20l-5 1zM14 6l4 4']],
    sun:[['circle',{cx:12,cy:12,r:4}],['path','M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5M17.5 17.5 19 19M5 19l1.5-1.5m11-11L19 5']],
    moon:[['path','M20.8 14.2A9.1 9.1 0 0 1 9.8 3.1 9 9 0 1 0 20.8 14.2Z']],
    system:[['rect',{x:3,y:4,width:18,height:13,rx:2}],['path','M8 21h8m-4-4v4']],
    monitor:[['rect',{x:3,y:4,width:18,height:13,rx:2}],['path','M8 21h8m-4-4v4']],
    route:[['circle',{cx:6,cy:6,r:2.5}],['circle',{cx:18,cy:6,r:2.5}],['circle',{cx:6,cy:18,r:2.5}],['path','M6 9v6m0-1h7a5 5 0 0 0 5-5']],
    update:[['path','M20 11a8 8 0 1 0-2 6M20 4v7h-7']],
    refresh:[['path','M20 11a8 8 0 1 0-2 6M20 4v7h-7']],
    down:[['path','m6 9 6 6 6-6']],right:[['path','m9 6 6 6-6 6']],
    check:[['path','m4 13 5 5L20 6']],back:[['path','M20 12H4m7-7-7 7 7 7']],
    file:[['path','M5 3h9l5 5v13H5zM14 3v6h5M9 13h6m-6 4h4']]
  };
  function icon(name,cls){
    const el=document.createElementNS(SVGNS,'svg');
    for(const [k,v] of Object.entries({viewBox:'0 0 24 24','aria-hidden':'true',fill:'none',stroke:'currentColor','stroke-width':'1.8','stroke-linejoin':'round','stroke-linecap':'round'}))el.setAttribute(k,v);
    if(cls)el.setAttribute('class',cls);
    for(const [tag,attrs] of ICONS[name]??[]){
      const node=document.createElementNS(SVGNS,tag);
      for(const [k,v] of Object.entries(typeof attrs==='string'?{d:attrs}:attrs))node.setAttribute(k,String(v));
      el.append(node);
    }
    return el;
  }
  const logo=(provider,large)=>h('span',{class:'icon '+provider+(large?' large':''),'aria-hidden':'true'},icon(provider));
  const dot=cls=>h('span',{class:'dot'+(cls?' '+cls:''),'aria-hidden':'true'});
  const btn=(label,onclick,props,...kids)=>h('button',{type:'button',onclick,...props},...(kids.length?kids:[label]));
  const field=(title,widget,small)=>h('div',{class:'field'},h('span',{class:'label'},title,small?h('small',null,small):null),widget);
  const plural=(n,text)=>n+'개 '+text;
  const fileName=path=>String(path||'').split(/[\\/]/).filter(Boolean).pop()||'설정 파일';

  /* ---------- 상태 헬퍼 ---------- */
  const P=()=>store.activeIds()[0];
  const record=id=>store.rec(id);
  const hostProvider=()=>store.groupInfo().provider;
  const hostLabel=()=>{
    const info=store.groupInfo();
    if(info.id!=='claude')return info.label;
    return S.scope==='both'?'Claude · 양쪽':S.scope==='cli'||!store.isWindows()?'Claude CLI':'Claude Desktop';
  };
  const timestamp=value=>typeof value==='number'?(value<1e11?value*1000:value):Date.parse(value);
  function formatTime(value){
    const time=timestamp(value);
    return Number.isFinite(time)?new Date(time).toLocaleString('ko-KR',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit'}):'확인 불가';
  }
  /** 실제 Windows 텔레메트리만 사용하며 WSL 대상에는 절대 적용하지 않습니다. */
  const providerInfo=id=>store.isWindows()?(S.snapshot?.providers?.find(p=>p.provider===id)??null):null;
  const snapshotStale=()=>!!S.stateError||!!(S.snapshot?.generatedAt&&Date.now()-Date.parse(S.snapshot.generatedAt)>150000);
  const validPercent=n=>typeof n==='number'&&Number.isFinite(n);
  function announce(text,assertive){
    const region=document.getElementById(assertive?'alert-region':'live-region');
    if(region)region.textContent=text;
  }
  function announceOnce(key,text){
    if(ui.announced.has(key))return;
    ui.announced.add(key);announce(text,true);
  }

  /* ---------- 재그리기와 포커스 보존 ---------- */
  const fid=(el)=>el?.getAttribute?.('data-f')??null;
  function captureFocus(){
    const el=document.activeElement;
    const f=fid(el);
    return f?{f,start:el.selectionStart,end:el.selectionEnd}:null;
  }
  function restoreFocus(saved){
    if(!saved)return;
    const el=[...root.querySelectorAll('[data-f]')].find(node=>fid(node)===saved.f);
    if(!el||el.disabled)return;
    el.focus({preventScroll:true});
    if(typeof saved.start==='number'&&typeof el.setSelectionRange==='function'&&el.tagName!=='SELECT'){try{el.setSelectionRange(saved.start,saved.end);}catch{}}
  }
  function render(){
    const focus=captureFocus();
    const theme=S.prefs.theme;
    if(theme==='system')document.documentElement.removeAttribute('data-theme');else document.documentElement.setAttribute('data-theme',theme);
    root.setAttribute('aria-busy',String(!S.ready||S.busy));
    root.replaceChildren(...build().filter(Boolean));
    if(S.busy)for(const el of root.querySelectorAll('button,select,input,textarea'))el.disabled=true;
    restoreFocus(focus);
    if(S.notice!==ui.lastNotice){
      ui.lastNotice=S.notice;
      if(S.notice)announce([S.notice.text,S.notice.hint].filter(Boolean).join(' '),S.notice.kind==='error');
      else{announce('');announce('',true);}
    }
    ui.stale=false;
  }
  let scheduled=false;
  store.subscribe(()=>{
    if(scheduled)return;
    scheduled=true;
    queueMicrotask(()=>{scheduled=false;render();});
  });

  /* ---------- 공통 컨트롤 ---------- */
  function selectBox(name,label,options,current,onchange,pre){
    const list=options.some(o=>o.value===current)?options:[...options,{value:current,label:M.valueLabel(name,current)+' (현재 값)'}];
    const select=h('select',{'data-f':'sel:'+name,'aria-label':label,onchange:event=>onchange(event.target.value)},
      list.map(o=>h('option',{value:o.value,selected:o.value===current},o.label)));
    select.value=current;
    return h('label',{class:'field-select'+(pre?' compact':'')},pre?icon(pre,'pre'):null,select,icon('down'));
  }
  const segmented=(name,label,options,current,onchange)=>h('div',{class:'seg',role:'group','aria-label':label},
    options.map(o=>h('button',{type:'button','data-f':'seg:'+name+':'+o.value,'aria-pressed':String(o.value===current),onclick:()=>onchange(o.value)},o.label)));
  function toggle(name,label,on,onchange,showText){
    return h('label',{class:'toggle'},showText?h('span',null,on?'사용 중':'꺼짐'):null,
      h('input',{type:'checkbox',role:'switch','data-f':'sw:'+name,'aria-label':label,checked:on,onchange:event=>onchange(event.target.checked)}));
  }
  const options=(name,values)=>values.map(v=>({value:v,label:M.valueLabel(name,v)}));
  const withCurrent=(name,values,current)=>values.includes(current)?options(name,values):[...options(name,values),{value:current,label:M.valueLabel(name,current)+' (현재 값)'}];
  function fieldNotice(name){
    const error=store.fieldError(name);
    if(error)announceOnce('field:'+name+':'+error.error,error.error);
    return error?h('p',{class:'field-error',id:'err-'+name},error.error):null;
  }
  const keyOf=(provider,suffix)=>M.key(provider,suffix);

  function knownModels(provider){
    const p=providerInfo(provider),set=new Set();
    const add=v=>{if(typeof v==='string'&&M.validate(keyOf(provider,'MODEL'),v)===null&&!['auto','default','unknown','unavailable'].includes(v))set.add(v);};
    add(p?.model);add(p?.lastRun?.observation?.model?.value);add(p?.lastRun?.selection?.model?.value);
    return [...set];
  }
  function modelControl(provider){
    const name=keyOf(provider,'MODEL'),id=P(),current=store.valueOf(id,name),err=store.fieldError(name);
    const known=knownModels(provider);
    const list=[{value:'auto',label:'자동 (호출하는 에이전트가 작업별로 선택)'},...(M.GOOGLE.includes(provider)||current==='default'?[{value:'default',label:'CLI 기본값'}]:[]),...known.filter(v=>v!==current).map(v=>({value:v,label:v+' · 최근 사용'}))];
    if(!['auto','default'].includes(current))list.push({value:current,label:current});
    list.push({value:'__custom__',label:'직접 입력…'});
    const custom=!!ui.custom[name]||!!err;
    const select=h('select',{'data-f':'sel:'+name,'aria-label':M.labelOf(name),onchange:event=>{
      const v=event.target.value;
      if(v==='__custom__'){ui.custom[name]=true;render();const input=root.querySelector('[data-f="txt:'+name+'"]');input?.focus?.();return;}
      delete ui.custom[name];store.setValue(name,v);
    }},list.map(o=>h('option',{value:o.value,selected:o.value===(custom?'__custom__':current)},o.label)));
    select.value=custom?'__custom__':current;
    const input=custom?h('input',{type:'text','data-f':'txt:'+name,'aria-label':M.labelOf(name)+' 직접 입력','aria-invalid':err?'true':null,'aria-describedby':err?'err-'+name:null,
      autocomplete:'off',spellcheck:'false',maxlength:'200',placeholder:'모델 ID',value:err?err.value:current,
      onchange:event=>{const result=store.setValue(name,event.target.value.trim());if(result.ok)delete ui.custom[name];},
      onkeydown:event=>{if(event.key==='Enter'){event.preventDefault();event.target.blur();}}}):null;
    return h('div',{class:'stack'},h('label',{class:'field-select'},select,icon('down')),input,fieldNotice(name));
  }
  function effortControl(provider){
    const name=keyOf(provider,'EFFORT'),current=store.valueOf(P(),name),values=M.EFFORTS[provider];
    const opts=withCurrent(name,values,current);
    return opts.length>5?selectBox(name,M.labelOf(name),opts,current,v=>store.setValue(name,v))
      :segmented(name,M.labelOf(name),opts,current,v=>store.setValue(name,v));
  }

  /* ---------- 상단·대상 ---------- */
  function topBar(){
    const targets=S.targets.length?S.targets:[{id:S.targetId,name:'Windows',running:true}];
    const select=h('select',{'data-f':'target','aria-label':'실행 환경',onchange:event=>{ui.menuOpen=false;store.selectTarget(event.target.value);}},
      targets.map(t=>h('option',{value:t.id,selected:t.id===S.targetId},(t.id==='windows'?'Windows':'WSL · '+t.name.replace(/^wsl\s*(?:·|:)\s*/i,''))+(t.running?'':' · 중지됨'))));
    select.value=S.targetId;
    const themes=[['system','시스템','system','시스템 설정 따르기'],['light','라이트','sun','라이트 모드'],['dark','다크','moon','다크 모드']];
    return h('header',{class:'top'},
      h('div',{class:'line brand'},h('span',{class:'mark','aria-hidden':'true'},icon('brand')),'Agent Monitor'),
      h('div',{class:'line context'},h('label',{class:'field-select compact'},icon('monitor','pre'),select,icon('down'))),
      h('div',{class:'theme',role:'group','aria-label':'화면 테마'},themes.map(([id,name,symbol,title])=>
        h('button',{type:'button','data-f':'theme:'+id,'aria-pressed':String(S.prefs.theme===id),'aria-label':title,title,onclick:()=>store.setPref({theme:id})},icon(symbol),h('span',null,name)))));
  }
  function groupBadge(group){
    const t=store.data(),ids=group.id==='claude'&&store.isWindows()?M.PAIR:(group.id==='claude'?['claude-cli']:group.records);
    if(ids.some(id=>t.records[id]?.error))return {text:'오류',cls:'bad'};
    if(ids.some(id=>store.hasChanges(id)))return {text:'변경됨',cls:'pending'};
    if(Object.keys(t.raw).some(k=>k.split('+').some(id=>ids.includes(id))))return {text:'편집 중',cls:'pending'};
    if(group.id==='claude'&&store.isWindows()&&store.pairReady()){const n=store.pairDiffs().length;if(n)return {text:'설정 '+n+'개 다름',cls:'pending'};}
    if(t.loaded&&ids.some(id=>t.records[id]&&!t.records[id].registered))return {text:'미등록',cls:''};
    return null;
  }
  function groupDetail(group){
    if(group.id==='claude')return store.isWindows()?'Desktop · CLI · 양쪽 동일하게 적용':'WSL · CLI';
    const first=record(group.records[0]);
    return first?.path||(first?.error?'설정 경로 확인 필요':'설정 파일 경로 확인 중');
  }
  function targetsBar(){
    const info=store.groupInfo(),t=store.data(),ids=store.activeIds();
    const menuId='app-menu';
    const details=h('details',{class:'picker',open:ui.menuOpen,ontoggle:event=>{ui.menuOpen=event.target.open;}},
      h('summary',{'data-f':'picker','aria-controls':menuId,'aria-label':'설정할 앱 선택 · '+info.label},logo(info.provider),h('span',{class:'grow'},info.label),icon('down','arrow')),
      h('div',{id:menuId,class:'menu',role:'group','aria-label':'설정할 앱'},
        h('div',{class:'menu-head'},h('strong',null,'설정할 앱'),h('span',null,M.GROUPS.length+'개 앱')),
        M.GROUPS.map(group=>{
          const badge=groupBadge(group),selected=group.id===info.id;
          return h('button',{type:'button',class:'choice','data-f':'grp:'+group.id,'aria-pressed':String(selected),'aria-label':group.label+(badge?' · '+badge.text:''),onclick:()=>{ui.menuOpen=false;store.selectGroup(group.id);}},
            logo(group.provider),h('span',{class:'grow'},h('b',null,group.label),h('small',null,groupDetail(group))),
            badge?h('span',{class:'badge '+badge.cls},badge.text):null,selected?icon('check'):null);
        })));
    details.addEventListener('keydown',event=>{
      if(event.key==='Escape'&&details.open){event.preventDefault();event.stopPropagation();details.open=false;ui.menuOpen=false;details.querySelector('summary').focus({preventScroll:true});return;}
      if(!['ArrowDown','ArrowUp','Home','End'].includes(event.key))return;
      event.preventDefault();event.stopPropagation();
      const items=[...details.querySelectorAll('.choice')],index=items.indexOf(event.target);
      details.open=true;ui.menuOpen=true;
      const next=event.key==='Home'?0:event.key==='End'?items.length-1:index<0?M.GROUPS.findIndex(g=>g.id===info.id):(index+(event.key==='ArrowUp'?-1:1)+items.length)%items.length;
      items[next]?.focus({preventScroll:true});
    });
    const rec0=record(ids[0]);
    let status;
    if(t.loading)status=h('span',{class:'unregistered'},dot('warn'),t.starting?'배포판을 시작하고 읽는 중…':'설정을 읽는 중…');
    else if(t.error||!rec0)status=h('span',{class:'unregistered'},dot('warn'),t.error?'설정을 읽지 못했습니다':'설정 정보 없음');
    else if(rec0.error)status=h('span',{class:'unregistered'},dot('warn'),'설정 파일 오류');
    else status=ids.every(id=>record(id)?.registered)?h('span',{class:'registered'},dot(),'MCP 등록됨'):h('span',{class:'unregistered'},dot('off'),'MCP 미등록');
    const location=h('div',{class:'location','aria-live':'off'},status,ids.map(id=>{
      const entry=record(id);
      const full=entry?.path||(entry?.error?'경로 확인 필요':'경로 확인 중');
      const pieces=full.split(/[\\/]/);
      const modern=id==='claude-desktop'&&pieces.at(-3)?.toLowerCase()==='claude-data';
      const short=modern?'Claude-Data / '+pieces.at(-2):pieces.length>3?'…/'+pieces.slice(-2).join('/'):full;
      return h('code',{title:full},(ids.length>1?M.RECORD_LABELS[id]+' · ':'')+short);
    }));
    const editable=['codex','claude','grok','gemini','agy','route'].includes(S.page)&&!S.compare;
    const actions=h('div',{class:'target-actions'},
      btn('',()=>store.loadTarget(S.targetId),{'data-f':'reload','aria-label':'설정 파일 다시 읽기',title:'설정 파일 다시 읽기',disabled:t.loading||S.busy},icon('refresh'),'다시 읽기'),
      ids.length===1&&rec0&&!rec0.registered&&!rec0.error?btn('',()=>store.openRegister(),{class:'register','data-f':'register','aria-label':M.RECORD_LABELS[ids[0]]+' 앱 등록 미리보기',disabled:S.busy},'＋ 앱 추가'):null,
      editable&&rec0&&!rec0.error?btn('',()=>S.view==='raw'?store.closeView():store.openRaw(),{'data-f':'raw','aria-pressed':String(S.view==='raw'),disabled:S.busy},icon(S.view==='raw'?'back':'edit'),S.view==='raw'?'간편 설정':store.hasRawDraft()?'편집 계속':'파일 편집'):null);
    return h('section',{class:'targets','aria-label':'설정 대상'},h('strong',null,'설정할 앱'),details,location,actions);
  }
  function scopeBar(){
    if(store.groupInfo().id!=='claude')return null;
    if(!store.isWindows()){
      return h('div',{class:'scope'},h('div',{class:'line'},h('strong',null,'적용 범위'),h('small',null,'WSL · Claude CLI')),
        h('span',{class:'wsl-only'},'Windows 설정과 별도로 관리됩니다.',btn('Windows 설정 보기',async()=>{await store.selectTarget('windows');store.setScope('desktop');},{'data-f':'to-windows'})));
    }
    const active=S.compare?.join||S.scope==='both'?'both':S.scope==='cli'?'cli':'desktop';
    const diffs=store.pairReady()?store.pairDiffs().length:0,draft=store.pairRawDraft();
    const attention=!store.pairReady()||draft||diffs>0;
    const label=!store.pairReady()?'Desktop과 CLI가 모두 등록되고 읽혀야 양쪽 적용이 가능합니다':draft?'파일 편집 중':diffs?'설정 '+diffs+'개 다름':'설정 일치';
    const items=[['desktop','Desktop','system'],['cli','CLI','codex'],['both','양쪽 동일하게 적용','sync']];
    return h('section',{class:'scope','aria-label':'Claude 설정 적용 범위'},
      h('div',{class:'scope-controls'},h('strong',null,'적용 범위'),
        h('div',{class:'seg',role:'group','aria-label':'적용 범위'},items.map(([id,text,symbol])=>h('button',{type:'button','data-f':'scope:'+id,'aria-pressed':String(active===id),onclick:()=>store.setScope(id)},icon(symbol),text)))),
      h('div',{class:'sync-signal'+(attention?' warn':''),'aria-live':'off'},h('span',{class:'line'},icon(attention?'split':'check'),label),
        S.compare?btn('비교 닫기',()=>store.cancelCompare(),{'data-f':'compare-close'}):(diffs&&!draft?btn('',()=>store.beginCompare(S.scope==='both'),{'data-f':'compare-open'},'비교·동기화',icon('right')):null)));
  }
  function noticeBar(){
    const n=S.notice;if(!n)return null;
    return h('div',{class:'notice '+n.kind},icon(n.kind==='error'?'split':n.kind==='ok'?'check':'file'),
      h('div',{class:'grow'},h('span',null,n.text),n.hint?h('small',null,n.hint):null),
      btn('닫기',()=>store.dismissNotice(),{'data-f':'notice-close','aria-label':'알림 닫기'}));
  }

  /* ---------- 사이드 ---------- */
  function side(){
    const ids=store.activeIds(),t=store.data(),loaded=t.loaded&&record(ids[0])&&!record(ids[0]).error;
    const enabled=p=>loaded?store.valueOf(ids[0],keyOf(p,'ENABLED'))==='true':false;
    const count=loaded?M.PROVIDERS.filter(enabled).length:0;
    const special=[['route','위임 규칙','route'],['monitor','모니터','monitor'],['update','업데이트','update']];
    const connected=S.snapshot&&!S.stateError;
    return h('nav',{class:'side','aria-label':'설정 카테고리'},
      h('small',null,'위임할 에이전트',h('span',null,loaded?count+' / '+M.PROVIDERS.length:'—')),
      M.PROVIDERS.map(p=>h('button',{type:'button','data-f':'nav:'+p,'aria-current':S.page===p?'page':null,onclick:()=>store.setPage(p)},logo(p),M.NAMES[p],loaded?dot(enabled(p)?'':'off'):null)),
      h('div',{class:'sidehr'}),
      special.map(([id,name,symbol])=>h('button',{type:'button','data-f':'nav:'+id,'aria-current':S.page===id?'page':null,onclick:()=>store.setPage(id)},h('span',{class:'icon','aria-hidden':'true'},icon(symbol)),name)),
      h('div',{class:'side-end'},
        h('div',{class:'line'+(connected?'':' off'),role:'status'},dot(connected?'':'warn'),connected?'Gateway 상태 수신 중':S.stateError?'상태 확인 실패':'상태 확인 중'),
        h('small',null,'MCP '+(S.gatewayVersion||'확인 불가')+' · 앱 '+(S.appVersion||'확인 불가'))));
  }

  /* ---------- 에이전트 페이지 ---------- */
  function meterNode(label,used,reset,stale){
    const n=Math.max(0,Math.min(100,used)),tone=n>=90?'hot':n>=70?'warn':'';
    const bar=h('span');bar.style.width=n+'%';
    return h('div',{class:'meter'},
      h('div',{class:'spread'},h('span',null,label+' 사용'),h('strong',{class:tone?'tone-'+tone:null},Number(used.toFixed(1))+'%')),
      h('div',{class:'track '+tone,role:'meter','aria-label':label+' 사용','aria-valuemin':'0','aria-valuemax':'100','aria-valuenow':String(Math.round(n))},bar),
      h('small',null,reset?formatTime(reset)+' 초기화'+(stale?' · 마지막 확인값':''):(stale?'마지막 확인값':'')));
  }
  function gauges(provider){
    if(!store.isWindows())return h('div',{class:'info'},'WSL 환경에서는 Windows 사용량 정보를 표시하지 않습니다. 아래 값은 이 WSL의 설정 파일 기준입니다.');
    const p=providerInfo(provider),q=p?.quota??{},stale=snapshotStale()||q.stale===true;
    const order={five_hour:0,seven_day:1,seven_day_fable:2};
    const windows=(q.windows??[]).filter(w=>validPercent(w.usedPercent)).sort((a,b)=>(order[a.id]??9)-(order[b.id]??9));
    const nodes=windows.map(w=>meterNode(w.label,w.usedPercent,w.resetsAt,stale));
    if(!nodes.length&&validPercent(q.usedPercent))nodes.push(meterNode('사용량',q.usedPercent,q.resetsAt,stale));
    const credit=provider==='codex'&&typeof window.codexCreditLabel==='function'&&p?h('div',{class:'meter'},h('div',{class:'spread'},h('span',null,'남은 크레딧'),h('strong',null,window.codexCreditLabel(q,p.authenticated,stale)))):null;
    return h('div',{class:'gauges'},nodes.length?nodes:h('div',{class:'line'},dot(p?'':'off'),p?'사용률 미제공 또는 확인 불가':'상태를 가져오는 중'),credit);
  }
  function agentSummary(provider){
    if(!store.isWindows())return 'WSL 설정 · Windows CLI 상태는 표시하지 않음';
    const p=providerInfo(provider);
    if(!p)return '상태를 가져오는 중';
    const auth=p.available===false?'CLI 연결 확인 필요':p.authenticated===true?'로그인됨':p.authenticated===false?'로그인 필요':'로그인 확인 불가';
    return auth+' · CLI '+(p.version||'확인 불가');
  }
  function guard(children){
    const t=store.data(),ids=store.activeIds();
    if(t.loading&&!t.loaded)return h('div',{class:'state-card',role:'status'},h('h3',null,'설정을 불러오는 중…'),h('p',null,t.starting?'WSL 배포판을 시작하고 있습니다.':'설정 파일 정보를 읽고 있습니다.'));
    if(t.error){
      const target=S.targets.find(x=>x.id===S.targetId);
      return h('div',{class:'state-card'},h('h3',null,'설정을 읽지 못했습니다'),h('p',null,t.error),
        h('div',{class:'line'},btn('다시 시도',()=>store.loadTarget(S.targetId),{class:'plain','data-f':'retry'}),
          target&&target.running===false?btn('배포판 시작하고 읽기',()=>store.loadTarget(S.targetId,{start:true}),{class:'plain','data-f':'start'}):null));
    }
    const missing=ids.find(id=>!record(id));
    if(missing)return h('div',{class:'state-card'},h('h3',null,M.RECORD_LABELS[missing]+' 설정 정보 없음'),h('p',null,'이 환경에서 해당 설정 파일 정보를 받지 못했습니다. 다시 읽거나 다른 앱을 선택하세요.'),btn('다시 읽기',()=>store.loadTarget(S.targetId),{class:'plain'}));
    const broken=ids.find(id=>record(id).error);
    if(broken)return h('div',{class:'state-card'},h('h3',null,M.RECORD_LABELS[broken]+' 설정 파일 오류'),h('p',null,record(broken).error),h('small',null,'설정을 다시 읽어 주세요. 오류가 있는 동안에는 저장하거나 동기화하지 않습니다.'),btn('다시 읽기',()=>store.loadTarget(S.targetId),{class:'plain'}));
    return children();
  }
  function agentPage(provider){
    return guard(()=>{
      const id=P(),enabledKey=keyOf(provider,'ENABLED'),enabled=store.valueOf(id,enabledKey)==='true';
      const parts=[h('div',{class:'intro'},logo(provider,true),h('div',{class:'grow'},h('h2',null,M.NAMES[provider]),h('div',{class:'summary'},(enabled?'사용 중':'사용 안 함')+' · '+agentSummary(provider))),
        toggle(enabledKey,M.NAMES[provider]+' 사용',enabled,v=>store.setValue(enabledKey,String(v)),true))];
      if(!enabled)return [...parts,h('div',{class:'info'},'이 에이전트를 켜면 모델과 실행 설정을 확인할 수 있습니다.')];
      const self=hostProvider()===provider&&store.valueOf(id,'ALLOW_SELF_PROVIDER')!=='true';
      const hint=!record(id).registered?'등록 전 설정 미리보기':self?'같은 에이전트로 위임이 꺼져 있습니다.':'실행 기본값';
      parts.push(gauges(provider));
      parts.push(h('div',{class:'data'},h('span',{class:'local'},h('strong',{class:'gateway'},hostLabel(),icon('right'),M.NAMES[provider]),hint,hostProvider()===provider?btn('위임 규칙',()=>store.setPage('route'),{'data-f':'to-route'}):null)));
      const rows=[field('모델',modelControl(provider),store.valueOf(id,keyOf(provider,'MODEL'))==='auto'?'호출하는 에이전트가 작업별로 선택':null)];
      if(M.EFFORTS[provider])rows.push(field('추론 강도',effortControl(provider)));
      if(M.SPEED_PROVIDERS.includes(provider)){
        const name=keyOf(provider,'SPEED'),current=store.valueOf(id,name);
        rows.push(field('실행 속도',segmented(name,'실행 속도',withCurrent(name,M.SPECS[name].values,current),current,v=>store.setValue(name,v)),current!=='standard'?'지원 모델에서만 사용할 수 있으며 사용량이 더 빨리 소진될 수 있습니다.':null));
      }
      parts.push(h('div',{class:'group'},rows));
      const extras=[];
      if(provider==='codex'){
        const current=store.valueOf(id,'CODEX_IMPLEMENT_SANDBOX');
        extras.push(field('구현 권한',selectBox('CODEX_IMPLEMENT_SANDBOX','구현 권한',options('CODEX_IMPLEMENT_SANDBOX',M.SANDBOXES),current,v=>store.setValue('CODEX_IMPLEMENT_SANDBOX',v)),current==='danger-full-access'?'작업 폴더 밖의 파일도 변경할 수 있습니다.':null));
      }
      extras.push(field('상단 바에 표시',toggle('visible:'+provider,M.NAMES[provider]+' 상단 바에 표시',S.prefs.visible.includes(provider),on=>store.toggleVisible(provider,on)),'모니터 환경 설정이며 바로 저장됩니다.'));
      extras.push(field('CLI 업데이트',btn('',()=>monitor.openCliUpdates?.(provider),{class:'link','data-f':'cli-update:'+provider},'업데이트 관리')));
      parts.push(h('details',{class:'extras',open:Boolean(ui.extras),ontoggle:e=>{if(e.target.isConnected)ui.extras=e.target.open;}},h('summary',null,icon('right'),'권한 및 표시 설정'),extras));
      return parts;
    });
  }
  function routePage(){
    return guard(()=>{
      const id=P(),selfName=M.NAMES[hostProvider()];
      const allow=store.valueOf(id,'ALLOW_SELF_PROVIDER')==='true',mode=store.valueOf(id,'AGENT_MCP_DEFAULT_WORKSPACE_MODE');
      const minutesKey='AGENT_MCP_DEFAULT_RUNTIME_MINUTES',minutes=store.valueOf(id,minutesKey),minutesError=store.fieldError(minutesKey);
      const input=h('input',{type:'text',class:'short',inputmode:'numeric','data-f':'txt:'+minutesKey,'aria-label':'작업 시간 제한(분)','aria-invalid':minutesError?'true':null,'aria-describedby':minutesError?'err-'+minutesKey:null,autocomplete:'off',maxlength:'3',value:minutesError?minutesError.value:minutes,
        onchange:event=>store.setValue(minutesKey,event.target.value.trim()),onkeydown:event=>{if(event.key==='Enter'){event.preventDefault();event.target.blur();}}});
      return [h('h2',null,'위임 규칙'),
        h('div',{class:'info'},'MCP에 작업을 요청하는 앱을 호스트라고 합니다. Gateway가 연결할 때 자동으로 확인합니다.'),
        field(hostLabel()+'에서 '+selfName+'에게도 위임',toggle('ALLOW_SELF_PROVIDER','같은 에이전트에 위임',allow,v=>store.setValue('ALLOW_SELF_PROVIDER',String(v)),true),allow?'자동 선택에도 포함됩니다.':'자동 선택과 직접 지정에서 모두 제외됩니다.'),
        field('구현 작업 공간',segmented('AGENT_MCP_DEFAULT_WORKSPACE_MODE','구현 작업 공간',withCurrent('AGENT_MCP_DEFAULT_WORKSPACE_MODE',M.WORKSPACE_MODES,mode),mode,v=>store.setValue('AGENT_MCP_DEFAULT_WORKSPACE_MODE',v)),'자동은 병렬 작업에 별도 폴더를 사용합니다.'),
        field('작업 시간 제한(분)',h('div',{class:'stack'},h('div',{class:'line'},input,segmented(minutesKey,'작업 시간 제한 빠른 선택',['30','60','120'].map(v=>({value:v,label:v+'분'})),minutes,v=>store.setValue(minutesKey,v))),fieldNotice(minutesKey)),'1부터 120분 · 기본 120분'),
        h('div',{class:'info'},'위에서 선택한 앱의 설정만 바뀝니다. 현재 연결은 유지됩니다.')];
    });
  }
  function monitorPage(){
    const p=S.prefs,set=patch=>store.setPref(patch);
    return [h('h2',null,'모니터'),
      h('div',{class:'group'},
        field('항상 위에 표시',toggle('pinned','항상 위에 표시',p.pinned,v=>set({pinned:v}))),
        field('로그인할 때 자동 실행',toggle('startup','로그인할 때 자동 실행',p.startup,v=>set({startup:v}))),
        field('이름 표시',toggle('showNames','이름 표시',p.showNames,v=>set({showNames:v}))),
        field('모든 사용 한도 표시',toggle('showWeekly','모든 사용 한도 표시',p.showWeekly,v=>set({showWeekly:v})),'끄면 첫 번째 한도만 표시')),
      h('div',{class:'sect'},'상단 바에 표시할 에이전트'),
      h('div',{class:'group'},M.PROVIDERS.map(id=>field(h('span',{class:'line'},logo(id),M.NAMES[id]),toggle('visible:'+id,M.NAMES[id]+' 상단 바에 표시',p.visible.includes(id),on=>store.toggleVisible(id,on))))),
      h('p',{class:'inline'},'이 페이지의 변경은 바로 저장됩니다. 화면 테마는 위쪽 선택기에서 바꿉니다.')];
  }
  function updatePage(){
    const list=M.PROVIDERS.map(p=>{
      const info=providerInfo(p);
      return field(h('span',{class:'line'},logo(p),M.NAMES[p]),h('span',{class:'line'},h('small',null,store.isWindows()?(info?.version?'CLI '+info.version:'CLI 버전 확인 불가'):'Windows 기준 정보 없음'),btn('',()=>monitor.openCliUpdates?.(p),{class:'link','data-f':'cli-update:'+p,'aria-label':M.NAMES[p]+' CLI 업데이트 관리'},'업데이트 관리')));
    });
    return [h('h2',null,'업데이트'),
      h('div',{class:'gauges'},h('div',{class:'vers'},h('span',null,'MCP Gateway'),h('b',null,S.gatewayVersion||'확인 불가'),h('span',null,'Agent Monitor 앱'),h('b',null,S.appVersion||'확인 불가'))),
      field('소프트웨어 업데이트',btn('',()=>monitor.openUpdates?.(),{class:'link','data-f':'open-updates'},'업데이트 창 열기'),'MCP와 앱의 새 버전을 확인하고 설치합니다.'),
      h('div',{class:'sect'},'에이전트 CLI'),h('div',{class:'group'},list),
      h('p',{class:'inline'},'CLI 버전은 Windows에서 확인한 값입니다. WSL 배포판의 CLI도 업데이트 창에서 관리합니다.')];
  }

  /* ---------- 원문·리뷰·등록 ---------- */
  function rawPage(){
    return guard(()=>{
      const ids=store.activeIds(),format=store.rawFormat(),text=store.rawValue();
      const area=h('textarea',{class:'raw','data-f':'raw-text','aria-label':ids.map(id=>fileName(record(id).path)).join(', ')+' 승인된 환경 변수 편집',autocomplete:'off',autocapitalize:'off',spellcheck:'false',rows:format==='toml'?10:14,maxlength:'8192','aria-invalid':ui.rawError?'true':null,'aria-describedby':ui.rawError?'raw-error':null,
        oninput:event=>{ui.rawError='';store.setRawDraft(event.target.value,{silent:true});},onchange:event=>store.setRawDraft(event.target.value)});
      area.value=text;
      if(ui.rawError)announceOnce('raw:'+ui.rawError,ui.rawError);
      return [h('div',{class:'spread'},h('h2',null,'파일 편집')),
        ids.map(id=>h('div',{class:'file-path'},(ids.length>1?M.RECORD_LABELS[id]+' · ':'')+record(id).path)),
        h('small',null,hostLabel()+'의 '+format.toUpperCase()+' 설정에서 Agent MCP 서버의 환경 변수 중 승인된 항목만 편집합니다. 줄을 지우면 해당 항목이 삭제되고 기본값이 사용됩니다.'+(ids.length>1?' 두 파일에 같은 내용이 적용됩니다.':'')),
        area,ui.rawError?h('div',{class:'editerror',id:'raw-error'},ui.rawError):null,
        h('small',null,'로그인 정보와 API 키는 입력하지 마세요. 승인되지 않은 항목이나 다른 서버 설정은 저장되지 않습니다.')];
    });
  }
  function changeList(id,changes){
    const rows=store.changeRows(id,changes);
    return rows.length?rows.map(r=>h('div',{class:'checkline'},h('code',null,r.key),h('span',null,r.label),h('del',null,r.before),icon('right'),h('b',null,r.after))):h('p',{class:'inline'},'변경할 환경 값이 없습니다.');
  }
  function envPreview(id){
    return h('details',{class:'extras'},h('summary',null,icon('right'),M.RECORD_LABELS[id]+' env 미리보기'),h('pre',{class:'code'},M.rawText(M.FORMATS[id],store.effectiveEnv(id))));
  }
  function reviewPage(){
    const ids=store.activeIds();
    return [h('div',{class:'spread'},h('h2',null,hostLabel()+' 설정 확인'),btn('돌아가기',()=>store.closeView(),{'data-f':'back'}, icon('back'),'돌아가기')),
      ids.map(id=>h('section',null,h('div',{class:'filehead'},M.RECORD_LABELS[id],h('small',null,record(id).path)),changeList(id),envPreview(id))),
      h('div',{class:'info'},(ids.length>1?'Claude Desktop과 CLI 두 파일에 같은 설정이 저장됩니다. ':'')+'선택한 파일에서 승인된 환경 변수 항목만 바뀌며 로그인 정보와 다른 서버 설정은 그대로 유지됩니다.')];
  }
  function registerPage(){
    const id=P();
    return [h('div',{class:'spread'},h('h2',null,M.RECORD_LABELS[id]+' 등록 미리보기'),btn('',()=>store.closeView(),{'data-f':'back'},icon('back'),'돌아가기')),
      h('div',{class:'file-path'},record(id).path),
      h('div',{class:'info'},'이 파일에 Agent MCP 서버 항목을 추가합니다. 같은 파일의 다른 서버와 로그인 정보는 변경하지 않습니다. 확인하기 전에는 파일을 쓰지 않습니다.'),
      h('div',{class:'sect'},'함께 저장할 환경 값'),changeList(id),envPreview(id)];
  }

  /* ---------- Claude 비교 ---------- */
  function comparePage(){
    const plan=store.comparePlan(),review=S.compare.review,[a,b]=M.PAIR;
    const label=(k,side)=>M.valueLabel(k,store.valueOf(side,k));
    const header=h('div',{class:'intro'},logo('claude',true),h('div',{class:'grow'},h('h2',null,review?'동기화 전 확인':'Claude 설정 비교'),
      h('small',null,plan.pending?'저장하지 않은 파일 편집 내용이 있습니다.':review?'파일별로 바뀌는 값과 유지되는 값을 확인하세요.':plan.keys.length?'두 곳에서 사용할 값을 항목별로 선택하세요.':'두 곳의 설정이 같습니다.')));
    if(plan.pending)return h('div',{class:'compare'},header,h('div',{class:'info'},'파일 편집을 완료하거나 취소한 뒤 동기화하세요. 초안은 그대로 보관됩니다.'),btn('',()=>store.openDraft(),{'data-f':'open-draft'},'파일 편집 계속하기',icon('right')));
    const head=[h('span',{class:'col-label'},h('small',null,review?'변경할 항목':'다른 설정')),h('div',{class:'col'},icon('system'),'Desktop'),h('div',{class:'col'},icon('codex'),'CLI')];
    const all=side=>plan.keys.length>0&&plan.keys.every(k=>S.compare.picks[k]===side);
    const bulk=!review&&plan.keys.length?[h('span',{class:'col-label'},h('small',null,'일괄 선택')),
      btn('Desktop 값 사용',()=>store.pickAll('desktop'),{class:'all','data-f':'all:desktop','aria-pressed':String(all('desktop'))}),
      btn('CLI 값 사용',()=>store.pickAll('cli'),{class:'all','data-f':'all:cli','aria-pressed':String(all('cli'))})]:[];
    const rows=(review?plan.affected:plan.keys).map(k=>{
      const name=h('div',{class:'fieldname'},M.labelOf(k),h('small',null,k));
      const cells=[['desktop',a],['cli',b]].map(([side,id])=>{
        if(review){
          const change=plan.changes[id],base=store.baseEnv(id)[k];
          if(!Object.hasOwn(change,k))return h('div',{class:'change'},h('small',null,M.describe(k,base)+' 유지'));
          return h('div',{class:'change'},h('del',null,M.describe(k,base)),icon('right'),h('strong',null,change[k]===null?'삭제 · 기본값':M.describe(k,change[k])));
        }
        const on=S.compare.picks[k]===side,text=label(k,id);
        return h('button',{type:'button','data-f':'pick:'+k+':'+side,'aria-pressed':String(on),'aria-label':M.labelOf(k)+' · '+(side==='cli'?'CLI':'Desktop')+' 값 '+text,onclick:()=>store.pick(k,side)},on?icon('check'):null,text);
      });
      return [h('div',{class:'divider'}),name,cells];
    });
    const files=h('div',{class:'sync-files'},M.PAIR.map((id,i)=>h('div',{class:'line'},h('b',null,i?'CLI':'Desktop'),h('code',null,record(id).path),review?h('small',null,Object.keys(plan.changes[id]).length?Object.keys(plan.changes[id]).length+'개 변경':'유지'):null)));
    const note=review?(S.compare.join?'동기화 후에는 두 파일에 같은 변경을 적용합니다.':'동기화 후에도 각 파일을 따로 편집할 수 있습니다.'):'아직 저장하지 않은 변경도 함께 비교합니다.';
    return h('div',{class:'compare'},header,rows.length?h('div',{class:'syncgrid'},head,bulk,rows):null,files,
      h('div',{class:'info'},note+' Gateway의 MCP 환경 변수만 비교하며 로그인 정보와 다른 서버 설정은 유지합니다.'));
  }
  function compareFooter(){
    const plan=store.comparePlan(),review=S.compare.review,n=plan.unresolved.length;
    const label=plan.pending?'편집 완료 필요':review?'설정 '+plan.affected.length+'개 변경':n?n+'개 항목 선택 필요':'선택 완료';
    const second=review?btn('다시 선택',()=>store.backCompare(),{class:'plain','data-f':'compare-back'}):btn('취소',()=>store.cancelCompare(),{class:'plain','data-f':'compare-cancel'});
    const primary=plan.pending?null:review?btn(S.busy?'저장 중…':'동기화하고 저장',()=>store.confirmSync(),{class:'save','data-f':'confirm-sync',disabled:S.busy}):btn('변경 내용 확인',()=>store.reviewCompare(),{class:'save','data-f':'review-sync',disabled:n>0});
    return h('div',{class:'footer'},h('span',{class:'note','aria-live':'off'},label),h('div',{class:'sync-actions'},second,primary));
  }

  /* ---------- 푸터와 조립 ---------- */
  function footer(){
    if(S.compare)return compareFooter();
    const ids=store.activeIds();
    if(S.view==='raw')return h('div',{class:'footer'},h('span',{class:'note'},icon('file'),ids.map(id=>fileName(record(id)?.path)).join(' + ')),
      h('span',{class:'line'},btn('편집 취소',()=>{ui.rawError='';store.cancelRaw();},{class:'plain','data-f':'raw-cancel'}),
        btn('변경 사항 확인',()=>{const result=store.applyRaw();if(!result.ok){ui.rawError=result.error;render();root.querySelector('[data-f="raw-text"]')?.focus?.({preventScroll:true});}else ui.rawError='';},{class:'save','data-f':'raw-apply'})));
    if(S.view==='review')return h('div',{class:'footer'},h('span',{class:'note changed'},store.unionPending()?plural(store.unionPending(),'변경 저장 대기'):'변경 없음'),
      h('span',{class:'line'},btn('돌아가기',()=>store.closeView(),{class:'plain','data-f':'back2'}),btn(S.busy?'저장 중…':'저장',()=>store.save(),{class:'save','data-f':'save',disabled:S.busy||!store.unionPending()})));
    if(S.view==='register')return h('div',{class:'footer'},h('span',{class:'note'},'확인 후에만 설정 파일에 등록합니다.'),
      h('span',{class:'line'},btn('취소',()=>store.closeView(),{class:'plain','data-f':'back2'}),btn(S.busy?'등록 중…':'등록하고 저장',()=>store.confirmRegister(),{class:'save','data-f':'confirm-register',disabled:S.busy})));
    if(['monitor','update'].includes(S.page))return null;
    const n=store.changeCount(),first=record(ids[0]),unregistered=!!first&&!first.registered&&!first.error;
    const file=ids.length>1?'Claude 설정 파일 2개':fileName(first?.path);
    return h('div',{class:'footer'},h('span',{class:'note'+(n?' changed':'')},icon('file'),file+(n?' · '+n+'개 변경':' · 변경 없음')),
      h('span',{class:'line'},n&&!S.busy?btn('되돌리기',()=>store.discard(),{class:'plain','data-f':'discard'}):null,
        btn(unregistered?'등록 미리보기':'변경 사항 확인',()=>store.openReview(),{class:'save','data-f':'review',disabled:S.busy||!first||!!first.error||(!n&&!unregistered)})));
  }
  function pageBody(){
    if(S.compare)return comparePage();
    if(S.view==='raw')return rawPage();
    if(S.view==='review')return guard(reviewPage);
    if(S.view==='register')return guard(registerPage);
    if(S.page==='route')return routePage();
    if(S.page==='monitor')return monitorPage();
    if(S.page==='update')return updatePage();
    return agentPage(S.page);
  }
  function build(){
    if(S.fatal)return [h('div',{class:'state-card',role:'alert'},h('h3',null,'설정을 사용할 수 없습니다'),h('p',null,S.fatal))];
    if(!S.ready)return [h('p',{class:'boot',role:'status'},'설정을 불러오는 중…')];
    return [topBar(),targetsBar(),scopeBar(),noticeBar(),
      h('div',{class:'layout'},side(),h('main',{class:'content'},h('div',{class:'page'},pageBody()),footer()))];
  }

  /* ---------- 이벤트 연결 ---------- */
  for(const [id,live] of [['live-region','polite'],['alert-region','assertive']]){
    const region=h('div',{id,class:'sr-only','aria-live':live,'aria-atomic':'true',role:live==='assertive'?'alert':'status'});
    document.body.append(region);
  }
  document.addEventListener('pointerdown',event=>{
    if(!ui.menuOpen)return;
    const picker=root.querySelector('.picker');
    if(picker&&!picker.contains(event.target)){picker.open=false;ui.menuOpen=false;}
  });
  document.addEventListener('focusout',()=>{if(ui.stale)queueMicrotask(()=>{const tag=document.activeElement?.tagName;if(!['SELECT','INPUT','TEXTAREA'].includes(tag)){ui.stale=false;render();}});});
  const signature=()=>JSON.stringify([S.prefs,S.appVersion,S.gatewayVersion,S.stateError,S.snapshot?.generatedAt,S.snapshot?.providers?.map(p=>[p.provider,p.enabled,p.available,p.authenticated,p.version,p.model,p.quota?.usedPercent,p.quota?.stale,p.quota?.credits,p.quota?.windows])]);
  if(typeof monitor?.onState==='function')monitor.onState(value=>{
    const before=signature();
    store.applyAppState(value,{silent:true});
    if(signature()===before)return;
    const tag=document.activeElement?.tagName;
    if(['SELECT','INPUT','TEXTAREA'].includes(tag))ui.stale=true;else render();
  });
  if(typeof monitor?.onSettingsFocus==='function')monitor.onSettingsFocus(provider=>store.focusProvider(provider));
  render();
  store.init().then(()=>render());
})();
