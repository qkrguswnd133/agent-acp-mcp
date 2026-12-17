import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {applyAppSettings,readAppSettings,type AppEdit,type AppOptions} from './app-settings.js';
import {isDelegatedProcess} from './process.js';
import {installationStateDirectory} from './state-paths.js';

const MAX_REQUEST=64*1024;
const messages={
  CONFIG_INPUT:'Use agent-acp settings list --json or pipe a JSON object with an edits array to agent-acp settings apply --json (64 KiB maximum).',
  CONFIG_DELEGATED:'A delegated session cannot change Gateway settings.',
  CONFIG_STALE:'The file changed after it was read. Read the settings again before applying changes.',
  CONFIG_BUSY:'A settings write or Gateway update is in progress. Check its result before retrying.',
  CONFIG_INVALID:'Check the configuration format, app identifier and allowed settings.',
  CONFIG_UNSAFE:'The configuration path is unsafe. Check the file and its parent directories.',
  CONFIG_IO:'Check configuration file permissions and reload settings to verify the result.',
  CONFIG_ROLLBACK:'Settings recovery failed. Check the configuration backup before making further changes.'
};
type Code=keyof typeof messages;
type Lock=(stateRoot:string)=>Promise<()=>Promise<void>>;
interface Inputs {
  stdin:AsyncIterable<Buffer|string>;
  read:typeof readAppSettings;
  apply:typeof applyAppSettings;
  lock:Lock;
  delegated:boolean;
}
function failure(code:Code){return {status:'error' as const,errorCode:code,error:messages[code]};}

// No file paths, credentials or setting values in argv, diagnostics or the shell.
async function readEdits(input:Inputs['stdin']):Promise<AppEdit[]|null>{
  const chunks:Buffer[]=[];
  let bytes=0;
  for await(const chunk of input){
    const part=Buffer.isBuffer(chunk)?chunk:Buffer.from(chunk);
    bytes+=part.length;
    if(bytes>MAX_REQUEST)return null;
    chunks.push(part);
  }
  try{
    const payload=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
    if(!payload||Object.keys(payload).length!==1||!Array.isArray(payload.edits)||payload.edits.length!==1)return null;
    const [edit]=payload.edits;
    if(!edit||!['codex','claude-cli','grok','gemini','agy'].includes(edit.id)||
      typeof edit.revision!=='string'||!edit.changes||typeof edit.changes!=='object'||Array.isArray(edit.changes)||
      Object.keys(edit).some(k=>!['id','revision','changes','register'].includes(k))||
      (edit.register!==undefined&&typeof edit.register!=='boolean'))return null;
    return payload.edits;
  }catch{return null;}
}

export async function handleSettingsCommand(argv:string[],options:AppOptions,io:Inputs){
  const [action]=argv;
  if(!['list','apply'].includes(action)||argv.length>2||(argv.length===2&&argv[1]!=='--json'))return failure('CONFIG_INPUT');
  try{
    if(action==='list')return {status:'ok' as const,records:await io.read(options)};
    if(io.delegated)return failure('CONFIG_DELEGATED');
    if(io.stdin===process.stdin&&process.stdin.isTTY)return failure('CONFIG_INPUT');
    const edits=await readEdits(io.stdin);
    if(!edits)return failure('CONFIG_INPUT');
    const state=installationStateDirectory(options.gatewayRoot,{platform:'linux',env:options.env,home:options.home});
    // Only hold the updater lock while committing a complete request.
    const release=await io.lock(state).catch(()=>null);
    if(!release)return failure('CONFIG_BUSY');
    try{return {status:'ok' as const,records:await io.apply(options,edits)};}
    finally{await release();}
  }catch(error){
    const code=(error as NodeJS.ErrnoException)?.code;
    return failure(code&&Object.hasOwn(messages,code)?code as Code:'CONFIG_IO');
  }
}

export async function runSettingsMain(argv:string[],lock:Lock){
  const gatewayRoot=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
  const result=await handleSettingsCommand(argv,{gatewayRoot,nodePath:process.execPath,platform:'linux'},{
    stdin:process.stdin,read:readAppSettings,apply:applyAppSettings,lock,delegated:isDelegatedProcess()
  });
  if(result.status==='error')process.exitCode=1;
  process.stdout.write(JSON.stringify(result)+'\n');
  return result;
}
