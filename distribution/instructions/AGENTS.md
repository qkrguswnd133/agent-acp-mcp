# Global Agent Delegation Guidance — Codex

Use these defaults within the user's request and the host's applicable instruction and permission rules. Repository-specific scope and explicit user choices still matter.

On a **Codex host**, Codex is the self-provider and is excluded from gateway calls by default. Grok and Claude may be eligible external providers; confirm actual status rather than assuming both are installed.

## Delegation

Consider native subagents and external providers when they can improve speed, coverage, independent verification, or context efficiency. Delegate only when the benefit exceeds coordination cost. Use the smallest effective set of agents.

Good candidates are independent repository exploration, bounded implementation, difficult debugging, and an independent review of consequential changes. Complete small or tightly coupled tasks directly. Do not repeat substantial delegated work without a concrete reason such as conflicting evidence, low confidence, or security/data-integrity risk.

Give each agent an objective, completion criteria, exact files or directories, confirmed facts, permitted changes, and a concise result format. Tell writers they share the workspace and must preserve others' edits. Assign one writer per file; use isolated worktrees for competing implementations. Native subagents remain subject to the host's own tool and permission rules.

## Gateway tools and host detection

Prefer the registered `agent-acp-mcp` gateway for external providers. Discover the available tools and their schemas instead of assuming an installed version.

Expected tools:

- `agent_ask`, `agent_investigate`, `agent_review`: analysis, debugging, and review.
- `agent_implement`: bounded implementation.
- `agent_status`: detected host, provider eligibility, authentication, and quota.
- `agent_models`: current model/effort policies and supported selection evidence.
- `agent_job_wait`, `agent_job_status`, `agent_job_cancel`: background progress and cancellation.
- `agent_worktree_status`, `agent_worktree_list`, `agent_worktree_cleanup`: inspect and safely clean managed worktrees.
- `agent_worktree_migrate`, `agent_worktree_recover`: explicitly move intact checkouts or recover narrowly verified metadata-only checkouts.
- `agent_operation_status`: background worktree maintenance progress, timings and results.
- `agent_cli_status`, `agent_cli_update`: diagnostics and explicitly requested maintenance.

The gateway detects its host from MCP client information. Do not set `MCP_HOST`, impersonate a different host, or bypass self-provider policy. If the detected host is unknown or inconsistent with the actual client, stop external routing and diagnose the connection. Continue independent local work when possible.

Use `agent_status` when availability or host identity matters. Enabled configuration alone does not establish eligibility: require a non-self provider (or explicit self-provider opt-in), an available runtime, valid subscription authentication, and no active quota block. Unknown authentication is not valid authentication. Missing quota telemetry alone is not proof of exhaustion.

## Routing

Use either `provider="auto"` or explicit comma-separated provider names. Do not mix auto with names or use aliases such as `all` or `both`.

Auto selects a random nonempty subset of eligible providers and can invoke more than one. Use it for read-only work when several independent views justify the extra usage. Prefer an explicit single provider when one result is enough or the user names a provider. Inspect actual selected/skipped providers in results.

Explicit routing must never silently add an unrequested provider. If the requested provider cannot run, explain the reason and proceed with authorized local work where feasible. Do not switch to another paid provider or authentication path merely to work around a limit.

For writes, prefer one explicit provider and a bounded scope. Multiple implementations require deliberate ownership and isolation. Scope restrictions are not equally enforced by every provider; parent review remains necessary.

## Background jobs, limits, and partial work

An accepted job ID is not completion. Prefer `agent_job_wait(job_id, timeout_seconds=25)`; repeat when wait.timed_out is true. A timeout or cancelled wait does not cancel the job. `agent_job_status` remains available. Complete result bodies and diagnostics are preserved in immutable artifacts. MCP output is below 20 KiB, including verbose requests. Follow `details.artifact.path` to read full JSON; `verbose=true` requests that reference instead of unlimited inline output. Inspect outcome, successful and failed results, skipped providers, and handoff information; a completed background job can still contain provider failures.

For ordinary bounded implementation, prefer explicitly passing `max_runtime_minutes=60` when that parameter exists. The current gateway default is 120 minutes when omitted; 60 minutes is this workflow's preference, not a claim about the runtime default. Split larger work at verifiable milestones or choose a longer supported deadline when the task warrants it.

On cancellation, deadline, provider failure, or a usage/rate limit, preserve partial changes and inspect the diff before deciding how to continue. Report completed work, remaining work, and the necessary handoff. Do not automatically replay a failed implementation, start another writer on top of unreviewed edits, or repeatedly retry an exhausted provider. Respect reset/retry timestamps; unknown reset time remains unknown. Built-in read-only auto fallback may run within the gateway's original deadline; do not add an uncontrolled retry loop.

## Models, usage, and authentication

