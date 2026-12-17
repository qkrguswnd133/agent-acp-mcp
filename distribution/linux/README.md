# Linux Gateway installation and updates

## 배포 2.12.2

Linux와 WSL은 Gateway 2.12.2를 사용합니다. Windows 전용 Claude Desktop 경로 탐색은 Linux에서 실행하지 않습니다. Claude Code는 각 Linux 사용자의 `~/.claude.json`을 읽습니다.

## 배포 2.12.1

Linux 패키지에는 Gateway 2.12.0과 업데이트된 설치기가 포함됩니다. 유지보수 요청에 응답하지 않은 Gateway의 PID를 표시합니다. WSL의 유휴 상태 갱신 제한은 5초입니다. Windows Monitor 1.8.0 이하에서 전체 업데이트가 잘못 보류되면 **개별 업데이트 → Windows만 업데이트**를 먼저 실행하고, Monitor 1.8.1이 다시 열리면 전체 업데이트를 실행하세요. 독립 Linux에서는 기존처럼 `agent-acp update`를 사용합니다.

## Linux 및 WSL 앱 설정

Gateway 2.12.0부터 Linux와 WSL에서 같은 설정 명령을 사용합니다. Windows Monitor에서 WSL을 선택하면 배포판의 기본 사용자가 설치한 `~/.local/bin/agent-acp`를 호출합니다. 중지된 배포판은 명시적으로 시작해야 합니다. WSL이 없다면 Windows만 표시됩니다.

```sh
agent-acp settings list --json
```

`records` 배열에서 앱의 `id`, 설정 파일 경로(`path`), 등록 여부(`registered`), 변경 확인값(`revision`), 관리 가능한 MCP 환경 변수(`env`)를 확인하세요. Linux 대상은 `codex`, `claude-cli`, `grok`, `gemini`, `agy`입니다. Windows의 Claude Desktop과 같은 PC의 Windows CLI 설정만 서로 동기화합니다. WSL의 Claude CLI 설정은 독립적입니다.

기존 등록에서 Codex 호출 강도를 바꾸려면 방금 조회한 Claude CLI의 `revision` 값을 아래 예시에 넣으세요.

```sh
agent-acp settings apply --json <<'JSON'
{"edits":[{"id":"claude-cli","revision":"REPLACE_WITH_REVISION","changes":{"CODEX_EFFORT":"high"}}]}
JSON
```

한 번에 앱 하나만 수정합니다. 처음 등록하려면 같은 항목에 `"register":true`를 추가하세요. 현재 설치본의 Linux Node와 Gateway 경로가 등록됩니다. 값은 문자열로 전달하고 해당 설정을 지우려면 JSON의 `null`을 사용하세요. 인증정보는 입력하지 마세요. JSON 입력 크기는 64 KiB까지입니다. 다른 프로그램이 파일을 바꾸면 `CONFIG_STALE`로 저장을 거절합니다. 다시 조회하고 변경 내용을 확인하세요. 적용 후 그 앱의 MCP 연결을 다시 열면 설정이 반영됩니다.

## Google CLI 선택 설정

