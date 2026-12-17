'use strict';
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {pathToFileURL}=require('node:url');
const assert=require('node:assert/strict');
const {app}=require('electron');

function fixture(){
  // Use real parsers and transaction logic, with no access to host credentials or CLI installations.
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'monitor-settings-check-'));
  const root=app.isPackaged?path.resolve(path.dirname(process.execPath),'..','Agent ACP MCP'):path.resolve(__dirname,'..','gateway');
  const opts={home,env:{},platform:'win32',nodePath:path.join(home,'bin','node.exe'),gatewayRoot:root};
  const module=()=>import(pathToFileURL(path.join(root,'dist','src','app-settings.js')).href);
  const seed=async()=>{
    const current=path.join(home,'AppData','Local','Claude-Data','claude_fixture');
    const old=path.join(home,'AppData','Local','Packages','Claude_fixture','LocalCache','Roaming','Claude');
    for(const folder of [current,old])await fs.promises.mkdir(folder,{recursive:true});
    await fs.promises.writeFile(path.join(current,'claude_desktop_config.json'),'{}');
    const store=await module(),list=await store.readAppSettings(opts);
    assert.equal(list.find(row=>row.id==='claude-desktop').path,path.join(current,'claude_desktop_config.json'));
    const initial={'codex':{CLAUDE_EFFORT:'high'},'claude-desktop':{CODEX_MODEL:'gpt-6-astra',CODEX_EFFORT:'high',GROK_EFFORT:'xhigh'},'claude-cli':{CODEX_EFFORT:'medium',GROK_EFFORT:'high'}};
    for(const row of list)if(initial[row.id])await store.applyAppSettings(opts,[{id:row.id,revision:row.revision,changes:initial[row.id],register:true}]);
    return store;
  };
  let ready;
  return {
    targets:async()=>[{id:'windows',name:'Windows',running:true},{id:'wsl:Test',name:'WSL · Test',running:false}],
    async read(target,start){
      assert.equal(target,'windows');assert.equal(start,false);
      return (await (ready??=seed())).readAppSettings(opts);
    },
    async apply(target,edits){assert.equal(target,'windows');return (await ready).applyAppSettings(opts,edits);},
    async clear(){
      if(path.dirname(home)===os.tmpdir()&&path.basename(home).startsWith('monitor-settings-check-'))
        await fs.promises.rm(home,{recursive:true,force:true});
    }
  };
}
async function smokeControls({bar,panel,control,openPanel,closePanel,captureReady,out}){
  const tick=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  const until=async(check,label)=>{
    const start=Date.now();
    while(!await check()){
      if(Date.now()-start>12000)throw Error('Monitor settings smoke timed out: '+label);
      await tick(60);
    }
  };
  const winScript=(win,script)=>win.webContents.executeJavaScript(script);
  await winScript(bar,"document.querySelector('#settings').click()");
  await until(()=>!!control.getWindow(),'open settings from bar');
  const win=control.getWindow(),run=script=>winScript(win,script);
  const sel=name=>'[data-f="'+name+'"]';
  const find=name=>'document.querySelector('+JSON.stringify(sel(name))+')';
  const click=async name=>{await until(()=>run('!!'+find(name)+' && !'+find(name)+'.disabled'),name);await run(find(name)+'.click()');};
  const shot=async name=>{
    await tick(200);
    assert.equal(await run('document.documentElement.scrollWidth<=document.documentElement.clientWidth+1'),true);
    fs.writeFileSync(path.join(out,name+'.png'),await captureReady(win));
  };
  try{
    await until(()=>!win.webContents.isLoading(),'ready');
    await until(()=>run("document.querySelectorAll('.choice').length===5 && !!document.querySelector('.registered')"),'five apps and registration');
    await click('picker');await click('grp:claude');await click('nav:codex');
    await click('theme:dark');
    await until(()=>run("matchMedia('(prefers-color-scheme:dark)').matches"),'dark mode');
    assert(await run("document.querySelector('.location code')?.title.includes('Claude-Data')"));
    await shot('control-desktop');
    await click('compare-open');await click('all:cli');await click('compare-cancel');
    await click('scope:both');await click('all:desktop');await click('pick:CODEX_EFFORT:cli');
    await shot('control-compare');await click('review-sync');await shot('control-review');await click('confirm-sync');
    await until(()=>run(find('scope:both')+"?.getAttribute('aria-pressed')==='true' && document.querySelector('.sync-signal')?.innerText.includes('일치')"),'joint save');
    const read=()=>run("window.monitor.settingsRead('windows')");
    const checkPair=async()=>{
      const rows=(await read()).filter(row=>row.id.startsWith('claude-'));
      assert.equal(rows.length,2);
      assert.match(rows.find(row=>row.id==='claude-desktop').path,/Claude-Data[\\/]claude_fixture[\\/]claude_desktop_config\.json$/);
      for(const {env} of rows){
        assert.equal(env.CODEX_MODEL,'gpt-6-astra');
        assert.equal(env.CODEX_EFFORT,'medium');
        assert.equal(env.GROK_EFFORT,'xhigh');
      }
    };
    await checkPair();
    await click('seg:CODEX_SPEED:fast');await click('review');await click('save');
    await until(()=>run("!!document.querySelector('.notice.ok') || !document.querySelector('[data-f=save]')"),'save');
    await until(async()=>!control.busy()&&(await read()).filter(row=>row.id.startsWith('claude-')&&row.env.CODEX_SPEED==='fast').length===2,'joint edit');
    await checkPair();
    await click('theme:light');await click('scope:cli');await click('raw');await shot('control-file');await click('raw-cancel');
    await click('picker');await click('grp:gemini');await click('register');await click('confirm-register');
    await until(()=>run("!document.querySelector('[data-f=confirm-register]') && !!document.querySelector('.registered')"),'registration ready');
    assert((await read()).some(row=>row.id==='gemini'&&row.registered));
    await click('nav:monitor');await shot('control-monitor');
    await click('theme:system');
    assert.equal(await winScript(bar,"window.monitor.settingsRead('windows').then(()=>false,()=>true)"),true);
    openPanel('codex');await tick(120);
    const quick=script=>winScript(panel,script);
    await quick("document.querySelector('[data-view=settings]').click()");
    await until(()=>quick("!document.querySelector('#quick-fields').hidden"),'quick editor');
    await quick("document.querySelector('#quick-model').value='test-model';document.querySelector('#quick-review').click()");
    assert.equal(await quick("document.querySelector('#quick-review').innerText"),'설정 저장');
    await quick("document.querySelector('#quick-review').click()");
    await until(()=>quick("document.querySelector('#quick-message').textContent.includes('저장했습니다')"),'quick apply');
    await quick("document.querySelector('[data-view=appearance]').click();document.querySelector('#showNames').click()");
    await until(()=>winScript(bar,"document.body.classList.contains('icons-only')"),'compact bar');
    await quick("document.querySelector('#showNames').click()");
    await until(()=>winScript(bar,"!document.body.classList.contains('icons-only')"),'restore bar');
    console.log('SETTINGS_E2E_OK');
  }catch(error){
    console.error('Control state',await run('document.body.innerText.slice(-500)').catch(()=>'closed'));
    throw error;
  }finally{await control.drain();closePanel();win.destroy();await control.clearFixture();}
}
module.exports={fixture,smokeControls};