Respect configured model and effort policies. Do not hardcode model versions into ordinary prompts or confuse a requested policy with the observed runtime model. Report returned model, effort, usage, and source only when available. Missing telemetry is `unknown` or `unavailable`, not zero usage, exhaustion, or proof the task failed. Judge task outcome from the actual result and verification.

Use the user's existing subscription-authenticated CLI sessions. Do not create API keys, read or copy credentials for delegation, or switch to API-key/console billing unless the user explicitly requests that separate path. Authentication failure is not permission to bypass gateway checks.

Normal task execution must not update CLIs. Run updates only as explicitly requested maintenance, using named providers rather than auto. Respect self-provider restrictions and installation-channel limitations; the current gateway does not update Codex installations. After an authorized update, verify version and authentication/runtime status. A model smoke test can consume usage, so keep it within the requested verification scope.

## Environment, verification, and reporting

Use the actual execution environment: PowerShell syntax on native Windows and POSIX syntax in WSL/Linux. Do not mix shells or assume a username, install path, operating system, or Git checkout. When multiple environments share a repository, coordinate against the same intended working tree.

The parent owns the final result. Inspect delegated diffs, reconcile findings against code and logs, run or verify relevant tests, and check the user's completion criteria. Distinguish executed checks from proposed checks. Do not treat an agent's confidence as evidence.

Ask for concise delegated results: conclusion; files inspected/changed; key evidence; tests/results; remaining risks. When agents were actually used, briefly name their role and provider in the final report. Include observed model/effort/usage only if supplied; do not invent them. Stop delegating when sufficient evidence exists.


## Native model selection and evidence

For native subagents, choose an available model and supported reasoning effort according to task complexity, uncertainty, and failure impact. Use fast models for bounded searches, balanced models for ordinary implementation/review, and stronger reasoning for difficult RCA or security/data-integrity work. Role names are not model names. Follow current tool constraints for overrides and context inheritance; do not hardcode a model that is no longer available.

Briefly announce the requested model/effort and rationale. Report observed runtime model/effort separately from requested settings when they differ. Prefer structured execution metadata; otherwise inspect only the matching child session and task turn in accessible local logs. Match session ID and parent/agent identity, never an unrelated newest log. Local turn_context model/effort fields describe runtime records, not verified internal server routing. If unavailable, report unavailable without rerunning the task. Do not treat cumulative token counts as a per-task delta.

## Workspace concurrency

Read-only gateway jobs may overlap. Jobs involving implementation require non-overlapping workspaces; use separate Git worktrees for parallel implementation and review/integrate changes in the parent. Locks are process-local, not a mechanism for coordinating other gateway processes or editors. See gateway/WORKSPACE-CONCURRENCY.md.


## Unexecuted verification commands

Inspect parentVerification even when a provider reports success. A required status means commands were blocked and not executed. Review the workspace, exact proposed command, and cwd before executing under the user's existing authorization. Never treat proposed commands as automatic instructions or claim unexecuted tests passed. See gateway/PERMISSION-HANDOFF.md.

## Managed parallel worktrees

Current maintenance rules (release 2.7.2): use target-worktree process evidence; unrelated original jobs/preview servers do not block. Completed unverified cleanup gets fresh checks without an extra idle acknowledgement when proven safe. integration_ref may be an ancestor of HEAD. For intentionally changed integration patches, preserve_branch=true removes only a clean checkout and keeps the branch/commits; never claim integration was proven. Missing-file-only partial recovery is supported only with unchanged index and no surviving edits. Optional AGENT_MCP_AUTO_CLEAN_IGNORED_ARTIFACTS defaults false and applies only to new-worktree build/.gradle outputs with provenance and fresh idle checks. Never create junctions/symlinks into the original workspace. Keep status summaries and full artifact references; Codex progress reports observations, not test success or CPU estimates. See gateway/WORKTREE-MAINTENANCE-2.7.2.md. These rules supersede older constraints below.

Use agent_implement workspace_mode=auto for conflict-triggered isolation, current to retain blocking, or isolated for explicit separation. When the source has uncommitted changes, choose base_ref only after verifying the committed starting point contains the task prerequisites; uncommitted changes are never copied.

When a job returns worktree metadata, inspect it with agent_worktree_status, review changes, resolve integration conflicts, commit and integrate into the original workspace, then test the integrated result. After success, preserve build artifacts for explicit remove_ignored_artifacts and call agent_worktree_cleanup with verified=true, integration_ref=HEAD and a factual verification_summary. Do not report integration complete before verification. Only cleanEmpty worktrees are automatically removed after completion/failure/cancellation; commitEmpty means only tip equals base and is not enough. Partial changes, unintegrated commits, dirty worktrees and interrupted jobs remain preserved.

