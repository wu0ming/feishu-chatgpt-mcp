import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkOperation, compileInvocation, loadOperations, loadScopePolicy, planUserBatches } from './policy.mjs';

const policy = loadScopePolicy(new URL('scope-allowlist.json', import.meta.url));
const operations = loadOperations(fileURLToPath(new URL('catalog/', import.meta.url)), policy);

test('original permissions and identity boundaries', () => {
  assert.equal(policy.digest, '228366d00caba30b79165147d338bf244fa9ec451768130620e76a8fe1a023d2');
  assert.equal(policy.scopes.tenant.length, 306);
  assert.equal(policy.scopes.user.length, 300);
  const batches = planUserBatches(policy, operations);
  assert.ok(batches.every((batch) => batch.includes('offline_access') && batch.length <= 200));
  assert.deepEqual(new Set(batches.flat()), new Set(policy.scopes.user));
  assert.ok([...operations.values()].filter((op) => op.scopeOptions.user).every((op) =>
    batches.some((batch) => op.scopeOptions.user.some((option) => option.every((scope) => batch.includes(scope))))));
  assert.throws(() => checkOperation(operations, 'raw.api', 'tenant', false, new Set(policy.scopes.tenant)));
  const operation = operations.get('im.chats.get');
  assert.ok(operation);
  const authorized = checkOperation(operations, operation.name, 'user', false, new Set(policy.scopes.user));
  assert.throws(() => checkOperation(operations, operation.name, 'user', false, new Set()));
  assert.throws(() => checkOperation(operations, operation.name, 'user', true, new Set(policy.scopes.user)));
  assert.throws(() => compileInvocation(authorized, 'user', { path: { chat_id: '../invalid' } }));
  assert.throws(() => compileInvocation(authorized, 'user', { path: { chat_id: 'oc_fixture' }, query: { arbitrary: 'value' } }));
  const invocation = compileInvocation(authorized, 'user', { path: { chat_id: 'oc_fixture' } });
  assert.deepEqual(invocation.slice(0, 6), ['api', 'GET', '/open-apis/im/v1/chats/oc_fixture', '--as', 'user', '--format']);
});

test('HTTP authentication and early permission rejection', async (t) => {
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));
  const relay = randomBytes(32).toString('hex');
  const child = spawn(process.execPath, [fileURLToPath(new URL('server.mjs', import.meta.url))], {
    env: { ...process.env, PORT: String(port), FEISHU_APP_ID: 'cli_fixture', FEISHU_APP_SECRET: 'unused-test-fixture',
      SITE_RELAY_TOKEN: relay, ADMIN_TOKEN: randomBytes(32).toString('hex'), TOKEN_ENCRYPTION_KEY: randomBytes(32).toString('hex') },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let startupError = '';
  child.stderr.setEncoding('utf8').on('data', (data) => { startupError += data; });
  t.after(() => child.kill());
  const origin = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let retry = 0; retry < 40 && !ready; retry++) {
    ready = await fetch(origin + '/healthz').then((value) => value.ok, () => false);
    if (!ready) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.ok(ready, startupError || 'HTTP endpoint did not start');
  const send = (method, params, token = relay, path = '/mcp') => fetch(origin + path, {
    method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  assert.equal((await send('tools/list', {}, 'incorrect')).status, 401);
  assert.equal((await send('tools/list', {}, relay, '/admin/audit')).status, 401);
  assert.equal((await (await send('initialize', { protocolVersion: '2025-06-18' })).json()).result.protocolVersion, '2025-06-18');
  assert.equal((await (await send('tools/list')).json()).result.tools.length, 4);
  const blocked = await (await send('tools/call', { name: 'feishu_read', arguments: { identity: 'tenant', operation: 'unlisted' } })).json();
  assert.equal(blocked.result.isError, true);
  assert.equal(blocked.result.content[0].text, 'Operation unavailable');
});
