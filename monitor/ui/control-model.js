/* 통합 설정 창의 순수 로직: 허용 키 명세, 편집 오버레이, 원문(TOML/JSON) 편집, Claude 비교·동기화, 저장 흐름.
 * DOM에 접근하지 않으며 window.monitor 대신 주입된 api 객체만 사용합니다. */
(function(root){
  'use strict';
  const PROVIDERS=['codex','claude','grok','gemini','agy'];
  const GOOGLE=['gemini','agy'];
  const NAMES={codex:'Codex',claude:'Claude',grok:'Grok',gemini:'Gemini CLI',agy:'Antigravity'};
  const GROUPS=[
    {id:'codex',label:'Codex',provider:'codex',records:['codex']},
    {id:'claude',label:'Claude',provider:'claude',records:['claude-desktop','claude-cli']},
    {id:'grok',label:'Grok Build',provider:'grok',records:['grok']},
    {id:'gemini',label:'Gemini CLI',provider:'gemini',records:['gemini']},
    {id:'agy',label:'Antigravity CLI',provider:'agy',records:['agy']}
  ];
  const RECORD_LABELS={codex:'Codex','claude-desktop':'Claude Desktop','claude-cli':'Claude CLI',grok:'Grok Build',gemini:'Gemini CLI',agy:'Antigravity CLI'};
  const PAIR=['claude-desktop','claude-cli'];
  const FORMATS={codex:'toml',grok:'toml','claude-desktop':'json','claude-cli':'json',gemini:'json',agy:'json'};
  const EFFORTS={codex:['auto','low','medium','high','xhigh'],claude:['auto','low','medium','high','xhigh','max'],grok:['auto','low','medium','high','xhigh'],agy:['default','auto','none','low','medium','high','xhigh','max']};
  const SPEED_PROVIDERS=['codex','claude','grok'];
  const SANDBOXES=['read-only','workspace-write','danger-full-access'];
  const WORKSPACE_MODES=['auto','current','isolated'];
  const FIELD_NAMES={enabled:'사용 여부',model:'모델',effort:'추론 강도',speed:'실행 속도'};
  const MODEL_PATTERN=/^(?!sk-|gh[pousr]_|github_pat_|AIza|xai-|ya29\.|eyJ|(?:[A-Za-z\d_-]{45,})$)[A-Za-z0-9][A-Za-z0-9._:/@\[\]-]{0,199}$/i;
  const SPECS=Object.create(null);
  const ALL_KEYS=[];
  function def(key,spec){SPECS[key]=Object.freeze(spec);ALL_KEYS.push(key);}
  for(const provider of PROVIDERS){
    const P=provider.toUpperCase(),google=GOOGLE.includes(provider);
    def(P+'_ENABLED',{kind:'bool',def:google?'false':'true',provider,field:'enabled'});
    def(P+'_MODEL',{kind:'model',def:google?'default':'auto',provider,field:'model'});
    if(EFFORTS[provider])def(P+'_EFFORT',{kind:'enum',values:EFFORTS[provider],def:provider==='agy'?'default':'auto',provider,field:'effort'});
    if(SPEED_PROVIDERS.includes(provider))def(P+'_SPEED',{kind:'enum',values:provider==='codex'?['standard','fast','ultrafast']:provider==='grok'?['standard']:['standard','fast'],def:'standard',provider,field:'speed'});
  }
  def('CODEX_IMPLEMENT_SANDBOX',{kind:'enum',values:SANDBOXES,def:'workspace-write',provider:'codex',field:'sandbox'});
  def('ALLOW_SELF_PROVIDER',{kind:'bool',def:'false',field:'allowSelf'});
  def('AGENT_MCP_DEFAULT_WORKSPACE_MODE',{kind:'enum',values:WORKSPACE_MODES,def:'auto',field:'workspaceMode'});
  def('AGENT_MCP_DEFAULT_RUNTIME_MINUTES',{kind:'minutes',def:'120',field:'minutes'});
  const key=(provider,suffix)=>provider.toUpperCase()+'_'+suffix;
  const isKey=name=>typeof name==='string'&&Object.hasOwn(SPECS,name);

  const VALUE_LABELS={true:'켜짐',false:'꺼짐',auto:'자동',default:'CLI 기본값',standard:'Standard',fast:'Fast',ultrafast:'Ultrafast',none:'None',low:'Low',medium:'Medium',high:'High',xhigh:'xHigh',max:'Max','read-only':'읽기 전용','workspace-write':'작업 폴더 쓰기','danger-full-access':'전체 접근',current:'현재 폴더',isolated:'별도 worktree'};
  function labelOf(name){
    const spec=SPECS[name];
    if(!spec)return String(name);
    if(spec.provider&&FIELD_NAMES[spec.field])return NAMES[spec.provider]+' '+FIELD_NAMES[spec.field];
    if(spec.field==='sandbox')return 'Codex 구현 권한';
    if(spec.field==='allowSelf')return '자기 위임 허용';
    if(spec.field==='workspaceMode')return '구현 작업 공간';
    return '작업 시간 제한';
  }
  function valueLabel(name,value){
    const spec=SPECS[name];
    if(value===undefined||value===null)return '미설정';
    if(spec?.kind==='minutes')return value+'분';
    return Object.hasOwn(VALUE_LABELS,value)?VALUE_LABELS[value]:String(value);
  }
  /** 값이 없을 때는 게이트웨이 기본값을 함께 보여 줍니다. */
  function describe(name,raw){
    if(raw===undefined||raw===null)return '미설정 · 기본값 '+valueLabel(name,SPECS[name]?.def);
    return valueLabel(name,raw);
  }
  function validate(name,value){
    const spec=SPECS[name];
    if(!spec)return '허용되지 않는 항목입니다: '+name;
    if(typeof value!=='string')return labelOf(name)+' 값이 올바르지 않습니다.';
    if(spec.kind==='bool')return value==='true'||value==='false'?null:labelOf(name)+': true 또는 false만 입력할 수 있습니다.';
    if(spec.kind==='enum')return spec.values.includes(value)?null:labelOf(name)+': '+spec.values.join(', ')+' 중 하나를 입력하세요.';
    if(spec.kind==='minutes'){
      const n=/^[0-9]{1,3}$/.test(value)?Number(value):NaN;
      return Number.isInteger(n)&&n>=1&&n<=120&&String(n)===value?null:labelOf(name)+': 1부터 120 사이의 정수(분)를 입력하세요.';
    }
    return MODEL_PATTERN.test(value)?null:labelOf(name)+': 모델 ID를 확인하세요. 영문자, 숫자와 . _ : / @ [ ] - 만 허용하며 200자 이하여야 합니다.';
  }
  function safeEnv(env){
    const out={};
    if(env&&typeof env==='object')for(const name of ALL_KEYS)if(Object.hasOwn(env,name)&&typeof env[name]==='string')out[name]=env[name];
    return out;
  }
  /** 변경 후보를 원본과 비교해 실제로 필요한 변경만 남깁니다. 반환: string(설정) | null(삭제) | undefined(변경 없음) */
  function settle(base,name,value){
    const before=base[name];
    if(value===null||value===undefined)return before===undefined?undefined:null;
    if(value===before)return undefined;
    if(before===undefined&&value===SPECS[name].def)return undefined;
    return value;
  }

  /* 원문 편집: 승인된 env 키만 표현하며 파일의 다른 내용은 절대 다루지 않습니다. */
  const TOML_HEADER='[mcp_servers.agent.env]';
  function rawText(format,env){
    const names=ALL_KEYS.filter(name=>Object.hasOwn(env,name));
    if(format==='toml')return [TOML_HEADER,...names.map(name=>name+' = '+JSON.stringify(env[name]))].join('\n');
    const body={};for(const name of names)body[name]=env[name];
    return JSON.stringify({mcpServers:{agent:{env:body}}},null,2);
  }
  function parseRaw(format,text){
    const fail=error=>({ok:false,error});
    const env=Object.create(null);
    if(typeof text!=='string')return fail('입력 내용이 올바르지 않습니다.');
    if(text.length>8192)return fail('내용이 너무 깁니다. 승인된 항목만 남겨 주세요.');
    const add=(name,value,where)=>{
      if(!isKey(name))return '허용되지 않는 항목입니다: '+name+where;
      if(Object.hasOwn(env,name))return '같은 항목이 중복되었습니다: '+name+where;
      if(typeof value!=='string')return name+' 값은 문자열이어야 합니다.'+where;
      env[name]=value;return null;
    };
    if(format==='toml'){
      const lines=text.split(/\r?\n/);let header=false,number=0;
      for(const original of lines){
        number++;const line=original.trim();
        if(!line||line.startsWith('#'))continue;
        const where=' ('+number+'번째 줄)';
        if(!header){
          if(line!==TOML_HEADER)return fail('첫 줄은 '+TOML_HEADER+' 이어야 합니다.');
          header=true;continue;
        }
        const match=line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*("(?:[^"\\]|\\.)*")\s*(?:#.*)?$/);
        if(!match)return fail('KEY = "값" 형식으로 한 줄에 하나씩 입력하세요.'+where);
        let value;try{value=JSON.parse(match[2]);}catch{return fail('따옴표 안의 값을 확인하세요.'+where);}
        const error=add(match[1],value,where);if(error)return fail(error);
      }
      if(!header)return fail('첫 줄은 '+TOML_HEADER+' 이어야 합니다.');
      return {ok:true,env};
    }
    let parsed;
    try{parsed=JSON.parse(text);}catch{return fail('JSON의 따옴표, 쉼표와 괄호를 확인하세요.');}
    // Only three nested objects and string values are permitted here.
    // Detect duplicate JSON keys before JSON.parse collapses them.
    const names=new Set();
    for(const token of text.matchAll(/("(?:[^"\\]|\\.)*")\s*:/g)){
      const name=JSON.parse(token[1]);
      if(names.has(name))return fail('같은 항목이 중복되었습니다.');
      names.add(name);
    }
    let node=parsed;
    for(const part of ['mcpServers','agent','env']){
      if(!node||typeof node!=='object'||Array.isArray(node)||Object.keys(node).length!==1||!Object.hasOwn(node,part))return fail('mcpServers.agent.env 구조만 편집할 수 있습니다.');
      node=node[part];
    }
    if(!node||typeof node!=='object'||Array.isArray(node))return fail('env는 JSON 객체여야 합니다.');
    for(const name of Object.keys(node)){const error=add(name,node[name],'');if(error)return fail(error);}
    return {ok:true,env};
  }
  /** 원문으로 파싱한 env를 기준 파일 대비 변경 목록으로 바꿉니다. 원본과 같은 값은 검증하지 않고 그대로 둡니다. */
  function changesFromEnv(base,parsed){
    const changes={};
    for(const name of ALL_KEYS){
      if(Object.hasOwn(parsed,name)){
        if(parsed[name]!==base[name]){
          const error=validate(name,parsed[name]);
          if(error)return {ok:false,error};
        }
        const change=settle(base,name,parsed[name]);
        if(change!==undefined)changes[name]=change;
      }else if(base[name]!==undefined)changes[name]=null;
    }
    return {ok:true,changes};
  }

  const recordLabel=id=>RECORD_LABELS[id]??String(id);
  function errorText(error){
    let text=error&&typeof error==='object'&&'message' in error?String(error.message):String(error??'알 수 없는 오류');
    text=text.replace(/^Error invoking remote method '[^']+':\s*(?:\w*Error:\s*)?/,'').replace(/\s+/g,' ').trim();
    return (text||'알 수 없는 오류').slice(0,400);
  }
  const STALE=/stale|revision|conflict|changed|modified|outdated|mismatch|변경되|충돌|다른 곳|최신/i;
  const RECONNECT='저장한 설정은 새로 시작하는 MCP 연결부터 적용됩니다. 이미 실행 중인 앱은 MCP를 다시 연결하거나 앱을 다시 시작하세요.';
  function normalizePrefs(value){
    const input=value&&typeof value==='object'?value:{};
    return {
      theme:['system','light','dark'].includes(input.theme)?input.theme:'system',
      pinned:input.pinned!==false,startup:input.startup===true,showNames:input.showNames!==false,showWeekly:input.showWeekly!==false,
      visible:Array.isArray(input.visible)?PROVIDERS.filter(id=>input.visible.includes(id)):[...PROVIDERS]
    };
  }
  const blankTarget=()=>({records:{},loaded:false,loading:false,starting:false,error:null,edits:{},raw:{},fieldErrors:{}});

  function createStore(api){
    const listeners=new Set();
    const state={
      ready:false,fatal:null,targets:[],targetId:'windows',group:'codex',scope:'desktop',page:'codex',view:'form',compare:null,
      notice:null,busy:false,prefs:normalizePrefs(null),prefsBusy:false,snapshot:null,appVersion:'',gatewayVersion:'',stateError:null,data:{}
    };
    let prefQueue=Promise.resolve();
    const emit=()=>{for(const fn of [...listeners])fn(state);};
    const subscribe=fn=>{listeners.add(fn);return ()=>listeners.delete(fn);};
    const T=()=>state.data[state.targetId]??(state.data[state.targetId]=blankTarget());
    const isWindows=()=>state.targetId==='windows';
    const notice=(kind,text,hint)=>{state.notice=text?{kind,text,hint:hint??null}:null;};
    const groupInfo=()=>GROUPS.find(g=>g.id===state.group)??GROUPS[0];
    const rec=id=>T().records[id]??null;
    const baseEnv=id=>safeEnv(rec(id)?.env);

    function activeIds(){
      const info=groupInfo();
      if(info.id!=='claude')return [...info.records];
      if(!isWindows())return ['claude-cli'];
      if(state.scope==='both')return [...PAIR];
      return [state.scope==='cli'?'claude-cli':'claude-desktop'];
    }
    const rawOf=(id,name)=>{const edits=T().edits[id];return edits&&Object.hasOwn(edits,name)?(edits[name]??undefined):baseEnv(id)[name];};
    const valueOf=(id,name)=>{
      const v=rawOf(id,name)??SPECS[name].def;
      if(SPECS[name].kind==='bool')return /^(?:true|1|yes|on|enabled)$/i.test(v)?'true':'false';
      return v;
    };
    const effectiveEnv=id=>{const out={};for(const name of ALL_KEYS){const v=rawOf(id,name);if(v!==undefined)out[name]=v;}return out;};
    const hasChanges=id=>Object.keys(T().edits[id]??{}).length>0;
    const pendingIds=()=>Object.keys(T().edits).filter(hasChanges);
    const rawKey=()=>activeIds().join('+');
    const hasRawDraft=ids=>Object.keys(T().raw).some(k=>k.split('+').some(id=>ids.includes(id)));
    const changeCount=()=>activeIds().reduce((n,id)=>n+Object.keys(T().edits[id]??{}).length,0);
    const unionPending=()=>{const names=new Set();for(const id of activeIds())for(const k of Object.keys(T().edits[id]??{}))names.add(k);return names.size;};

    function changeRows(id,changes=T().edits[id]??{}){
      const base=baseEnv(id);
      return Object.keys(changes).filter(isKey).map(name=>({key:name,label:labelOf(name),before:describe(name,base[name]),after:changes[name]===null?'삭제 · 기본값 '+valueLabel(name,SPECS[name].def):describe(name,changes[name]),removed:changes[name]===null}));
    }
    function setChange(id,name,value){
      const t=T();const change=settle(baseEnv(id),name,value);
      const edits=t.edits[id]??(t.edits[id]={});
      if(change===undefined)delete edits[name];else edits[name]=change;
      if(!Object.keys(edits).length)delete t.edits[id];
    }
    /** 폼 컨트롤에서 값 하나를 바꿉니다. 두 파일 동시 적용 중에는 두 파일 모두에 반영합니다. */
    function setValue(name,value){
      const t=T();
      if(!isKey(name))return {ok:false,error:'허용되지 않는 항목입니다.'};
      const error=value===null?null:validate(name,value);
      if(error){t.fieldErrors[name]={value,error};notice(null);emit();return {ok:false,error};}
      delete t.fieldErrors[name];
      for(const id of activeIds())if(rec(id)&&!rec(id).error)setChange(id,name,value);
      notice(null);emit();return {ok:true};
    }
    function discard(){
      const t=T();
      for(const id of activeIds())delete t.edits[id];
      for(const k of Object.keys(t.raw))if(k.split('+').some(id=>activeIds().includes(id)))delete t.raw[k];
      t.fieldErrors={};
      state.view='form';notice('info','변경 내용을 되돌렸습니다.');emit();
    }
    function renormalize(t){
      for(const id of Object.keys(t.edits)){
        const base=safeEnv(t.records[id]?.env),next={};
        for(const [name,value] of Object.entries(t.edits[id])){const change=settle(base,name,value);if(change!==undefined)next[name]=change;}
        if(Object.keys(next).length)t.edits[id]=next;else delete t.edits[id];
      }
    }
    function indexRecords(list){
      const out={};
      if(!Array.isArray(list))return out;
      for(const item of list){
        if(!item||typeof item!=='object'||!Object.hasOwn(RECORD_LABELS,item.id))continue;
        out[item.id]={id:item.id,path:typeof item.path==='string'?item.path:'',revision:typeof item.revision==='string'?item.revision:'',registered:item.registered===true,env:safeEnv(item.env),error:typeof item.error==='string'&&item.error?item.error.slice(0,400):undefined};
      }
      return out;
    }
    function fixSelection(){
      const t=T();
      if(groupInfo().id==='claude'){
        if(!isWindows())state.scope='cli';
        else if(state.scope==='both'&&(!pairReady()||pairDiffs().length))state.scope='desktop';
        else if(state.scope==='desktop'&&!t.records['claude-desktop']&&t.records['claude-cli'])state.scope='cli';
      }
    }
    async function loadTarget(id=state.targetId,{start=false,keep=true}={}){
      const t=state.data[id]??(state.data[id]=blankTarget());
      if(t.loading||state.busy)return false;
      if(id===state.targetId){
        if(state.compare){state.compare.review=false;state.compare.picks={};}
        if(state.view==='review'||state.view==='register')state.view='form';
      }
      if(typeof api.settingsRead!=='function'){t.error='설정 읽기 API를 사용할 수 없습니다.';emit();return false;}
      t.loading=true;t.starting=start;emit();
      try{
        const list=await api.settingsRead(id,start===true);
        if(!Array.isArray(list))throw new Error('설정 정보를 올바르게 받지 못했습니다.');
        t.records=indexRecords(list);t.loaded=true;t.error=null;
        if(keep)renormalize(t);else{t.edits={};t.raw={};t.fieldErrors={};}
        return true;
      }catch(error){t.error=errorText(error);t.loaded=false;return false;}
      finally{t.loading=false;t.starting=false;fixSelection();emit();}
    }
    function applyAppState(value){
      if(!value||typeof value!=='object')return;
      if(value.snapshot&&typeof value.snapshot==='object')state.snapshot=value.snapshot;
      if(value.preferences)state.prefs=normalizePrefs(value.preferences);
      if(typeof value.appVersion==='string')state.appVersion=value.appVersion;
      if(typeof value.gatewayVersion==='string')state.gatewayVersion=value.gatewayVersion;
      state.stateError=typeof value.error==='string'?value.error:null;
      if(typeof value.focusProvider==='string')focusProvider(value.focusProvider,false);
    }
    function focusProvider(provider,notify=true){
      if(!PROVIDERS.includes(provider))return;
      state.page=provider;if(state.view!=='form'&&!state.compare)state.view='form';
      if(notify)emit();
    }
    async function init(){
      if(!api||typeof api.settingsTargets!=='function'||typeof api.settingsRead!=='function'||typeof api.settingsApply!=='function'){
        state.fatal='설정 API를 사용할 수 없습니다. 앱을 다시 시작해 주세요.';state.ready=true;emit();return;
      }
      const [appState,targets]=await Promise.allSettled([api.state?.(),api.settingsTargets()]);
      if(appState.status==='fulfilled')applyAppState(appState.value);else state.stateError=errorText(appState.reason);
      const list=targets.status==='fulfilled'&&Array.isArray(targets.value)?targets.value.filter(item=>item&&typeof item.id==='string'&&(item.id==='windows'||/^wsl:.+/.test(item.id))).map(item=>({id:item.id,name:typeof item.name==='string'&&item.name?item.name:item.id,running:item.running!==false})):[];
      state.targets=list.length?list:[{id:'windows',name:'Windows',running:true}];
      if(targets.status!=='fulfilled')notice('error','실행 환경 목록을 가져오지 못했습니다: '+errorText(targets.reason));
      if(!state.targets.some(item=>item.id===state.targetId))state.targetId=state.targets[0].id;
      state.ready=true;emit();
      await loadTarget(state.targetId,{start:false});
    }
    async function selectTarget(id){
      if(!state.targets.some(item=>item.id===id)||id===state.targetId)return;
      state.targetId=id;state.compare=null;state.view='form';notice(null);
      if(!isWindows()&&state.scope==='both')state.scope='cli';
      emit();
      const t=T();
      if(!t.loaded&&!t.loading){
        const target=state.targets.find(item=>item.id===id);
        if(target?.running!==false)await loadTarget(id);
        else{t.error='이 WSL 배포판은 현재 중지되어 있습니다. 시작하지 않고 설정을 읽을 수 없습니다.';emit();}
      }else{fixSelection();emit();}
    }
    function selectGroup(id){
      if(!GROUPS.some(g=>g.id===id))return;
      state.group=id;state.compare=null;state.view='form';notice(null);fixSelection();emit();
    }
    function setPage(page){
      if(!PROVIDERS.includes(page)&&!['route','monitor','update'].includes(page))return;
      state.page=page;state.view='form';state.compare=null;emit();
    }
    const pairReady=()=>{const t=T();return !t.error&&t.loaded&&PAIR.every(id=>t.records[id]&&!t.records[id].error&&t.records[id].registered);};
    const pairDiffs=()=>ALL_KEYS.filter(name=>valueOf(PAIR[0],name)!==valueOf(PAIR[1],name));
    const pairRawDraft=()=>hasRawDraft(PAIR);
    function setScope(scope){
      if(state.busy||T().loading)return;
      if(groupInfo().id!=='claude'||!isWindows())return;
      if(scope==='both'){
        if(state.scope==='both')return;
        if(!pairReady()){notice('error','양쪽에 동일하게 적용하려면 Claude Desktop과 CLI가 모두 등록되어 있고 설정 파일을 읽을 수 있어야 합니다.');emit();return;}
        notice(null);
        if(pairDiffs().length||pairRawDraft())beginCompare(true);
        else{state.scope='both';state.view='form';state.compare=null;}
      }else if(scope==='desktop'||scope==='cli'){
        state.scope=scope;state.compare=null;state.view='form';notice(null);
      }
      emit();
    }
    function beginCompare(join=false){
      if(T().loading||state.busy)return;
      if(!pairReady()){notice('error','두 파일을 모두 읽을 수 있고 등록되어 있어야 비교할 수 있습니다.');emit();return;}
      state.compare={join,review:false,picks:{}};state.view='form';notice(null);emit();
    }
    const cancelCompare=()=>{state.compare=null;emit();};
    function pick(name,side){if(state.compare&&isKey(name)&&['desktop','cli'].includes(side)){state.compare.picks[name]=side;emit();}}
    function pickAll(side){if(!state.compare)return;for(const name of pairDiffs())state.compare.picks[name]=side;emit();}
    function comparePlan(){
      const keys=pairDiffs(),picks=state.compare?.picks??{},changes={};
      for(const id of PAIR)changes[id]={...(T().edits[id]??{})};
      for(const name of keys){
        const side=picks[name];if(!side)continue;
        const source=rawOf(side==='desktop'?PAIR[0]:PAIR[1],name);
        for(const id of PAIR){
          const change=settle(baseEnv(id),name,source===undefined?null:source);
          if(change===undefined)delete changes[id][name];else changes[id][name]=change;
        }
      }
      const unresolved=keys.filter(name=>!picks[name]);
      const affected=ALL_KEYS.filter(name=>PAIR.some(id=>Object.hasOwn(changes[id],name)));
      return {keys,unresolved,changes,affected,pending:pairRawDraft()};
    }
    function reviewCompare(){
      if(T().loading||T().error||!state.compare)return;
      if(pairRawDraft()){notice('error','저장하지 않은 파일 편집 내용이 있어 동기화할 수 없습니다. 편집을 완료하거나 취소하세요.');emit();return;}
      const blockers=saveBlockers(PAIR);
      if(blockers.length){notice('error',blockers[0]);emit();return;}
      if(comparePlan().unresolved.length){notice('error','사용할 값을 모든 항목에서 선택하세요.');emit();return;}
      state.compare.review=true;notice(null);emit();
    }
    const backCompare=()=>{if(state.compare){state.compare.review=false;emit();}};

    function saveBlockers(ids=activeIds(),{registering=false}={}){
      const t=T(),out=[];
      if(t.loading||t.error||!t.loaded)out.push('설정을 다시 읽은 후 저장하세요.');
      for(const id of ids){
        const r=t.records[id];
        if(!r)out.push(recordLabel(id)+' 설정 정보를 읽지 못했습니다.');
        else if(r.error)out.push(recordLabel(id)+' 설정 파일 오류로 저장할 수 없습니다: '+r.error);
        else if(!r.registered&&!registering)out.push(recordLabel(id)+'이(가) 아직 등록되지 않았습니다. 앱 추가에서 등록 내용을 확인하세요.');
      }
      if(hasRawDraft(ids))out.push('저장하지 않은 파일 편집 내용이 있습니다. 변경 사항 확인을 누르거나 편집을 취소하세요.');
      const errors=Object.values(t.fieldErrors);
      if(errors.length)out.push(errors[0].error);
      if(state.busy)out.push('다른 작업을 처리하는 중입니다.');
      return out;
    }
    function openReview(){
      const ids=activeIds(),blockers=saveBlockers(ids,{registering:true});
      if(blockers.length){notice('error',blockers[0]);emit();return false;}
      if(ids.some(id=>!rec(id).registered))return openRegister();
      if(ids.every(id=>!hasChanges(id))){notice('info','저장할 변경 사항이 없습니다.');emit();return false;}
      state.view='review';notice(null);emit();return true;
    }
    function openRegister(){
      const ids=activeIds();
      if(ids.length!==1){notice('error','앱 등록은 한 번에 하나의 설정 파일에만 할 수 있습니다.');emit();return false;}
      const blockers=saveBlockers(ids,{registering:true});
      if(blockers.length){notice('error',blockers[0]);emit();return false;}
      if(rec(ids[0]).registered){notice('info','이미 등록되어 있습니다.');emit();return false;}
      state.view='register';notice(null);emit();return true;
    }
    const closeView=()=>{state.view='form';emit();};

    /* 원문 편집 */
    function openRaw(){
      const ids=activeIds(),blockers=saveBlockers(ids,{registering:true}).filter(text=>!text.includes('저장하지 않은 파일 편집'));
      if(blockers.length){notice('error',blockers[0]);emit();return false;}
      state.view='raw';notice(null);emit();return true;
    }
    const rawFormat=()=>FORMATS[activeIds()[0]];
    const rawOriginal=()=>rawText(rawFormat(),effectiveEnv(activeIds()[0]));
    const rawValue=()=>T().raw[rawKey()]??rawOriginal();
    function setRawDraft(text,{silent=false}={}){
      const t=T(),k=rawKey();
      if(text===rawOriginal())delete t.raw[k];else t.raw[k]=text;
      if(!silent)emit();
    }
    /** 보류 중인 원문 초안이 있는 범위로 이동해 편집을 계속합니다. */
    function openDraft(){
      const t=T(),k=Object.keys(t.raw).find(k=>k.split('+').some(id=>PAIR.includes(id)));
      if(!k)return false;
      const ids=k.split('+');
      state.scope=ids.length>1?'both':ids[0]==='claude-cli'?'cli':'desktop';
      state.compare=null;state.view='raw';notice(null);emit();return true;
    }
    function cancelRaw(){delete T().raw[rawKey()];state.view='form';emit();}
    function applyRaw(){
      const t=T(),k=rawKey(),text=rawValue(),parsed=parseRaw(rawFormat(),text);
      if(!parsed.ok)return parsed;
      const next={};
      for(const id of activeIds()){
        const result=changesFromEnv(baseEnv(id),parsed.env);
        if(!result.ok)return result;
        next[id]=result.changes;
      }
      for(const id of activeIds()){if(Object.keys(next[id]).length)t.edits[id]=next[id];else delete t.edits[id];}
      delete t.raw[k];t.fieldErrors={};
      state.view=activeIds().some(hasChanges)?'review':'form';
      if(state.view==='form')notice('info','파일 내용과 달라진 항목이 없습니다.');else notice(null);
      emit();return {ok:true};
    }

    /* 저장 */
    async function runApply(edits,{success,after}){
      if(state.busy||T().loading||T().error||!T().loaded)return {ok:false};
      state.busy=true;emit();
      const t=T(),ids=edits.map(e=>e.id);
      try{
        const fresh=await api.settingsApply(state.targetId,edits);
        const index=indexRecords(fresh);
        if(Object.keys(index).length)t.records=index;
        else await loadTarget(state.targetId,{keep:true});
        for(const id of ids){delete t.edits[id];}
        for(const k of Object.keys(t.raw))if(k.split('+').some(id=>ids.includes(id)))delete t.raw[k];
        t.fieldErrors={};
        renormalize(t);
        after?.();
        state.view='form';state.compare=null;fixSelection();
        notice('ok',success,RECONNECT);
        return {ok:true};
      }catch(error){
        const text=errorText(error),stale=STALE.test(text);
        notice('error',stale?'설정 파일이 다른 곳에서 변경되어 저장하지 않았습니다. 최신 내용을 다시 읽었으며 입력한 변경 사항은 유지됩니다. 변경 내용을 다시 확인한 뒤 저장하세요.':'저장하지 못했습니다: '+text,stale?'원본 오류: '+text:null);
        state.busy=false;
        await loadTarget(state.targetId,{keep:true});
        if(stale&&state.view==='review'&&!ids.some(hasChanges))state.view='form';
        return {ok:false,error:text,stale};
      }finally{state.busy=false;emit();}
    }
    function save(){
      const ids=activeIds(),blockers=saveBlockers(ids);
      if(blockers.length){notice('error',blockers[0]);emit();return Promise.resolve({ok:false,blocked:true});}
      const targets=ids.filter(hasChanges);
      if(!targets.length){notice('info','저장할 변경 사항이 없습니다.');emit();return Promise.resolve({ok:false,blocked:true});}
      const t=T();
      // Include both revisions even when one side already has the requested values.
      if(ids.length===2&&pairDiffs().length){beginCompare(true);return Promise.resolve({ok:false,blocked:true});}
      return runApply(ids.map(id=>({id,revision:t.records[id].revision,changes:{...t.edits[id]}})),{success:targets.map(recordLabel).join(' · ')+' 설정을 저장했습니다.'});
    }
    function confirmRegister(){
      const ids=activeIds(),blockers=saveBlockers(ids,{registering:true});
      if(ids.length!==1||blockers.length){notice('error',blockers[0]??'앱 등록은 한 번에 하나의 설정 파일에만 할 수 있습니다.');emit();return Promise.resolve({ok:false,blocked:true});}
      const t=T(),id=ids[0];
      return runApply([{id,revision:t.records[id].revision,changes:{...(t.edits[id]??{})},register:true}],{success:recordLabel(id)+'을(를) 등록했습니다.'});
    }
    function confirmSync(){
      if(T().loading||T().error||!state.compare?.review)return Promise.resolve({ok:false,blocked:true});
      const plan=comparePlan();
      const blockers=saveBlockers(PAIR);
      if(blockers.length){notice('error',blockers[0]);emit();return Promise.resolve({ok:false,blocked:true});}
      if(plan.pending||plan.unresolved.length||!pairReady()){notice('error',plan.pending?'저장하지 않은 파일 편집 내용이 있어 동기화할 수 없습니다.':'모든 항목에서 사용할 값을 선택하세요.');emit();return Promise.resolve({ok:false,blocked:true});}
      const join=state.compare.join,t=T();
      const edits=PAIR.map(id=>({id,revision:t.records[id].revision,changes:{...plan.changes[id]}}));
      if(!plan.affected.length){if(join)state.scope='both';state.compare=null;notice('info','두 설정이 이미 같습니다.');emit();return Promise.resolve({ok:true});}
      return runApply(edits,{success:'Desktop과 CLI 설정을 동기화하고 저장했습니다.',after:()=>{if(join)state.scope='both';}});
    }

    /* 모니터 환경 설정은 바꾸는 즉시 저장합니다. */
    function setPref(patch){
      if(typeof api.savePreferences!=='function'){notice('error','환경 설정 저장 API를 사용할 수 없습니다.');emit();return Promise.resolve({ok:false});}
      prefQueue=prefQueue.then(async()=>{
        state.prefsBusy=true;emit();
        try{
          const next=await api.savePreferences(patch);
          if(next&&typeof next==='object')state.prefs=normalizePrefs({...state.prefs,...next});
          notice(null);return {ok:true};
        }catch(error){notice('error','환경 설정을 저장하지 못했습니다: '+errorText(error));return {ok:false};}
        finally{state.prefsBusy=false;emit();}
      });
      return prefQueue;
    }
    function toggleVisible(provider,on){
      if(!PROVIDERS.includes(provider))return Promise.resolve({ok:false});
      const set=new Set(state.prefs.visible);if(on)set.add(provider);else set.delete(provider);
      return setPref({visible:PROVIDERS.filter(id=>set.has(id))});
    }
    function onAppState(value,{silent=false}={}){applyAppState(value);if(!silent)emit();}
    function dismissNotice(){state.notice=null;emit();}

    return {
      state,subscribe,init,loadTarget,selectTarget,selectGroup,setPage,setScope,focusProvider,applyAppState:onAppState,
      groupInfo,activeIds,rec,baseEnv,rawOf,valueOf,effectiveEnv,hasChanges,pendingIds,changeCount,unionPending,changeRows,isWindows,pairReady,pairDiffs,pairRawDraft,
      setValue,discard,saveBlockers,openReview,openRegister,closeView,save,confirmRegister,
      beginCompare,cancelCompare,pick,pickAll,comparePlan,reviewCompare,backCompare,confirmSync,
      openRaw,rawFormat,rawValue,rawOriginal,setRawDraft,openDraft,cancelRaw,applyRaw,
      setPref,toggleVisible,dismissNotice,fieldError:name=>T().fieldErrors[name]??null,data:T,hasRawDraft:()=>hasRawDraft(activeIds())
    };
  }

  const api={PROVIDERS,GOOGLE,NAMES,GROUPS,RECORD_LABELS,PAIR,FORMATS,EFFORTS,SPEED_PROVIDERS,SANDBOXES,WORKSPACE_MODES,SPECS,ALL_KEYS,RECONNECT,
    key,isKey,labelOf,valueLabel,describe,validate,safeEnv,settle,rawText,parseRaw,changesFromEnv,errorText,normalizePrefs,createStore};
  root.ControlModel=api;
  if(typeof module==='object'&&module.exports)module.exports=api;
})(typeof window==='object'?window:globalThis);