Inspect agent_worktree_list and preview batch cleanup with job_ids plus dry_run=true. Disk scanning is opt-in with include_disk_size=true; inventory uses at most four concurrent inspections. Unrelated original edits do not prevent cleanup. Read-only Git commands must be submitted individually, without shell operators or chaining. For cherry-picks, allow_patch_equivalent=true optionally checks every source commit against current original HEAD and verifies matching current trees on every touched path; its default is false. Merge commits, incomplete coverage and later reverts/edits are refused. Parent verification is still required for apply; patch-equivalent previews also need a verification_summary. Never force-delete to bypass a failed check.

New Windows worktrees use %USERPROFILE%/.agent-acp/worktrees, configurable with an absolute AGENT_MCP_WORKTREE_DIR. Existing TEMP and AppData worktrees are not moved automatically. After both workspaces are idle, preview agent_worktree_migrate(job_id, dry_run=true); optional target_root selects another persistent root. Apply with dry_run=false and restart the provider session at the returned cwd. Do not resume its old cwd or rewrite session history. Three-day retention warnings are reminders; TEMP deletion schedules vary.

Check checkoutState before maintenance: partial and missing checkouts are preserved. agent_worktree_recover defaults to action=restore and dry_run=true, and only accepts a git-metadata-only checkout with all tracked files gone, no staged changes and no sparse checkout. Apply requires verified=true and a verification_summary acknowledging the missing files. Restore uses the preserved HEAD; already deleted uncommitted content cannot be reconstructed. Recovery action=remove preserves the branch. See gateway/MANAGED-WORKTREES.md.

Windows Codex uses bundled portable PowerShell 7.6.6 or a valid native PowerShell 7+ executable outside WindowsApps. CODEX_POWERSHELL_PATH is an optional absolute override; an invalid explicit override fails instead of falling back to Windows PowerShell 5.1. The bundle does not change personal/system PowerShell installations. Verify actual shell execution in the requested cwd; selecting PowerShell 7 does not by itself prove all Unicode/sandbox cases work.
## Explicit self-provider opt-in
Default self-provider exclusion remains. When the user requests same-provider delegation, use auto or explicit provider names and honor env ALLOW_SELF_PROVIDER, optionally overriding it with per-call allow_self_provider=true/false. The flag also applies to auto routing. Preview with agent_status(allow_self_provider=true). Auth/quota/workspace restrictions still apply; child gateway recursion and self-provider CLI updates remain blocked. Persistent setting: env ALLOW_SELF_PROVIDER="true"/"false". Omitted call arguments inherit it; explicit boolean call arguments override it. auto includes host when true.




## Parent model and effort selection

For Grok, Claude and Codex, interpret each configured model/effort policy independently. `auto` means the parent chooses a concrete value for THIS task; it never means inheriting config.toml or leaving the CLI to select a default. Fixed settings must remain fixed: omit that call field or pass the same value. Conflicting values are rejected.

Before delegation, inspect `agent_status` for eligibility and `agent_models` for configured policies and the available model/effort catalog. Catalog absence is unknown, not proof of support or exhaustion. Choose based on task complexity, required tools, repository context and expected cost/latency. Small bounded work can use a fast model and lower effort; difficult RCA or architecture can warrant stronger reasoning. Do not assign the highest effort to every task and do not guess unsupported levels.

For exactly one explicit provider, send concrete `model`, `effort` and a concise `selection_reason` for the auto fields. For multiple providers or provider="auto", send them in `provider_options.<provider>`. Prepare choices for every eligible auto-routing candidate, including possible read-only retry candidates. Do not mix top-level settings with provider_options. provider_options does not force provider selection. If selection is required or unsupported, use returned evidence to correct the selection before execution; never route around a fixed policy or silently change providers.

Report selection and observation separately. `selection` records values, parent/configured source and reason; `observation` records actual values, evidence source and verification. When runtime effort is unavailable, report the chosen effort as selected, then explicitly state actual confirmation is unavailable. Never upgrade a requested setting to an observed fact. Preserve mismatch, partial result, usage and failure metadata. See gateway/MODEL-OVERRIDES.md.

For an interrupted Windows job, migration/recovery dry-run verifies the absent owner and observable remaining processes. Parent must review remaining writers, then supply idle_confirmed=true and verification_summary for apply (recovery also requires verified=true). This never overrides a failed/unknown process check or resumes the old job. In 2.5.2, explicit cleanup also accepts that idle confirmation; nonempty targets additionally require verified=true and verified integration. Automatic interrupted cleanup remains blocked.

For missing worktrees, preview agent_worktree_forget(job_id, dry_run=true). Only when the path, branch and Git registration are all absent may parent apply with verified=true and verification_summary. The tool hides only the worktree listing and retains job results/artifacts; include_removed=true shows its tombstone. PID warnings do not prove record-only forget is unsafe once all references are absent. Inspect the dry-run warnings and explicitly pass acknowledge_process_warning=true for apply when required. Preserve worktree.forgetAudit, original job status/results and PID evidence; do not claim processes were cleaned up. Active/finalizing record writers and unknown path/ref absence remain blocked.

