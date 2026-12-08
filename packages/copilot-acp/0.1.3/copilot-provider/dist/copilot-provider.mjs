// ../sdk/sha256.ts
var K = new Uint32Array([
  1116352408,
  1899447441,
  3049323471,
  3921009573,
  961987163,
  1508970993,
  2453635748,
  2870763221,
  3624381080,
  310598401,
  607225278,
  1426881987,
  1925078388,
  2162078206,
  2614888103,
  3248222580,
  3835390401,
  4022224774,
  264347078,
  604807628,
  770255983,
  1249150122,
  1555081692,
  1996064986,
  2554220882,
  2821834349,
  2952996808,
  3210313671,
  3336571891,
  3584528711,
  113926993,
  338241895,
  666307205,
  773529912,
  1294757372,
  1396182291,
  1695183700,
  1986661051,
  2177026350,
  2456956037,
  2730485921,
  2820302411,
  3259730800,
  3345764771,
  3516065817,
  3600352804,
  4094571909,
  275423344,
  430227734,
  506948616,
  659060556,
  883997877,
  958139571,
  1322822218,
  1537002063,
  1747873779,
  1955562222,
  2024104815,
  2227730452,
  2361852424,
  2428436474,
  2756734187,
  3204031479,
  3329325298
]);

// ../sdk/runtime.ts
var grantCache = /* @__PURE__ */ new Map();
var sshCache = /* @__PURE__ */ new Map();
function sshProfileSpec(ssh) {
  return { profileId: ssh.profileId, host: ssh.host, port: ssh.port, user: ssh.user, identityFile: ssh.identityFile ?? null, transport: ssh.transport ?? "ssh", ...ssh.auth ? { auth: ssh.auth } : {} };
}
function sshConnect(ctx, desc) {
  if (desc.location !== "ssh" || !desc.ssh) throw new Error("not an SSH workspace");
  const key = desc.machineId;
  let p = sshCache.get(key);
  if (!p) {
    p = ctx.host.ssh.connect(sshProfileSpec(desc.ssh));
    sshCache.set(key, p);
    p.catch(() => sshCache.delete(key));
  }
  return p;
}
function forgetSsh(machineId) {
  sshCache.delete(machineId);
  for (const k of Array.from(grantCache.keys())) if (k.includes("|" + machineId + "|")) grantCache.delete(k);
}
async function daemonTargetFor(ctx, desc) {
  switch (desc.location) {
    case "local":
      return { kind: "local" };
    case "ssh":
      return { kind: "ssh", connection: (await sshConnect(ctx, desc)).connection };
    case "cloud": {
      if (!desc.cloudHostId) throw new Error("Cloud workspace is missing its host.");
      const target = await ctx.modules.call("cloud", "target", {
        hostId: desc.cloudHostId,
        machineId: desc.machineId
      }, { timeoutMs: 62e4 });
      if (target?.kind !== "cloud" || !target.connection) throw new Error("Invalid Cloud daemon route.");
      return target;
    }
    default:
      throw new Error("Unsupported workspace location.");
  }
}
async function targetFor(ctx, desc) {
  if (desc.location === "local") return { kind: "local" };
  if (desc.location === "cloud") return daemonTargetFor(ctx, desc);
  const c = await sshConnect(ctx, desc);
  return { kind: "ssh", connection: c.connection, machineId: c.machineId };
}
async function workspaceGrant(ctx, desc, kind, root) {
  const r = root || desc.rootAbsolutePath;
  const cloud = desc.location === "cloud" ? await targetFor(ctx, desc) : null;
  const key = kind + "|" + desc.machineId + "|" + r + "|" + (cloud?.kind === "cloud" ? cloud.connection : "");
  let p = grantCache.get(key);
  if (!p) {
    p = (async () => {
      const target = cloud ?? await targetFor(ctx, desc);
      return ctx.host.capabilities.request({ kind, root: r, target });
    })();
    grantCache.set(key, p);
    p.catch(() => grantCache.delete(key));
  }
  try {
    return await p;
  } catch (e) {
    if (e && (e.code === "ENOTCONN" || e.code === "EBADF")) forgetSsh(desc.machineId);
    throw e;
  }
}
function errMsg(e) {
  return e && (e.message || String(e)) || "unknown error";
}

