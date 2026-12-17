'use strict';
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {BrowserWindow,ipcMain,nativeTheme}=require('electron');
const {createSettingsTransport}=require('./backend/settings-transport.cjs');

function createControl({gatewayRoot,monitorDirectory,known,smoke,verifyLive,blocked,applied,state,savePreferences,canOpen,canChangeAppearance}){
  let window,focusProvider,write;
  const transport=smoke?require('./smoke-settings.cjs').fixture():createSettingsTransport({gatewayRoot,monitorDirectory});
  const file=path.join(__dirname,'ui','control.html');
  const url=pathToFileURL(file).href;
  const owned=event=>!!window&&!window.isDestroyed()&&event.sender===window.webContents&&
    event.senderFrame===window.webContents.mainFrame&&event.senderFrame?.url===url;
  const check=event=>{if(!owned(event)||verifyLive)throw Error('설정 창에서 다시 시도하세요.');};
  const background=()=>nativeTheme.shouldUseDarkColors?'#20242e':'#f5f7fb';
  nativeTheme.on('updated',()=>{if(window&&!window.isDestroyed())window.setBackgroundColor(background());});
  function open(provider){
    if(!canOpen())return;
    focusProvider=known.includes(provider)?provider:undefined;
    if(!window||window.isDestroyed()){
      const win=window=new BrowserWindow({
        width:930,height:790,minWidth:590,minHeight:550,title:'Agent Monitor 설정',show:false,
        backgroundColor:background(),autoHideMenuBar:true,
        webPreferences:{preload:path.join(__dirname,'preload.cjs'),nodeIntegration:false,contextIsolation:true,sandbox:true}
      });
      win.setMenu(null);
      win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
      win.webContents.on('will-navigate',event=>event.preventDefault());
      win.on('close',event=>{if(write)event.preventDefault();});
      win.on('closed',()=>{if(window===win)window=null;});
      win.once('ready-to-show',()=>{if(!win.isDestroyed()){win.show();win.focus();}});
      void win.loadFile(file);
    }else{
      if(window.isMinimized())window.restore();
      window.show();window.focus();
      if(focusProvider)window.webContents.send('settings-focus',focusProvider);
    }
  }
  ipcMain.on('open-settings',(event,provider)=>{if(canOpen(event))open(provider);});
  ipcMain.handle('settings-targets',event=>{check(event);return transport.targets();});
  ipcMain.handle('settings-read',(event,target,start)=>{
    if(verifyLive||target!=='windows'||start===true||!canChangeAppearance(event))check(event);
    if(write)throw Error('설정을 저장하고 있습니다.');
    return transport.read(target,start===true);
  });
  ipcMain.handle('settings-apply',async(event,target,edits)=>{
    if(target==='windows'&&canChangeAppearance(event)&&!verifyLive){
      // The hover panel may change only a registered app's execution fields.
      const item=Array.isArray(edits)&&edits.length===1?edits[0]:null;
      const prefix=String(state().selected).toUpperCase()+'_';
      if(!item||item.register||!item.changes||Object.keys(item.changes).some(k=>!['MODEL','EFFORT','SPEED'].some(field=>k===prefix+field)))
        throw Error('빠른 설정에서 변경할 수 없는 항목입니다.');
    }else check(event);
    if(write||blocked())throw Error('설정 저장 또는 업데이트가 진행 중입니다. 끝난 후 다시 시도하세요.');
    if(!Array.isArray(edits)||edits.length<1||edits.length>2||Buffer.byteLength(JSON.stringify(edits))>60*1024)throw Error('변경할 설정을 확인하세요.');
    write=Promise.resolve().then(()=>transport.apply(target,edits));
    try{
      const records=await write;
      // A status refresh cannot undo a successful configuration write.
      try{applied(target);}catch{}
      return records;
    }finally{write=undefined;}
  });
  ipcMain.handle('preferences-save',(event,patch)=>{
    if(verifyLive||(!owned(event)&&!canChangeAppearance(event)))throw Error('허용되지 않은 설정 요청입니다.');
    return savePreferences(patch);
  });
  return {
    clearFixture:()=>smoke?transport.clear():undefined,
    open,owned,busy:()=>!!write,drain:()=>write?.catch(()=>{})??Promise.resolve(),
    state:()=>({...state(),focusProvider}),getWindow:()=>window,
    broadcast(){if(window&&!window.isDestroyed())window.webContents.send('state',state());}
  };
}
module.exports={createControl};
