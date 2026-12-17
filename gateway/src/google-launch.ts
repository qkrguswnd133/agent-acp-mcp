import fs from 'node:fs/promises';
import path from 'node:path';
import {home,resolveExecutable,isBatchCommand,type LaunchCommand} from './process.js';
import {resolveNpmLaunch,type OfficialNpmPackage} from './npm-launch.js';
import type {GoogleName} from './types.js';

export const geminiNpmPackage:OfficialNpmPackage={
  name:'@google/gemini-cli',binNames:['gemini'],label:'Gemini CLI',defaultMinimumNode:20
};
export const agyDefaultPath=process.platform==='win32'
  ?path.join(process.env.LOCALAPPDATA||path.join(home,'AppData','Local'),'agy','bin','agy.exe')
  :path.join(home,'.local','bin','agy');

export async function resolveGoogleExecutable(provider:GoogleName,env:NodeJS.ProcessEnv=process.env) {
  const explicit=provider==='gemini'?env.GEMINI_CLI:env.AGY_CLI;
  if(explicit){
    if(!path.isAbsolute(explicit))throw Error(provider+' CLI path must be absolute.');
    return (await fs.stat(explicit).catch(()=>undefined))?.isFile()?explicit:undefined;
  }
  return resolveExecutable(undefined,[provider],provider==='agy'?[agyDefaultPath]:[],env.PATH);
}

export async function googleLaunch(provider:GoogleName,selected:string):Promise<LaunchCommand>{
  const launch=provider==='gemini'?await resolveNpmLaunch(selected,geminiNpmPackage):selected;
  if(typeof launch==='string'&&isBatchCommand(launch))throw Error('Use a native executable or the official Gemini npm shim.');
  return launch;
}
