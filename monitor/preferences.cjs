'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const providers=['grok','claude','codex','gemini','agy'];

function validatePreferences(patch){
  if(!patch||typeof patch!=='object'||Array.isArray(patch))throw Error('표시 설정을 확인하세요.');
  const checked={};
  for(const [k,v] of Object.entries(patch)){
    if(k==='theme'&&['system','light','dark'].includes(v))checked.theme=v;
    else if(['pinned','startup','showNames','showWeekly'].includes(k)&&typeof v==='boolean')checked[k]=v;
    else if(k==='visible'&&Array.isArray(v)&&v.length<=providers.length&&v.every(x=>providers.includes(x))){
      checked.visible=providers.filter(p=>v.includes(p));
    }else throw Error('지원하지 않는 표시 설정입니다.');
  }
  return checked;
}
function createPreferences(dir){
  const file=path.join(dir,'appearance.json');
  let data={theme:'system',showNames:true,showWeekly:true,visible:providers.slice()};
  try{
    const stored=validatePreferences(JSON.parse(fs.readFileSync(file,'utf8')));
    for(const key of Object.keys(data))if(Object.hasOwn(stored,key))data[key]=stored[key];
  }catch{/* Missing or malformed preferences must not prevent launch. */}
  return {
    get:()=>({...data,visible:data.visible.slice()}),
    save(patch){
      const clean=validatePreferences(patch);
      // The window placement and the OS login entry each have their own source of truth.
      delete clean.pinned;delete clean.startup;
      if(!Object.keys(clean).length)return;
      const next={...data,...clean},tmp=file+'.'+randomUUID()+'.tmp';
      try{
        fs.writeFileSync(tmp,JSON.stringify(next,null,2)+'\n',{flag:'wx',mode:0o600});
        fs.renameSync(tmp,file);data=next;
      }catch{
        try{fs.unlinkSync(tmp);}catch{}
        throw Error('모니터 표시 설정을 저장할 수 없습니다.');
      }
    }
  };
}

// The bar can be reduced to the settings, updates and pin controls.
function displayWidth(width,options,snapshot,extra){
  const optional=(snapshot?.providers??[]).filter(p=>['gemini','agy'].includes(p.provider)&&p.enabled&&options.visible.includes(p.provider));
  let result=width(extra,optional.length);
  const slots={grok:76,claude:166,codex:118};
  for(const [name,amount] of Object.entries(slots)){
    if(!options.visible.includes(name))result-=amount;
    else{
      if(!options.showNames)result-=name==='grok'?27:36;
      if(!options.showWeekly)result-=name==='claude'?53:name==='codex'?23:0;
    }
  }
  if(!options.showNames)result-=optional.length*23;
  // Reserve readable space for update stages and cancellation in the compact layout.
  return Math.max(108+extra,result);
}
module.exports={validatePreferences,createPreferences,displayWidth};