| MCP provider | 로그인 | 활성화할 환경 변수 |
| --- | --- | --- |
| **gemini** | [Gemini CLI](https://github.com/google-gemini/gemini-cli)에서 조직용 Gemini Code Assist 계정으로 Google 로그인 | `GEMINI_ENABLED="true"` |
| **agy** | [Antigravity CLI](https://antigravity.google/docs/cli/commands/usage/) 1.5.22 이상에서 Google 로그인 후 `agy usage --json` 확인 | `AGY_ENABLED="true"` |

둘 다 기본값은 꺼짐입니다. 각 환경에 원하는 CLI를 설치하고 로그인한 뒤 Codex의 `[mcp_servers.agent.env]` 또는 Claude의 `mcpServers.agent.env`에 문자열로 설정하세요. 두 항목을 함께 켜도 됩니다. CLI 탐색에 실패하면 해당 환경의 절대 경로를 `GEMINI_CLI` 또는 `AGY_CLI`로 지정하세요. Windows와 Linux·WSL 설정은 독립적입니다. Windows Monitor는 Codex 설정을 읽습니다. Claude만 사용한다면 Monitor 폴더의 `agent-monitor.config.json` 의 `env`에도 같은 값을 지정하세요.

MCP를 재연결하고 Monitor를 다시 연 뒤 `agent_status`와 `agent_models(provider="gemini,agy")`로 확인합니다. 위임 시 `provider="gemini"` 또는 `provider="agy"`로 구분합니다. 활성화하면 자동 라우팅 후보에도 포함되며 인증·한도·자기 호출 제한은 그대로 적용됩니다. Google API 키를 전달하지 않습니다. Gemini 로그인은 로컬 Google OAuth 세션을 기준으로 판정하므로 조직 라이선스와 실제 모델 접근 권한은 첫 실행 때 확인됩니다. 외부 인증이나 로컬에서 확인할 수 없는 로그인은 차단합니다.

`GEMINI_MODEL`과 `AGY_MODEL`의 기본값 `default`는 CLI 선택을 따릅니다. 모델 ID로 고정하거나 `auto`로 두고 parent가 모델과 `selection_reason`을 전달할 수 있습니다. `AGY_EFFORT`는 기본값 `default`, `auto` 또는 모델에서 지원하는 none, low, medium, high, xhigh, max를 사용합니다. Gemini CLI의 별도 effort와 두 CLI의 속도 변경은 지원하지 않습니다. 실제 모델·사용량·한도를 확인할 수 없을 때는 추정하지 않습니다.

읽기 작업은 plan 모드, 구현은 Gemini의 auto_edit 또는 Antigravity의 accept-edits 모드를 사용합니다. 명령 실행 권한은 CLI의 승인 정책에 따릅니다. 자동으로 모든 권한을 허용하지 않습니다. 공식 Gemini npm 설치본은 Monitor 또는 Linux의 `agent-acp cli update gemini`에서 업데이트합니다. Antigravity는 버전을 확인한 후 터미널에서 `agy update`를 직접 실행하세요.



## Update a provider CLI on Linux or WSL

Run these commands from the account that runs the Gateway. The first command checks the installed versions and update channels. Choose a single provider or request all eligible updates in sequence.

```sh
agent-acp cli list
agent-acp cli update codex
agent-acp cli update --all
agent-acp cli status --json
```

Use `grok`, `claude`, or `codex` for an individual update. Every command accepts `--json`. Each result identifies the provider and installed path. An update records the previous version and checks the selected executable again after installation. A busy CLI or conflicting host configuration has a message explaining why it needs attention. Windows Monitor uses the same launcher for its WSL targets.

Release 2.8.1 updates Windows Monitor to 1.4.2 with readable same-task model/effort/speed details. Linux/WSL Gateway remains 2.8.0; its execution behavior is unchanged and the distribution receipt advances to 2.8.1. Linux does not include a desktop Monitor.


Release 2.8.0 / Gateway 2.8.0 runs Codex work through the official CLI app-server. Same-work CLI-applied speed is returned separately from backend observation; Windows and Linux/WSL share this implementation. Existing installs can use `agent-acp update`; Windows Monitor can update its installed WSL Gateways through the combined update flow. Reconnect MCP afterward. Provider CLIs and personal authentication/configuration files are not upgraded or rewritten.


Release 2.7.3 corrects Windows updater PID ownership checks. Its Linux Gateway remains 2.7.1, identical to release 2.7.2; Linux receives a new distribution receipt without changes to provider execution or authentication.

Release 2.7.2 includes the same worktree maintenance/progress fixes and Standard-default `CODEX_SPEED`, `CLAUDE_SPEED`, `GROK_SPEED` settings as Windows. Set them in the MCP server `env` (Codex TOML or Claude JSON), then reconnect MCP. Optional `AGENT_MCP_AUTO_CLEAN_IGNORED_ARTIFACTS="true"` cleans only newly created ignored build/.gradle outputs in eligible new managed worktrees after fresh idle checks; the default is false. See the packaged Gateway `WORKTREE-MAINTENANCE-2.7.2.md` for exact safeguards.

Native Linux and WSL use the same Gateway, installer, updater and state layout. Linux x64 and arm64 are accepted; Windows Monitor is optional and is not installed on Linux. Node.js **22.12 or newer** is required; Node 24 LTS is recommended. A distribution-installed Node or a user-managed Node works. The installer never runs `sudo`, changes provider CLI versions, copies authentication, or edits Codex/Claude configuration.

## First installation

Use the installer from a reviewed source checkout or a previously trusted package. Set `AGENT_ACP_NODE` when Node is not on `PATH`:

```sh
AGENT_ACP_NODE=/absolute/path/to/node sh distribution/linux/install.sh
```

This checks the latest public stable GitHub release, verifies its Ed25519-signed Linux manifest and compressed archive SHA256, validates every archive entry and internal checksum, then installs Gateway. Archives cannot contain symlinks, hard links, device files, duplicate paths or parent traversal.

Offline installation uses the same verification. Place these three release assets in one directory:

- `linux-update-manifest.json`
- `linux-update-manifest.sig`
- `Agent-ACP-MCP-Linux-VERSION.tar.gz`

```sh
sh distribution/linux/install.sh --package-dir /path/to/release-assets
```

For a downloaded release whose origin and contents you have already verified or reviewed, the archive also includes the bootstrap installer. From the directory containing the release assets, replace `VERSION` with the release version:

```sh
mkdir -p ./agent-acp-linux
tar -xzf ./Agent-ACP-MCP-Linux-VERSION.tar.gz -C ./agent-acp-linux
sh ./agent-acp-linux/linux/install.sh --package-dir "$(pwd)"
```

The bootstrap re-verifies the signed manifest, archive hash and every install path before installation. An installer extracted from an untrusted archive cannot establish its own initial trust; the reviewed source-checkout installer above remains the alternative for first installation.

The packaged [examples](examples/) contain Linux host configuration templates; replace the sample home, Node and CLI paths with your actual Linux paths. The packaged [parent instructions](instructions/) provide AGENTS/CLAUDE guidance to merge into existing global instructions. Neither is applied automatically, so existing models, authentication and project settings remain under your control.

`--install-dir /absolute/path` and `--state-dir /absolute/path` select custom locations. The default installation is `$XDG_DATA_HOME/agent-acp-mcp` or `~/.local/share/agent-acp-mcp`. The default state is `$AGENT_MCP_STATE_DIR`, `$XDG_STATE_HOME/agent-acp-mcp`, or `~/.local/state/agent-acp-mcp`. Use the exact state directory already set in the host's MCP environment when migrating. For example, an existing `AGENT_MCP_STATE_DIR=~/.local/state/agent-acp-mcp/runtime` must use that directory, not its parent.

Legacy `INSTALL/state/` and `~/.agent-acp-mcp/` records are copied only after Gateway is safely idle. Unequal destination files cause a collision error rather than replacement. The original installation, including its original state, remains in an adjacent backup. A new `agent-acp-installation.json` records the selected external state directory; Gateway uses it when no explicit environment override exists. Explicit environment overrides remain authoritative.

The updater creates `~/.local/bin/agent-acp`. Add `~/.local/bin` to your shell PATH if needed. It records the absolute Node executable, so no login shell or Windows PATH fallback is required. Reconfigure the host MCP registration to run that Linux Node with `/absolute/install/path/dist/src/index.js`; keep its provider CLI paths and authentication within Linux. Existing host settings and `AGENTS.md` are never overwritten.

## Updates and rollback

```sh
~/.local/bin/agent-acp status --json
~/.local/bin/agent-acp update --check
~/.local/bin/agent-acp update
~/.local/bin/agent-acp rollback
```

`update` updates an existing Gateway only. Distribution version is tracked separately from Gateway component version. Older installations without a receipt report distribution version as `null`, not an inferred value. A newer updater requirement or unsupported architecture produces a manual-update message. GitHub responses are cached for 15 minutes; rate-limit retry times are respected. No GitHub token or API key is needed.

Running jobs block installation. Compatible idle Gateways acknowledge a maintenance lease and shut down gracefully. Older Gateways must be disconnected from their host first. New Gateway processes starting during installation cause an abort and recovery. The updater never kills a host, provider or unrelated process. After installation, reconnect MCP in the host application.

Failures restore the old installation when possible. Backups and failure logs are retained outside the current program tree; they are never automatically deleted. Rollback between updater-aware installations preserves the current shared job history and settings and retains the replaced installation as another backup. Rollback to a legacy installation that cannot read the external state directory is blocked before replacement: it requires a reviewed manual recovery, so newly written jobs cannot disappear from view. Installation state and history are under `STATE/installations/gateway.json` and `STATE/updates/history.jsonl`.

Interrupted replacement transactions remain in `STATE/updates/transactions/`. An unfinished transaction, a failed recovery or a stale update lock blocks another installation or rollback until the saved installation paths and records have been inspected. The updater does not guess that a missing program directory means a fresh installation after a crash.

## Monitor / automation protocol

Every command accepts `--json` and emits newline-delimited JSON. Progress records have `type:"progress"`, `status:"running"`, `phase`, `progress` and `message`. The last record has `type:"result"` and `status`; failures include `error` and `blocked`. `status --json` is local-only and does not call GitHub or a provider.

For a user-requested update that survives Monitor closing:

```sh
agent-acp update --background --json
agent-acp operation OPERATION_UUID --json
```

The first command starts an independent Linux worker and returns an operation ID. The second reads the atomic operation snapshot. Worker code, logs and snapshots remain under `STATE/updates/operations/`. This is immediate execution, not scheduling. Do not infer success from the initial `started` response; wait for `installed`, `up_to_date`, `blocked`, `cancelled` or `error`.

Native Linux can use the CLI directly without WSL or Windows. Windows Monitor should discover WSL availability before offering WSL targets; absent WSL requires no configuration. Detecting a distro does not authorize starting or installing anything there. Pass distribution names and arguments as separate process arguments, never as concatenated shell commands.
