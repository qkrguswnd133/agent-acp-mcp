import path from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';

const run=promisify(execFile);

// Only return profile hints from the Desktop app in this Windows session.
// Never return renderer command lines or accept an executable supplied by MCP.
const query=String.raw`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$session=[Diagnostics.Process]::GetCurrentProcess().SessionId
$dirs=@(Get-CimInstance Win32_Process -Filter "Name='claude.exe' AND SessionId=$session" -Property ExecutablePath,CommandLine | ForEach-Object {
  if ($_.ExecutablePath -match '\\(?:WindowsApps\\Claude_[^\\]+\\app|(?:AnthropicClaude|Claude)\\app-[^\\]+)\\claude\.exe$' -and
      $_.CommandLine -match '(?:^|\s)--user-data-dir(?:=|\s+)(?:"([^"]+)"|([^\s"]+))') {
    [string]$Matches[1]+[string]$Matches[2]
  }
} | Sort-Object -Unique)
ConvertTo-Json -InputObject $dirs -Compress
`;

export async function runningClaudeDesktopDirs():Promise<string[]> {
  if(process.platform!=='win32'||!process.env.SystemRoot)return [];
  const executable=path.join(process.env.SystemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const {stdout}=await run(executable,['-NoLogo','-NoProfile','-NonInteractive','-Command',query],{
    windowsHide:true,timeout:4000,encoding:'utf8',maxBuffer:65536
  });
  const dirs:unknown=JSON.parse(stdout.replace(/^\uFEFF/,''));
  return Array.isArray(dirs)?dirs.filter((s):s is string=>typeof s==='string'&&path.isAbsolute(s)):[];
}
