import {McpServer} from '@modelcontextprotocol/server';
import {serveStdio} from '@modelcontextprotocol/server/stdio';
import {Client,InMemoryTransport} from '@modelcontextprotocol/client';
import {z} from 'zod/v4';
import path from 'node:path';
import {root,stateRoot,shutdown} from './runtime.js';
import {active} from './runtime.js';
import {MaintenanceGate} from './maintenance.js';
import {guardProviderCli} from './cli-update-lock.js';
import {GatewayRegistry} from './gateway-registry.js';
import {assertLinuxStateMigrated} from './state-paths.js';
import {setMcpSelfTest} from './health.js';
import {JobManager} from './jobs.js';
import {MaintenanceOperations} from './maintenance-operations.js';
import {boundedToolPayload} from './tool-payload.js';
import {releaseOwnedMaintenanceLocks,releaseOwnedMaintenanceLocksSync} from './maintenance-lock.js';
import {defaultLegacyGradleRoots,listLegacyGradleHomes,cleanupLegacyGradleHome} from './legacy-gradle.js';
import {detectHost} from './host.js';
import {AgentRouter} from './router.js';
import {ModelSelectionError} from './model-settings.js';
import {GoogleProvider} from './providers/google.js';
import {visibleProviders,delegationDefaults} from './config.js';
import {GrokProvider} from './providers/grok.js';
import {ClaudeProvider} from './providers/claude.js';
import {CodexProvider} from './providers/codex.js';
import type {AgentKind,RunInput} from './types.js';

assertLinuxStateMigrated(root,stateRoot);
const router=new AgentRouter([new GrokProvider(),new ClaudeProvider(),new CodexProvider(),new GoogleProvider('gemini'),new GoogleProvider('agy')].map(guardProviderCli));
const jobs=new JobManager(path.join(stateRoot,'jobs'),(kind,input,signal,hooks)=>{
  const host=(input as any).__host;if(!host)throw Error('HOST_UNKNOWN: job was created without MCP client identity');
  return router.run(kind as AgentKind,input,host,signal,hooks);
});
jobs.setPreflight(input=>router.preflight(input,(input as any).__host));
const operations=new MaintenanceOperations(path.join(stateRoot,'operations'));
let inFlight=0;
let maintenance:MaintenanceGate;
function tracked<T extends (...args:any[])=>Promise<any>>(handler:T):T {
 return (async(...args:Parameters<T>)=>{await maintenance.assertAvailable();inFlight++;try{return await handler(...args);}finally{inFlight--;}}) as T;
}

