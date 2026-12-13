import { chatHandoff } from "@hato/sdk/chat-handoff";
import { acpSystemPrompt } from "@hato/sdk/acp-protocol";
import { updateSubagents, knownSubagent, disconnectSubagents, openCodeChildUpdate, OPENCODE_CHILD_UPDATE, OPENCODE_CHILD_OPT_IN, hasWorkingSubagents, isTaggedChildTraffic, SUBAGENT_CONTINUATION_MS } from "@hato/sdk/acp-subagents";
import { providerMcpLaunch } from "@hato/sdk/provider-mcp";
// Standalone ACP controller. No dependency on desktop workspace/chat services. This plugin runs
// in hatod, so protocol requests, permissions and history survive desktop disconnection.
import type { AppModule, ModuleContext, Handle, ChatMessage, StreamSubscription } from "@hato/sdk/types";
import { JsonRpcPeer, errMsg, rpcError } from "@hato/sdk/runtime";
import { advertisedChoices } from "@hato/sdk/workflow-provider-options";
import { agentExecutable } from "@hato/sdk/agent-executable";
import { hostOs, isAbsolutePath, pathListSeparator } from "@hato/sdk/platform";
import { modelChoices, relativeAgentPath, agentPolicy, agentSettings, LOW_RISK_TOOL_KINDS, NO_AGENT_LIMITS, normalizeAgentLimits, cappedPolicy, agentRefusal, type AgentLimits, agentProgress, PROGRESS_INSTRUCTION, PROGRESS_MARKER_INSTRUCTION, scanProgressChunk, stripProgressMarkers, type AgentSpec, type AgentSession, type AgentPermission } from "@hato/sdk/persistent-agents";
import { imageAttachments } from "@hato/sdk/images";
import { acpDiffs } from "@hato/sdk/chat-diffs";
import { isLibraryRef, textDigest } from "@hato/sdk/library";
import { reportedUsage } from "@hato/sdk/context-usage";
import type { ChatDiff, ImageAttachment } from "@hato/sdk/types";

interface Live {
  session: AgentSession; peer: JsonRpcPeer; process: Handle; subscriptions: StreamSubscription[];
  permissions: Map<string, { value: AgentPermission; resolve:(v:any)=>void }>;
  queued: string[]; cancelSent: boolean; stopping: boolean; context: string; firstPrompt: boolean;
  /** Last reply characters, so a progress marker split across chunks is still found. */
  progressTail?: string;
  /** Agent supports `_session/steering`: follow-ups join the running turn instead of cancelling it. */
  steering: boolean;
  loadSession?: boolean;
  resumeSession?: boolean;
  loadingHistory?: boolean;
  systemPrompt: boolean;
  mcpStartupFailures?: Record<string, string>;
  /** A turn the provider runs without a prompt: an async task, or "implicit" work seen as stream traffic. */
  providerTurn?: { id: string; output: string; idleTimer?: ReturnType<typeof setTimeout> };
  /** Root tool calls reported pending/in progress and not yet finished; implicit turns stay busy. */
  openTools?: Set<string>;
  /** Last root stream update, bounding how long open tool calls keep an implicit turn busy. */
  lastStreamAt?: number;
  turn: number; stderr: string;
  toolTitles?: Map<string, string>;
  /** Cancels a turn that outlives the machine's maxTurnMinutes. */
  turnTimer?: any;
}
let db: Handle;
/** Machine limits sent by the desktop (remote-runtime); kept in this runtime's database. */
let limits: AgentLimits = NO_AGENT_LIMITS;
const sessions = new Map<string,AgentSession>();
const live = new Map<string,Live>();
const locks = new Map<string,Promise<any>>();
const now=()=>new Date().toISOString();
let writes: Promise<any> = Promise.resolve();
let pendingWrites = 0, inFlight = 0;
function serialize<T>(id:string, f:()=>Promise<T>):Promise<T> {
  const p=(locks.get(id)||Promise.resolve()).catch(()=>{}).then(f); locks.set(id,p);
  void p.finally(()=>{if(locks.get(id)===p)locks.delete(id);}).catch(()=>{}); return p;
}
function enqueue<T>(f:()=>Promise<T>):Promise<T> {
  pendingWrites++;
  const p=writes.catch(()=>{}).then(f); writes=p;
  void p.finally(() => { pendingWrites--; }).catch(() => {}); return p;
}
function persist(ctx:ModuleContext,s:AgentSession) {
  s.updatedAt=now(); s.revision++;
  const json=JSON.stringify(s);
  return enqueue(()=>ctx.host.db.exec(db,"INSERT INTO sessions(id, data) VALUES(?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",[s.id,json]));
}
function message(ctx:ModuleContext,s:AgentSession,role:ChatMessage["role"],text:string,title?:string,status?:string,images?:ImageAttachment[],toolCallId?:string,providerMessageId?:string|null,diffs?:ChatDiff[]) {
  const diffsJson=diffs?.length?JSON.stringify(diffs):null;
  // Persist each protocol chunk before turn completion; read projections merge adjacent chunks.
  // ACP messageId boundaries start a new row even within one provider turn.
  s.revision++;
  const turn=live.get(s.id)?.turn||0, providerSessionId=s.sessionId;
  const messageId=typeof providerMessageId==="string"&&providerMessageId?providerMessageId:null;
  return enqueue(async()=>{
    if(role==="tool" && toolCallId) {
      const existing=(await ctx.host.db.query<any>(db,"SELECT seq FROM messages WHERE session_id=? AND turn=? AND tool_call_id=? ORDER BY seq DESC LIMIT 1",[s.id,turn,toolCallId]))[0];
      if(existing)return ctx.host.db.exec(db,"UPDATE messages SET text=CASE WHEN ?1 = '' THEN text ELSE ?1 END,title=COALESCE(?2,title),status=COALESCE(?3,status),provider_message_id=COALESCE(?5,provider_message_id),provider_session_id=?6,diffs_json=COALESCE(?7,diffs_json) WHERE seq=?4",[text,title||null,status||null,existing.seq,messageId,providerSessionId,diffsJson]);
    }
    if(role==="assistant"||role==="thought") {
      const last=(await ctx.host.db.query<any>(db,"SELECT seq,role,turn,provider_message_id,provider_session_id FROM messages WHERE session_id=? ORDER BY seq DESC LIMIT 1",[s.id]))[0];
      const sameMessage=last?.role===role&&last.turn===turn&&last.provider_session_id===providerSessionId&&((!messageId&&!last.provider_message_id)||(!!messageId&&messageId===last.provider_message_id));
      if(sameMessage)return ctx.host.db.exec(db,"UPDATE messages SET text=text||?,provider_session_id=? WHERE seq=?",[text,providerSessionId,last.seq]);
    }
    return ctx.host.db.exec(db,"INSERT INTO messages(session_id, role, text, title, status, turn, images_json, tool_call_id, provider_message_id, provider_session_id, diffs_json, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",[s.id,role,text,title||null,status||null,turn,images?.length?JSON.stringify(images):null,toolCallId||null,messageId,providerSessionId,diffsJson,now()]);
  });
}
function isProviderCommand(s:AgentSession,text:string) {
  const name=/^\/([^\s/]+)/.exec(text)?.[1];
  return !!name&&(s.commands||[]).some(c=>c.name===name);
}
const DESKTOP_MCP_IDS=["internal-remote-mcp-local","internal-local-mcp"];
/** Slash commands the provider advertises; bounded plain data for the chat composer. */
function providerCommands(list:unknown):NonNullable<AgentSession["commands"]> {
  if(!Array.isArray(list))return [];
  return list.slice(0,200).filter((c:any)=>c&&typeof c.name==="string"&&/^[^\s/]{1,80}$/.test(c.name)).map((c:any)=>({name:c.name,
    ...(typeof c.description==="string"?{description:c.description.slice(0,400)}:{}),
    ...(c.input&&typeof c.input==="object"?{input:typeof c.input.hint==="string"?{hint:c.input.hint.slice(0,200)}:{}}:{})}));
}
function publicSession(s:AgentSession) {
  // Secrets stay in the runner: env values and header values (e.g. OAuth bearer tokens) are redacted.
  const {inline,systemPrompt,progressInstruction,...rest}=s;
  return {...rest,inlineDigest:Object.fromEntries(Object.entries(inline||{}).map(([k,v])=>[k,textDigest(v)])),profile:{...s.profile,envRefs:{}},mcps:s.mcps.map((m:any)=>({...m,env:[],...(Array.isArray(m.headers)?{headers:m.headers.map((h:any)=>({name:h.name,value:""}))}:{})}))};
}
function session(id:any):AgentSession { const s=sessions.get(String(id)); if(!s)throw new Error("Unknown persistent agent");return s; }
async function request(c:Live,method:string,args:any,ms=120000):Promise<any> {
  let timer:ReturnType<typeof setTimeout>;
  const id=c.peer.nextRequestId;
  try { return await Promise.race([c.peer.request(method,args),new Promise((_,reject)=>{timer=setTimeout(()=>{c.peer.cancelRequest(id,`${method} timed out`);reject(new Error(`${method} timed out`));},ms);})]); }
  finally { clearTimeout(timer!); }
}
async function config(ctx:ModuleContext,c:Live,id:string,value:string) {
  if(c.session.status!=="ready")throw new Error("Agent must be idle to change model");
  if(id==="__model") {
    await request(c,"session/set_model",{sessionId:c.session.sessionId,modelId:value});
    c.session.models={...c.session.models,currentModelId:value};
  } else {
    const r=await request(c,"session/set_config_option",{sessionId:c.session.sessionId,configId:id,value});
    if(r.configOptions)c.session.configOptions=r.configOptions;
  }
  c.session.model=value; await persist(ctx,c.session);
}
/** Apply one advertised provider setting: configOptions when advertised, legacy modes/models otherwise. */
async function applySetting(c:Live,id:string,value:string|boolean) {
  const s=c.session;
  const option=(s.configOptions||[]).find((o:any)=>o.id===id);
  if(option) {
    if(option.type==="boolean"&&typeof value!=="boolean")throw new Error(`Setting '${id}' requires a boolean value`);
    if(option.type!=="boolean"&&typeof value!=="string")throw new Error(`Setting '${id}' requires a string value`);
    const r=await request(c,"session/set_config_option",{sessionId:s.sessionId,configId:id,...(option.type==="boolean"?{type:"boolean",value}:{value})});
    if(Array.isArray(r?.configOptions))s.configOptions=r.configOptions;
  } else if(id==="__mode"&&s.modes) {
    await request(c,"session/set_mode",{sessionId:s.sessionId,modeId:String(value)});
    s.modes={...s.modes,currentModeId:String(value)};
  } else throw new Error(`Provider does not advertise setting '${id}'`);
}
function update(ctx:ModuleContext,c:Live,u:any) {
  const kind=u.sessionUpdate;
  const mcpStatus=u._meta?.claudeCode;
  if(mcpStatus?.kind==="mcpServerStatus" && typeof mcpStatus.server==="string") {
    const failures=c.mcpStartupFailures??=Object.create(null);
    failures[mcpStatus.server]=mcpStatus.status==="needs-auth"
      ? "Claude could not authenticate this MCP server." : "Claude reported that this MCP server failed to start.";
  } else if(kind==="tool_call" && u.status==="failed" && typeof u.toolCallId==="string" && u.toolCallId.startsWith("mcp_startup.")) {
    const name=/^mcp__(.+)__startup$/.exec(u.title)?.[1];
    if(name)(c.mcpStartupFailures??=Object.create(null))[name]="Codex reported that this MCP server did not start.";
  }
  if(kind==="async_task_spawned" && u.taskType==="turn" && typeof u.asyncTaskId==="string" && (c.session.status==="ready"||c.providerTurn?.id===IMPLICIT)) {
    if(c.providerTurn?.idleTimer)clearTimeout(c.providerTurn.idleTimer);
    c.providerTurn={id:u.asyncTaskId,output:""};
    c.turn=Math.max(c.turn+1,Date.now());
    c.cancelSent=false;c.session.status="busy";c.session.error=null;c.session.progress=null;c.progressTail="";
    emitProviderTurn(ctx,c,{phase:"started",turnId:u.asyncTaskId});
    void persist(ctx,c.session);
    return;
  }
  if(kind==="async_task_state_update" && c.providerTurn?.id===u.asyncTaskId && ["completed","failed","stopped"].includes(u.state)) {
    finishProviderTurn(ctx,c,u.state);
    return;
  }
  if(kind==="agent_message_chunk" || kind==="agent_thought_chunk") {
    if(u.content?.type==="text") {
      const text=String(u.content.text||"");
      if(kind==="agent_message_chunk" && c.providerTurn) c.providerTurn.output=(c.providerTurn.output+text).slice(-200_000);
      if(kind==="agent_message_chunk") {
        // Agents without workspace tools report progress as a reply marker (see PROGRESS_MARKER_INSTRUCTION).
        const scan=scanProgressChunk(c.progressTail||"",text);c.progressTail=scan.tail;
        if(scan.progress)c.session.progress=scan.progress;
      }
      void message(ctx,c.session,kind==="agent_thought_chunk"?"thought":"assistant",text,undefined,undefined,undefined,undefined,u.messageId||null).catch(e=>ctx.log.error(errMsg(e)));
    }
  } else if(kind==="tool_call" || kind==="tool_call_update") {
    if(c.session.workflow) ctx.events.emit("agent-runner.toolActivity", { sessionId: c.session.id, workflow: c.session.workflow, update: u });
    const text=(u.content||[]).map((x:any)=>x.content?.text||x.text||"").join("\n");
    const titles=c.toolTitles??=new Map<string,string>();
    if(u.toolCallId && u.title) titles.set(u.toolCallId,u.title);
    const title=u.title||titles.get(u.toolCallId)||u.toolCallId||"Tool";
    if(titles.size>500) titles.delete(titles.keys().next().value!);
    void message(ctx,c.session,"tool",text,title,u.status,undefined,u.toolCallId,u.messageId||null,acpDiffs(u.content)).catch(e=>ctx.log.error(errMsg(e)));
  } else if(kind==="plan") {
    void message(ctx,c.session,"plan",(u.entries||[]).map((e:any)=>`- ${e.content} (${e.status})`).join("\n")).catch(e=>ctx.log.error(errMsg(e)));
  } else if(kind==="config_option_update") { c.session.configOptions=u.configOptions||[];void persist(ctx,c.session); }
  else if(kind==="current_mode_update"&&c.session.modes) { c.session.modes={...c.session.modes,currentModeId:u.currentModeId};void persist(ctx,c.session); }
  else if(kind==="usage_update") { c.session.usage=reportedUsage(u);void persist(ctx,c.session); }
  else if(kind==="available_commands_update") { c.session.commands=providerCommands(u.availableCommands);void persist(ctx,c.session); }
}
const IMPLICIT="implicit";
const STREAM_UPDATES=new Set(["agent_message_chunk","agent_thought_chunk","tool_call","tool_call_update","plan"]);
/** Quiet time that ends an implicit turn. Agents usually stop after a reply, so that window is
 *  short; after thinking or tool output the model is still composing its next step (often 10–60 s). */
