import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { d1Grants, encryptedRecords } from './d1-auth.mjs';
import { apiRequest, invoke } from './feishu-http.mjs';
import worker from '../dist/server/index.js';

test('D1 serializes refresh, keeps encrypted state, and binds it to the Site user', async () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../drizzle/0000_feishu_oauth.sql', import.meta.url), 'utf8'));
  const db = { prepare: (sql) => ({ bind: (...args) => ({
    async first(column) {
      const row = sqlite.prepare(sql).get(...args);
      return column ? row?.[column] ?? null : row ?? null;
    },
    async run() { return { meta: sqlite.prepare(sql).run(...args) }; },
  }) }) };
  const cipher = encryptedRecords('01'.repeat(32));
  const first = d1Grants(db, 'first', cipher);
  const second = d1Grants(db, 'second', cipher);
  let entered;
  const acquired = new Promise((resolve) => { entered = resolve; });
  let release;
  const blocked = new Promise((resolve) => { release = resolve; });
  const lease = first.leased(async (record) => {
    entered();
    await blocked;
    record.grants[1] = { token: 'test-rotated-secret' };
    return { record, result: 'saved' };
  });
  await acquired;
  await assert.rejects(first.leased(() => assert.fail('Two workers held the same lease')), /already in progress/);
  assert.deepEqual(await second.userState(), { grants: {}, pending: {} });
  release();
  assert.equal(await lease, 'saved');
  assert.equal((await first.userState()).grants[1].token, 'test-rotated-secret');
  const { data } = sqlite.prepare('SELECT data FROM feishu_oauth WHERE viewer = ?').get('first');
  assert.doesNotMatch(data, /test-rotated-secret/);
  await assert.rejects(cipher.open(data, 'feishu-oauth:second'));
  await assert.rejects(first.leased(async () => { throw new Error('upstream unavailable'); }), /upstream unavailable/);
  assert.equal(await first.leased(async (record) => ({ result: record.grants[1].token })), 'test-rotated-secret');
  sqlite.close();
});

test('HTTP transport fixes host, preserves repeated parameters and separates Feishu errors', async () => {
  const op = { name: 'example.read', route: '/open-apis/example/{id}', method: 'GET',
    parameters: { ids: { location: 'query' } }, body: {} };
  const args = { path: { id: 'doc_1' }, query: { ids: ['a+b', 'a&b'] }, identity: 'user' };
  const { url, options } = apiRequest(op, args, 'test-token');
  assert.equal(url.origin, 'https://open.feishu.cn');
  assert.deepEqual(url.searchParams.getAll('ids'), ['a+b', 'a&b']);
  assert.equal(options.body, undefined);
  assert.equal(options.redirect, 'manual');
  assert.throws(() => apiRequest(op, { ...args, path: { id: '../admin' } }, 'unused'), /Invalid path/);
  assert.deepEqual(await invoke(op, args, 'unused', async () => Response.json({ code: 0, data: { ok: 1 } })),
    { ok: true, identity: 'user', data: { ok: 1 } });
  await assert.rejects(invoke(op, args, 'unused', async () => Response.json({ code: 99991672 })),
    (error) => error.providerCode === 99991672);
});

test('built Worker supports discover and blocks unsigned and cross-origin tool calls', async () => {
  const request = (method, args = {}, headers) => new Request('https://private.example/mcp', {
    method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: args }),
  });
  const discover = await (await worker.fetch(request('server/discover'), {})).json();
  assert.deepEqual(discover.result.supportedVersions, ['2026-07-28']);
  const requestList = { name: 'feishu_list_operations', arguments: { prefix: 'im.messages.list', identity: 'user' } };
  assert.equal((await worker.fetch(request('tools/call', requestList), {})).status, 401);
  const list = await (await worker.fetch(request('tools/call', requestList, { 'oai-authenticated-user-id': 'owner' }), {})).json();
  assert.ok(JSON.parse(list.result.content[0].text).operations.some((op) => op.name === 'im.messages.list'));
  requestList.arguments = { prefix: 'im.messages.', keyword: 'send', identity: 'user' };
  const search = await (await worker.fetch(request('tools/call', requestList, { 'oai-authenticated-user-id': 'owner' }), {})).json();
  const send = JSON.parse(search.result.content[0].text).operations.find((op) => op.name === 'im.messages.create');
  assert.equal(send.method, 'POST');
  assert.ok(send.body.includes('receive_id'));
  requestList.arguments = { prefix: 'im.messages.create', identity: 'tenant' };
  const botList = await (await worker.fetch(request('tools/call', requestList, { 'oai-authenticated-user-id': 'owner' }), {})).json();
  assert.deepEqual(JSON.parse(botList.result.content[0].text).operations[0].body,
    ['msg_type', 'text', 'content', 'uuid', 'image_key', 'file_key']);
  const foreign = new Request('https://private.example/api/oauth/start/1', {
    method: 'POST', headers: { origin: 'https://foreign.example', 'oai-authenticated-user-id': 'owner' },
  });
  assert.equal((await worker.fetch(foreign, {})).status, 403);
});
