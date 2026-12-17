import {parseTOML,type AST} from 'toml-eslint-parser';
import {applyEdits,modify,parseTree,type Node,type ParseError} from 'jsonc-parser';

type Changes=Record<string,string|null>;
type Launch={command:string;args:string[]};
interface Document {
  registered:boolean;
  command?:string;
  firstArg?:string;
  remote:boolean;
  env:Record<string,unknown>;
  edit:(changes:Changes,launch:Launch)=>string;
}
const invalid=()=>new Error('Unsupported agent configuration format.');
const quoted=(value:string)=>JSON.stringify(value);
const lines=(text:string)=>text.includes('\r\n')?'\r\n':'\n';

// Never reserialize an entire user file. In particular, ~/.claude.json can
// contain large history graphs, credentials and numbers outside JS precision.
function jsonDocument(text:string):Document{
  const errors:ParseError[]=[];
  const root=parseTree(text,errors,{disallowComments:true,allowTrailingComma:false});
  if(errors.length||root?.type!=='object')throw invalid();
  function object(node:Node|undefined){
    const fields=new Map<string,Node>();
    if(!node)return fields;
    if(node.type!=='object')throw invalid();
    for(const entry of node.children??[]){
      const [key,value]=entry.children??[];
      if(!key||!value||fields.has(key.value))throw invalid();
      fields.set(key.value,value);
    }
    return fields;
  }
  const servers=object(object(root).get('mcpServers'));
  const agent=object(servers.get('agent'));
  const fields=object(agent.get('env'));
  const env=Object.create(null) as Document['env'];
  for(const [key,node] of fields)env[key]=node.type==='string'?node.value:null;
  const registered=servers.has('agent');
  const args=agent.get('args');
  const command=agent.get('command')?.value,firstArg=args?.type==='array'?args.children?.[0]?.value:undefined;
  const remote=['url','httpUrl','serverUrl'].some(k=>agent.has(k));
  return {registered,env,command,firstArg,remote,edit(changes,launch){
    const prefix=['mcpServers','agent'];
    const eol=lines(text);
    const indent=/\n([ \t]+)"/.exec(text)?.[1]??'  ';
    const options={formattingOptions:{eol,insertSpaces:!indent.includes('\t'),tabSize:Math.min(indent.length,8)}};
    if(!registered){
      const initial=Object.fromEntries(Object.entries(changes).filter(([,value])=>value!==null));
      return applyEdits(text,modify(text,prefix,{...launch,env:initial},options));
    }
    let updated=text;
    for(const [key,value] of Object.entries(changes)){
      if(value===env[key]||value===null&&!fields.has(key))continue;
      const edits=modify(updated,[...prefix,'env',key],value??undefined,
        value===null||fields.has(key)?{}:options);
      updated=applyEdits(updated,edits);
    }
    return updated;
  }};
}

const keys=(key:AST.TOMLKey)=>key.keys.map(k=>k.type==='TOMLBare'?k.name:k.value);
const isPrefix=(a:(string|number)[],b:string[])=>a.length<=b.length&&a.every((s,i)=>s===b[i]);

