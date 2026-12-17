const {app,BrowserWindow,ipcMain,screen,Tray,Menu,nativeImage,nativeTheme,dialog}=require('electron');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),{spawn,execFile}=require('node:child_process'),readline=require('node:readline');
const {barBounds,detailBounds,detailHeight,contains,barWidth:computeBarWidth}=require('./geometry.cjs');
const DEFAULT_PROVIDERS=['grok','claude','codex'],OPTIONAL_PROVIDERS=['gemini','agy'],KNOWN_PROVIDERS=[...DEFAULT_PROVIDERS,...OPTIONAL_PROVIDERS];
const {createPreferences,validatePreferences,displayWidth}=require('./preferences.cjs');
const {createControl}=require('./control-window.cjs');
const {createUpdater,resolveGatewayRoot}=require('./update/service.cjs');
const {updateAction}=require('./update/action.cjs');
const {createUpdateFlow}=require('./ui/update-flow.js');
const {createLoginItem}=require('./login-item.cjs');
const {createCliUpdates,cliOffered}=require('./update/cli-manager.cjs');
const {createWslUpdates}=require('./update/wsl.cjs');
const {createUnifiedUpdates}=require('./update/unified.cjs');
const {checkReadiness}=require('./update/readiness.cjs');
const appVersion=app.getVersion();
const smoke=process.argv.includes('--smoke');
const verifyLive=process.argv.includes('--verify-live');
if(smoke)app.disableHardwareAcceleration();
const dataArg=process.argv.find(arg=>arg.startsWith('--data-dir='));
const configuredDataDir=dataArg!==undefined?dataArg.slice('--data-dir='.length):process.env.AGENT_MONITOR_DATA_DIR;
if(configuredDataDir!==undefined&&(!configuredDataDir||!path.isAbsolute(configuredDataDir)))throw Error('Monitor data directory must be an absolute path.');
const stateDir=smoke||verifyLive?path.join(os.tmpdir(),`agent-monitor-check-${process.pid}`):configuredDataDir?path.resolve(configuredDataDir):path.join(app.getPath('appData'),'Agent Monitor');
app.setPath('userData',stateDir);fs.mkdirSync(stateDir,{recursive:true});
// Smoke checks use an in-memory login API so the real Windows startup list is never touched.
const fakeLogin=smoke?{entry:null,approved:true,calls:[],get(options){const match=this.entry&&this.entry.path===options.path.replace(/^"(.*)"$/,'$1')&&this.entry.args.join(' ')===options.args.join(' ');return {openAtLogin:!!match,executableWillLaunchAtLogin:!!this.entry&&this.approved,launchItems:[]};},set(settings){this.calls.push(settings);this.entry=settings.openAtLogin?{path:settings.path,args:settings.args}:null;if(settings.openAtLogin&&settings.enabled)this.approved=true;}}:undefined;
const loginNotices=[];
const loginItem=createLoginItem({
  loginApi:fakeLogin??{get:options=>app.getLoginItemSettings(options),set:settings=>app.setLoginItemSettings(settings)},
  platform:smoke?'win32':process.platform,packaged:smoke||app.isPackaged&&!verifyLive,
  execPath:smoke?'C:\\Fixture\\Agent Monitor\\Agent Monitor.exe':process.execPath,
  dataDir:smoke?'C:\\Fixture\\Agent Data':configuredDataDir!==undefined?path.resolve(configuredDataDir):undefined,
  notify:message=>{loginNotices.push(message);if(!smoke)void dialog.showMessageBox({type:'error',title:'Agent Monitor',message:'Windows 로그인 시 자동 실행',detail:message}).catch(()=>{});}
});
let bar,panel,updates,tray,backend,pending=new Map(),sequence=0,selected='grok',hideAt=0,moveTimer,refreshTimer,updateTimer,releaseTimer,hoverTimer,quitting=false,installing=false;
const monitorDirectory=path.dirname(process.execPath);
const gatewayRoot=smoke&&!app.isPackaged?path.resolve(__dirname,'..','gateway'):resolveGatewayRoot(monitorDirectory);
const updater=createUpdater({stateDir,monitorDirectory,gatewayDirectory:fs.existsSync(gatewayRoot)?gatewayRoot:undefined,appVersion});
let state={snapshot:null,refreshing:false,error:null,lastAttempt:null};
let barProgressOpen=false,completionTimer,collapseTimer,barProgressHeight=52,barExtra=0,barWidth=460,updateRun,unifiedUpdates;
const preferences=createPreferences(stateDir);
const preferredWidth=()=>Math.max(barProgressOpen?300:0,displayWidth(computeBarWidth,preferences.get(),state.snapshot,barExtra));
let reloadRequested=false;
const wslUpdates=createWslUpdates({stateDir,platform:smoke||verifyLive?'disabled':process.platform,blocked:()=>control.busy()||cliUpdates.isBusy()||!!updateRun||unifiedUpdates?.isBusy()||installing||!!updater.getState().pending});
const cliUpdates=createCliUpdates({
  stateDir,monitorDirectory,
  ...(smoke?smokeCliOptions():verifyLive?{listTargets:async()=>[]}:{}),
  blocked:()=>control.busy()||!!updateRun||unifiedUpdates?.isBusy()||wslUpdates.isBusy()||installing||!!updater.getState().pending,
  onChange:value=>{
    if(updates&&!updates.isDestroyed())updates.webContents.send('cli-state-changed',value);
    if(bar&&!bar.isDestroyed())publishUpdate(updater.getState());
  },
  onFinish:()=>{if(!quitting)void refresh();}
});
wslUpdates.onChange(value=>{if(updates&&!updates.isDestroyed())updates.webContents.send('wsl-update-state',value);publishUpdate(updater.getState());});
const updateUiState=value=>{const unified=unifiedUpdates?.getState(),wsl=wslUpdates.getState();let merged={...value,unified,wslAvailable:wsl.targets.some(t=>t.canUpdate),wslUnchecked:wsl.targets.some(t=>!t.running&&t.installed!==false),otherUpdateBusy:cliUpdates.isBusy()||wsl.busy&&!unified?.active};if(unified?.active)merged={...merged,phase:unified.phase,progress:unified.currentTarget==='windows'?value.progress:unified.progress,error:null,blocked:null};const action=updateAction(merged);
 const cli=cliUpdates.snapshot(), offered=cli.targets.filter(t=>t.running).flatMap(t=>t.rows.filter(cliOffered).map(r=>t.name+' · '+r.provider));
 return {...merged,cliInstalling:cliUpdates.isBusy(),cliOffers:offered,cliActionBusy:cli.busy||action.active||!!updateRun,updateAction:{...action,active:action.active||!!updateRun,canStart:action.canStart&&!updateRun},barProgressOpen};};
