'use strict';
const {execFile}=require('node:child_process');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {findNode}=require('../update/service.cjs');
const {discover}=require('../update/cli-transport.cjs');
const {parseOutput}=require('../update/wsl.cjs');

const apps=new Set(['codex','claude-desktop','claude-cli','grok','gemini','agy']);
const setting=/^(?:(?:GROK|CLAUDE|CODEX|GEMINI|AGY)_(?:ENABLED|MODEL)|(?:GROK|CLAUDE|CODEX|AGY)_EFFORT|(?:GROK|CLAUDE|CODEX)_SPEED|CODEX_IMPLEMENT_SANDBOX|ALLOW_SELF_PROVIDER|AGENT_MCP_DEFAULT_(?:WORKSPACE_MODE|RUNTIME_MINUTES))$/;
const messages={
  CONFIG_INPUT:'설정 변경 요청이 올바르지 않습니다. 설정을 다시 불러오세요.',
  CONFIG_STALE:'다른 앱에서 설정이 바뀌었습니다. 다시 불러온 후 변경 내용을 확인하세요.',
  CONFIG_BUSY:'설정 저장 또는 업데이트가 진행 중입니다. 작업이 끝난 뒤 다시 확인하세요.',
  CONFIG_INVALID:'설정 파일 형식과 선택한 값을 확인하세요.',
  CONFIG_UNSAFE:'설정 경로가 안전하지 않습니다. 파일과 상위 폴더의 링크를 확인하세요.',
  CONFIG_IO:'설정 파일 권한을 확인하고 다시 불러오세요.',
  CONFIG_ROLLBACK:'설정 복구에 실패했습니다. 설정 파일과 백업을 확인한 뒤 다시 시도하세요.',
  CONFIG_UNAVAILABLE:'설정 관리 기능을 포함한 Gateway로 업데이트하세요.',
  CONFIG_DELEGATED:'위임된 세션에서는 설정을 바꿀 수 없습니다.',
  CONFIG_NODE:'Monitor의 Node.js 실행 경로를 확인하세요. Node.js 22.12 이상이 필요합니다.',
  CONFIG_TARGET:'WSL 배포판을 다시 확인하세요. 중지된 배포판은 먼저 시작해야 합니다.',
  CONFIG_WSL:'Linux Gateway의 설치 상태와 버전을 확인하세요. 저장 중이었다면 설정을 다시 불러와 결과를 확인하세요.'
};
const problem=code=>Object.assign(Error(messages[code]),{code});
const safeError=(code,fallback)=>problem(typeof code==='string'&&Object.hasOwn(messages,code)?code:fallback);
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const scalar=value=>typeof value==='string'&&value.length<=512&&!/[\u0000-\u001f\u007f]/.test(value);
const validApp=(id,windows)=>apps.has(id)&&(windows||id!=='claude-desktop');

function payload(edits,windows){
  if(!Array.isArray(edits)||!edits.length||edits.length>(windows?2:1))throw problem('CONFIG_INPUT');
  for(const edit of edits){
    if(!object(edit)||!validApp(edit.id,windows)||!scalar(edit.revision)||!object(edit.changes)||
       Object.keys(edit).some(k=>!['id','revision','changes','register'].includes(k))||
       (edit.register!==undefined&&typeof edit.register!=='boolean')||
       Object.entries(edit.changes).some(([k,v])=>!setting.test(k)||(v!==null&&!scalar(v))))throw problem('CONFIG_INPUT');
  }
  if(edits.length===2&&edits.map(edit=>edit.id).sort().join(',')!=='claude-cli,claude-desktop')throw problem('CONFIG_INPUT');
  const text=JSON.stringify({edits})+'\n';
  if(Buffer.byteLength(text)>64*1024)throw problem('CONFIG_INPUT');
  return text;
}

// Accept only the managed projection, never another server's settings, a
// provider executable path, or arbitrary fields from a malformed WSL response.
function project(records,windows){
  if(!Array.isArray(records)||!records.length||records.length>apps.size)throw problem('CONFIG_UNAVAILABLE');
  const seen=new Set();
  return records.map(record=>{
    if(!object(record)||!validApp(record.id,windows)||seen.has(record.id)||typeof record.registered!=='boolean'||
       typeof record.path!=='string'||record.path.length>4096||/[\u0000-\u001f\u007f]/.test(record.path)||
       !scalar(record.revision)||!object(record.env))throw problem('CONFIG_UNAVAILABLE');
    seen.add(record.id);
    const env=Object.fromEntries(Object.entries(record.env).filter(([k,v])=>setting.test(k)&&scalar(v)));
    const row={id:record.id,path:record.path,revision:record.revision,registered:record.registered,env};
    if(record.error)row.error=windows&&scalar(record.error)?record.error:messages.CONFIG_INVALID;
    return row;
  });
}

function runWsl(exec,distro,action,input){
  // Fixed script, no login profile. Values travel only through stdin.
  const args=['--distribution',distro,'--exec','sh','-c','exec "$HOME/.local/bin/agent-acp" settings "$@"','agent-acp',action,'--json'];
  return new Promise((resolve,reject)=>{
    const child=exec('wsl.exe',args,{shell:false,windowsHide:true,encoding:'buffer',timeout:45000,maxBuffer:512*1024},(error,stdout)=>{
      let result;
      try{result=parseOutput(stdout);}catch{return reject(problem('CONFIG_WSL'));}
      if(error||result.status!=='ok')return reject(safeError(result.errorCode,'CONFIG_WSL'));
      resolve(result.records);
    });
    // An older launcher can reject the command before it consumes input.
    // The callback above handles its exit and never retries a write.
    child.stdin.on('error',()=>{});
    child.stdin.end(input);
  });
}

function createSettingsTransport({gatewayRoot,monitorDirectory,listTargets=discover,exec=execFile,nodeFinder=findNode,importStore=url=>import(url)}){
  const configFile=path.join(monitorDirectory,'agent-monitor.config.json');
  const url=pathToFileURL(path.join(gatewayRoot,'dist','src','app-settings.js')).href;
  async function windows(edits){
    const nodePath=await nodeFinder(configFile).catch(()=>null);
    if(!nodePath)throw problem('CONFIG_NODE');
    const store=await importStore(url).catch(()=>null);
    if(typeof store?.readAppSettings!=='function'||typeof store?.applyAppSettings!=='function')throw problem('CONFIG_UNAVAILABLE');
    const options={platform:'win32',gatewayRoot,nodePath};
    try{return project(edits?await store.applyAppSettings(options,edits):await store.readAppSettings(options),true);}
    catch(error){throw safeError(error?.code,'CONFIG_IO');}
  }
  async function request(target,start,edits){
    const local=target==='windows';
    const input=edits===undefined?undefined:payload(edits,local);
    if(local)return windows(edits);
    if(typeof target!=='string'||!target.startsWith('wsl:'))throw problem('CONFIG_TARGET');
    const distro=target.slice(4);
    if(!distro||distro.length>128||distro.startsWith('-')||/[\u0000-\u001f\u007f]/.test(distro))throw problem('CONFIG_TARGET');
    const known=(await listTargets().catch(()=>[])).find(t=>t.id===target);
    if(!known||(!known.running&&start!==true))throw problem('CONFIG_TARGET');
    try{return project(await runWsl(exec,distro,edits?'apply':'list',input),false);}
    catch(error){throw safeError(error?.code,'CONFIG_WSL');}
  }
  return {
    targets:()=>listTargets(),
    read:(target,start=false)=>request(target,start),
    apply:(target,edits)=>request(target,false,edits??null)
  };
}
module.exports={createSettingsTransport};