// Traverse parsed key paths, never apparent headers inside TOML multiline
// strings, arrays, inline comments or a similarly named project section.
function tomlDocument(text:string):Document{
  const program=parseTOML(text,{tomlVersion:'1.1'});
  const target=['mcp_servers','agent','env'];
  const fields=new Map<string,AST.TOMLKeyValue>();
  const env=Object.create(null) as Document['env'];
  const eol=lines(text);
  let registered=false;
  let command:string|undefined,firstArg:string|undefined,remote=false;
  let envTable:AST.TOMLTable|undefined;
  let inline:AST.TOMLInlineTable|undefined;
  let inlineParent=false;
  function visit(entry:AST.TOMLKeyValue,prefix:(string|number)[]){
    const segments=[...prefix,...keys(entry.key)];
    if(!isPrefix(segments.slice(0,3),target)){
      if(segments[0]==='mcp_servers'&&segments[1]==='agent'){
        registered=true;
        if(segments.length===3){
          const field=segments[2];
          if(field==='url'||field==='httpUrl'||field==='serverUrl')remote=true;
          if(field==='command'&&entry.value.type==='TOMLValue'&&entry.value.kind==='string')command=entry.value.value;
          if(field==='args'&&entry.value.type==='TOMLArray'){
            const arg=entry.value.elements[0];
            if(arg?.type==='TOMLValue'&&arg.kind==='string')firstArg=arg.value;
          }
        }
      }
      return;
    }
    if(segments.length>=2)registered=true;
    if(segments.length<=3){
      if(entry.value.type!=='TOMLInlineTable')throw invalid();
      if(segments.length===3)inline=entry.value;
      else inlineParent=true;
      for(const sub of entry.value.body)visit(sub,segments);
      return;
    }
    if(segments.length!==4||typeof segments[3]!=='string'||fields.has(segments[3]))throw invalid();
    const key=segments[3];
    fields.set(key,entry);
    env[key]=entry.value.type==='TOMLValue'&&entry.value.kind==='string'?entry.value.value:null;
  }
  for(const entry of program.body[0].body){
    if(entry.type==='TOMLKeyValue'){visit(entry,[]);continue;}
    const p=entry.resolvedKey;
    if(p[0]!=='mcp_servers')continue;
    if(entry.kind==='array'&&(p.length===1||p[1]==='agent'))throw invalid();
    if(p[1]==='agent')registered=true;
    if(p[1]==='agent'&&p[2]==='env'){
      if(p.length!==3)throw invalid();
      envTable=entry;
    }
    for(const kv of entry.body)visit(kv,p);
  }
  return {registered,env,command,firstArg,remote,edit(changes,launch){
    const patches:{start:number;end:number;value:string}[]=[];
    const extra:string[]=[];
    for(const [key,value] of Object.entries(changes)){
      const old=fields.get(key);
      if(!old){
        if(value!==null)extra.push(key+' = '+quoted(value));
        continue;
      }
      if(value===env[key]&&value!==null)continue;
      if(value!==null){
        patches.push({start:old.value.range[0],end:old.value.range[1],value:quoted(value)});
      }else{
        if(old.parent.type==='TOMLInlineTable'&&!inline)throw invalid();
        patches.push({start:old.range[0],end:old.range[1],value:''});
      }
    }
    if(!registered){
      if(inlineParent)throw invalid();
      const section=['[mcp_servers.agent]','command = '+quoted(launch.command),'args = '+JSON.stringify(launch.args)];
      if(extra.length)section.push('','[mcp_servers.agent.env]',...extra);
      return append(text,section,eol);
    }
    if(inline){
      // Additions/removals require separator changes. Retain all other entries
      // as source slices. Reject commented structural edits rather than lose notes.
      if(extra.length||Object.values(changes).includes(null)){
        const [start,end]=inline.range;
        if(program.comments.some(c=>c.range[0]>start&&c.range[0]<end))throw invalid();
        const members:string[]=[];
        for(const [key,kv] of fields){
          const value=Object.hasOwn(changes,key)?changes[key]:undefined;
          if(value===null)continue;
          members.push(value===undefined?text.slice(...kv.range):text.slice(kv.range[0],kv.value.range[0])+quoted(value));
        }
        return text.slice(0,start)+'{ '+[...members,...extra].join(', ')+' }'+text.slice(end);
      }
    }else if(extra.length){
      if(inlineParent)throw invalid();
      if(envTable){
        const pos=text.indexOf('\n',envTable.range[1]);
        const offset=pos<0?text.length:pos+1;
        const lead=pos<0?eol:'';
        patches.push({start:offset,end:offset,value:lead+extra.join(eol)+eol});
      }else if(fields.size){
        // Dotted env.KEY assignments cannot be followed by an explicit table.
        const kv=fields.values().next().value!;
        const last=kv.key.keys[kv.key.keys.length-1];
        const prefix=text.slice(kv.range[0],last.range[0]);
        patches.push({start:kv.range[0],end:kv.range[0],value:extra.map(line=>prefix+line).join(eol)+eol});
      }else{
        patches.push({start:text.length,end:text.length,value:append(text,['[mcp_servers.agent.env]',...extra],eol).slice(text.length)});
      }
    }
    let updated=text;
    for(const p of patches.sort((a,b)=>b.start-a.start||b.end-a.end))updated=updated.slice(0,p.start)+p.value+updated.slice(p.end);
    return updated;
  }};
}
function append(text:string,section:string[],eol:string){
  return text+(text.length?(text.endsWith('\n')?eol:eol+eol):'')+section.join(eol)+eol;
}

/** Internal document, including opaque values. Return only allowlisted keys over IPC. */
export function parseAppDocument(text:string,format:'json'|'toml'):Document{
  try{return format==='json'?jsonDocument(text):tomlDocument(text);}
  catch{throw invalid();}
}