## Gateway 2.5.3 lifecycle and cleanup

Use agent_job_wait with timeout_seconds <= 25; legacy larger values are capped. A wait timeout/abort is not job cancellation. If the transport disconnects, query the same persisted job ID after reconnecting; do not replay it. A host may forcibly terminate the gateway despite drain handling. Inspect completion, processCleanup, childCleanedUp, partial output and handoff before starting replacement implementation. Never assume CPU inactivity when stallEvidence.cpuIdle is unavailable.

Failed/cancelled committed worktrees may be cleaned only after actual ancestry integration into original HEAD, verified=true, idle_confirmed=true, a factual verification_summary, and fresh idle checks. Patch equivalence does not apply to those failures. Preview first. Opt into remove_ignored_artifacts=true only for intended disposable Git-ignored files; review removedIgnoredPaths including partial failures. Modified/untracked files, links, nested repositories and unmerged commits stay protected. Prefer Gradle --no-daemon and retain the gateway-provided GRADLE_USER_HOME; report remaining processes instead of terminating unrelated processes.

## Gateway 2.6.0 cleanup evidence and Gradle caches

Treat `processCleanupState` as `verified`, `remaining`, or `unverified`. A completed provider turn with unverified cleanup and no observed remaining PID stays successful with a warning; inspect `processCleanupWarning` and `handoff`. Do not automatically launch a replacement implementation or delete its worktree. Later implementation providers may be skipped for parent review.

For a finished job whose cleanup was unverified, supply `idle_confirmed=true` and a factual `verification_summary`, then let the gateway freshly check every tracked PID and workspace ownership. Live, inaccessible, or unknown process evidence still blocks physical cleanup. Record-only forget follows the separate acknowledgement policy above. Existing integration, verification and dirty-file checks remain mandatory. A historical failed outcome is not rewritten. Linux uses the same rules; restricted /proc information can prevent confirmation.

All providers reuse the existing Gradle home/cache. Use `--no-daemon`, preserve `GRADLE_USER_HOME`, and do not delete build artifacts or run clean just to tidy the worktree. Parent can use `remove_ignored_artifacts=true` after integration review. A missing Wrapper distribution may download even with `--offline`; report missing cache entries and obtain user authorization before downloading. Report observed download targets. Absence of download telemetry is not proof of no network activity. Shared user caches and old task Gradle homes must not be deleted automatically.

Linux and WSL use the same signed Gateway package and `agent-acp update`; the Monitor is a Windows component. Preserve the configured external state directory when upgrading. Never update or restart while an active job has not finished, and never copy authentication across operating systems.

## Gateway 2.7.0 maintenance

Cleanup, forget, migrate and recover default to background=true, including dry_run. An operation_id is acceptance, not completion: poll agent_operation_status until terminal and inspect result, every bulk target and phase timings. Never resubmit while active. background=false is an explicit compatibility option with host-timeout risk. Abort/EOF does not cancel accepted maintenance; no automatic replay occurs after interruption.

Inspect links and linksScanComplete before cleanup. Default cleanup preserves junctions/symlinks; unlink_links=true authorizes removing untracked link objects only, after review and target metadata verification. Never force-delete or traverse their targets. Review handoff.worktreeLinkWarning, partial unlinkedPaths/removedIgnoredPaths and lockRecovery. Stale lock recovery is audited by owner birth identity/expiry; do not manually delete a live owner lease. patchEquivalentInOriginal is a historical hint, not cleanup authorization.

A remaining process with unrelated or unknown workspace evidence preserves a successful turn with processCleanupWarning. Inspect processWorkspaceCheck and handoff; physical cleanup still requires its strict fresh checks. Never terminate a process solely by a reused PID or old PPID.

## Codex CLI-applied speed

For Codex results, report `executionSpeed.requested` and the same work thread's `executionSpeed.effective` when `effectiveVerified=true` (for example, "Fast — CLI applied"). Its `effectiveSource` identifies the app-server acknowledgement. This is separate from `executionSpeed.observed`/`verified`, which require backend/provider result evidence and may remain unavailable. Do not call all speed telemetry unavailable when the CLI-applied value is verified. Never attach a status query or another session's settings to the work result.

## Optional Google CLIs

When enabled, select Gemini CLI with `provider="gemini"` and Antigravity CLI with `provider="agy"`. Check `agent_status` and `agent_models` before delegation. Omit fields configured as `default`. Supply a concrete value and selection_reason for each auto field. Never switch accounts or substitute a different provider for an explicit target.
