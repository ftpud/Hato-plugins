import type { AppModule, ModuleContext } from '@hato/sdk/types';
import { errMsg, targetFor, workspaceGrant, type WorkspaceDescriptor } from '@hato/sdk/runtime';
import type { LimitsSnapshot } from '@hato/sdk/usage-limits';

// Copilot CLI implements ACP directly. Hato's shared services own workspace routing,
// process setup, sessions, MCP, model discovery and trusted permission handling.
// Plan usage comes from the CLI's own server mode (the protocol behind GitHub's Copilot SDK): one
// `account.getQuota` request, no session, no model request, and no token passes through Hato.
const QUOTA_ARGS = ['--headless', '--no-auto-update', '--log-level', 'error', '--stdio'];
const TIMEOUT_MS = 25000;

/** Server-mode messages received so far (LSP-style `Content-Length` framing). */
export function quotaMessages(text: string): any[] {
  return text.split(/Content-Length: \d+\r?\n(?:[^\r\n]+\r?\n)*\r?\n/).flatMap(part => { try { return part.trim() ? [JSON.parse(part)] : []; } catch { return []; } });
}

/** Paid plans count premium requests; Copilot Free has none and counts chat requests instead. */
export function quotaLimits(result: any, now = Date.now()): LimitsSnapshot {
  const snapshots = result?.quotaSnapshots || {}, premium = snapshots.premium_interactions, chat = snapshots.chat;
  const usable = (q: any) => q && (q.isUnlimitedEntitlement === true || Number(q.entitlementRequests) > 0);
  const quota = usable(premium) ? premium : usable(chat) ? chat : null;
  const base: LimitsSnapshot = { provider: 'copilot', windows: [], plan: null, updatedAt: now, source: 'probe', error: null };
  if (!quota) return { ...base, error: 'Copilot reported no monthly allowance for this account' };
  const kind = quota === premium ? 'premium requests' : 'chat requests';
  if (quota.isUnlimitedEntitlement) return { ...base, plan: `Unlimited ${kind}`, error: `This Copilot plan has unlimited ${kind}` };
  const total = Number(quota.entitlementRequests), used = Number(quota.usedRequests);
  const usedPercent = typeof quota.remainingPercentage === 'number' && Number.isFinite(quota.remainingPercentage)
    ? 100 - quota.remainingPercentage : Number.isFinite(used) ? used / total * 100 : 0;
  const resetsAt = typeof quota.resetDate === 'string' ? Date.parse(quota.resetDate) : NaN;
  return { ...base, plan: `${Number.isFinite(used) ? Math.round(used * 10) / 10 : '?'} of ${total} ${kind} this month`,
    windows: [{ id: 'monthly', label: 'Mo', usedPercent: Math.max(0, Math.min(100, usedPercent)), resetsAt: Number.isFinite(resetsAt) ? resetsAt : null, resetsText: null }] };
}

async function queryQuota(ctx: ModuleContext, a: any): Promise<any> {
  const desc: WorkspaceDescriptor = await ctx.modules.call('workspace', 'resolve', { workspaceId: a.workspaceId });
  const { grant } = await workspaceGrant(ctx, desc, 'process');
  const leading: string[] = Array.isArray(a.executableArgs) ? a.executableArgs.filter((x: unknown) => typeof x === 'string') : [];
  const proc = await ctx.host.process.spawn(grant, { target: await targetFor(ctx, desc), executable: a.executablePath ?? 'copilot', args: [...leading, ...QUOTA_ARGS],
    cwd: desc.rootAbsolutePath, ...(a.env === undefined ? {} : { env: a.env }), envRemove: a.envRemove ?? [], loginShell: desc.location !== 'local' });
  let timer: ReturnType<typeof setTimeout> | undefined, sub: { close(): Promise<unknown> } | undefined;
  try {
    let resolve!: (value: any) => void, reject!: (error: Error) => void, text = '';
    const answer = new Promise<any>((yes, no) => { resolve = yes; reject = no; });
    answer.catch(() => {}); // it can fail before it is awaited below
    timer = setTimeout(() => reject(new Error('the Copilot CLI did not answer')), TIMEOUT_MS);
    sub = await ctx.host.streams.listen(proc.handle, { channel: 'stdout' }, (chunk: string) => {
      text = (text + chunk).slice(-200000);
      const reply = quotaMessages(text).find(m => m?.id === 1 && !m.method);
      if (reply) reply.error ? reject(new Error(reply.error.message || 'request failed')) : resolve(reply.result);
    }, () => reject(new Error('the Copilot CLI stopped; update it with `copilot update` and check `copilot login`')));
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'account.getQuota', params: {} });
    await ctx.host.process.write(proc.handle, `Content-Length: ${body.length}\r\n\r\n${body}`);
    return await answer;
  } finally {
    if (timer) clearTimeout(timer);
    await sub?.close().catch(() => {});
    await ctx.host.process.terminate(proc.handle).catch(() => {});
    await ctx.host.resources.release(proc.handle).catch(() => {});
  }
}

export default {
  id: 'copilot-provider', moduleApiVersion: 1,
  methods: {
    sessionLimits: () => null,
    async limits(ctx, a) {
      try { return quotaLimits(await queryQuota(ctx, a)); }
      catch (error) { throw new Error(`Copilot plan usage is unavailable: ${errMsg(error)}`); }
    },
  },
} satisfies AppModule;