// modules/services/copilot-provider/src/index.ts
var QUOTA_ARGS = ["--headless", "--no-auto-update", "--log-level", "error", "--stdio"];
var TIMEOUT_MS = 25e3;
function quotaMessages(text) {
  return text.split(/Content-Length: \d+\r?\n(?:[^\r\n]+\r?\n)*\r?\n/).flatMap((part) => {
    try {
      return part.trim() ? [JSON.parse(part)] : [];
    } catch {
      return [];
    }
  });
}
function quotaLimits(result, now = Date.now()) {
  const snapshots = result?.quotaSnapshots || {}, premium = snapshots.premium_interactions, chat = snapshots.chat;
  const usable = (q) => q && (q.isUnlimitedEntitlement === true || Number(q.entitlementRequests) > 0);
  const quota = usable(premium) ? premium : usable(chat) ? chat : null;
  const base = { provider: "copilot", windows: [], plan: null, updatedAt: now, source: "probe", error: null };
  if (!quota) return { ...base, error: "Copilot reported no monthly allowance for this account" };
  const kind = quota === premium ? "premium requests" : "chat requests";
  if (quota.isUnlimitedEntitlement) return { ...base, plan: `Unlimited ${kind}`, error: `This Copilot plan has unlimited ${kind}` };
  const total = Number(quota.entitlementRequests), used = Number(quota.usedRequests);
  const usedPercent = typeof quota.remainingPercentage === "number" && Number.isFinite(quota.remainingPercentage) ? 100 - quota.remainingPercentage : Number.isFinite(used) ? used / total * 100 : 0;
  const resetsAt = typeof quota.resetDate === "string" ? Date.parse(quota.resetDate) : NaN;
  return {
    ...base,
    plan: `${Number.isFinite(used) ? Math.round(used * 10) / 10 : "?"} of ${total} ${kind} this month`,
    windows: [{ id: "monthly", label: "Mo", usedPercent: Math.max(0, Math.min(100, usedPercent)), resetsAt: Number.isFinite(resetsAt) ? resetsAt : null, resetsText: null }]
  };
}
async function queryQuota(ctx, a) {
  const desc = await ctx.modules.call("workspace", "resolve", { workspaceId: a.workspaceId });
  const { grant } = await workspaceGrant(ctx, desc, "process");
  const leading = Array.isArray(a.executableArgs) ? a.executableArgs.filter((x) => typeof x === "string") : [];
  const proc = await ctx.host.process.spawn(grant, {
    target: await targetFor(ctx, desc),
    executable: a.executablePath ?? "copilot",
    args: [...leading, ...QUOTA_ARGS],
    cwd: desc.rootAbsolutePath,
    ...a.env === void 0 ? {} : { env: a.env },
    envRemove: a.envRemove ?? [],
    loginShell: desc.location !== "local"
  });
  let timer, sub;
  try {
    let resolve, reject, text = "";
    const answer = new Promise((yes, no) => {
      resolve = yes;
      reject = no;
    });
    answer.catch(() => {
    });
    timer = setTimeout(() => reject(new Error("the Copilot CLI did not answer")), TIMEOUT_MS);
    sub = await ctx.host.streams.listen(proc.handle, { channel: "stdout" }, (chunk) => {
      text = (text + chunk).slice(-2e5);
      const reply = quotaMessages(text).find((m) => m?.id === 1 && !m.method);
      if (reply) reply.error ? reject(new Error(reply.error.message || "request failed")) : resolve(reply.result);
    }, () => reject(new Error("the Copilot CLI stopped; update it with `copilot update` and check `copilot login`")));
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "account.getQuota", params: {} });
    await ctx.host.process.write(proc.handle, `Content-Length: ${body.length}\r
\r
${body}`);
    return await answer;
  } finally {
    if (timer) clearTimeout(timer);
    await sub?.close().catch(() => {
    });
    await ctx.host.process.terminate(proc.handle).catch(() => {
    });
    await ctx.host.resources.release(proc.handle).catch(() => {
    });
  }
}
var index_default = {
  id: "copilot-provider",
  moduleApiVersion: 1,
  methods: {
    sessionLimits: () => null,
    async limits(ctx, a) {
      try {
        return quotaLimits(await queryQuota(ctx, a));
      } catch (error) {
        throw new Error(`Copilot plan usage is unavailable: ${errMsg(error)}`);
      }
    }
  }
};
export {
  index_default as default,
  quotaLimits,
  quotaMessages
};