const provider=z.string().min(1).max(100).default('auto').describe('Use "auto" for a random non-empty subset of callable providers (host eligibility follows ALLOW_SELF_PROVIDER / allow_self_provider), or an explicit comma-separated list such as "grok,claude". Optional Google targets are "gemini" (Gemini CLI) and "agy" (Antigravity CLI).');
const model=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@\[\]-]{0,199}$/).describe('Concrete parent-selected provider model ID or advertised alias. auto is not a per-call selection; use agent_models to inspect catalog and configured policy.');
const effort=z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/).describe('Concrete parent-selected effort supported by the selected model. auto requires a parent decision; it never delegates selection to the CLI.');
const selectionReason=z.string().trim().min(1).max(4000).describe('Why the parent selected the model/effort for this task. Required when filling any auto field.');
const providerSettings=z.object({model:model.optional(),effort:effort.optional(),selection_reason:selectionReason.optional()}).strict();
const base={
  task:z.string().min(1).max(100000),
  cwd:z.string().min(1).describe('Existing absolute working directory. For project usage attribution, pass the actual project root, not the gateway or a temporary directory. For isolated implementation, the scope is mapped into a managed worktree and original cwd is retained in metadata.'),
  provider,
  model:model.optional().describe('Concrete model selection for exactly one explicit provider; fixed configuration cannot be overridden; use provider_options for auto/multiple providers.'),
  effort:effort.optional().describe('Concrete effort selection for exactly one explicit provider; fixed configuration cannot be overridden; use provider_options for auto/multiple providers.'),
  selection_reason:selectionReason.optional(),
  provider_options:z.object({grok:providerSettings.optional(),claude:providerSettings.optional(),codex:providerSettings.optional(),gemini:providerSettings.optional(),agy:providerSettings.optional()}).strict().optional().describe('Provider-specific concrete model/effort selections and reasons. Prevalidated for all eligible auto retry candidates. Does not change routing or force auto to select a provider. Cannot combine with top-level model/effort/selection_reason.'),
  allow_self_provider:z.boolean().optional().describe('Optional per-call override of the MCP server env ALLOW_SELF_PROVIDER (default false). Applies to auto and explicit routing. True includes the host in the eligible pool; auto selection is still random. False overrides a true environment default. Auth, quota, locks and nested-delegation protection still apply.'),
  context:z.string().max(100000).optional(),
  session_id:z.string().uuid().optional().describe('Grok-only continuation; use only with provider="grok". Keep cwd/tool unchanged; allowed_paths may be reordered or narrowed, never expanded. Supply the current narrowed scope again on later resumes.'),
  max_runtime_minutes:z.number().int().min(1).max(1440).default(delegationDefaults().minutes)
};
const reply=async(value:unknown,verbose=false)=>({content:[{type:'text' as const,text:JSON.stringify(await boundedToolPayload(value,path.join(stateRoot,'tool-results'),verbose))}]});
const errorReply=async(e:unknown)=>({...await reply({error:e instanceof Error?e.message:String(e),...Object.fromEntries(Object.entries((e&&typeof e==='object')?e:{})),...(e instanceof ModelSelectionError?{errorKind:e.code,provider:e.provider,selection:e.selection}: {})}),isError:true});
const maintenanceInput={background:z.boolean().default(true).describe('Return operation_id immediately, including dry_run. Poll agent_operation_status. false retains synchronous execution for compatible callers.'),verbose:z.boolean().default(false).describe('Return full-detail artifact reference while keeping the transport response bounded.')};
const dispatchMaintenance=(kind:string,input:any,run:(phase:(name:string,ms:number)=>void)=>Promise<unknown>)=>input.background!==false?operations.start(kind,input,run):run(()=>{});

