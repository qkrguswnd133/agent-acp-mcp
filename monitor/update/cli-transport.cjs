'use strict';
const path = require('node:path');
const fs = require('node:fs/promises');
const {promisify} = require('node:util');
const exec = promisify(require('node:child_process').execFile);
const {findNode} = require('./service.cjs');
const {distroNames, parseOutput} = require('./wsl.cjs');

async function distributions(runningOnly = false) {
  const args = runningOnly ? ['--list','--running','--quiet'] : ['--list','--quiet'];
  const {stdout} = await exec('wsl.exe', args, {windowsHide:true, timeout:8000, encoding:'buffer'});
  return distroNames(stdout);
}

async function discover() {
  const windows = {id:'windows', name:'Windows', running:true};
  let names;
  try { names = await distributions(); } catch { return [windows]; }
  let running = [];
  try { running = await distributions(true); } catch { /* Require explicit start. */ }
  return [windows, ...names.map(name => ({id:'wsl:'+name, name:'WSL · '+name, running:running.includes(name)}))];
}

function cliFailure(result, error) {
  const messages = {
    CLI_INVENTORY_UNAVAILABLE:'실행 중인 Gateway 프로세스 목록을 확인할 수 없습니다. 시스템 권한을 확인하세요.',
    CLI_IDENTITY_UNKNOWN:'Gateway의 프로세스 생성 시각을 확인할 수 없습니다. MCP를 재연결하세요.',
    CLI_HOST_PATHS_MISSING:'Gateway의 CLI 경로 정보가 없습니다. MCP를 재연결하세요.',
    CLI_REGISTRY_INVALID:'Gateway 실행 기록을 읽지 못했습니다. MCP를 재연결하세요.',
    CLI_ACCESS_DENIED:'Gateway 실행 기록에 접근할 권한이 없습니다.',
  };
  if (Object.hasOwn(messages,result?.errorCode)) return messages[result.errorCode];
  if (result?.error==='kill EPERM') return 'Gateway 프로세스 조회 권한 오류(EPERM). Gateway를 업데이트한 뒤 MCP를 재연결하세요.';
  if (error?.killed || error?.code==='ETIMEDOUT') return 'CLI 버전 조회 시간이 초과됐습니다.';
  return 'CLI 관리 명령을 완료하지 못했습니다. Gateway 버전과 실행 권한을 확인하세요.';
}
function createTransport(monitorDirectory) {
  const configFile = path.join(monitorDirectory,'agent-monitor.config.json');
  return async function command(id, args, {start=false, updating=false}={}) {
    let file, argv, env;
    if (id === 'windows') {
      const {loadMonitorEnvironment} = await import('../backend/monitor.mjs');
      const config = await loadMonitorEnvironment({configFile,env:{...process.env},forCliUpdates:true});
      file = await findNode(configFile);
      if (!file) throw Error('Monitor 설정에서 Node.js 실행 경로를 확인하세요.');
      const entry = path.join(config.gatewayRoot,'dist','src','cli-update-command.js');
      try { await fs.access(entry); } catch { throw Error('CLI 관리 기능을 포함한 Windows Gateway를 먼저 업데이트하세요.'); }
      env = config.env;
      argv = [entry,...args,'--json'];
    } else {
      const distro = id.slice(4);
      if (!id.startsWith('wsl:') || !(await distributions(!start)).includes(distro))
        throw Error('WSL이 중지되었거나 목록에서 사라졌습니다. 시작하고 확인을 선택하세요.');
      file = 'wsl.exe';
      // Positional arguments are forwarded without shell interpolation.
      argv = ['--distribution',distro,'--exec','sh','-c','exec "$HOME/.local/bin/agent-acp" cli "$@"','agent-acp',...args,'--json'];
    }
    let stdout;
    try {
      ({stdout} = await exec(file, argv, {env, windowsHide:true, timeout:updating?0:90000, maxBuffer:1024*1024, encoding:'buffer'}));
    } catch (error) {
      let result;
      try {
        result = parseOutput(error.stdout);
        if (Array.isArray(result.rows) && result.rows.length) return result;
      } catch { /* Do not expose raw output or arguments. */ }
      throw Error(cliFailure(result,error));
    }
    const result = parseOutput(stdout);
    if (result.error && !result.rows?.length) throw Error(cliFailure(result));
    if (!Array.isArray(result.rows)) throw Error('CLI 관리 기능을 지원하는 Gateway가 필요합니다.');
    return result;
  };
}
module.exports = {createTransport,discover,cliFailure};