const IMPLICIT_REPLY_QUIET_MS=5000;
const IMPLICIT_WORK_QUIET_MS=60_000;
/** Open tool calls keep an implicit turn busy, but never past this much silence (lost completions). */
const IMPLICIT_MAX_SILENCE_MS=10*60_000;
const implicitQuietMs=(kind:string)=>kind==="agent_message_chunk"?IMPLICIT_REPLY_QUIET_MS:IMPLICIT_WORK_QUIET_MS;
/** Follow root tool calls so long-running tools are not mistaken for an idle agent. */
function trackOpenTool(c:Live,u:any) {
  if((u.sessionUpdate!=="tool_call"&&u.sessionUpdate!=="tool_call_update")||typeof u.toolCallId!=="string")return;
  const open=c.openTools??=new Set<string>();
  if(u.status==="completed"||u.status==="failed")open.delete(u.toolCallId);
  else if(u.sessionUpdate==="tool_call"||u.status==="pending"||u.status==="in_progress")open.add(u.toolCallId);
  if(open.size>200)open.delete(open.values().next().value!);
}
/** End an implicit turn now (cancel/stop) instead of waiting for its quiet window. */
function endImplicitTurn(ctx:ModuleContext,c:Live) {
  const pt=c.providerTurn;
  if(!pt||pt.id!==IMPLICIT)return;
  if(pt.idleTimer)clearTimeout(pt.idleTimer);
  c.providerTurn=undefined;c.openTools?.clear();
  if(c.session.status==="busy"||c.session.status==="waiting")c.session.status="ready";
  void persist(ctx,c.session);
}
/** Work the agent does without a prompt (it continues after its subagents finish, or streams a
 *  follow-up): shown as busy until it has been quiet for `ms`. Not reported to workflows. */
