import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bundle = async () => {
  const result = await build({ entryPoints: [path.join(root, 'modules/services/mcp-auth/src/index.ts')], alias: { '@hato/sdk': path.join(root, '../sdk') }, bundle: true, format: 'esm', write: false });
  return (await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64') + '#' + Math.random())).default;
};
const URL_ = 'https://mcp.example.com/mcp';
const record = (over = {}) => ({ resource: URL_, issuer: 'https://auth.example.com', tokenEndpoint: 'https://auth.example.com/token', clientId: 'c', authMethod: 'none',
  accessToken: 'old', refreshToken: 'r1', obtainedAt: Date.now() - 3_600_000, expiresAt: Date.now() + 60_000, ...over });
function harness(reply) {
  const store = {}, requests = [];
  const ctx = {
    log: { warn() {} }, state: { set() {} }, events: { emit() {} },
    modules: { call: async (_m, method, a) => method === 'settings.get' ? store[a.key] : (store[a.key] = structuredClone(a.value)) },
    host: { net: { fetch: async (req) => { requests.push(req); return reply(req); } } },
  };
  return { ctx, store, requests };
}
const meta = { caller: 'ai-sessions' };

test('a token close to expiry is refreshed, keeping the refresh token when none is returned', async () => {
  const mod = await bundle(), h = harness(() => ({ status: 200, headers: {}, body: JSON.stringify({ access_token: 'new', expires_in: 3600 }) }));
  h.store['mcp-auth.tokens.v1'] = { s: record() };
  await mod.activate(h.ctx);
  try {
    assert.equal(await mod.methods.authorization(h.ctx, { serverId: 's', url: URL_ }, meta), 'Bearer new');
    assert.match(h.requests[0].body, /grant_type=refresh_token/);
    assert.equal(h.store['mcp-auth.tokens.v1'].s.refreshToken, 'r1');
    assert.equal(await mod.methods.authorization(h.ctx, { serverId: 's', url: URL_ }, meta), 'Bearer new');
    assert.equal(h.requests.length, 1);
  } finally { await mod.deactivate(h.ctx); }
});

test('a transient refresh failure keeps a token that is still valid; invalid_grant signs out', async () => {
  const mod = await bundle();
  let reply = { status: 503, headers: {}, body: 'down' };
  const h = harness(() => reply);
  h.store['mcp-auth.tokens.v1'] = { s: record() };
  await mod.activate(h.ctx);
  try {
    assert.equal(await mod.methods.authorization(h.ctx, { serverId: 's', url: URL_ }, meta), 'Bearer old');
    reply = { status: 400, headers: {}, body: JSON.stringify({ error: 'invalid_grant' }) };
    await assert.rejects(mod.methods.authorization(h.ctx, { serverId: 's', url: URL_ }, meta), /sign in again/);
    assert.deepEqual(h.store['mcp-auth.tokens.v1'], {});
  } finally { await mod.deactivate(h.ctx); }
});

test('tokens are refreshed in the background before they expire', async () => {
  const mod = await bundle(), h = harness(() => ({ status: 200, headers: {}, body: JSON.stringify({ access_token: 'bg', refresh_token: 'r2', expires_in: 3600 }) }));
  h.store['mcp-auth.tokens.v1'] = { s: record({ expiresAt: Date.now() - 1000 }) };
  await mod.activate(h.ctx);
  try {
    await new Promise(r => setTimeout(r, 1300));
    assert.equal(h.store['mcp-auth.tokens.v1'].s.accessToken, 'bg');
    assert.equal(h.store['mcp-auth.tokens.v1'].s.refreshToken, 'r2');
  } finally { await mod.deactivate(h.ctx); }
});
