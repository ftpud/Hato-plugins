import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const result = await build({ entryPoints: [path.join(root, 'modules/services/copilot-provider/src/index.ts')], alias: { '@hato/sdk': path.join(root, '../sdk') }, bundle: true, format: 'esm', write: false });
const { default: mod, quotaLimits, quotaMessages } = await import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].text).toString('base64'));
const quota = (over = {}) => ({ isUnlimitedEntitlement: false, entitlementRequests: 300, usedRequests: 75, remainingPercentage: 75, resetDate: '2027-01-01T00:00:00.000Z', ...over });
const none = quota({ entitlementRequests: 0, usedRequests: 0, remainingPercentage: 0 });

test('one monthly window: premium requests, or chat requests on Copilot Free', () => {
  const paid = quotaLimits({ quotaSnapshots: { premium_interactions: quota(), chat: quota({ isUnlimitedEntitlement: true }) } });
  assert.deepEqual(paid.windows, [{ id: 'monthly', label: 'Mo', usedPercent: 25, resetsAt: Date.UTC(2027, 0, 1), resetsText: null }]);
  const free = quotaLimits({ quotaSnapshots: { premium_interactions: none, chat: quota({ remainingPercentage: 100, usedRequests: 0, entitlementRequests: 200 }) } });
  assert.equal(free.windows[0].usedPercent, 0); assert.match(free.plan, /0 of 200 chat requests/);
});
test('unlimited and missing allowances show no bar', () => {
  assert.equal(quotaLimits({ quotaSnapshots: { premium_interactions: quota({ isUnlimitedEntitlement: true }) } }).windows.length, 0);
  assert.ok(quotaLimits({}).error);
});
test('the query reads a reply split across chunks and always ends the process', async () => {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { quotaSnapshots: { premium_interactions: quota() } } });
  const frame = `Content-Length: ${body.length}\r\n\r\n${body}`, ended = [];
  let data, end, written = '';
  const ctx = { modules: { call: async () => ({ id: 'w', location: 'local', machineId: 'local', rootAbsolutePath: '/w' }) }, host: {
    capabilities: { request: async () => ({ grant: 'g' }) }, resources: { release: async () => {} },
    streams: { listen: async (_h, _o, onData, onEnd) => { data = onData; end = onEnd; return { close: async () => {} }; } },
    process: { spawn: async (_g, spec) => { assert.equal(spec.executable, '/bin/copilot'); return { handle: 'p' }; }, terminate: async h => { ended.push(h); },
      write: async (_h, t) => { written += t; if (reply) { data(frame.slice(0, 60)); data(frame.slice(60)); } else end(); } } } };
  let reply = true;
  const run = () => mod.methods.limits(ctx, { workspaceId: 'w', executablePath: '/bin/copilot' });
  assert.equal((await run()).windows[0].usedPercent, 25);
  assert.equal(quotaMessages(written)[0].method, 'account.getQuota');
  reply = false; await assert.rejects(run(), /usage is unavailable/);
  assert.deepEqual(ended, ['p', 'p']);
});