function publishUpdate(value){
  const display=updateUiState(value);barExtra=(display.updateAction.available?24:0)+(display.cliOffers.length?52:0);barWidth=preferredWidth();
  if(display.unified?.active||['downloading','preparing','installing'].includes(display.phase)){clearTimeout(completionTimer);barProgressOpen=true;}
  if(barProgressOpen){barWidth=preferredWidth();clearTimeout(collapseTimer);collapseTimer=undefined;barProgressHeight=96;if(bar&&!bar.isDestroyed())reposition();}
  else if(barProgressHeight!==52&&!collapseTimer){collapseTimer=setTimeout(()=>{collapseTimer=undefined;barProgressHeight=52;if(bar&&!bar.isDestroyed())reposition();},180);}
  else if(bar&&!bar.isDestroyed())reposition();
  for(const win of [bar,updates])if(win&&!win.isDestroyed())win.webContents.send('update-state',updateUiState(value));
}
updater.onChange(value=>{unifiedUpdates?.observeWindows(value);publishUpdate(value);});
const sharedUpdateFlow=createUpdateFlow({updateDownload:()=>updater.download(),updateState:()=>updater.getState(),updateInstall:()=>installUpdate(),updateCancel:()=>updater.cancel()});
unifiedUpdates=createUnifiedUpdates({stateDir,windows:updater,wsl:wslUpdates,checkWindows:async()=>{
 if(!fs.existsSync(gatewayRoot))return {ready:true};
 let config={};try{config=JSON.parse(fs.readFileSync(path.join(monitorDirectory,'agent-monitor.config.json'),'utf8'));}catch{}
 return checkReadiness({installRoot:gatewayRoot,stateRoot:process.env.AGENT_MCP_STATE_DIR||config.env?.AGENT_MCP_STATE_DIR});
},installWindows:()=>installUpdate(),onChange:value=>{publishUpdate(updater.getState());if(!value.active&&value.status==='completed'){clearTimeout(completionTimer);completionTimer=setTimeout(()=>{barProgressOpen=false;publishUpdate(updater.getState());},5000);}}});
function checkUpdates(force=false){return updateRun?Promise.resolve(updater.getState()):updater.check(force);}
function runUpdate(){if(control.busy())return Promise.resolve({started:false,reason:'설정 저장 중'});if(cliUpdates.isBusy())return Promise.resolve({started:false,reason:'CLI 업데이트 진행 중'});if(!updateRun){updateRun=unifiedUpdates.run().finally(()=>{updateRun=undefined;publishUpdate(updater.getState());});}return updateRun;}
function runWindowsUpdate(){if(control.busy()||cliUpdates.isBusy()||unifiedUpdates.isBusy()||wslUpdates.isBusy())return Promise.resolve({started:false,reason:'다른 대상의 업데이트 또는 조회가 진행 중입니다.'});if(!updateRun)updateRun=sharedUpdateFlow.run().finally(()=>{updateRun=undefined;publishUpdate(updater.getState());});return updateRun;}
async function installUpdate(){
  if(control.busy())return {started:false,reason:'설정 저장 중'};
  if(cliUpdates.isBusy())return {started:false,reason:'CLI 업데이트 진행 중'};
  if(wslUpdates.isDispatching())return {started:false,reason:'WSL 요청을 처리 중입니다. 잠시 후 다시 시도하세요.'};
  if(installing||updater.getState().pending)return {started:false,reason:'설치가 이미 진행 중입니다.'};
  installing=true;clearInterval(refreshTimer);refreshTimer=undefined;
  let result;
  try{await stopBackend();result=await updater.install();}
  catch{result={started:false,reason:'설치 준비 요청에 실패했습니다.'};}
  if(!result.started){installing=false;void refresh();if(!refreshTimer)refreshTimer=setInterval(()=>void refresh(),60000);}
  return result;
}
let stoppedBackend;
function stopBackend(){
  const child=backend;backend=undefined;
  if(!child||child.exitCode!==null||child.signalCode!==null)return stoppedBackend??Promise.resolve();
  // Only descendants of this app's own read-only worker are terminated.
  stoppedBackend=new Promise(resolve=>{
    if(process.platform==='win32')execFile('taskkill.exe',['/PID',String(child.pid),'/T','/F'],{windowsHide:true,timeout:5000},()=>resolve());
    else{child.kill();resolve();}
  });return stoppedBackend;
}
const settingsFile=path.join(stateDir,'window.json');
let pinned=true;try{pinned=JSON.parse(fs.readFileSync(settingsFile,'utf8')).pinned!==false;}catch{}
function applyPin(){for(const win of [bar,panel])if(win&&!win.isDestroyed())win.setAlwaysOnTop(pinned,'screen-saver');}
function togglePin(){pinned=!pinned;applyPin();savePosition();broadcast();}
function loadPosition(){try{const s=JSON.parse(fs.readFileSync(settingsFile,'utf8'));return Number.isFinite(s.x)&&Number.isFinite(s.y)?s:undefined;}catch{return undefined;}}
function savePosition(){if(!bar||bar.isDestroyed())return;const {x,y}=bar.getBounds();try{fs.writeFileSync(settingsFile,JSON.stringify({x,y,pinned}));}catch{}}
const gatewayVersion=(()=>{try{return JSON.parse(fs.readFileSync(path.join(gatewayRoot,'package.json'),'utf8')).version;}catch{return null;}})();
let startup=loginItem.read().enabled;
function getPreferences(){return {...preferences.get(),pinned,startup};}
function getState(){return {...state,selected,pinned,appVersion,gatewayVersion,preferences:getPreferences()};}
function savePreferences(patch){
  const checked=validatePreferences(patch);
  if(checked.startup!==undefined)startup=loginItem.setEnabled(checked.startup).enabled;
  preferences.save(checked);
  if(checked.theme!==undefined)nativeTheme.themeSource=checked.theme;
  if(checked.pinned!==undefined){pinned=checked.pinned;applyPin();savePosition();}
  if(!preferences.get().visible.includes(selected)&&panel?.isVisible())closePanel();
  broadcast();
  return getPreferences();
}
const control=createControl({
  gatewayRoot,monitorDirectory,known:KNOWN_PROVIDERS,smoke,verifyLive,state:getState,savePreferences,
  canOpen:event=>{
    if(quitting||verifyLive||installing)return false;
    if(event)return [bar,panel].some(win=>win&&!win.isDestroyed()&&win.webContents===event.sender&&event.senderFrame===win.webContents.mainFrame);
    closePanel();startup=loginItem.read().enabled;return true;
  },
  canChangeAppearance:event=>panel&&!panel.isDestroyed()&&event.sender===panel.webContents&&event.senderFrame===panel.webContents.mainFrame,
  blocked:()=>quitting||installing||!!updateRun||cliUpdates.isBusy()||wslUpdates.isBusy()||unifiedUpdates.isBusy()||!!updater.getState().pending,
  applied:target=>{
    if(smoke||target!=='windows')return;
    reloadRequested=true;void refresh();
  }
});
function broadcast(){
  const width=preferredWidth();
  if(width!==barWidth){barWidth=width;if(bar&&!bar.isDestroyed())reposition();}
  if(panel?.isVisible()&&bar&&!bar.isDestroyed())panel.setBounds(popupBounds(bar.getBounds()));
  for(const win of [bar,panel])if(win&&!win.isDestroyed())win.webContents.send('state',getState());
  control.broadcast();
}
function areaFor(bounds){return screen.getDisplayMatching(bounds).workArea;}
function popupBounds(bounds){const provider=state.snapshot?.providers?.find(p=>p.provider===selected)??{provider:selected};return detailBounds(bounds,areaFor(bounds),bounds.width/2,detailHeight(provider));}
function reposition(){if(!bar||bar.isDestroyed())return;const bounds=bar.getBounds();const clamped=barBounds(bounds,areaFor(bounds),barWidth,barProgressHeight);if(bounds.x!==clamped.x||bounds.y!==clamped.y||bounds.height!==clamped.height||bounds.width!==clamped.width)bar.setBounds(clamped);if(panel?.isVisible())panel.setBounds(popupBounds(clamped));savePosition();}
let quickEditing=false;
function closePanel(){quickEditing=false;panel?.hide();hideAt=0;bar?.webContents.send('provider',null);}
function hoverStep(point,now=Date.now()){
  if(!panel.isVisible()||panel.isFocused()&&quickEditing)return;
  if(contains(bar.getBounds(),point)||contains(panel.getBounds(),point)){hideAt=0;return;}
  if(!hideAt)hideAt=now+320;if(now>=hideAt)closePanel();
}
function openPanel(provider){if(!KNOWN_PROVIDERS.includes(provider))return;selected=provider;const bounds=bar.getBounds();hideAt=0;panel.setBounds(popupBounds(bounds));panel.webContents.send('provider',selected);bar.webContents.send('provider',selected);panel.showInactive();}
function show(){if(!bar||bar.isDestroyed())return;bar.showInactive();reposition();}
function updateWindowBackground(){if(updates&&!updates.isDestroyed())updates.setBackgroundColor(nativeTheme.shouldUseDarkColors?'#1c1c1e':'#f5f5f7');}
nativeTheme.on('updated',updateWindowBackground);
function openUpdates(section){if(!updates||updates.isDestroyed()){updates=new BrowserWindow({width:480,height:520,minWidth:460,minHeight:480,show:false,title:'소프트웨어 업데이트',backgroundColor:nativeTheme.shouldUseDarkColors?'#1c1c1e':'#f5f5f7',webPreferences:{preload:path.join(__dirname,'preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true}});updates.setMenu(null);updates.webContents.setWindowOpenHandler(()=>({action:'deny'}));updates.webContents.on('will-navigate',event=>event.preventDefault());updates.loadFile(path.join(__dirname,'ui','update.html'));}updates.show();updates.focus();if(section==='history'){const scroll=()=>{if(!updates.isDestroyed())void updates.webContents.executeJavaScript("document.querySelector('#github-disclosure').open=true;document.querySelector('#local-disclosure').open=true;document.querySelector('#history-section').scrollIntoView({block:'start'})").catch(()=>{});};if(updates.webContents.isLoading())updates.webContents.once('did-finish-load',scroll);else scroll();}}
function menuTemplate(){const login=loginItem.menuItem();return [
  {label:'Agent Monitor 설정',click:()=>control.open()},
  {type:'separator'},
  {label:bar.isVisible()?'상태 바 숨기기':'상태 바 표시',click:()=>{if(bar.isVisible()){closePanel();bar.hide();}else show();}},
  {label:'지금 새로고침',click:()=>refresh()},
  {label:'업데이트 확인',click:()=>{openUpdates();void checkUpdates(true);}},
  {label:'업데이트 이력',click:()=>openUpdates('history')},
  {label:'정보 · 버전',click:()=>openUpdates()},
  {label:'위치 초기화',click:()=>{closePanel();bar.setBounds(barBounds(undefined,screen.getPrimaryDisplay().workArea));savePosition();show();}},
  {type:'separator'}, {...login,click:()=>{login.click();startup=loginItem.read().enabled;broadcast();}},
  {type:'separator'}, {label:'Agent Monitor 종료',click:()=>app.quit()}
];}
function menu(){Menu.buildFromTemplate(menuTemplate()).popup({window:bar});}
function failPending(message){for(const item of pending.values()){clearTimeout(item.timer);item.reject(Error(message));}pending.clear();}
function startBackend(){
  if(backend&&!backend.killed)return;
  backend=spawn(process.execPath,[path.join(__dirname,'backend','worker.mjs')],{env:{...process.env,ELECTRON_RUN_AS_NODE:'1'},windowsHide:true,stdio:['pipe','pipe','pipe']});
  const child=backend;
  child.stderr.on('data',()=>{});
  readline.createInterface({input:child.stdout}).on('line',line=>{try{const value=JSON.parse(line),item=pending.get(value.id);if(!item)return;pending.delete(value.id);clearTimeout(item.timer);value.error?item.reject(Error(typeof value.error==='string'?value.error:'상태 조회 실패')):item.resolve(value.result);}catch{}});
  child.on('error',()=>{if(backend===child)backend=undefined;failPending('상태 조회 프로세스를 시작하지 못했습니다.');});
  child.on('exit',()=>{if(backend===child){backend=undefined;failPending('상태 조회 연결이 종료되었습니다. 다음 갱신에서 다시 연결합니다.');}});
}
function query(){startBackend();return new Promise((resolve,reject)=>{const id=++sequence;const timer=setTimeout(async()=>{pending.delete(id);await stopBackend();reject(Error('상태 조회 시간이 초과되었습니다. 마지막 확인값을 표시합니다.'));},90000);pending.set(id,{resolve,reject,timer});backend.stdin.write(JSON.stringify({id,method:'status'})+'\n',error=>{if(error){pending.delete(id);clearTimeout(timer);reject(error);}});});}
async function refresh(){if(state.refreshing||smoke||installing||quitting)return;state={...state,refreshing:true,error:null,lastAttempt:new Date().toISOString()};broadcast();try{if(reloadRequested){reloadRequested=false;await stopBackend();}const snapshot=await query();state={snapshot,refreshing:false,error:null,lastAttempt:state.lastAttempt};try{fs.writeFileSync(path.join(stateDir,'latest-status.json'),JSON.stringify(snapshot,null,2));}catch{}}catch(error){state={...state,refreshing:false,error:error.message};}broadcast();if(reloadRequested)void refresh();}
function createWindow(file,options){const win=new BrowserWindow({frame:false,transparent:true,resizable:false,maximizable:false,minimizable:false,fullscreenable:false,skipTaskbar:true,alwaysOnTop:true,show:false,hasShadow:false,backgroundColor:'#00000000',...options,webPreferences:{preload:path.join(__dirname,'preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true}});win.setMenu(null);win.webContents.setWindowOpenHandler(()=>({action:'deny'}));win.webContents.on('will-navigate',event=>event.preventDefault());win.loadFile(path.join(__dirname,'ui',file));return win;}
function withDeadline(promise,milliseconds,code){let timer;return Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Object.assign(Error(code),{code})),milliseconds);})]).finally(()=>clearTimeout(timer));}
async function captureReady(win){
  for(let attempt=0;attempt<5;attempt++){
    try{
      try{await withDeadline(win.webContents.executeJavaScript('new Promise(resolve=>{const timer=setTimeout(()=>resolve(false),250);requestAnimationFrame(()=>requestAnimationFrame(()=>{clearTimeout(timer);resolve(true)}))})'),500,'FRAME_TIMEOUT');}catch(error){if(error?.code!=='FRAME_TIMEOUT')throw error;}
      const image=await withDeadline(win.webContents.capturePage(),1800,'CAPTURE_TIMEOUT');
      if(image.isEmpty())throw Error('Electron captured an empty page.');return image.toPNG();
    }catch(error){if(error?.code!=='CAPTURE_TIMEOUT'&&!String(error?.message??error).includes('UnknownVizError')||attempt===4)throw error;await new Promise(resolve=>setTimeout(resolve,150*(attempt+1)));}
  }
}
function trusted(event){return [bar,panel,updates].some(w=>w&&!w.isDestroyed()&&w.webContents===event.sender);}
function updateTrusted(event){return [bar,updates].some(win=>win&&!win.isDestroyed()&&event.sender===win.webContents);}
ipcMain.handle('state',event=>control.owned(event)?control.state():trusted(event)?getState():null);
ipcMain.on('toggle-pin',event=>{if(bar&&!bar.isDestroyed()&&event.sender===bar.webContents)togglePin();});
ipcMain.on('open-detail',(event,...args)=>{if(trusted(event))openPanel(...args);});
ipcMain.on('quick-editing',(event,value)=>{
  if(event.sender!==panel?.webContents)return;
  quickEditing=value===true;
  if(quickEditing&&panel.isVisible())panel.focus();
});
ipcMain.on('close-detail',event=>{if(trusted(event))closePanel();});
ipcMain.on('refresh',event=>{if(trusted(event))void refresh();});
ipcMain.on('menu',event=>{if(trusted(event))menu();});
ipcMain.on('open-updates',event=>{if(trusted(event)||control.owned(event))openUpdates();});
ipcMain.handle('update-state',event=>trusted(event)?updateUiState(updater.getState()):null);
const cliWindow=event=>updates&&!updates.isDestroyed()&&event.sender===updates.webContents;
ipcMain.handle('cli-state',event=>cliWindow(event)?cliUpdates.snapshot():null);
ipcMain.handle('cli-refresh',(event,id)=>cliWindow(event)?cliUpdates.refresh(id):null);
ipcMain.handle('cli-run',(event,id,provider)=>{
  if(cliWindow(event))return cliUpdates.run(id,provider);
  if(event.sender!==bar?.webContents||id!==undefined||provider!==undefined)return null;
  const action=updateUiState(updater.getState());
  if(action.cliActionBusy||!action.cliOffers.length)return null;
  closePanel();
  openUpdates();
  const view=updates.webContents;
  const focus=()=>{if(!view.isDestroyed())view.send('cli-focus','all');};
  if(view.isLoading())view.once('did-finish-load',focus);else focus();
  return cliUpdates.run();
});
ipcMain.on('open-cli-updates',(event,provider)=>{
  if((event.sender!==panel?.webContents&&!control.owned(event))||!KNOWN_PROVIDERS.includes(provider))return;
  openUpdates();
  const view=updates.webContents;
  const focus=()=>{if(!view.isDestroyed())view.send('cli-focus',provider);};
  if(view.isLoading())view.once('did-finish-load',focus);else focus();
});
ipcMain.handle('wsl-state',event=>updateTrusted(event)?wslUpdates.getState():null);
ipcMain.handle('wsl-refresh',event=>updateTrusted(event)?wslUpdates.refresh():null);
ipcMain.handle('wsl-probe',(event,id)=>updateTrusted(event)?wslUpdates.probe(id):null);
ipcMain.handle('wsl-update',(event,id)=>updateTrusted(event)?wslUpdates.update(id):null);
ipcMain.on('dismiss-update-progress',event=>{if(!bar||bar.isDestroyed()||event.sender!==bar.webContents||updateUiState(updater.getState()).updateAction.active)return;barProgressOpen=false;clearTimeout(completionTimer);publishUpdate(updater.getState());});
ipcMain.handle('update-check',async event=>{if(!updateTrusted(event))return null;await Promise.all([checkUpdates(true),wslUpdates.refresh()]);return updateUiState(updater.getState());});
ipcMain.handle('update-run',event=>updateTrusted(event)?runUpdate():null);
ipcMain.handle('update-windows',event=>updateTrusted(event)?runWindowsUpdate():null);
ipcMain.handle('update-download',event=>!control.busy()&&updateTrusted(event)?(updateRun?updater.getState():updater.download()):null);
ipcMain.on('update-cancel',event=>{if(updateTrusted(event)){if(unifiedUpdates.isBusy())unifiedUpdates.cancel();else updater.cancel();}});
ipcMain.handle('update-install',event=>updateTrusted(event)?(updateRun?{started:false,reason:'업데이트가 이미 진행 중입니다.'}:installUpdate()):null);
if(!smoke&&!verifyLive&&!app.requestSingleInstanceLock())app.quit();else{
  app.on('second-instance',(_event,argv)=>argv.includes('--quit')?app.quit():show());
  app.whenReady().then(async()=>{
    nativeTheme.themeSource=smoke?'dark':preferences.get().theme;
    barWidth=preferredWidth();
    const saved=loadPosition();const area=saved?screen.getDisplayNearestPoint(saved).workArea:screen.getPrimaryDisplay().workArea;
    bar=createWindow('bar.html',barBounds(saved,area,barWidth));panel=createWindow('detail.html',{width:382,height:452});
    applyPin();
    bar.on('move',()=>{if(panel?.isVisible())panel.setBounds(popupBounds(bar.getBounds()));clearTimeout(moveTimer);moveTimer=setTimeout(reposition,250);});
    bar.on('close',event=>{if(!quitting){event.preventDefault();closePanel();bar.hide();}});
    panel.on('blur',()=>{if(quickEditing)closePanel();});
    panel.on('close',event=>{if(!quitting){event.preventDefault();closePanel();}});
    screen.on('display-removed',reposition);screen.on('display-metrics-changed',reposition);
    const icon=nativeImage.createFromPath(path.join(__dirname,'assets','tray.png'));tray=new Tray(icon);tray.setToolTip('Agent Monitor · 사용량 모니터');tray.on('click',()=>bar.isVisible()?(closePanel(),bar.hide()):show());tray.on('right-click',menu);
    await Promise.all([bar,panel].map(win=>win.webContents.isLoading()?new Promise(resolve=>win.webContents.once('did-finish-load',resolve)):Promise.resolve()));
    show();
    if(!smoke&&!verifyLive){await updater.load();unifiedUpdates.load();installing=!!updater.getState().pending;const recentResult=updater.getState().result;if(recentResult?.status==='success'&&Date.now()-Date.parse(recentResult.finishedAt)<60000){barProgressOpen=true;publishUpdate(updater.getState());completionTimer=setTimeout(()=>{barProgressOpen=false;publishUpdate(updater.getState());},3500);}void checkUpdates();void wslUpdates.refresh();void cliUpdates.refresh().catch(()=>{});releaseTimer=setInterval(()=>{void checkUpdates();void wslUpdates.refresh();void cliUpdates.refresh().catch(()=>{});},6*60*60*1000);updateTimer=setInterval(async()=>{try{const pending=updater.getState().pending;await updater.pollResult();const current=updater.getState();if(pending&&!current.pending&&!(current.result?.operationId===pending.operationId&&current.result.status==='success')){installing=false;void refresh();if(!refreshTimer)refreshTimer=setInterval(()=>void refresh(),60000);}}catch{}},2000);}
    hoverTimer=setInterval(()=>hoverStep(screen.getCursorScreenPoint()),80);
    if(smoke){clearInterval(hoverTimer);await runSmoke();}
    else if(verifyLive){
      clearInterval(hoverTimer);await refresh();if(state.error||!Array.isArray(state.snapshot?.providers))throw Error(state.error||'No live snapshot');
      const out=process.env.AGENT_MONITOR_SMOKE_DIR||path.join(__dirname,'work');fs.mkdirSync(out,{recursive:true});
      openPanel('claude',285);await new Promise(resolve=>setTimeout(resolve,200));
      fs.writeFileSync(path.join(out,'live-status.json'),JSON.stringify(state.snapshot,null,2));
      fs.writeFileSync(path.join(out,'live-bar.png'),await captureReady(bar));
      fs.writeFileSync(path.join(out,'live-detail.png'),await captureReady(panel));
      console.log('MONITOR_LIVE_OK');app.quit();
    }else if(!installing){void refresh();refreshTimer=setInterval(()=>void refresh(),60000);}
  }).catch(error=>{console.error(error);app.exit(1);});
}
app.on('before-quit',event=>{if(quitting)return;event.preventDefault();quitting=true;clearInterval(refreshTimer);clearInterval(updateTimer);clearInterval(releaseTimer);clearInterval(hoverTimer);clearTimeout(moveTimer);clearTimeout(completionTimer);clearTimeout(collapseTimer);savePosition();cliUpdates.close();unifiedUpdates.close();wslUpdates.close();failPending('앱 종료');tray?.destroy();void Promise.allSettled([stopBackend(),control.drain()]).finally(()=>app.quit());});
const smokeOptionalCli={on:false};
function smokeCliOptions(){
  const completed=new Set();
  let claudeBusy=true;
  const windows={id:'windows',name:'Windows',running:true};
  const stopped={id:'wsl:Fixture',name:'WSL · Fixture',running:false};
  const row=provider=>({provider,status:completed.has(provider)?'current':'available',method:'npm',
    currentVersion:completed.has(provider)?'2.0.0':'1.0.0',latestVersion:'2.0.0',path:'C:/fixture/'+provider});
  return {
    listTargets:async()=>[windows,stopped],
    command:async()=>({rows:[...['grok','claude','codex'].map(row),...(smokeOptionalCli.on?[row('gemini'),{provider:'agy',status:'manual',method:'manual',path:'C:/fixture/agy',currentVersion:'1.0.0',latestVersion:'1.2.0',message:'Antigravity 공식 안내에 따라 직접 업데이트하세요.'}]:[])]}),
    start:async file=>{
      const batch=JSON.parse(fs.readFileSync(file,'utf8'));
      for(const item of batch.items){
        item.previousVersion=item.currentVersion;
        if(item.provider==='claude'&&claudeBusy){item.status='blocked';item.retryable=true;item.message='작업 진행 중';claudeBusy=false;}
        else {completed.add(item.provider);item.status='updated';item.currentVersion=item.latestVersion;}
      }
      require('./update/cli-batch.cjs').writeState(file,{busy:false,items:batch.items});
      return process.pid;
    }
  };
}
async function smokeCliButtons(assert){
  await cliUpdates.refresh();
  const view=updates.webContents;
  const select=key=>'[data-cli-key="'+key+'"]';
  const click=selector=>view.executeJavaScript('document.querySelector('+JSON.stringify(selector)+').click()');
  const wait=async expression=>{
    for(let i=0;i<80;i++){if(await view.executeJavaScript(expression))return;await new Promise(r=>setTimeout(r,50));}
    assert.fail('CLI update UI condition timed out: '+expression);
  };
  await panel.webContents.executeJavaScript("document.querySelector('#manage-cli').click()");
  await wait("document.querySelector('#cli-section').open");
  await click(select('windows|codex|update'));
  await wait("document.querySelector('.cli-row[data-provider=codex]')?.dataset.status==='updated'");
  await wait("document.querySelector('#cli-run-all').textContent.includes('2')");
  assert.equal(await bar.webContents.executeJavaScript("document.getElementById('cli-updates').hidden"),false);
  await bar.webContents.executeJavaScript("document.getElementById('cli-updates').click()");

  await wait("document.querySelector('.cli-row[data-provider=claude]')?.dataset.status==='blocked' && document.querySelector('.cli-row[data-provider=grok]')?.dataset.status==='updated'");
  assert.equal(await bar.webContents.executeJavaScript("document.getElementById('cli-count').textContent"),'1');
  await bar.webContents.executeJavaScript("document.getElementById('cli-updates').click()");
  await wait("document.querySelector('.cli-row[data-provider=claude]')?.dataset.status==='updated'");
  assert.equal(await bar.webContents.executeJavaScript("document.getElementById('cli-updates').hidden"),true);
  await click(select('wsl:Fixture||refresh'));
  await wait("document.querySelectorAll('.cli-target')[1]?.querySelectorAll('.cli-row').length===3");
  // Optional providers appear in the same list only when the Gateway reports them.
  smokeOptionalCli.on=true;
  await click(select('windows||refresh'));
  await wait("document.querySelector('.cli-row[data-provider=gemini]')?.dataset.status==='available'&&document.querySelector('.cli-row[data-provider=agy]')?.dataset.status==='manual'");
  assert.equal(await view.executeJavaScript("document.querySelector('.cli-row[data-provider=agy] .cli-manual').textContent"),'Antigravity 공식 안내에 따라 직접 업데이트하세요.');
  assert.equal(await view.executeJavaScript("document.querySelector('[data-cli-key=\"windows|agy|update\"]')"),null);
  assert.equal(await bar.webContents.executeJavaScript("document.getElementById('cli-count').textContent"),'1');
  await click(select('windows|gemini|update'));
  await wait("document.querySelector('.cli-row[data-provider=gemini]')?.dataset.status==='updated'");
  assert.equal(await view.executeJavaScript("document.querySelector('.cli-row[data-provider=agy]').dataset.status"),'manual');
  smokeOptionalCli.on=false;
  await view.executeJavaScript("document.querySelector('#cli-section').open=false;window.scrollTo(0,0)");
}
async function runSmoke(){
  const assert=require('node:assert/strict');const out=process.env.AGENT_MONITOR_SMOKE_DIR||path.join(__dirname,'work');fs.mkdirSync(out,{recursive:true});const forcedDpi=Number(process.argv.find(arg=>arg.startsWith('--force-device-scale-factor='))?.split('=')[1]);
  try{
    assert.equal(bar.isAlwaysOnTop(),true);assert.equal(panel.isAlwaysOnTop(),true);await bar.webContents.executeJavaScript("document.querySelector('#pin').click()");await new Promise(r=>setTimeout(r,80));assert.equal(bar.isAlwaysOnTop(),false);assert.equal(panel.isAlwaysOnTop(),false);assert.equal(loadPosition().pinned,false);assert.equal(await bar.webContents.executeJavaScript("document.querySelector('#pin').getAttribute('aria-pressed')"),'false');togglePin();assert.equal(bar.isAlwaysOnTop(),true);assert.equal(panel.isAlwaysOnTop(),true);assert.equal(loadPosition().pinned,true);
    const now=new Date().toISOString();state={refreshing:false,error:null,snapshot:{generatedAt:now,providers:['grok','claude','codex'].map((provider,i)=>({provider,enabled:true,available:true,authenticated:true,account:{status:'authenticated',email:`${provider}@example.com`,organization:i===0?'Sample Team':null,source:'fixture',observedAt:now},version:'fixture',model:i===0?'grok-4.7':'auto',effort:i===0?'xhigh':'auto',quota:{state:i===1?'unknown':'available',usedPercent:i===1?undefined:i===0?89:13,remainingPercent:i===1?undefined:i===0?11:87,source:i===1?'unknown':'fixture',resetsAt:new Date(Date.now()+3600000).toISOString(),observedAt:now}})),jobs:[]}};broadcast();
    await new Promise(r=>setTimeout(r,180));
    assert.equal(await bar.webContents.executeJavaScript("document.querySelectorAll('[data-agent]:not([hidden])').length"),3);assert.equal(await bar.webContents.executeJavaScript("document.querySelectorAll('[data-agent]').length"),5);assert.ok(Math.abs(bar.getBounds().width-computeBarWidth(barExtra,0))<=(forcedDpi>1?4:0));
    state.snapshot.jobs=['grok','claude','codex'].map(provider=>({project:'sample-project',isolated:true,originalCwd:'C:/dev/sample-project',cwd:'C:/Temp/fixture/sample-project',status:'completed',providers:[{provider}]}));broadcast();
    for(const provider of ['grok','claude','codex']){openPanel(provider);await new Promise(r=>setTimeout(r,40));assert.equal(await panel.webContents.executeJavaScript("document.querySelector('.job-name').textContent"),'sample-project · 격리 작업');assert.match(await panel.webContents.executeJavaScript("document.querySelector('.job-name').title"),/C:\/dev\/sample-project[\s\S]*C:\/Temp\/fixture\/sample-project/);}
    fs.writeFileSync(path.join(out,'project-detail.png'),await captureReady(panel));closePanel();
    state.snapshot.providers[0].lastRun={jobId:'fixture',at:now,selection:{model:{value:'grok-4.7',source:'parent',reason:'작업 규모에 맞춤'},effort:{value:'xhigh',source:'configured'}},observation:null};
    state.snapshot.providers[1].lastRun={jobId:'fixture',at:now,selection:{model:{value:'claude-opus-5-5',source:'configured'}},observation:{model:{value:'claude-sonnet-5-5',source:'fixture',verified:true}}};broadcast();
    const settingText=provider=>(openPanel(provider),new Promise(r=>setTimeout(r,40)).then(()=>panel.webContents.executeJavaScript("[document.querySelector('#model').textContent,document.querySelector('#effort').textContent,document.querySelector('#model-detail').textContent,document.querySelector('#model').dataset.setting]")));
    let setting=await settingText('grok');assert.deepEqual(setting.slice(0,2),['grok-4.7','xhigh']);assert.match(setting[2],/작업 규모에 맞춤/);
    assert.equal(await panel.webContents.executeJavaScript("document.querySelector('#model-status').textContent"),'설정값 · 실제 확인 불가');
    setting=await settingText('claude');assert.equal(setting[0],'claude-sonnet-5-5');assert.equal(setting[3],'mismatch');
    assert.equal(await panel.webContents.executeJavaScript("document.querySelector('#model-requested').textContent"),'claude-opus-5-5 · 고정 설정');
    fs.writeFileSync(path.join(out,'selection-detail.png'),await captureReady(panel));
    setting=await settingText('codex');assert.equal(setting[0],'자동 선택');
    for(const p of state.snapshot.providers)delete p.lastRun;broadcast();closePanel();

    await bar.webContents.executeJavaScript("document.querySelector('[data-agent=grok]').dispatchEvent(new MouseEvent('mouseenter'))");
    await new Promise(r=>setTimeout(r,160));assert.equal(panel.isVisible(),true);assert.equal(selected,'grok');
    assert.match(await panel.webContents.executeJavaScript('document.body.innerText'),/89/);
    assert.equal(await panel.webContents.executeJavaScript("document.querySelector('#account').textContent"),'grok@example.com');assert.equal(await panel.webContents.executeJavaScript("document.querySelector('#organization').textContent"),'Sample Team');
    fs.writeFileSync(path.join(out,'bar.png'),await captureReady(bar));fs.writeFileSync(path.join(out,'detail.png'),await captureReady(panel));
    await bar.webContents.executeJavaScript("document.querySelector('[data-agent=claude]').dispatchEvent(new MouseEvent('mouseenter'))");await new Promise(r=>setTimeout(r,80));assert.match(await panel.webContents.executeJavaScript('document.body.innerText'),/확인 불가/);assert.equal(await panel.webContents.executeJavaScript("document.querySelector('#account').textContent"),'claude@example.com');
    state.snapshot.providers[1].quota={state:'available',usedPercent:93,remainingPercent:7,source:'fixture',selectedWindow:'five_hour',windows:[{id:'five_hour',label:'5시간',usedPercent:93,remainingPercent:7,resetsAt:new Date(Date.now()+3600000).toISOString()},{id:'seven_day',label:'주간',usedPercent:35,remainingPercent:65,resetsAt:new Date(Date.now()+86400000).toISOString()}]};
    state.snapshot.providers[1].quota.windows.push({id:'seven_day_fable',label:'주간 · Fable',usedPercent:0,remainingPercent:100,resetsAt:new Date(Date.now()+86400000).toISOString()});
    state.snapshot.providers[2].quota={state:'available',usedPercent:75,remainingPercent:25,source:'fixture',selectedWindow:'seven_day',windows:[{id:'five_hour',label:'5시간',usedPercent:13,remainingPercent:87,resetsAt:new Date(Date.now()+3600000).toISOString()},{id:'seven_day',label:'주간',usedPercent:75,remainingPercent:25,resetsAt:new Date(Date.now()+86400000).toISOString()}]};
    broadcast();await new Promise(r=>setTimeout(r,80));const details=await panel.webContents.executeJavaScript('document.body.innerText');assert.match(details,/93% 사용/);assert.match(details,/35% 사용/);assert.match(details,/5시간/);assert.match(details,/주간/);
    const dual=await bar.webContents.executeJavaScript("Object.fromEntries(['claude','codex'].map(name=>{const button=document.querySelector('[data-agent='+name+']');return [name,{values:[...button.querySelectorAll('.quota-number')].map(node=>[node.textContent,getComputedStyle(node).color]),title:button.title}]}))");
    assert.deepEqual(dual.claude.values,[['93%','rgb(237, 133, 140)'],['35%','rgb(138, 201, 180)'],['0%','rgb(180, 166, 245)']]);assert.match(dual.claude.title,/5시간 93% 사용 \/ 주간 전체 35% 사용 \/ 주간 Fable 0% 사용/);
    assert.deepEqual(dual.codex.values,[['13%','rgb(138, 201, 180)'],['75%','rgb(239, 201, 110)']]);assert.match(dual.codex.title,/5시간 13% 사용 \/ 주간 75% 사용/);
    fs.writeFileSync(path.join(out,'dual-bar.png'),await captureReady(bar));
    openPanel('claude');await new Promise(r=>setTimeout(r,60));
    assert.match(await panel.webContents.executeJavaScript("document.querySelector('[data-window=seven_day_fable]').innerText"),/0% 사용/);
    fs.writeFileSync(path.join(out,'fable-detail.png'),await captureReady(panel));
    assert.equal(await panel.webContents.executeJavaScript("document.querySelector('#credit-row').hidden"),true);
    state.snapshot.providers[2].quota.credits={balance:'1234.750000',hasCredits:true,unlimited:false};
    state.snapshot.providers[2].quota.creditFallback=true;
    broadcast();openPanel('codex');await new Promise(r=>setTimeout(r,60));
    assert.equal(await panel.webContents.executeJavaScript("document.querySelector('#credit-balance').innerText"),'1,234.75 · 크레딧 사용 가능');
    assert.match(await bar.webContents.executeJavaScript("document.querySelector('[data-agent=codex]').title"),/1,234.75/);
    openPanel('claude');
    for(const p of state.snapshot.providers){const model={grok:'grok-4.7',claude:'claude-sonnet-5-5',codex:'gpt-6-astra'}[p.provider];p.lastRun={jobId:'fixture',at:now,sessionId:'fixture-thread',turnId:'fixture-turn',selection:{model:{value:model,source:'parent'},effort:{value:'high',source:'parent'}},observation:{model:{value:model,source:'fixture',verified:true},effort:{value:'high',source:'fixture',verified:true}},executionSpeed:{requested:'standard',settingSource:'default',effective:p.provider==='codex'?'standard':null,effectiveVerified:p.provider==='codex',effectiveSource:'app_server.thread/start',threadId:'fixture-thread',turnId:'fixture-turn'}};}
    broadcast();
    for(const provider of ['grok','claude','codex']){
      openPanel(provider);await new Promise(r=>setTimeout(r,80));
      const layout=await panel.webContents.executeJavaScript("(()=>{const card=document.querySelector('.detail');return {speed:document.querySelector('#speed').textContent,status:document.querySelector('#speed-status').textContent,overflow:card.scrollWidth-card.clientWidth,wrapped:[...document.querySelectorAll('.setting')].every(row=>{const value=row.querySelector('.setting-value').getBoundingClientRect(),status=row.querySelector('.setting-status').getBoundingClientRect();return status.top>=value.bottom-1})}})()");
      assert.equal(layout.speed,'Standard');assert.equal(layout.status,provider==='codex'?'CLI 적용 확인':'설정값 · 실제 확인 불가');assert.ok(layout.overflow<=1);assert.equal(layout.wrapped,true);
      if(provider!=='grok')assert.equal(await panel.webContents.executeJavaScript("getComputedStyle(document.querySelector('#organization-row')).display"),'none');
      fs.writeFileSync(path.join(out,`settings-${provider}.png`),await captureReady(panel));
    }
    const codexRun=state.snapshot.providers[2].lastRun;
    state.snapshot.providers[2].lastRun={...codexRun,selection:{...codexRun.selection,model:{value:'gpt-6-astra-long-requested-model-identifier-that-wraps-across-several-lines',source:'parent'}},executionSpeed:{...codexRun.executionSpeed,requested:'fast'}};
    broadcast();openPanel('codex');await new Promise(r=>setTimeout(r,80));
    assert.equal(await panel.webContents.executeJavaScript("document.querySelector('#speed-compare').hidden"),false);
    assert.equal(await panel.webContents.executeJavaScript("document.querySelector('#speed-actual').textContent"),'Standard');
    assert.ok(await panel.webContents.executeJavaScript("document.querySelector('.detail').scrollWidth-document.querySelector('.detail').clientWidth<=1"));
    fs.writeFileSync(path.join(out,'settings-mismatch.png'),await captureReady(panel));
    state.snapshot.providers[2].lastRun={jobId:'fixture-new',at:now,model:null,effort:null,executionSpeed:null};broadcast();await new Promise(r=>setTimeout(r,80));
    assert.deepEqual(await panel.webContents.executeJavaScript("['model','effort','speed'].map(id=>document.getElementById(id).textContent)"),['확인 불가','확인 불가','확인 불가']);
    fs.writeFileSync(path.join(out,'settings-unknown.png'),await captureReady(panel));
    for(const p of state.snapshot.providers)delete p.lastRun;broadcast();openPanel('claude');await new Promise(r=>setTimeout(r,40));
    for(const [used,color] of [[70,'rgb(239, 201, 110)'],[95,'rgb(237, 133, 140)']]){state.snapshot.providers[1].quota.windows[2].usedPercent=used;broadcast();await new Promise(r=>setTimeout(r,30));assert.equal(await bar.webContents.executeJavaScript("getComputedStyle(document.querySelector('[data-agent=claude] [data-window=seven_day_fable]')).color"),color);assert.equal(await panel.webContents.executeJavaScript("getComputedStyle(document.querySelector('[data-window=seven_day_fable] b')).color"),color);}
    state.snapshot.providers[1].quota.windows.pop();broadcast();await new Promise(r=>setTimeout(r,30));assert.equal(await bar.webContents.executeJavaScript("document.querySelector('[data-agent=claude] [data-window=seven_day_fable]').textContent"),'—');assert.match(await panel.webContents.executeJavaScript("document.querySelector('[data-window=seven_day_fable]').innerText"),/확인 불가/);

    state.snapshot.providers[2].quota.stale=true;broadcast();await new Promise(r=>setTimeout(r,40));assert.deepEqual(await bar.webContents.executeJavaScript("[...document.querySelectorAll('[data-agent=codex] .quota-number')].map(node=>getComputedStyle(node).color)"),['rgb(145, 150, 170)','rgb(145, 150, 170)']);openPanel('codex');await new Promise(r=>setTimeout(r,30));assert.equal(await panel.webContents.executeJavaScript("document.querySelector('#account').textContent"),'codex@example.com');state.snapshot.providers[2].quota.stale=false;broadcast();await new Promise(r=>setTimeout(r,40));
    state.snapshot.providers[1].authenticated=false;state.snapshot.providers[1].account={status:'unauthenticated',email:'old@example.com'};broadcast();openPanel('claude');await new Promise(r=>setTimeout(r,30));assert.equal(await panel.webContents.executeJavaScript("document.querySelector('#account').textContent"),'로그인 필요');assert.equal(await panel.webContents.executeJavaScript("document.querySelector('#organization-row').hidden"),true);state.snapshot.providers[1].authenticated=true;state.snapshot.providers[1].account={status:'unknown',email:'old@example.com'};broadcast();await new Promise(r=>setTimeout(r,30));assert.equal(await panel.webContents.executeJavaScript("document.querySelector('#account').textContent"),'확인 불가');state.snapshot.providers[1].account={status:'authenticated',email:'claude@example.com',source:'fixture',observedAt:now};broadcast();
    const colors=await bar.webContents.executeJavaScript("Object.fromEntries([...document.querySelectorAll('[data-agent]')].map(b=>[b.dataset.agent,getComputedStyle(b.querySelector('b')).color]))");assert.equal(colors.grok,'rgb(239, 201, 110)');assert.equal(colors.claude,'rgb(237, 133, 140)');assert.equal(colors.codex,'rgb(138, 201, 180)');if(forcedDpi>1)assert.ok(Math.abs(bar.getBounds().width-460)<=8);else assert.equal(bar.getBounds().width,460);
    state.snapshot.providers[1].quota.usedPercent=100;broadcast();await new Promise(r=>setTimeout(r,50));assert.equal(await bar.webContents.executeJavaScript("document.querySelector('[data-agent=claude]').dataset.state"),'limited');
    for(const provider of ['grok','claude','codex']){openPanel(provider);const b=bar.getBounds(),p=panel.getBounds();if(forcedDpi>1)assert.ok(Math.abs(p.x+p.width/2-(b.x+b.width/2))<=1.5);else assert.equal(p.x+p.width/2,b.x+b.width/2);}
    for(const [percent,color] of [[0,'rgb(138, 201, 180)'],[69,'rgb(138, 201, 180)'],[70,'rgb(239, 201, 110)'],[89,'rgb(239, 201, 110)'],[90,'rgb(237, 133, 140)'],[100,'rgb(237, 133, 140)']]){
      for(const p of state.snapshot.providers)p.quota={state:'available',usedPercent:percent,remainingPercent:100-percent,stale:false,windows:[{id:'five_hour',label:'5시간',usedPercent:percent},{id:'seven_day',label:'주간',usedPercent:percent}]};broadcast();await new Promise(r=>setTimeout(r,40));
      for(const provider of ['grok','claude','codex']){
        assert.equal(await bar.webContents.executeJavaScript(`document.querySelector('[data-agent=${provider}] b').textContent`),`${percent}%`);
        assert.equal(await bar.webContents.executeJavaScript(`getComputedStyle(document.querySelector('[data-agent=${provider}] b')).color`),color);
        openPanel(provider);await new Promise(r=>setTimeout(r,20));assert.equal(await panel.webContents.executeJavaScript("getComputedStyle(document.querySelector('#fill')).backgroundColor"),color);
      }
    }
    state.snapshot.providers[0].quota={state:'unknown',usedPercent:null,remainingPercent:null,unavailableReason:'missing_percentage',note:'공식 Grok 응답에서 사용률 값이 제공되지 않았습니다.',stale:false};broadcast();openPanel('grok');await new Promise(r=>setTimeout(r,50));
    assert.equal(await bar.webContents.executeJavaScript("document.querySelector('[data-agent=grok] b').textContent"),'미제공');assert.equal(await panel.webContents.executeJavaScript("document.querySelector('#used').textContent"),'미제공');assert.match(await panel.webContents.executeJavaScript("document.querySelector('#notice').textContent"),/제공되지/);
    {
      // Optional Gemini (Google CLI) and Agy (Antigravity CLI): hidden by default, honest about unavailable quota.
      const evalBar=code=>bar.webContents.executeJavaScript(code),evalPanel=code=>panel.webContents.executeJavaScript(code),pause=ms=>new Promise(r=>setTimeout(r,ms));
      const defaults=state.snapshot.providers.length;assert.equal(defaults,3);const baseWidth=bar.getBounds().width;
      state.snapshot.providers.push(
        {provider:'gemini',enabled:true,available:true,authenticated:true,version:'fixture',account:{status:'authenticated',email:'gemini@example.com',source:'fixture',observedAt:now},quota:{state:'unknown',usedPercent:null,remainingPercent:null,source:'unavailable',stale:false,windows:[]}},
        {provider:'agy',enabled:true,available:true,authenticated:false,account:{status:'unauthenticated'},quota:{state:'unknown',usedPercent:null,remainingPercent:null,source:'unavailable',stale:false,windows:[]}});
      broadcast();await pause(200);
      assert.equal(await evalBar("document.querySelectorAll('[data-agent]:not([hidden])').length"),5);
      if(!(forcedDpi>1))assert.equal(bar.getBounds().width,computeBarWidth(barExtra,2));assert.ok(bar.getBounds().width>baseWidth);
      assert.deepEqual(await evalBar("['gemini','agy'].map(n=>document.querySelector('[data-agent='+n+'] .quota-number').textContent)"),['미제공','로그인']);
      assert.match(await evalBar("document.querySelector('[data-agent=gemini]').title"),/사용률 미제공/);assert.match(await evalBar("document.querySelector('[data-agent=agy]').title"),/로그인 필요/);
      assert.ok(await evalBar("(()=>{const bar=document.querySelector('.bar');return bar.scrollWidth<=bar.clientWidth+1})()"),'5-provider bar overflows');
      fs.writeFileSync(path.join(out,'bar-optional-providers.png'),await captureReady(bar));
      openPanel('gemini');await pause(60);
      assert.equal(await evalPanel("document.querySelector('#name').textContent"),'Gemini');assert.equal(await evalPanel("document.querySelector('#used').textContent"),'미제공');
      assert.match(await evalPanel("document.querySelector('#remaining').textContent"),/제공하지 않음/);assert.equal(await evalPanel("document.querySelector('#account').textContent"),'gemini@example.com');assert.equal(await evalPanel("document.querySelector('#fill').style.width"),'0%');
      fs.writeFileSync(path.join(out,'detail-gemini.png'),await captureReady(panel));
      openPanel('agy');await pause(60);
      assert.equal(await evalPanel("document.querySelector('#name').textContent"),'Antigravity');assert.equal(await evalPanel("document.querySelector('#connection').textContent"),'로그인 필요');assert.equal(await evalPanel("document.querySelector('#account').textContent"),'로그인 필요');
      state.snapshot.providers[3].quota={state:'available',usedPercent:40,remainingPercent:60,source:'fixture',stale:false,windows:[]};broadcast();await pause(60);
      assert.equal(await evalBar("document.querySelector('[data-agent=gemini] .quota-number').textContent"),'40%');
      state.snapshot.providers[4].available=false;broadcast();await pause(60);assert.equal(await evalBar("document.querySelector('[data-agent=agy] .quota-number').textContent"),'미설치');
      state.snapshot.providers.splice(3,2);broadcast();openPanel('grok');await pause(200);
      assert.equal(await evalBar("document.querySelectorAll('[data-agent]:not([hidden])').length"),3);if(!(forcedDpi>1))assert.equal(bar.getBounds().width,baseWidth);
    }
    const outside={x:-100000,y:-100000};hoverStep(outside,1000);const card=panel.getBounds();hoverStep({x:card.x+20,y:card.y+20},1200);assert.equal(panel.isVisible(),true);hoverStep(outside,1400);hoverStep(outside,1721);assert.equal(panel.isVisible(),false);
    const bounds=bar.getBounds();bar.setPosition(bounds.x+25,bounds.y+25);reposition();assert.deepEqual(loadPosition(),{x:bar.getBounds().x,y:bar.getBounds().y,pinned});
    const loginEntry=()=>menuTemplate().find(item=>item.type==='checkbox'&&item.label.startsWith('Windows 로그인 시 자동 실행'));const savedWindow=fs.readFileSync(settingsFile,'utf8'),savedBounds=bar.getBounds();
    assert.equal(fakeLogin.calls.length,0);assert.equal(loginEntry().checked,false);assert.equal(loginEntry().enabled,true);Menu.buildFromTemplate(menuTemplate());
    loginEntry().click();assert.deepEqual(fakeLogin.calls,[{path:'C:\\Fixture\\Agent Monitor\\Agent Monitor.exe',args:['"--data-dir=C:\\Fixture\\Agent Data"'],openAtLogin:true,enabled:true}]);assert.equal(loginEntry().checked,true);
    fakeLogin.approved=false;assert.equal(loginEntry().checked,false);assert.match(loginEntry().label,/Windows 시작 앱에서 꺼짐/);fakeLogin.approved=true;
    loginEntry().click();assert.equal(fakeLogin.entry,null);assert.equal(loginEntry().checked,false);
    const realSet=fakeLogin.set;fakeLogin.set=()=>{throw Error('fixture denied');};loginEntry().click();fakeLogin.set=realSet;assert.match(loginNotices.at(-1),/fixture denied/);assert.equal(loginEntry().checked,false);
    assert.equal(fs.readFileSync(settingsFile,'utf8'),savedWindow);assert.deepEqual(bar.getBounds(),savedBounds);
    await require('./smoke-settings.cjs').smokeControls({bar,panel,control,openPanel,closePanel,captureReady,out});
    openUpdates();await new Promise(resolve=>updates.webContents.isLoading()?updates.webContents.once('did-finish-load',resolve):resolve());
    await smokeCliButtons(assert);
    const fixtureUpdate={phase:'idle',installed:{version:'2.1.0',components:{gateway:'2.1.0',monitor:'1.0.9'}},currentComponents:{gateway:'2.1.0',monitor:'1.1.0'},selected:{version:'2.2.0',components:{gateway:'2.2.0',monitor:'1.1.0'},notes:{gateway:['<img src=x onerror=alert(1)>'],monitor:['업데이트 UI 확인']},publishedAt:now,size:164201607},history:[],localHistory:[],downloaded:false,checkedAt:now};
    const sendUpdate=async()=>{publishUpdate(fixtureUpdate);await new Promise(resolve=>setTimeout(resolve,220));};
    updates.webContents.send('update-state',fixtureUpdate);bar.webContents.send('update-state',updateUiState(fixtureUpdate));await new Promise(r=>setTimeout(r,80));
    assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#notes li').textContent"),'<img src=x onerror=alert(1)>');
    assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#notes img')"),null);
    assert.equal(await bar.webContents.executeJavaScript("document.querySelector('#updates').hidden"),false);
    fixtureUpdate.selected.notes.gateway=['Gateway 최신 릴리스 정보'];await sendUpdate();
    assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#current-release').textContent"),'2.1.0');
    assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#current-gateway').textContent"),'2.1.0');
    assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#current-monitor').textContent"),'1.1.0');
    assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#latest-release').textContent"),'2.2.0');
    assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#latest-gateway').textContent"),'2.2.0');
    assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#latest-monitor').textContent"),'1.1.0');
    assert.match(await updates.webContents.executeJavaScript("document.querySelector('#release-meta').textContent"),/ZIP 157 MB/);
    assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#changelog-disclosure').open"),false);
    assert.equal(await updates.webContents.executeJavaScript("document.querySelectorAll('#update').length"),1);
    assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#download, #install')"),null);
    if(forcedDpi>1){assert.ok(Math.abs(updates.getBounds().width-480)<=8);assert.ok(Math.abs(updates.getBounds().height-520)<=8);}else{assert.equal(updates.getBounds().width,480);assert.equal(updates.getBounds().height,520);}
    const scales=Number.isFinite(forcedDpi)&&forcedDpi>1?[1]:[1,1.25,1.5],dpr=[];
    for(const theme of ['light','dark']){
      nativeTheme.themeSource=theme;await new Promise(resolve=>setTimeout(resolve,100));
      assert.equal(await updates.webContents.executeJavaScript("matchMedia('(prefers-color-scheme: dark)').matches"),theme==='dark');
      for(const scale of scales){updates.webContents.setZoomFactor(scale);await new Promise(resolve=>setTimeout(resolve,110));
        const metrics=await updates.webContents.executeJavaScript("(()=>{const button=document.querySelector('#update').getBoundingClientRect();return {ratio:window.devicePixelRatio,overflow:document.documentElement.scrollWidth-document.documentElement.clientWidth,buttonBottom:button.bottom,viewportHeight:innerHeight}})()");assert.ok(metrics.overflow<=1,`${theme} ${scale} horizontal overflow: ${metrics.overflow}`);assert.ok(metrics.buttonBottom<=metrics.viewportHeight,`${theme} ${scale} update button clipped: ${metrics.buttonBottom} > ${metrics.viewportHeight}`);if(forcedDpi>1)assert.ok(Math.abs(metrics.ratio-forcedDpi)<.1,`Expected device scale ${forcedDpi}, saw ${metrics.ratio}`);dpr.push({theme,scale,ratio:metrics.ratio});
        const suffix=forcedDpi>1?`dpi${Math.round(forcedDpi*100)}`:String(Math.round(scale*100));fs.writeFileSync(path.join(out,`update-${theme}-${suffix}.png`),await captureReady(updates));
      }
    }
    updates.webContents.setZoomFactor(1);nativeTheme.themeSource='system';await new Promise(resolve=>setTimeout(resolve,80));
    fs.writeFileSync(path.join(out,'update-window.png'),await captureReady(updates));
    fixtureUpdate.installed.version='2.2.0';await sendUpdate();assert.match(await updates.webContents.executeJavaScript("document.querySelector('#status').textContent"),/최신 버전/);assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#update').disabled"),true);fixtureUpdate.installed.version='2.1.0';
    fixtureUpdate.error='GitHub 응답 확인 실패';await sendUpdate();assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#error-panel').hidden"),false);assert.match(await updates.webContents.executeJavaScript("document.querySelector('#error-panel').textContent"),/GitHub/);fs.writeFileSync(path.join(out,'update-error.png'),await captureReady(updates));fixtureUpdate.error=null;
    fixtureUpdate.phase='downloading';fixtureUpdate.progress={received:52428800,total:164201607};await sendUpdate();assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#progress').hidden"),false);assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#cancel').hidden"),false);assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#update').disabled"),true);
    if(forcedDpi>1)assert.ok(Math.abs(bar.getBounds().height-96)<=2);else assert.equal(bar.getBounds().height,96);
    assert.equal(await bar.webContents.executeJavaScript("document.querySelector('#update-progress').hidden"),false);
    assert.equal(await bar.webContents.executeJavaScript("document.querySelector('#update-cancel').hidden"),false);
    assert.match(await bar.webContents.executeJavaScript("document.querySelector('#update-percent').textContent"),/\d+%/);
    fs.writeFileSync(path.join(out,'bar-update-progress.png'),await captureReady(bar));
    fixtureUpdate.phase='preparing';fixtureUpdate.progress=null;await sendUpdate();assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#cancel').hidden"),false);assert.match(await updates.webContents.executeJavaScript("document.querySelector('#status').textContent"),/설치 준비/);
    assert.equal(await bar.webContents.executeJavaScript("document.querySelector('#update-meter').hasAttribute('value')"),false);
    fs.writeFileSync(path.join(out,'bar-update-preparing.png'),await captureReady(bar));
    fixtureUpdate.phase='installing';await sendUpdate();assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#cancel').hidden"),true);fixtureUpdate.phase='idle';
    fixtureUpdate.blocked='서명된 릴리스를 확인할 수 없습니다.';await sendUpdate();assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#update').disabled"),true);assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#error-panel').hidden"),false);fixtureUpdate.blocked=null;
    fixtureUpdate.result={status:'success',message:'Installed components updated.',backups:['C:/Temp/sample-project.backup']};await sendUpdate();assert.match(await updates.webContents.executeJavaScript("document.querySelector('#last-result').textContent"),/완료/);assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#recovery-details').open"),false);
    fixtureUpdate.result={status:'rollback_failed',message:'Automatic rollback incomplete.',backups:['C:/Temp/sample-project.backup']};await sendUpdate();
    assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#status').textContent"),'수동 복구 필요');assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#update').disabled"),true);
    assert.match(await updates.webContents.executeJavaScript("document.querySelector('#last-result').textContent"),/수동 복구 필요/);
    assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#recovery').hidden"),false);
    assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#recovery-details').open"),true);
    assert.match(await updates.webContents.executeJavaScript("document.querySelector('#recovery-action').textContent"),/수동으로 복구/);
    assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#recovery-paths li').textContent"),'C:/Temp/sample-project.backup');
    fs.writeFileSync(path.join(out,'update-rollback-failed.png'),await captureReady(updates));
    openUpdates('history');await new Promise(r=>setTimeout(r,40));assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#github-disclosure').open && document.querySelector('#local-disclosure').open"),true);
    fixtureUpdate.result=null;fixtureUpdate.error=null;fixtureUpdate.phase='idle';await sendUpdate();
    const wslFixture={available:true,status:'available',busy:false,targets:[{id:'Ubuntu',name:'Ubuntu',running:true,installed:true,version:'2.5.3',gatewayVersion:'2.5.3',latestVersion:'2.6.0',phase:'checked',canUpdate:true},{id:'Debian',name:'Debian',running:false,installed:null,phase:'stopped',canUpdate:false}]};
    updates.webContents.send('wsl-update-state',wslFixture);await new Promise(r=>setTimeout(r,80));
    await updates.webContents.executeJavaScript("document.querySelector('#wsl-section').open=true;document.querySelector('#wsl-section').scrollIntoView()");
    assert.equal(await updates.webContents.executeJavaScript("document.querySelector('[data-wsl-key=\"probe:Debian\"]').disabled"),false);
    assert.equal(await updates.webContents.executeJavaScript("document.querySelector('[data-wsl-key=\"update:Ubuntu\"]').disabled"),false);
    for(const theme of ['light','dark']){nativeTheme.themeSource=theme;for(const scale of scales){updates.webContents.setZoomFactor(scale);await new Promise(r=>setTimeout(r,100));assert.ok(await updates.webContents.executeJavaScript('document.documentElement.scrollWidth-document.documentElement.clientWidth<=1'));fs.writeFileSync(path.join(out,`wsl-${theme}-${Math.round(scale*100)}.png`),await captureReady(updates));}}
    wslFixture.busy=true;wslFixture.targets[0].phase='verifying';wslFixture.targets[0].progress={received:50,total:100,unit:'percent'};updates.webContents.send('wsl-update-state',wslFixture);await new Promise(r=>setTimeout(r,50));assert.match(await updates.webContents.executeJavaScript("document.querySelector('#wsl-targets').innerText"),/50%/);
    wslFixture.busy=false;wslFixture.targets[0].phase='checked';wslFixture.targets[0].progress={received:100,total:100,unit:'percent'};updates.webContents.send('wsl-update-state',wslFixture);updates.webContents.setZoomFactor(1);await new Promise(r=>setTimeout(r,80));assert.equal(await updates.webContents.executeJavaScript("document.querySelectorAll('#wsl-targets progress').length"),0);assert.doesNotMatch(await updates.webContents.executeJavaScript("document.querySelector('#wsl-targets').innerText"),/100%/);await updates.webContents.executeJavaScript("document.querySelector('#wsl-section').scrollIntoView()");fs.writeFileSync(path.join(out,'wsl-check-complete.png'),await captureReady(updates));
    for(const status of ['unavailable','disabled','empty']){updates.webContents.send('wsl-update-state',{available:status==='empty',status,targets:[],busy:false});await new Promise(r=>setTimeout(r,40));assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#wsl-targets').children.length"),0);}
    const combinedFixture={...fixtureUpdate,phase:'installing',progress:{received:55,total:100,unit:'percent'},barProgressOpen:true,updateAction:{available:true,active:true,canStart:false},unified:{active:true,status:'running',phase:'installing',currentTarget:'Ubuntu',message:'WSL · Ubuntu 업데이트 중',canCancel:true,targets:[{id:'Ubuntu',name:'WSL · Ubuntu',kind:'wsl',status:'running',version:'2.7.0',latestVersion:'2.7.1'},{id:'windows',name:'Windows Gateway · Monitor',kind:'windows',status:'ready',version:'2.7.0',latestVersion:'2.7.1'}]}};
    await updates.webContents.executeJavaScript("for(const node of document.querySelectorAll('details'))node.open=false;window.scrollTo(0,0)");
    for(const theme of ['light','dark']){nativeTheme.themeSource=theme;for(const scale of scales){updates.webContents.setZoomFactor(scale);updates.webContents.send('update-state',combinedFixture);bar.webContents.send('update-state',combinedFixture);await new Promise(r=>setTimeout(r,120));assert.ok(await updates.webContents.executeJavaScript('document.documentElement.scrollWidth-document.documentElement.clientWidth<=1'));assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#progress-label').textContent"),'55%');fs.writeFileSync(path.join(out,`unified-${theme}-${Math.round(scale*100)}.png`),await captureReady(updates));}}
    fs.writeFileSync(path.join(out,'bar-unified-progress.png'),await captureReady(bar));
    combinedFixture.phase='idle';combinedFixture.unified={...combinedFixture.unified,active:false,status:'partial',canCancel:false,message:'WSL 업데이트 완료 · Windows 작업 실행 중으로 설치 보류',targets:[{...combinedFixture.unified.targets[0],status:'completed'},{...combinedFixture.unified.targets[1],status:'blocked'}]};combinedFixture.updateAction.active=false;combinedFixture.updateAction.canStart=true;updates.webContents.setZoomFactor(1);updates.webContents.send('update-state',combinedFixture);bar.webContents.send('update-state',combinedFixture);await new Promise(r=>setTimeout(r,120));assert.equal(await updates.webContents.executeJavaScript("document.querySelector('#unified').dataset.tone"),'error');fs.writeFileSync(path.join(out,'unified-partial.png'),await captureReady(updates));
    fs.writeFileSync(path.join(out,'smoke.json'),JSON.stringify({passed:true,checks:['three agents','optional gemini/agy bar and detail','optional CLI manager rows','hover expands','unknown quota','panel crossing remains open','outside delay collapses','position persisted','login item fake API','updater light/dark and states','WSL absent/stopped/installed/progress states'],uiScaleEmulation:forcedDpi>1?{method:'Electron --force-device-scale-factor',factor:forcedDpi,observed:dpr}:{method:'Electron webContents.setZoomFactor',factors:scales,observed:dpr},stateDir}));console.log('MONITOR_SMOKE_OK');app.quit();
  }catch(error){console.error(error);app.exit(1);}
}