function createServer(){
 const server=new McpServer({name:'agent-acp-mcp',version:'2.12.2'});
 server.registerTool('agent_operation_status',{
   description:'Read a background worktree maintenance operation and per-phase timings. Requests and polling cancellation never cancel the operation. Inspect status and result; verbose returns full details through an artifact.',
   inputSchema:z.object({operation_id:z.string().uuid(),verbose:z.boolean().default(false)}),annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}
 },async({operation_id,verbose})=>{try{return await reply(await operations.status(operation_id),verbose);}catch(e){return errorReply(e);}});
 const legacyGradleOptions={jobsDirectory:path.join(stateRoot,'jobs'),roots:defaultLegacyGradleRoots(stateRoot)};
 server.registerTool('agent_legacy_gradle_list',{
   description:'Inspect obsolete UUID-named per-task Gradle homes, their sizes, associated jobs and cleanup blockers. Shared user Gradle caches are excluded. Never deletes; unreadable ownership evidence fails closed.',
   inputSchema:z.object({}),annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}
 },tracked(async()=>{try{return reply(await listLegacyGradleHomes(legacyGradleOptions));}catch(e){return errorReply(e);}}));
 server.registerTool('agent_legacy_gradle_cleanup',{
   description:'Explicitly clean one obsolete Gateway-owned task Gradle home. Defaults to dry_run=true. Requires an exact path recorded by a terminal job, fresh process checks and safe regular files. Never removes shared caches, job records, artifacts, branches or unknown directories. Returns removed paths/bytes; no automatic cleanup.',
   inputSchema:z.object({path:z.string().min(1),dry_run:z.boolean().default(true)}),annotations:{readOnlyHint:false,destructiveHint:true,openWorldHint:false}
 },tracked(async({path:cachePath,dry_run})=>{try{return reply(await jobs.exclusiveMaintenance(()=>cleanupLegacyGradleHome({...legacyGradleOptions,path:cachePath,dryRun:dry_run,assertIdle:()=>{if(!jobs.isIdle())throw Error('Gateway has active or pending jobs; legacy cache preserved');}})));}catch(e){return errorReply(e);}}));
 const readTools:Record<string,string>={
   agent_ask:'Start an independent read-only engineering analysis through one or more external providers.',
   agent_review:'Start a read-only code review focused on correctness, regressions, edge cases, security, and complexity.',
   agent_investigate:'Start a read-only debugging/RCA/architecture investigation using independent provider evidence.'
 };
 for(const [name,description] of Object.entries(readTools))server.registerTool(name,{
   description:description+' provider="auto" randomly routes to a non-empty subset of enabled, healthy providers; host eligibility follows ALLOW_SELF_PROVIDER / allow_self_provider. If all initially executed providers hit a usage/rate limit, auto may retry once with fresh-checked unexecuted providers within the original deadline. Explicit provider lists never add providers. Returns a background job_id; use agent_job_wait or agent_job_status.',
   inputSchema:z.object(base),annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:true}
 },tracked(async(input,context)=>{
   try{return reply(await jobs.start(name,{...input,__host:detectHost(server,context)} as any));}catch(e){return errorReply(e);}
 }));
 server.registerTool('agent_implement',{
   description:'Start bounded implementation through selected external providers. With workspace_mode=auto, a conflicting job triggers an isolated Git worktree; dirty originals require explicit base_ref and are never copied. Parent must integrate, verify and call agent_worktree_cleanup after success. Multiple providers run sequentially; any failure stops later implementation and returns handoff information requiring parent workspace review. No automatic implementation retry. Implementation supports local shell builds/tests and failure repair. Grok file tools enforce allowed_paths; shells and Claude/Codex receive the requested scope, not a filesystem sandbox from this gateway. Inspect commandExecutions and final verification. Returns job_id; use agent_job_wait or agent_job_status. Clean empty worktrees are automatically removed after completion; changed or committed work is preserved.',
   inputSchema:z.object({...base,completion_criteria:z.string().min(1),allowed_paths:z.array(z.string()).min(1).optional(),workspace_mode:z.enum(['auto','current','isolated']).default(delegationDefaults().workspace).describe('auto creates a managed worktree only when another overlapping job blocks implementation; current preserves blocking; isolated always creates one. Parent integrates and verifies before cleanup.'),base_ref:z.string().min(1).max(300).optional().describe('Committed Git starting ref for isolation. Required if original has uncommitted changes; those changes are NOT copied.')}),annotations:{readOnlyHint:false,destructiveHint:true,openWorldHint:true}
 },tracked(async(input,context)=>{try{return reply(await jobs.start('agent_implement',{...input,__host:detectHost(server,context)} as any));}catch(e){return errorReply(e);} }));
 server.registerTool('agent_worktree_status',{
   description:'Inspect a job managed worktree, branch, base, unintegrated changes, bounded no-follow link scan and historical patch-equivalent original commits. Does not modify files. verbose returns full details through an artifact.',
   inputSchema:z.object({job_id:z.string().uuid(),include_disk_size:z.boolean().default(false),verbose:z.boolean().default(false)}),annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}
 },tracked(async({job_id,include_disk_size,verbose})=>{try{return reply(await jobs.worktreeStatus(job_id,include_disk_size,verbose),verbose);}catch(e){return errorReply(e);}}));
 server.registerTool('agent_worktree_cleanup',{
   description:'Returns operation_id by default; poll agent_operation_status, including dry_run. Safely remove idle managed worktrees. Supply job_id or up to 50 job_ids. dry_run previews without deleting. Clean empty worktrees need no integration verification. Nonempty work requires verified=true, verification_summary and a clean target; integration_ref may be current HEAD or its ancestor, with tip ancestry or opt-in verified patch equivalence. preserve_branch=true removes only the clean checkout and preserves the branch/commits without claiming integration. remove_ignored_artifacts deletes only Git-ignored regular files after safety checks and records removed paths. Unrelated original-repository jobs and servers do not block isolated cleanup. Completed jobs with unverified child cleanup are freshly rechecked; unknown relevant processes still block. Failed/cancelled committed work and interrupted apply require idle_confirmed=true and parent review. Blocking job/PID evidence and each bulk outcome are preserved. Never force deletes.',
   inputSchema:z.object({...maintenanceInput,unlink_links:z.boolean().default(false).describe('Explicitly unlink untracked symlinks/junctions only after review; external target metadata must remain unchanged and a fresh full scan must pass before Git removal. Default preserves all links.'),job_id:z.string().uuid().optional(),job_ids:z.array(z.string().uuid()).min(1).max(50).optional(),dry_run:z.boolean().default(false),preserve_branch:z.boolean().default(false).describe('Remove only the clean checkout while retaining its branch, commits and job record. Requires verified=true and verification_summary; does not assert integration.'),remove_ignored_artifacts:z.boolean().default(false).describe('Delete only Git-ignored regular files after every cleanup gate passes. Never remove tracked changes, ordinary untracked files, links or nested repositories. Return removedIgnoredPaths.'),integration_ref:z.string().min(1).default('HEAD'),allow_patch_equivalent:z.boolean().default(false).describe('Accept cherry-picked commits only when every commit is covered and the current original HEAD still matches all touched paths. Merge commits are refused.'),verified:z.literal(true).optional(),idle_confirmed:z.literal(true).optional().describe('Interrupted cleanup requires fresh Windows/Linux ownership checks, parent idle confirmation and a summary. Nonempty targets still require verified=true and integrated commits.'),verification_summary:z.string().max(4000).default('')}).refine(v=>!!v.job_id!==!!v.job_ids,'Supply either job_id or job_ids'),annotations:{readOnlyHint:false,destructiveHint:true,openWorldHint:false}
 },tracked(async(input)=>{try{return reply(await dispatchMaintenance('cleanup',input,async phase=>{const {job_id,job_ids,dry_run,remove_ignored_artifacts,preserve_branch,integration_ref,allow_patch_equivalent,verified,idle_confirmed,verification_summary,unlink_links}=input;const options={dryRun:dry_run,removeIgnoredArtifacts:remove_ignored_artifacts,preserveBranch:preserve_branch,verified:verified===true,allowPatchEquivalent:allow_patch_equivalent,idleConfirmed:idle_confirmed,unlinkLinks:unlink_links,onPhase:phase};return job_ids?jobs.cleanupWorktrees(job_ids,integration_ref,verification_summary,options):jobs.cleanupWorktree(job_id!,integration_ref,verification_summary,options);}),input.verbose);}catch(e){return errorReply(e);}}));
 server.registerTool('agent_worktree_forget',{
   description:'Returns operation_id by default; poll agent_operation_status, including dry_run. Hide only a terminal job worktree listing after freshly proving its path, branch and Git registration are all absent. Never deletes workspace files, refs, job results or artifacts. Default dry_run=true. Apply requires verified=true and verification_summary. Historical/current PID warnings require acknowledge_process_warning=true and are retained in worktree.forgetAudit, not treated as verified cleanup. Active or finalizing job records, unknown path/ref absence and concurrent maintenance remain blocked. include_removed=true shows forgotten records. Physical cleanup retains its stricter process checks.',
   inputSchema:z.object({...maintenanceInput,job_id:z.string().uuid(),dry_run:z.boolean().default(true),verified:z.literal(true).optional(),idle_confirmed:z.literal(true).optional().describe('Legacy compatibility field; cannot replace process-warning acknowledgement.'),acknowledge_process_warning:z.boolean().default(false).describe('Explicitly acknowledge retained PID warnings for record-only forget. Never authorizes process termination or physical cleanup.'),verification_summary:z.string().max(4000).default('')}),annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false}
 },tracked(async(input)=>{try{return reply(await dispatchMaintenance('forget',input,phase=>jobs.worktreeMaintenance(input.job_id,'forget',{dryRun:input.dry_run,verified:input.verified,idleConfirmed:input.idle_confirmed,acknowledgeProcessWarning:input.acknowledge_process_warning,summary:input.verification_summary,onPhase:phase})),input.verbose);}catch(e){return errorReply(e);}}));
 server.registerTool('agent_worktree_list',{
   description:'List managed worktrees with bounded parallel inspection: job state, base/tip, commit/change counts, checkout health and integration into original HEAD. Disk scanning is off unless include_disk_size=true. Missing paths and metadata-only checkouts are explicit. Paginated; never deletes.',
   inputSchema:z.object({offset:z.number().int().min(0).default(0),limit:z.number().int().min(1).max(100).default(50),include_removed:z.boolean().default(false),include_disk_size:z.boolean().default(false),verbose:z.boolean().default(false)}),annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}
 },tracked(async({offset,limit,include_removed,include_disk_size,verbose})=>{try{return reply(await jobs.listWorktrees(offset,limit,include_removed,include_disk_size,verbose),verbose);}catch(e){return errorReply(e);}}));
 server.registerTool('agent_worktree_migrate',{
   description:'Move an idle managed worktree with git worktree move into persistent storage. Default dry_run=true. Interrupted jobs need absent-owner/process checks, plus parent idle_confirmed=true and verification_summary before apply. Inspect the worktree and remaining processes first; unknown or active ownership blocks. Does not automatically migrate existing worktrees. Updates gateway metadata; start a new provider session after moving because historical provider paths cannot be rewritten.',
   inputSchema:z.object({...maintenanceInput,job_id:z.string().uuid(),dry_run:z.boolean().default(true),target_root:z.string().min(1).optional(),idle_confirmed:z.literal(true).optional().describe('Parent confirms review found no remaining writer after interrupted ownership; cannot override process checks.'),verification_summary:z.string().max(4000).default('')}),annotations:{readOnlyHint:false,destructiveHint:true,openWorldHint:false}
 },tracked(async(input)=>{try{return reply(await dispatchMaintenance('migrate',input,phase=>jobs.worktreeMaintenance(input.job_id,'migrate',{dryRun:input.dry_run,targetRoot:input.target_root,idleConfirmed:input.idle_confirmed,summary:input.verification_summary,onPhase:phase})),input.verbose);}catch(e){return errorReply(e);}}));
 server.registerTool('agent_worktree_recover',{
   description:'Recover an idle damaged checkout with missing tracked files, unchanged index and no surviving tracked edits. Restores only missing files from HEAD; remove then removes the clean checkout while preserving its branch. Refuses unknown/missing/sparse checkouts and conflicting changes. Default dry_run=true; apply requires verified=true and a parent summary acknowledging missing files. Uncommitted lost content cannot be recovered from Git.',
   inputSchema:z.object({...maintenanceInput,unlink_links:z.boolean().default(false).describe('Explicitly unlink untracked symlinks/junctions only after review; external target metadata must remain unchanged and a fresh full scan must pass before Git removal. Default preserves all links.'),job_id:z.string().uuid(),action:z.enum(['restore','remove']).default('restore'),dry_run:z.boolean().default(true),verified:z.literal(true).optional(),idle_confirmed:z.literal(true).optional().describe('Required for interrupted-job apply alongside fresh successful Windows/Linux ownership checks and parent workspace/process review.'),verification_summary:z.string().max(4000).default('')}),annotations:{readOnlyHint:false,destructiveHint:true,openWorldHint:false}
 },tracked(async(input)=>{try{return reply(await dispatchMaintenance('recover',input,phase=>jobs.worktreeMaintenance(input.job_id,input.action,{dryRun:input.dry_run,verified:input.verified,idleConfirmed:input.idle_confirmed,summary:input.verification_summary,unlinkLinks:input.unlink_links,onPhase:phase})),input.verbose);}catch(e){return errorReply(e);}}));
 server.registerTool('agent_job_status',{
   description:'Read background job progress and final provider results. Poll while queued/running/cancelling. Check outcome, successCount, failureCount, skipped, and handoff even when some providers succeeded. Outcome success means provider turn execution, not verified completion criteria. Inspect execution.commands, completionCriteria, processExit and processWarnings separately. implementationProgress warns when observed reading continues without writes/commands; parent should review scope/next step, never automatically cancel or replay. Codex executionSpeed.effective/effectiveVerified reports the same work thread and turn CLI-applied speed; observed/verified is separate backend evidence and may remain unavailable. Missing telemetry is unavailable. Failed implementations require parent workspace review before continuing.',
   inputSchema:z.object({job_id:z.string().uuid(),verbose:z.boolean().default(false).describe('Default is a bounded summary under 20 KB. Complete results, review text and diagnostics are retained in immutable artifacts. verbose requests the full-detail artifact explicitly.')}),annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}
 },async({job_id,verbose})=>{try{return reply(await jobs.status(job_id,true),verbose);}catch(e){return errorReply(e);}});
 server.registerTool('agent_job_wait',{
   description:'Wait up to 25 seconds for completion and return compact status. Legacy timeout_seconds up to 60 are accepted but capped to 25. Works across gateway processes. Timeout or cancelling this wait never cancels the job; use agent_job_cancel for that. Reissue if wait.timed_out=true. Transport disconnect drains accepted work under its original deadline; host process termination cannot be prevented.',
   inputSchema:z.object({job_id:z.string().uuid(),timeout_seconds:z.number().min(0).max(60).default(25).describe('Maximum actual wait is 25 seconds. Values 26–60 remain accepted for compatibility and are clamped; see wait.effective_timeout_seconds.'),verbose:z.boolean().default(false)}),annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}
 },async({job_id,timeout_seconds,verbose},context)=>{try{return reply(await jobs.wait(job_id,timeout_seconds,true,context.mcpReq.signal),verbose);}catch(e){return errorReply(e);}});
 server.registerTool('agent_job_cancel',{
   description:'Cancel a background multi-agent job. Partial edits are preserved.',inputSchema:z.object({job_id:z.string().uuid()}),annotations:{readOnlyHint:false,destructiveHint:false,openWorldHint:false}
 },async({job_id})=>{try{return reply(await jobs.cancel(job_id));}catch(e){return errorReply(e);}});
 server.registerTool('agent_models',{
   description:'Discover model/effort choices and configured policies through official local CLI protocols using subscription sessions, without a model prompt. Cached for five minutes; refresh forces discovery. Missing or partial catalogs explicitly leave support unverified. Auto fields require a concrete parent selection plus selection_reason; fixed fields reject conflicts. Provider routing auto is separate and is not accepted here.',
   inputSchema:z.object({provider:z.string().default(visibleProviders().join(',')).describe('Explicit comma-separated provider names.'),refresh:z.boolean().optional()}),annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}
 },tracked(async({provider,refresh})=>{try{return reply(await router.models(provider,refresh??false));}catch(e){return errorReply(e);}}));
 server.registerTool('agent_status',{
   description:'Show detected MCP host plus Grok/Claude/Codex and enabled Gemini CLI/Antigravity CLI, availability, authentication, subscription-auth, quota and callable state. Quota includes limitKind, actual resetsAt (null if unknown), and retryAfter for rechecking. Host is detected from MCP clientInfo; no static host setting is used.',
   inputSchema:z.object({refresh:z.boolean().optional(),allow_self_provider:z.boolean().optional()}),annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}
 },tracked(async({refresh,allow_self_provider},context)=>{try{const [status,worktreeWarnings]=await Promise.all([router.status(detectHost(server,context),refresh??false,allow_self_provider),jobs.worktreeWarnings()]);return reply({...status,worktreeWarnings});}catch(e){return errorReply(e);}}));
 server.registerTool('agent_cli_status',{
   description:'Refresh provider CLI/version/auth/quota diagnostics without updating anything.',inputSchema:z.object({}),annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}
 },tracked(async(_input,context)=>{try{return reply(await router.status(detectHost(server,context),true));}catch(e){return errorReply(e);}}));
 server.registerTool('agent_cli_update',{
   description:'Explicit maintenance update for provider CLIs. Requires a comma-separated provider list; auto is forbidden. The current MCP host provider is never updated. Codex update is reported unsupported because its installation method varies.',
   inputSchema:z.object({provider:z.string().min(1).max(100)}),annotations:{readOnlyHint:false,destructiveHint:true,openWorldHint:true}
 },tracked(async({provider},context)=>{try{return reply(await router.cliUpdate(provider,detectHost(server,context)));}catch(e){return errorReply(e);}}));
 return server;
}

