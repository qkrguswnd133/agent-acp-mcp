(()=>{
  'use strict';
  const api=window.monitor,model=window.ControlModel,byId=id=>document.getElementById(id);
  const views=[...document.querySelectorAll('[data-view]')];
  const target=byId('quick-target'), review=byId('quick-review'), message=byId('quick-message');
  const fields=['model','effort','speed'];
  const prefKeys=['theme','pinned','startup','showNames','showWeekly'];
  let view='usage',agent='grok',records=[],request=0,preview=null,writing=false;
  const selectedRecord=()=>records.find(row=>row.id===target.value);
  const setting=field=>model.key(agent,field.toUpperCase());
  const describe=error=>String(error?.message??'설정 요청에 실패했습니다.').replace(/^.*?Error: /,'').slice(0,240);
  function options(select,items,value){
    select.replaceChildren(...items.map(([key,label])=>new Option(label,key)));
    select.value=value;
  }
  function resetReview(){
    preview=null;review.textContent='변경 사항 확인';
    message.textContent='Windows · 선택한 앱의 설정만 변경합니다.';
  }
  function populate(){
    resetReview();
    const row=selectedRecord(),ok=row?.registered&&!row.error;
    byId('quick-fields').hidden=review.hidden=!ok;
    if(!ok){message.textContent=row?.error||'통합 설정에서 이 앱의 MCP를 등록하세요.';return;}
    for(const field of fields){
      const name=setting(field),spec=model.SPECS[name],input=byId('quick-'+field);
      input.parentElement.hidden=!spec;
      if(!spec)continue;
      const value=row.env[name]??spec.def;
      if(field==='model')input.value=value;
      else{
        const list=[...spec.values];
        if(!list.includes(value))list.unshift(value);
        options(input,list.map(key=>[key,model.valueLabel(name,key)]),value);
        input.disabled=list.length===1;
      }
    }
  }
  async function load(){
    const token=++request;
    records=[];target.replaceChildren();target.disabled=true;review.hidden=byId('quick-fields').hidden=true;
    message.textContent='등록된 앱 확인 중…';
    try{
      const result=await api.settingsRead('windows',false);
      if(token!==request||view!=='settings')return;
      records=result;
      const preferred=result.find(row=>row.registered&&!row.error&&!model.GROUPS.find(g=>g.provider===agent)?.records.includes(row.id))??result.find(row=>row.registered&&!row.error)??result[0];
      options(target,result.map(row=>[row.id,model.RECORD_LABELS[row.id]+(row.error?' · 확인 필요':row.registered?'':' · 미등록')]),preferred?.id);
      target.disabled=false;populate();
    }catch(error){if(token===request)message.textContent=describe(error);}
  }
  async function onReview(){
    const row=selectedRecord();
    if(!row||writing)return;
    if(!preview){
      const changes={},lines=[];
      for(const field of fields){
        const key=setting(field),spec=model.SPECS[key];
        if(!spec)continue;
        const val=byId('quick-'+field).value.trim(),previous=row.env[key]??spec.def;
        if(previous===val)continue;
        const error=model.validate(key,val);
        if(error){message.textContent=error;return;}
        changes[key]=val;
        lines.push(model.labelOf(key)+'  '+model.valueLabel(key,previous)+' → '+model.valueLabel(key,val));
      }
      if(!lines.length){message.textContent='변경한 설정이 없습니다.';return;}
      preview={id:row.id,revision:row.revision,changes};
      message.textContent=[model.RECORD_LABELS[row.id],...lines,'적용 후 이 앱의 MCP를 재연결하세요.'].join('\n');
      review.textContent='설정 저장';return;
    }
    const token=request;
    writing=true;
    const locked=[target,review,...fields.map(field=>byId('quick-'+field))];
    const wasDisabled=locked.map(el=>el.disabled);
    locked.forEach(el=>el.disabled=true);
    try{
      const updated=await api.settingsApply('windows',[preview]);
      if(token===request){records=updated;populate();message.textContent='저장했습니다. 적용하려면 MCP를 재연결하세요.';}
    }catch(error){if(token===request){resetReview();message.textContent=describe(error);}}
    finally{
      writing=false;
      locked.forEach((el,i)=>el.disabled=wasDisabled[i]);
      if(token!==request&&view==='settings')void load();
    }
  }
  function show(next){
    if(writing&&next!=='usage')return;
    view=next;request++;preview=null;
    for(const button of views){
      const active=button.dataset.view===view;
      button.setAttribute('aria-pressed',String(active));
      byId(button.dataset.view+'-view').hidden=!active;
    }
    document.querySelector('.detail').scrollTop=0;
    api.editingQuick(next!=='usage');
    if(view==='settings')void load();
  }
  function prefs(state){
    if(!state?.preferences)return;
    const p=state.preferences;
    for(const key of prefKeys){const input=byId(key);if(key==='theme')input.value=p[key];else input.checked=!!p[key];}
  }
  for(const key of prefKeys)byId(key).addEventListener('change',async event=>{
    const input=event.target;input.disabled=true;
    try{prefs({preferences:await api.savePreferences({[key]:key==='theme'?input.value:input.checked})});byId('preference-status').textContent='';}
    catch(error){byId('preference-status').textContent=describe(error);prefs(await api.state());}
    finally{input.disabled=false;}
  });
  for(const button of views)button.addEventListener('click',()=>show(button.dataset.view));
  for(const field of fields)byId('quick-'+field).addEventListener('input',resetReview);
  target.addEventListener('change',populate);review.addEventListener('click',onReview);
  byId('quick-edit').addEventListener('click',()=>api.openSettings(agent));
  byId('all-settings').addEventListener('click',()=>api.openSettings());
  api.onProvider(next=>{if(!next||agent!==next)show('usage');if(next)agent=next;});
  api.onState(prefs);api.state().then(value=>{prefs(value);if(value?.selected)agent=value.selected;});
})();