function startImplicitTurn(ctx:ModuleContext,c:Live,ms=1500) {
  if(c.session.status!=="ready"||c.providerTurn||c.stopping)return;
  c.providerTurn={id:IMPLICIT,output:""};
  c.session.status="busy";c.session.error=null;
  void persist(ctx,c.session);
  armImplicitTurn(ctx,c,ms);
}
function armImplicitTurn(ctx:ModuleContext,c:Live,ms=1500) {
  const pt=c.providerTurn;
  if(!pt||pt.id!==IMPLICIT)return;
  if(pt.idleTimer)clearTimeout(pt.idleTimer);
  pt.idleTimer=setTimeout(()=>{
    if(c.providerTurn!==pt||c.stopping||live.get(c.session.id)!==c)return;
    const toolsRunning=!!c.openTools?.size&&Date.now()-(c.lastStreamAt??0)<IMPLICIT_MAX_SILENCE_MS;
    if(c.permissions.size||hasWorkingSubagents(c.session.childSessions)||toolsRunning){armImplicitTurn(ctx,c);return;}
    c.providerTurn=undefined;c.openTools?.clear();
    if(c.session.status==="busy"||c.session.status==="waiting")c.session.status="ready";
    void persist(ctx,c.session).then(()=>drainQueued(ctx,c)).catch(e=>ctx.log.warn("implicit turn",errMsg(e)));
  },ms);
}
/** Send messages queued while the agent was busy, once it is idle again. */
async function drainQueued(ctx:ModuleContext,c:Live) {
  const s=c.session;
  if(s.status!=="ready"||!c.queued.length||c.stopping||live.get(s.id)!==c)return;
  const next=c.queued.join("\n\n");c.queued=[];
  await ctx.host.db.exec(db,"UPDATE sessions SET queue_json='[]' WHERE id=?",[s.id]);
  await prompt(ctx,c,next);
}
function emitProviderTurn(ctx:ModuleContext,c:Live,event:Record<string,unknown>) {
  if(c.session.workflow)ctx.events.emit("agent-runner.providerTurn",{...event,sessionId:c.session.id,workflow:c.session.workflow});
}
function finishProviderTurn(ctx:ModuleContext,c:Live,state:string,error?:string) {
  const turn=c.providerTurn;
  if(!turn)return;
  c.providerTurn=undefined;
  c.session.status="ready";c.session.error=error??null;
  emitProviderTurn(ctx,c,{phase:"finished",turnId:turn.id,state,output:stripProgressMarkers(turn.output).trim(),error});
  void persist(ctx,c.session);
}
/** One instruction file or skill as the agent receives it, with a fingerprint of its text. */
interface Instruction { path: string; label: string; text: string; digest: string; skill: boolean; name: string; description: string }
/** A SKILL.md front-matter value (plain, quoted, or a folded/literal block). */
function frontMatter(text:string,key:string):string {
  const header=/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)?.[1];if(!header)return "";
  const lines=header.split(/\r?\n/),i=lines.findIndex(l=>l.startsWith(key+":"));if(i<0)return "";
  const value=lines[i].slice(key.length+1).trim();
  if(/^[>|][-+]?$/.test(value)){const out:string[]=[];for(const l of lines.slice(i+1)){if(l&&!/^\s/.test(l))break;out.push(l.trim());}return out.join(" ").trim();}
  return value.replace(/^(["'])([\s\S]*)\1$/,"$2");
}
/** Skills are listed by name and description and read on demand; they need the skills_read tool. */
const lazySkills=(s:AgentSession)=>!!s.workspaceMcp;
/** Current texts of the agent file and enabled skills (workspace files are re-read; Library text is
 *  kept up to date by the desktop through `refreshInline`). */
async function readInstructions(ctx:ModuleContext,s:AgentSession):Promise<Instruction[]> {
  const paths=[...new Set([s.agentFile,...s.skills].filter(Boolean))] as string[];
  if(!paths.length)return [];
  const grant=await ctx.host.capabilities.request({kind:"fs",root:s.root,target:{kind:"local"}});
  try {
    const out:Instruction[]=[];let total=0;
    for(const path of paths) {
      let text:string;
      if(isLibraryRef(path)) {
        const t=s.inline?.[path];
        if(t===undefined)throw new Error(`Library entry ${path} is no longer attached; reselect it in the chat's skills`);
        text=t;
      } else {
        relativeAgentPath(path);
        const file=await ctx.host.fs.read(grant.grant,path,128*1024);
        if(file.binary||file.truncated)throw new Error(`Instruction file is binary or too large: ${path}`);
        text=file.text||"";
      }
      const skill=path!==s.agentFile;
      // Only texts sent in full count toward the prompt budget; lazily read skills cost metadata.
      if(!skill||!lazySkills(s))total+=text.length;
      if(total>128*1024)throw new Error("Selected instructions exceed the total 128 KiB budget; select fewer skills or enable Workspace tools so skills load on demand");
      const name=skill?frontMatter(text,"name")||path.split("/").slice(-2,-1)[0]||path:path;
      out.push({path,label:skill?`skill "${name}" (${path})`:`instruction file (${path})`,text,digest:textDigest(text),skill,name,description:skill?frontMatter(text,"description"):""});
    }
    return out;
  } finally { await ctx.host.capabilities.release(grant.grant); }
}
/** Instruction text for the next prompt: new or changed texts in full (with fingerprints), removed
 *  ones named, and a one-line fingerprint index the agent uses to notice a lost or stale copy. */
function instructionContext(s:AgentSession,current:Instruction[]) {
  // Sessions from before fingerprints: assume what is selected now was sent with the first prompt.
  const sent:Record<string,string>=(s.contextSent||s.systemPromptSent)?(s.sentDigests??Object.fromEntries(current.map(i=>[i.path,i.digest]))):{};
  const parts:string[]=[],lazy=lazySkills(s);
  const changed=current.filter(i=>sent[i.path]!==i.digest);
  // Full text: the instruction file always; skills only when the agent has no skills_read tool.
  for(const i of changed.filter(i=>!i.skill||!lazy))
    parts.push(`${sent[i.path]?"UPDATED instructions — replaces any earlier version of":"Instructions from"} ${i.label} [fingerprint ${i.digest}]:\n${i.text}`);
  // Metadata only: the agent reads a skill with skills_read when a task calls for it.
  const listed=changed.filter(i=>i.skill&&lazy);
  if(listed.length)parts.push(`${Object.keys(sent).length?"Skills added or updated":"Skills available"} (not loaded — when a task matches a skill's description, read its full text with the skills_read tool and the path below before acting; re-read a skill marked updated even if you read it before):\n`
    +listed.map(i=>`- ${i.name}${sent[i.path]?" (updated)":""}: ${i.description||"no description"} — path ${i.path} [fingerprint ${i.digest}]`).join("\n"));
  const removed=Object.keys(sent).filter(p=>!current.some(i=>i.path===p));
  if(removed.length)parts.push(`No longer in effect (stop following them): ${removed.join(", ")}`);
  const index=current.length?`[Hato instructions in effect: ${current.map(i=>`${i.label} #${i.digest}`).join("; ")}. ${lazy?"skills_read returns the current text and fingerprint of any of these; use it when you need a skill or no longer have the text":"If you no longer have one of these texts with that fingerprint in your context, ask the user to resend it"}.]`:"";
  return {preamble:parts.join("\n\n"),index,digests:Object.fromEntries(current.map(i=>[i.path,i.digest]))};
}
/** `mcps` with each server's `Authorization` header replaced by the value in `auth` (by server id). */
function withAuthorization(mcps:any[],auth:any):any[] {
  if(!auth||typeof auth!=="object")return mcps;
  return mcps.map(m=>typeof auth[m.id]==="string"&&Array.isArray(m.headers)?{...m,headers:[...m.headers.filter((h:any)=>String(h.name).toLowerCase()!=="authorization"),{name:"Authorization",value:auth[m.id]}]}:m);
}
async function stop(ctx:ModuleContext,id:string) {
  const s=session(id), c=live.get(id);
  if(c) {
    c.stopping=true; c.queued=[];
    finishProviderTurn(ctx,c,"stopped");
    for(const p of c.permissions.values())p.resolve({outcome:{outcome:"cancelled"}});
    c.permissions.clear();
    await ctx.host.process.closeStdin(c.process).catch(()=>{});
    await ctx.host.resources.release(c.process).catch(()=>{});
    for(const sub of c.subscriptions)await sub.close().catch(()=>{});
    c.peer.failAll("Agent stopped"); live.delete(id);
  }
  await ctx.modules.call("internal-remote-mcp","revoke",{sessionId:s.id}).catch(()=>{});
  await ctx.host.db.exec(db,"UPDATE sessions SET queue_json='[]' WHERE id=?",[id]);
  await ctx.host.db.exec(db,"UPDATE permissions SET resolved=1 WHERE session_id=?",[id]);
  s.status="stopped"; s.childSessions=disconnectSubagents(s.childSessions); await persist(ctx,s); return s;
}
async function start(ctx:ModuleContext,s:AgentSession,preserveConversation=false) {
  if(live.has(s.id))return live.get(s.id)!;
  s.status="starting";s.error=null;s.childSessions=disconnectSubagents(s.childSessions);await persist(ctx,s);
  let c:Live|undefined;
  try {
    if(limits.maxConcurrent&&live.size>=limits.maxConcurrent)throw new Error(`This machine allows ${limits.maxConcurrent} connected agent${limits.maxConcurrent===1?"":"s"} at once. Stop another agent first.`);
    const refused=agentRefusal(limits,s.profile?.provider,s.model);if(refused)throw new Error(refused);
    await readInstructions(ctx,s); // fail fast on missing or oversized instructions
    let mcpServers:any[]=s.mcps.map(({id,...server})=>server);
    if(s.workspaceMcp) {
      await ctx.modules.call("internal-remote-mcp","revoke",{sessionId:s.id});
      const server=await ctx.modules.call("internal-remote-mcp","endpoint",{sessionId:s.id,workspaceId:s.workspaceId,root:s.root,skills:[...new Set([s.agentFile,...s.skills].filter(Boolean))],inline:s.inline||{},daemon:s.daemon});
      const {id,...config}=server;mcpServers=[...mcpServers,config];
    }
    let sessionServers=mcpServers;
    const grant=await ctx.host.capabilities.request({kind:"process",root:s.root,target:{kind:"local"}});
    let spawned:{handle:string};
    try {
      const env={...(s.profile.envRefs||{})};
      const envRemove=s.profile.provider==="claude"&&s.claudeSubscription?["ANTHROPIC_API_KEY","ANTHROPIC_AUTH_TOKEN"]:[];
      envRemove.forEach(k=>delete env[k]);
      const resolved=await agentExecutable(ctx,grant.grant,s.root,s.profile.executable);
      // Apply the discovered PATH after login initialization, including for node shebangs and
      // child tools. Keep shell startup noise out of the ACP protocol stream.
      const os = hostOs(ctx), windows = os === "windows";
      let nodePath = "node", pathEnv = resolved.pathEnv;
      if (s.profile.mcpLaunch && mcpServers.some(server => !server.type || server.type === "stdio")) {
        const node = await agentExecutable(ctx, grant.grant, s.root, "node");
        nodePath = node.launch.executable; pathEnv = `${node.pathEnv}${pathListSeparator(os)}${resolved.pathEnv}`;
      }
      const launch = providerMcpLaunch(s.profile.mcpLaunch, resolved.launch.executable, [...resolved.launch.args, ...(s.profile.args || [])], env, mcpServers, nodePath);
      sessionServers = launch.sessionServers;
      // Windows: argv directly with PATH in the environment (envRemove drops the keys natively).
      // Elsewhere the login shell's `env` applies PATH after profile initialization.
      spawned=windows
        ? await ctx.host.process.spawn(grant.grant,{target:{kind:"local"},executable:launch.executable,args:launch.args,cwd:s.root,env:{...launch.env,PATH:pathEnv},envRemove})
        : await ctx.host.process.spawn(grant.grant,{target:{kind:"local"},executable:os==="macos"?"/bin/zsh":"/bin/sh",
        args:["-lc",envRemove.length?'exec /usr/bin/env -u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN "$@"':'exec /usr/bin/env "$@"',"hato-agent",`PATH=${pathEnv}`,launch.executable,...launch.args],cwd:s.root,env:launch.env,envRemove});
    } finally { await ctx.host.capabilities.release(grant.grant); }
    c={session:s,process:spawned.handle,peer:null as any,subscriptions:[],permissions:new Map(),queued:[],cancelSent:false,stopping:false,context:"",firstPrompt:!s.contextSent,turn:Date.now(),stderr:"",steering:false,systemPrompt:false};
    const connection=c;
    c.peer=new JsonRpcPeer(line=>ctx.host.process.write(connection.process,line+"\n"));
    live.set(s.id,c);
    // Claude wakeups (finished background tasks) run turns nobody prompted; track them as busy so
    // chats and workflows show the work. Workflows can opt out via their setting.
    const trackProviderTurns=s.profile.provider==="claude" && s.trackAutonomousClaudeTurns!==false;
    // Unprompted work (continuing after subagents, follow-ups) shows as busy, except for workflow
    // sessions that opted out of tracking autonomous Claude turns.
    const implicitTurns=!(s.workflow && s.profile.provider==="claude" && s.trackAutonomousClaudeTurns===false);
    const onNotification=(method:string,params:any):void=>{
      // OpenCode child lifecycle/traffic: replayed as ordinary tagged root updates.
      if(!connection.stopping && (method===OPENCODE_CHILD_UPDATE || method===`_${OPENCODE_CHILD_UPDATE}`)) {
        const next=params?.rootSessionId===s.sessionId?openCodeChildUpdate(params):null;
        if(next)onNotification("session/update",next);
        return;
      }
      if(connection.stopping || method!=="session/update")return;
      const children=s.childSessions??={};
      if(params?.sessionId!==s.sessionId && !knownSubagent(children,params?.sessionId))return;
      const u=params.update||{};
      const childUpdate=knownSubagent(children,params?.sessionId)||isTaggedChildTraffic(params);
      const hadWorkingChildren=hasWorkingSubagents(children);
      if(updateSubagents(children,s.sessionId,params,connection.loadingHistory===true))void persist(ctx,s);
      if(childUpdate || u.sessionUpdate==="subagent_update" || u.sessionUpdate==="_hato_child_status") {
        // The parent continues with its subagents' results without a prompt: keep it working.
        if(implicitTurns && !connection.loadingHistory && hadWorkingChildren && !hasWorkingSubagents(children))startImplicitTurn(ctx,connection,SUBAGENT_CONTINUATION_MS);
        return;
      }
      if(connection.loadingHistory&&["user_message_chunk","agent_message_chunk","agent_thought_chunk","tool_call","tool_call_update","plan"].includes(u.sessionUpdate))return;
      if(!trackProviderTurns && (u.sessionUpdate==="async_task_spawned" || u.sessionUpdate==="async_task_state_update"))return;
      if(s.status==="starting" && ["user_message_chunk","agent_message_chunk","agent_thought_chunk","tool_call","tool_call_update","plan","async_task_spawned","async_task_state_update"].includes(u.sessionUpdate)) {
        if(u._meta?.claudeCode?.kind!=="mcpServerStatus" && !String(u.toolCallId||"").startsWith("mcp_startup."))return;
      }
      if(implicitTurns && !connection.loadingHistory && STREAM_UPDATES.has(u.sessionUpdate)) {
        trackOpenTool(connection,u);connection.lastStreamAt=Date.now();
        const quiet=implicitQuietMs(u.sessionUpdate);
        if(s.status==="ready")startImplicitTurn(ctx,connection,quiet);
        else armImplicitTurn(ctx,connection,quiet);
      }
      update(ctx,connection,u);
    };
    c.peer.onNotification=trackProviderTurns?(method,params)=>{
      // A prompt response and the next wakeup can be read in the same stdout chunk.
      // Process notifications in wire order with the prompt response handlers.
      void Promise.resolve().then(()=>onNotification(method,params)).catch(e=>ctx.log.error(errMsg(e)));
    }:onNotification;
    c.peer.onRequest=async(method,params)=>{
      if(method!=="session/request_permission")throw rpcError(-32601,"Unsupported agent request");
      if(params.sessionId!==s.sessionId && !knownSubagent(s.childSessions||{},params.sessionId))throw rpcError(-32602,"Wrong session");
      const tool=params.toolCall||{},options:any[]=params.options||[];
      const allowOnce=options.find(o=>o.kind==="allow_once")||options.find(o=>String(o.kind).startsWith("allow"));
      if(limits.deniedToolKinds.includes(tool.kind)) {
        const reject=options.find(o=>o.kind==="reject_once")||options.find(o=>String(o.kind).startsWith("reject"));
        await message(ctx,s,"system",`Refused "${tool.title||tool.kind}": ${tool.kind} tools are not allowed on this machine.`);
        return reject?{outcome:{outcome:"selected",optionId:reject.optionId}}:{outcome:{outcome:"cancelled"}};
      }
      const policy=cappedPolicy(agentPolicy(s),limits);
      if(allowOnce&&(policy==="autopilot"||(policy==="auto-low"&&LOW_RISK_TOOL_KINDS.has(tool.kind)))) {
        ctx.log.info(`${policy} approved "${tool.title||tool.kind||"tool"}" for ${s.name}`);
        return {outcome:{outcome:"selected",optionId:allowOnce.optionId}};
      }
      const id=crypto.randomUUID();
      const value={id,request:params,createdAt:now()};
      await ctx.host.db.exec(db,"INSERT INTO permissions(id,session_id,data) VALUES(?,?,?)",[id,s.id,JSON.stringify(value)]);
      s.status="waiting";await persist(ctx,s);
      return new Promise(resolve=>connection.permissions.set(id,{value,resolve}));
    };
    c.subscriptions.push(await ctx.host.streams.listen(c.process,{channel:"stdout"},chunk=>connection.peer.feed(chunk),error=>{
      if(connection.stopping)return;
      const reason=error?errMsg(error):`Agent exited${connection.stderr?": "+connection.stderr.slice(-600):""}`;
      finishProviderTurn(ctx,connection,"failed",reason);
      s.status="interrupted";s.error=reason;
      s.childSessions=disconnectSubagents(s.childSessions);
      connection.peer.failAll(s.error);live.delete(s.id);
      for(const p of connection.permissions.values())p.resolve({outcome:{outcome:"cancelled"}});
      void persist(ctx,s);
    }));
    c.subscriptions.push(await ctx.host.streams.listen(c.process,{channel:"stderr"},chunk=>{connection.stderr=(connection.stderr+chunk).slice(-4000);}));
    // Claude ACP reports wakeups and background follow-up turns via its AIR async-task extension.
    const asyncTasks=trackProviderTurns
      ? {_meta:{jetbrains:{air:{version:1,capabilities:["asyncTasks"]}}}} : {};
    const init=await request(c,"initialize",{protocolVersion:1,clientCapabilities:{subagents:{},fs:{readTextFile:false,writeTextFile:false},terminal:false,session:{configOptions:{boolean:{}}},...asyncTasks,_meta:{...OPENCODE_CHILD_OPT_IN,...(asyncTasks as any)?._meta}},clientInfo:{name:"hato-agents",version:"0.1.0"}});
    if(init.protocolVersion!==1)throw new Error("Unsupported ACP version");
    c.steering=init._meta?.steering?.supported===true;
    c.loadSession=init.agentCapabilities?.loadSession===true;
    c.resumeSession=!!init.agentCapabilities?.sessionCapabilities?.resume;
    s.promptImages=init.agentCapabilities?.promptCapabilities?.image===true;
    c.systemPrompt=!!init.agentCapabilities?.sessionCapabilities?.systemPrompt;
    const fullInstructions=instructionContext({...s,contextSent:false,systemPromptSent:false,progressInstruction:undefined,sentDigests:undefined},await readInstructions(ctx,s));
    let trustedInstructions=[s.workspaceMcp?PROGRESS_INSTRUCTION:PROGRESS_MARKER_INSTRUCTION,fullInstructions.preamble,fullInstructions.index].filter(Boolean).join("\n\n");
    let systemPrompt=acpSystemPrompt(init.agentCapabilities,trustedInstructions);
    let lifecycle={cwd:s.root,mcpServers:sessionServers,...(systemPrompt?{systemPrompt}:{})};
    // Remote MCP servers need the provider's matching transport (e.g. Codex has HTTP but not SSE).
    const caps=init.agentCapabilities?.mcpCapabilities||{};
    for(const m of sessionServers as any[])if((m.type==="http"||m.type==="sse")&&!caps[m.type])throw new Error(`${s.profile.name} cannot connect to ${m.type.toUpperCase()} MCP server “${m.name}”. Use a provider that supports it${m.type==="sse"?" or switch the server to Streamable HTTP":""}.`);
    let result:any;
    if(s.sessionId && !c.loadSession && !c.resumeSession) {
      if(!preserveConversation)throw new Error("Provider cannot reload this session; create a new agent to avoid losing its context");
      if(s.contextSent)throw new Error("This provider cannot resume the conversation with new MCP settings.");
      s.sessionId=null;
    }
    if(s.sessionId) {
      const copilot=s.profile.provider==="copilot";
      const preferred=copilot&&c.loadSession?["session/load","session/resume"]:["session/resume","session/load"];
      const methods=preferred.filter((method,index)=> (method==="session/resume"?!!c?.resumeSession:!!c?.loadSession) && preferred.indexOf(method)===index);
      let lastError:any;
      for(const method of methods) {
        try {
          c.loadingHistory=method==="session/load";
          result=await request(c,method,{...lifecycle,sessionId:s.sessionId});
          lastError=null;break;
        } catch(e) {
          if ((e as any)?.rpcCode !== -32002) throw e;
          lastError=e;
          ctx.log.warn(`${method} failed for ${s.name}${methods.indexOf(method)<methods.length-1?"; trying the other resume method":""}`,errMsg(e));
        } finally { c.loadingHistory=false; }
      }
      if(lastError) {
        if(preserveConversation && s.contextSent)throw new Error(`Provider could not resume the conversation with the updated configuration: ${errMsg(lastError)}`);
        // The provider no longer has this session (never prompted, expired or removed): start a
        // new one, as desktop chats do, instead of leaving the agent unable to reconnect.
        ctx.log.warn(`provider resume failed for ${s.name}; starting a new provider session`,errMsg(lastError));
        const hadHistory=!!s.contextSent;
        s.sessionId=null;s.contextSent=false;s.progressInstruction=undefined;c.firstPrompt=true;s.handoffPending=true;s.systemPromptSent=false;
        // A new provider session has seen nothing: it gets the full instructions, which is also
        // what prompt() compares against (a partial set here made prompt() restart forever).
        trustedInstructions=[s.workspaceMcp?PROGRESS_INSTRUCTION:PROGRESS_MARKER_INSTRUCTION,fullInstructions.preamble,fullInstructions.index].filter(Boolean).join("\n\n");
        systemPrompt=acpSystemPrompt(init.agentCapabilities,trustedInstructions);
        lifecycle={cwd:s.root,mcpServers:sessionServers,...(systemPrompt?{systemPrompt}:{})};
        if(hadHistory)await message(ctx,s,"system",`The provider could not resume its previous session (${errMsg(lastError)}). Started a new one: a bounded dialogue handoff will accompany the next prompt.`);
      }
    }
    if(!s.sessionId) {
      s.childSessions={};
      result=await request(c,"session/new",lifecycle);
      if(typeof result.sessionId!=="string"||!result.sessionId)throw new Error("Provider did not return a session id");
      s.sessionId=result.sessionId;
    }
    if(systemPrompt){s.systemPrompt=trustedInstructions;s.sentDigests=fullInstructions.digests;s.systemPromptSent=true;}else{s.systemPrompt=null;s.systemPromptSent=false;}
    s.configOptions=result.configOptions||[];s.models=result.models||null;s.modes=result.modes||null;s.status="ready";
    if(s.model) {
      const choice=modelChoices(s).find(m=>m.id===s.model);
      if(!choice)throw new Error(`Provider does not advertise model ${s.model}`);
      await config(ctx,c,choice.configId,choice.id);
    }
    { const current=(s.models as any)?.currentModelId; const refused=agentRefusal(limits,s.profile?.provider,current?String(current):undefined); if(refused)throw new Error(refused); }
    if(s.reasoning) {
      const choices=advertisedChoices(s);
      if(!choices.reasoningId||!choices.reasoning.some(o=>o.value===s.reasoning))throw new Error(`Provider does not advertise reasoning ${s.reasoning} for this model`);
      const configured=await request(c,"session/set_config_option",{sessionId:s.sessionId,configId:choices.reasoningId,value:s.reasoning});
      if(configured.configOptions)s.configOptions=configured.configOptions;
    }
    // Saved provider options (mode, effort, ...) follow the agent across reconnects. An option the
    // provider stopped advertising is dropped rather than blocking the connection.
    for(const [id,value] of Object.entries(agentSettings(s.settings))) {
      try{await applySetting(c,id,value);}
      catch(e){ctx.log.warn(`dropping setting ${id} for ${s.name}: ${errMsg(e)}`);const next={...s.settings};delete next[id];s.settings=next;}
    }
    await persist(ctx,s); return c;
  } catch(e) {
    if(c) { await stop(ctx,s.id); }
    else if(s.workspaceMcp) await ctx.modules.call("internal-remote-mcp","revoke",{sessionId:s.id}).catch(()=>{});
    s.status="error";s.error=errMsg(e);await persist(ctx,s);throw e;
  }
}
async function cancelTurn(ctx:ModuleContext,c:Live) {
  if(c.turnTimer){clearTimeout(c.turnTimer);c.turnTimer=undefined;}
  for(const p of c.permissions.values())p.resolve({outcome:{outcome:"cancelled"}});c.permissions.clear();
  await ctx.host.db.exec(db,"UPDATE permissions SET resolved=1 WHERE session_id=?",[c.session.id]);
  if(c.providerTurn&&c.providerTurn.id!==IMPLICIT)await request(c,"_session/async_task/stop",{sessionId:c.session.sessionId,asyncTaskId:c.providerTurn.id});
  else { endImplicitTurn(ctx,c); await c.peer.notify("session/cancel",{sessionId:c.session.sessionId}); }
}
function promptBlocks(text:string,images:ImageAttachment[]) {
  return [...(text?[{type:"text",text}]:[]),...images.map(i=>({type:"image",mimeType:i.mimeType,data:i.data}))];
}
async function prompt(ctx:ModuleContext,c:Live,text:string,images:ImageAttachment[]=[],refreshed=false) {
  const s=c.session;
  if(s.status!=="ready")throw new Error("Agent is not idle");
  const currentInstructions=await readInstructions(ctx,s);
  const instructions=instructionContext(s,currentInstructions);
  if(c.systemPrompt) {
    const full=instructionContext({...s,contextSent:false,systemPromptSent:false,progressInstruction:undefined,sentDigests:undefined},currentInstructions);
    const trusted=[s.workspaceMcp?PROGRESS_INSTRUCTION:PROGRESS_MARKER_INSTRUCTION,full.preamble,full.index].filter(Boolean).join("\n\n");
    // Restart once to refresh the system prompt; never loop if the restart still differs.
    if(!refreshed && (!s.systemPromptSent || s.systemPrompt!==trusted)) {
      if(s.sessionId && !c.loadSession && !c.resumeSession)throw new Error("Provider cannot refresh system instructions without a new conversation");
      await stop(ctx,s.id);
      return prompt(ctx,await start(ctx,s,true),text,images,true);
    }
  }
  const handoff = s.handoffPending ? chatHandoff((await ctx.host.db.query<any>(db,"SELECT role,text FROM messages WHERE session_id=? AND role IN ('user','assistant') ORDER BY seq DESC LIMIT 12",[s.id])).reverse()) : "";
  if(s.status!=="ready" || c.stopping)throw new Error("Agent is not idle");
  c.turn=Math.max(c.turn+1,Date.now());c.cancelSent=false;s.status="busy";s.error=null;s.progress=null;c.progressTail="";c.openTools?.clear();
  const turn=c.turn;
  if(c.turnTimer)clearTimeout(c.turnTimer);
  if(limits.maxTurnMinutes)c.turnTimer=setTimeout(()=>{
    if(live.get(s.id)!==c||c.turn!==turn||!["busy","waiting"].includes(s.status))return;
    void message(ctx,s,"system",`Turn stopped: it ran longer than this machine allows (${limits.maxTurnMinutes} min).`).then(()=>cancelTurn(ctx,c)).catch(e=>ctx.log.warn("turn limit",errMsg(e)));
  },limits.maxTurnMinutes*60_000);
  await message(ctx,s,"user",text,undefined,undefined,images);await persist(ctx,s);
  // The first prompt of a session with Hato's workspace tools also carries the progress instruction.
  const progressInstruction=s.workspaceMcp?PROGRESS_INSTRUCTION:PROGRESS_MARKER_INSTRUCTION;
  const context=[!s.systemPromptSent&&s.progressInstruction!==progressInstruction?progressInstruction:"",s.systemPromptSent?"":instructions.preamble,handoff].filter(Boolean).join("\n\n"); s.handoffPending=false; c.firstPrompt=false;s.contextSent=true;if(!s.systemPromptSent)s.progressInstruction=progressInstruction;s.sentDigests=instructions.digests;await persist(ctx,s);
  // The fingerprint index goes only with messages that (re)send instructions: the first one and
  // after a skill is switched on/off or its text changes. Other messages are sent as typed.
  const body=(context?`${context}\n\nUser request:\n${text}`:text)+(instructions.preamble&&instructions.index?`\n\n${instructions.index}`:"");
  void c.peer.request("session/prompt",{sessionId:s.sessionId,prompt:promptBlocks(body,images)}).then(async r=>{
    if(c.turn===turn&&c.turnTimer){clearTimeout(c.turnTimer);c.turnTimer=undefined;}
    if(c.stopping || live.get(s.id)!==c || c.turn!==turn)return;
    const cleanup=enqueue(()=>ctx.host.db.exec(db,"UPDATE permissions SET resolved=1 WHERE session_id=?",[s.id]));
    for(const pending of c.permissions.values())pending.resolve({outcome:{outcome:"cancelled"}});
    c.permissions.clear();
    // Tool calls the provider left open in this turn must not pin a later implicit turn busy.
    c.openTools?.clear();
    s.status="ready";
    const ended=message(ctx,s,"system",`Turn ended: ${r.stopReason||"complete"}`);
    await Promise.all([cleanup,ended]);await persist(ctx,s);
    await drainQueued(ctx,c);
  },async e=>{
    if(c.stopping||c.turn!==turn)return;
    if(live.get(s.id)!==c)return;
    s.status="ready";s.error=errMsg(e);await message(ctx,s,"error",s.error);await persist(ctx,s);
  }).catch(e=>ctx.log.error(errMsg(e)));
  return {accepted:true,turn};
}
const mod:AppModule={
  id:"agent-runner",moduleApiVersion:1,
  async activate(ctx) {
    db=await ctx.host.db.openNamespace("agent-runner");
    await ctx.host.db.exec(db,"CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, data TEXT NOT NULL, queue_json TEXT NOT NULL DEFAULT '[]'); CREATE TABLE IF NOT EXISTS messages(seq INTEGER PRIMARY KEY AUTOINCREMENT,session_id TEXT NOT NULL,role TEXT NOT NULL,text TEXT NOT NULL,title TEXT,status TEXT,turn INTEGER); CREATE INDEX IF NOT EXISTS messages_session ON messages(session_id,seq); CREATE TABLE IF NOT EXISTS permissions(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,data TEXT NOT NULL,resolved INTEGER NOT NULL DEFAULT 0)");
    const columns=await ctx.host.db.query<any>(db,"PRAGMA table_info(messages)");
    if(!columns.some(c=>c.name==="tool_call_id"))await ctx.host.db.exec(db,"ALTER TABLE messages ADD COLUMN tool_call_id TEXT");
    if(!columns.some(c=>c.name==="images_json"))await ctx.host.db.exec(db,"ALTER TABLE messages ADD COLUMN images_json TEXT");
    if(!columns.some(c=>c.name==="provider_message_id"))await ctx.host.db.exec(db,"ALTER TABLE messages ADD COLUMN provider_message_id TEXT");
    if(!columns.some(c=>c.name==="provider_session_id"))await ctx.host.db.exec(db,"ALTER TABLE messages ADD COLUMN provider_session_id TEXT");
    if(!columns.some(c=>c.name==="diffs_json"))await ctx.host.db.exec(db,"ALTER TABLE messages ADD COLUMN diffs_json TEXT");
    if(!columns.some(c=>c.name==="created_at"))await ctx.host.db.exec(db,"ALTER TABLE messages ADD COLUMN created_at TEXT");
    for(const row of await ctx.host.db.query<any>(db,"SELECT data FROM sessions")) {
      const s:AgentSession=JSON.parse(row.data);
      s.childSessions=disconnectSubagents(s.childSessions);
      if(["starting","ready","busy","waiting"].includes(s.status)) {s.status="interrupted";s.error="Runtime restarted; reconnect to resume. An interrupted turn is never replayed automatically.";await persist(ctx,s);}
      sessions.set(s.id,s);
    }
    await ctx.host.db.exec(db,"UPDATE permissions SET resolved=1 WHERE resolved=0");
    await ctx.host.db.exec(db,"CREATE TABLE IF NOT EXISTS runtime_settings(key TEXT PRIMARY KEY, value_json TEXT NOT NULL)");
    const saved=await ctx.host.db.query<any>(db,"SELECT value_json FROM runtime_settings WHERE key='limits'");
    limits=normalizeAgentLimits(saved.length?JSON.parse(saved[0].value_json):null);
  },
  canSwap:()=>({ok:live.size===0&&locks.size===0&&pendingWrites===0&&inFlight===0,reason:"Stop persistent agents before replacing their runtime"}),
  methods:{
    /** Machine limits from the desktop's remote-runtime. Applied to new connections, turns and
     *  permission requests; agents already connected beyond a new concurrency limit keep running. */
    async setLimits(ctx,a,meta) {
      if(!["daemon-client","remote-runtime"].includes(meta?.caller))throw new Error("Only the desktop sets machine limits");
      limits=normalizeAgentLimits(a?.limits);
      await ctx.host.db.exec(db,"INSERT INTO runtime_settings(key,value_json) VALUES('limits',?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json",[JSON.stringify(limits)]);
      return {limits,connected:live.size};
    },
    limits:()=>({limits,connected:live.size}),
    /** report_progress from the agent's workspace MCP endpoint. Sidebar state only: no message is recorded. */
    setProgress:(ctx:ModuleContext,a:any,meta:any)=>{
      if(!["internal-remote-mcp","daemon-client"].includes(meta?.caller))throw new Error("Only workspace endpoints report progress");
      const s=sessions.get(String(a?.sessionId));if(!s)throw new Error("Unknown agent session");
      s.progress=agentProgress(a);return {percent:s.progress.percent};
    },
    health:()=>({ok:true,reasoning:true,mcpActivity:true,toolTitles:true,chatSettings:true,images:true,policy:true,workflowTurnBoundaries:true,connected:live.size}),
    async fork(ctx,a,meta) {
      if(!["internal-remote-mcp","daemon-client"].includes(meta.caller))throw new Error("Only workspace controllers can create child agents");
      const parent=session(a.parentId);
      const spec:AgentSession={...parent,id:crypto.randomUUID(),name:String(a.name||"Background worker").slice(0,120),customName:true,model:String(a.model||parent.model),sessionId:null,contextSent:false,systemPrompt:null,systemPromptSent:false,progressInstruction:undefined,sentDigests:undefined,status:"starting",error:null,createdAt:now(),updatedAt:now(),revision:0,configOptions:[],models:null,workflow:undefined,trackAutonomousClaudeTurns:undefined};
      sessions.set(spec.id,spec);await persist(ctx,spec);
      const c=await serialize(spec.id,()=>start(ctx,spec));
      if(a.text)await prompt(ctx,c,String(a.text));
      return publicSession(spec);
    },
    list:()=>[...sessions.values()].sort((a,b)=>b.createdAt.localeCompare(a.createdAt)).map(publicSession),
    async create(ctx,a) {
      const spec=a.spec as AgentSpec;
      if(!spec||typeof spec.id!=="string"||!spec.name?.trim()||!(typeof spec.root==="string"&&isAbsolutePath(spec.root))||!spec.profile?.executable||!Array.isArray(spec.profile.args)||!Array.isArray(spec.skills)||!Array.isArray(spec.mcps))throw new Error("Invalid agent configuration");
      if(sessions.has(spec.id))throw new Error("Agent already exists");
      const fields: (keyof AgentSpec)[] = ["id", "name", "workspaceId", "workspaceName", "root", "machineId", "profile", "model", "reasoning", "agentFile", "skills", "mcps", "inline", "claudeSubscription", "workspaceMcp", "daemon", "autopilot", "approvalPolicy", "settings", "customName", "workflow", "trackAutonomousClaudeTurns"];
      const clean = Object.fromEntries(fields.filter(key => Object.prototype.hasOwnProperty.call(spec, key)).map(key => [key, spec[key]])) as unknown as AgentSpec;
      const s:AgentSession={...clean,contextSent:false,systemPrompt:null,systemPromptSent:false,progressInstruction:undefined,sentDigests:undefined,status:"starting",sessionId:null,createdAt:now(),updatedAt:now(),error:null,configOptions:[],models:null,revision:0};
      sessions.set(s.id,s);await persist(ctx,s);
      await serialize(s.id,()=>start(ctx,s)); return publicSession(s);
    },
    async view(ctx,a) {
      const s=session(a.id); await writes;
      const limit=Math.min(Math.max(Number(a.limit)||100,1),200);
      const rows=await ctx.host.db.query<any>(db,"SELECT * FROM messages WHERE session_id=? AND seq < ? ORDER BY seq DESC LIMIT ?",[s.id,Number(a.before)||Number.MAX_SAFE_INTEGER,limit+1]);
      const older=rows.length>limit; if(older)rows.pop(); rows.reverse();
      const messages:ChatMessage[]=[];
      for(const r of rows) {
        const last=messages[messages.length-1];
        if(last && (r.role==="assistant"||r.role==="thought") && last.role===r.role && (last as any).turn===r.turn && (last as any).providerMessageId===(r.provider_message_id||null) && (last as any).providerSessionId===(r.provider_session_id||null))last.text+=r.text;
        else {
          let images:ImageAttachment[]|undefined;
          try{images=r.images_json?imageAttachments(JSON.parse(r.images_json)):undefined;}catch{images=undefined;}
          let diffs:ChatDiff[]|undefined;
          try{diffs=r.diffs_json?JSON.parse(r.diffs_json):undefined;}catch{diffs=undefined;}
          messages.push({key:`agent-msg-${r.seq}`,role:r.role,text:r.text,title:r.title,status:r.status,...(images?.length?{images}:{}),...(Array.isArray(diffs)&&diffs.length?{diffs}:{}),...(r.created_at?{at:r.created_at}:{}),turn:r.turn,providerMessageId:r.provider_message_id||null,providerSessionId:r.provider_session_id||null} as ChatMessage);
        }
      }
      const permissions=await ctx.host.db.query<any>(db,"SELECT data FROM permissions WHERE session_id=? AND resolved=0 ORDER BY rowid",[s.id]);
      const queue=await ctx.host.db.query<any>(db,"SELECT queue_json FROM sessions WHERE id=?",[s.id]);
      return {session:publicSession(s),messages,before:older?rows[0].seq:null,permissions:permissions.map(p=>JSON.parse(p.data)),queued:JSON.parse(queue[0]?.queue_json||"[]"),mcpStartupFailures:live.get(s.id)?.mcpStartupFailures};
    },
    send:(ctx,a)=>serialize(String(a.id),async()=>{
      const s=session(a.id),text=String(a.text||"").trim(),images=imageAttachments(a.images);
      if((!text&&!images.length)||text.length>128*1024)throw new Error("Prompt is empty or too large");
      if(a.currentTurnOnly===true && s.status!=="busy" && s.status!=="waiting")return {promptRequired:true};
      // Refreshed OAuth headers from the desktop: an idle agent restarts (resuming its session) so
      // its MCP servers stop receiving the expired token; a busy one picks them up on its next start.
      const mcps=withAuthorization(s.mcps,a.authorization);
      if(JSON.stringify(mcps)!==JSON.stringify(s.mcps)) {
        s.mcps=mcps;
        if(live.has(s.id)&&s.status==="ready")await stop(ctx,s.id);else await persist(ctx,s);
      }
      const c=await start(ctx,s);
      if(images.length&&!s.promptImages)throw new Error(`${s.profile.name} does not support image prompts. Choose a provider with image support.`);
      if(s.status==="busy"||s.status==="waiting") {
        if(a.steer!==true)throw new Error("Agent is busy; use Steer");
        // A provider slash command runs as its own prompt: it waits for the turn instead of being
        // injected into it or interrupting it.
        const command=!images.length&&isProviderCommand(s,text);
        // Without steering support (or if it fails) a follow-up interrupts the turn, as before.
        let interrupt=!c.steering&&!command;
        if(c.steering&&!c.queued.length&&!command) {
          // Inject into the running turn; only a turn that already ended needs a new prompt.
          let outcome="unsupported";
          try{const r=await request(c,"_session/steering",{sessionId:s.sessionId,prompt:promptBlocks(text,images),_meta:{steering:{idleBehavior:"promptRequired"}}},30000);outcome=r?.outcome==="promptRequired"?"promptRequired":"steered";}
          catch(e){ctx.log.warn("steering failed; falling back to interrupt",errMsg(e));interrupt=true;}
          if(outcome==="steered"){await message(ctx,s,"user",text,undefined,undefined,images);await persist(ctx,s);return {steered:true};}
          if(outcome==="promptRequired") {
            if(a.currentTurnOnly===true)return {promptRequired:true};
            if((s.status as string)==="ready")return prompt(ctx,c,text,images);  // the turn may end while steering
            if(images.length)throw new Error("Wait for the agent to finish its turn before sending pictures");
            c.queued.push(text);
            await ctx.host.db.exec(db,"UPDATE sessions SET queue_json=? WHERE id=?",[JSON.stringify(c.queued),s.id]);
            return {queued:true};
          }
        }
        if(a.currentTurnOnly===true)return {promptRequired:true};
        if(images.length)throw new Error("Wait for the agent to finish its turn before sending pictures");
        c.queued.push(text);
        await ctx.host.db.exec(db,"UPDATE sessions SET queue_json=? WHERE id=?",[JSON.stringify(c.queued),s.id]);
        if(interrupt&&!c.cancelSent) {
          c.cancelSent=true;
          for(const p of c.permissions.values())p.resolve({outcome:{outcome:"cancelled"}});
          c.permissions.clear();
          await ctx.host.db.exec(db,"UPDATE permissions SET resolved=1 WHERE session_id=?",[s.id]);
          await c.peer.notify("session/cancel",{sessionId:s.sessionId});}
        return {queued:true};
      }
      return prompt(ctx,c,text,images);
    }),
    reconnect:(ctx,a)=>serialize(String(a.id),async()=>{
      const s=session(a.id);
      if(["busy","waiting","starting"].includes(s.status))throw new Error("Wait for the agent to finish its turn, or cancel it, before reconnecting");
      if(live.has(s.id))await stop(ctx,s.id);
      if(typeof a.claudeSubscription==="boolean")s.claudeSubscription=a.claudeSubscription;
      // The desktop's current daemon binary and home: an earlier build's copy may be gone.
      if(s.daemon&&typeof a.daemon?.bin==="string"&&typeof a.daemon?.dir==="string")s.daemon={bin:a.daemon.bin,dir:a.daemon.dir};
      // Refreshed OAuth headers from the desktop replace the expired ones before reconnecting.
      s.mcps=withAuthorization(s.mcps,a.authorization);
      // Desktop-hosted servers are reissued by the desktop on reconnect (new port and token); only
      // servers the agent already uses can be replaced.
      const fresh=new Map((Array.isArray(a.endpoints)?a.endpoints:[]).filter((m:any)=>m&&DESKTOP_MCP_IDS.includes(m.id)).map((m:any)=>[m.id,m]));
      if(fresh.size)s.mcps=(s.mcps as any[]).map(m=>fresh.get(m.id)??m);
      await start(ctx,s);return s;
    }),
    stop:(ctx,a)=>serialize(String(a.id),()=>stop(ctx,String(a.id))),
    async cancel(ctx,a) {const c=live.get(String(a.id));if(c)await cancelTurn(ctx,c);return null;},
    setModel:(ctx,a)=>serialize(String(a.id),async()=>{const c=live.get(String(a.id));if(!c)throw new Error("Reconnect agent first");const choice=modelChoices(c.session).find(m=>m.id===a.model);if(!choice)throw new Error("Unknown model");const refused=agentRefusal(limits,c.session.profile?.provider,choice.id);if(refused)throw new Error(refused);await config(ctx,c,choice.configId,choice.id);return c.session;}),
    /** Change one provider option (mode, reasoning, ...) on the connected agent and keep it for reconnects. */
    setConfig:(ctx,a)=>serialize(String(a.id),async()=>{
      const c=live.get(String(a.id));if(!c)throw new Error("Reconnect agent first");
      if(c.session.status!=="ready")throw new Error("Agent must be idle to change its settings");
      const id=String(a.configId||""),value=typeof a.value==="boolean"?a.value:String(a.value??"");
      const model=modelChoices(c.session).find(m=>m.configId===id&&m.id===value);
      if(id==="__model"||model){if(!model)throw new Error("Unknown model");const refused=agentRefusal(limits,c.session.profile?.provider,model.id);if(refused)throw new Error(refused);await config(ctx,c,model.configId,model.id);c.session.usage=null;await persist(ctx,c.session);return publicSession(c.session);}
      await applySetting(c,id,value);
      c.session.settings={...agentSettings(c.session.settings),[id]:value};
      await persist(ctx,c.session);return publicSession(c.session);
    }),
    async setPolicy(ctx,a,meta) {
      if(meta.caller!=="daemon-client")throw new Error("Only the desktop gateway changes approval policy");
      const s=session(a.id),wanted=a.policy==="autopilot"?"autopilot":a.policy==="auto-low"?"auto-low":"ask";
      const policy=cappedPolicy(wanted,limits);
      if(policy!==wanted)throw new Error(`This machine allows at most "${limits.approvalCap}" approval for agents.`);
      if(policy==="autopilot")return mod.methods!.setAutopilot(ctx,{id:s.id,enabled:true},meta);
      const before=agentPolicy(s);
      s.approvalPolicy=policy;
      if(s.autopilot)return mod.methods!.setAutopilot(ctx,{id:s.id,enabled:false},meta);
      if(before!==policy){await persist(ctx,s);await message(ctx,s,"system",policy==="auto-low"?"Auto-approving low-risk tools (read, search, think, fetch); other requests wait for review.":"Approval policy: every permission request waits for review.");}
      return publicSession(s);
    },
    async setAutopilot(ctx,a,meta) {
      if(meta.caller!=="daemon-client")throw new Error("Only the desktop gateway changes autopilot");
      const s=session(a.id),enabled=a.enabled===true;
      if(enabled&&limits.approvalCap!=="autopilot")throw new Error(`Autopilot is not allowed on this machine (at most "${limits.approvalCap}" approval).`);
      if(!!s.autopilot!==enabled) {
        s.autopilot=enabled;await persist(ctx,s);
        await message(ctx,s,"system",enabled?"Autopilot enabled: tool permissions are approved automatically, including Git task creation (which still needs the desktop open).":"Autopilot disabled: permission requests wait for review.");
        // Requests already waiting are approved too, so enabling autopilot unblocks the agent.
        const c=live.get(s.id);
        if(enabled&&c)for(const p of [...c.permissions.values()]) {
          const options:any[]=p.value.request.options||[];
          const allowOnce=options.find(o=>o.kind==="allow_once")||options.find(o=>String(o.kind).startsWith("allow"));
          if(!allowOnce)continue;
          await ctx.host.db.exec(db,"UPDATE permissions SET resolved=1 WHERE id=?",[p.value.id]);
          c.permissions.delete(p.value.id);p.resolve({outcome:{outcome:"selected",optionId:allowOnce.optionId}});
        }
        if(c&&c.session.status==="waiting"&&!c.permissions.size){c.session.status="busy";await persist(ctx,c.session);}
      }
      return publicSession(s);
    },
    /** Change an agent's configuration. Anything besides the name restarts a connected agent; a new
     *  provider also starts a new provider session. Instructions are re-sent on the next prompt. */
    update:(ctx,a,meta)=>serialize(String(a.id),async()=>{
      const s=session(a.id),p=a.patch||{};
      // The workflow runtime reconfigures only the sessions of its own workflow blocks (hot updates).
      if(meta.caller!=="daemon-client"&&!(meta.caller==="workflow-runner"&&s.workflow))throw new Error("Only the desktop gateway edits agents");
      const name=String(p.name||"").trim().slice(0,120);if(!name)throw new Error("Agent name is required");
      // A patch without `profile` renames only.
      if(p.profile!==undefined&&(!p.profile?.executable||!Array.isArray(p.profile.args)||!Array.isArray(p.skills)||!Array.isArray(p.mcps)))throw new Error("Invalid agent configuration");
      const trackAutonomousClaudeTurns=meta.caller==="workflow-runner" && p.profile?.provider==="claude"
        ? p.trackAutonomousClaudeTurns!==false : s.trackAutonomousClaudeTurns;
      const configChanged=p.profile!==undefined&&JSON.stringify([s.profile,s.model,s.agentFile,s.skills,s.mcps,!!s.workspaceMcp,s.inline||{},s.trackAutonomousClaudeTurns])!==JSON.stringify([p.profile,String(p.model||""),p.agentFile||null,p.skills,p.mcps,!!p.workspaceMcp,p.inline||{},trackAutonomousClaudeTurns]);
      if(configChanged&&["busy","waiting","starting"].includes(s.status))throw new Error("Wait for the agent to finish its turn, or cancel it, before changing its configuration");
      const wasLive=live.has(s.id);
      const workflowUpdate=meta.caller==="workflow-runner"&&configChanged;
      const previous=workflowUpdate?{...s}:undefined;
      if(workflowUpdate && s.profile.id===p.profile.id && s.contextSent && live.get(s.id)?.loadSession===false && live.get(s.id)?.resumeSession===false)
        throw new Error("This provider cannot resume the conversation with new MCP settings.");
      if(configChanged&&wasLive)await stop(ctx,s.id);
      const newProvider=configChanged&&s.profile.id!==p.profile.id;
      const instructionsChanged=configChanged&&JSON.stringify([s.agentFile,s.skills,s.inline||{}])!==JSON.stringify([p.agentFile||null,p.skills,p.inline||{}]);
      s.name=name;
      if(typeof p.customName==="boolean")s.customName=p.customName;
      if(configChanged) {
        Object.assign(s,{profile:p.profile,model:String(p.model||""),agentFile:p.agentFile||null,skills:p.skills,mcps:p.mcps,workspaceMcp:!!p.workspaceMcp,inline:p.inline&&typeof p.inline==="object"?p.inline:{},trackAutonomousClaudeTurns,contextSent:newProvider||(instructionsChanged&&!s.sentDigests)?false:s.contextSent});
        if(newProvider){s.handoffPending=true;s.sessionId=null;s.configOptions=[];s.models=null;s.modes=null;s.usage=null;s.commands=[];s.systemPrompt=null;s.systemPromptSent=false;s.progressInstruction=undefined;s.sentDigests=undefined;s.reasoning="";s.settings={};}
      }
      if(workflowUpdate) {
        try { await start(ctx,s,!newProvider); }
        catch(e) {
          Object.assign(s,previous,{status:"stopped",revision:s.revision});
          if(wasLive)await start(ctx,s,true).catch(e=>ctx.log.warn("Restoring the previous workflow session failed",errMsg(e)));
          else await persist(ctx,s);
          throw e;
        }
      } else {
        await persist(ctx,s);
        if(configChanged&&wasLive)await start(ctx,s);
      }
      return publicSession(s);
    }),
    /** Desktop gateway: replace the text of attached Library entries after a Library edit. No restart;
     *  the next prompt sends the changed text (its fingerprint differs from what was sent). */
    refreshInline:(ctx,a,meta)=>serialize(String(a.id),async()=>{
      if(meta.caller!=="daemon-client")throw new Error("Only the desktop gateway refreshes Library text");
      const s=session(a.id),next={...(s.inline||{})};let changed=false;
      for(const [k,v] of Object.entries(a.inline||{}))if(k in next&&typeof v==="string"&&next[k]!==v){next[k]=v;changed=true;}
      if(!changed)return publicSession(s);
      s.inline=next;await persist(ctx,s);
      if(s.workspaceMcp)await ctx.modules.call("internal-remote-mcp","updateInline",{sessionId:s.id,inline:next}).catch(()=>{});
      return publicSession(s);
    }),
    /** Drop the conversation: history, pending permissions and queued steering, then a fresh provider session. */
    clear:(ctx,a,meta)=>serialize(String(a.id),async()=>{
      if(meta.caller!=="daemon-client")throw new Error("Only the desktop gateway clears agents");
      const s=session(a.id);
      if(["busy","waiting","starting"].includes(s.status))throw new Error("Cancel the running turn before clearing the session");
      const wasLive=live.has(s.id);
      if(wasLive)await stop(ctx,s.id);
      await writes;
      await ctx.host.db.exec(db,"DELETE FROM messages WHERE session_id=?",[s.id]);
      await ctx.host.db.exec(db,"DELETE FROM permissions WHERE session_id=?",[s.id]);
      Object.assign(s,{sessionId:null,handoffPending:false,contextSent:false,systemPrompt:null,systemPromptSent:false,progressInstruction:undefined,sentDigests:undefined,error:null,configOptions:[],models:null});
      await persist(ctx,s);
      if(wasLive)await start(ctx,s);
      return publicSession(s);
    }),
    /** Stop the agent and delete it with its history. */
    remove:(ctx,a,meta)=>serialize(String(a.id),async()=>{
      if(meta.caller!=="daemon-client")throw new Error("Only the desktop gateway removes agents");
      const s=session(a.id);
      await stop(ctx,s.id);
      await writes;
      sessions.delete(s.id);
      await ctx.host.db.exec(db,"DELETE FROM messages WHERE session_id=?",[s.id]);
      await ctx.host.db.exec(db,"DELETE FROM permissions WHERE session_id=?",[s.id]);
      await ctx.host.db.exec(db,"DELETE FROM sessions WHERE id=?",[s.id]);
      return null;
    }),
    async permission(ctx,a) {
      const c=live.get(String(a.id)),p=c?.permissions.get(String(a.permissionId));if(!c||!p)throw new Error("Permission request is no longer active");
      const option=p.value.request.options?.find((o:any)=>o.optionId===a.optionId);
      if(!option)throw new Error("Invalid permission option");
      await ctx.host.db.exec(db,"UPDATE permissions SET resolved=1 WHERE id=?",[p.value.id]);
      c.permissions.delete(p.value.id);c.session.status=c.permissions.size?"waiting":"busy";await persist(ctx,c.session);
      p.resolve({outcome:{outcome:"selected",optionId:option.optionId}});return null;
    },
  },
};
for(const [name,method] of Object.entries(mod.methods!)) {
  mod.methods![name]=async(ctx,a,meta)=>{
    inFlight++;
    try{return await method(ctx,a,meta);}finally{inFlight--;}
  };
}
export default mod;