let closing:Promise<void>|undefined;
function closeBridge(cancel=true){
 if(cancel&&closing)void jobs.close();
 return closing??=(async()=>{await Promise.all([operations.drain(),cancel?jobs.close():jobs.drain()]);await releaseOwnedMaintenanceLocks();await shutdown();})();
}
maintenance=new MaintenanceGate(root,()=>jobs.isIdle()&&operations.isIdle()&&inFlight===0&&active.size===0,()=>{void closeBridge().finally(()=>process.exit(0));});
jobs.setMaintenanceCheck(()=>maintenance.assertAvailable());
maintenance.start();
const registry=new GatewayRegistry(root,stateRoot,()=>jobs.isIdle()&&operations.isIdle()&&inFlight===0&&active.size===0);
await registry.start();
process.on('exit',()=>{releaseOwnedMaintenanceLocksSync();registry.stop();maintenance.stop();});
// A host request timeout may disconnect stdio. It must not become job_cancel.
// Remain alive until accepted jobs persist their terminal result/deadline.
process.stdin.on('end',()=>{void closeBridge(false).finally(()=>process.exit(0));});
process.stdout.on('error',error=>{if((error as NodeJS.ErrnoException).code==='EPIPE')void closeBridge(false).finally(()=>process.exit(0));});
for(const s of ['SIGINT','SIGTERM'] as const)process.on(s,()=>{void closeBridge().finally(()=>process.exit(0));});

setMcpSelfTest(async()=>{
 const s=createServer();const c=new Client({name:'agent-bridge-compatibility-selftest',version:'2.12.2'});const [ct,st]=InMemoryTransport.createLinkedPair();
 try{await s.connect(st);await c.connect(ct);const result=await c.listTools();return ['agent_ask','agent_review','agent_investigate','agent_implement','agent_status','agent_cli_status','agent_cli_update','agent_job_status','agent_job_cancel'].every(name=>result.tools.some(t=>t.name===name));}
 finally{await c.close();await s.close();}
});

console.error(JSON.stringify({event:'agent_bridge_start',version:'2.12.2',providers:{grok:process.env.GROK_ENABLED??'default:true',claude:process.env.CLAUDE_ENABLED??'default:true',codex:process.env.CODEX_ENABLED??'default:true',gemini:process.env.GEMINI_ENABLED??'default:false',agy:process.env.AGY_ENABLED??'default:false'}}));
await serveStdio(createServer);
