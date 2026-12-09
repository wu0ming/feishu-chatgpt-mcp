import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { d1Grants, encryptedRecords } from './d1-auth.mjs';
import { apiRequest, invoke } from './feishu-http.mjs';
import { listActivity, recordActivity } from './activity.mjs';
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

test('Site activity retains diagnostics, filters failures, and isolates viewers', async () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(new URL('../drizzle/0001_site_activity.sql', import.meta.url), 'utf8'));
  const db = {
    prepare: (sql) => ({ bind: (...args) => ({ sql, args, all: () => ({ results: sqlite.prepare(sql).all(...args) }) }) }),
    batch: async (statements) => {
      for (const { sql, args } of statements) sqlite.prepare(sql).run(...args);
    },
  };
  const details = { stage: 'feishu_upload', http_status: 502, provider_code: 234001, request_id: 'fixture',
    message: 'private content to omit' };
  assert.equal(await recordActivity(db, 'owner', 'upload', 'tenant', 'operation_failed', 123, details), true);
  await recordActivity(db, 'owner', 'read', 'user', 'ok', 11);
  await recordActivity(db, 'other', 'write', 'user', 'ok', 22);

  const call = (path, viewer) => worker.fetch(new Request('https://private.example' + path, {
    headers: { 'oai-authenticated-user-id': viewer },
  }), { DB: db });
  assert.deepEqual((await listActivity(db, 'owner', false)).map((row) => row.kind), ['read', 'upload']);
  const failure = (await (await call('/api/activity?result=failed', 'owner')).json()).entries;
  assert.equal(failure.length, 1);
  assert.equal(failure[0].provider_code, 234001);
  assert.doesNotMatch(JSON.stringify(failure), /private content|viewer/);
  assert.deepEqual((await (await call('/api/activity?result=failed', 'other')).json()).entries, []);
  assert.match(await (await call('/', 'owner')).text(), /调用日志/);
  assert.match(await (await call('/settings', 'owner')).text(), /飞书授权/);
  assert.equal((await worker.fetch(new Request('https://private.example/api/activity'), { DB: db })).status, 401);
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
  await assert.rejects(invoke(op, args, 'unused', async () => Response.json({ code: 99992402,
    error: { field_violations: [{ field: 'user_id_type', description: 'private value' }, { field: 'invalid field' }] },
  }, { status: 400 })), (error) => {
    assert.deepEqual(error.providerFields, ['user_id_type']);
    return error.providerCode === 99992402;
  });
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

test('Drive links preserve downloaded bytes, expire, and stay bound to the Site viewer', async (t) => {
  const secret = '02'.repeat(32);
  const cipher = encryptedRecords(secret);
  const context = 'feishu-oauth:owner';
  const data = await cipher.seal({ grants: { 1: {
    token: 'fixture-user-token', scopes: ['drive:file:download'], expires: Date.now() + 600_000,
  } }, pending: {} }, context);
  const env = {
    FEISHU_APP_ID: 'cli_fixture', FEISHU_APP_SECRET: 'test-only', TOKEN_ENCRYPTION_KEY: secret,
    DB: {
      prepare: (sql) => ({ bind: (viewer) => ({ first: () => {
        assert.match(sql, /^SELECT data FROM feishu_oauth/);
        assert.equal(viewer, 'owner');
        return data;
      } }) }),
      batch: async () => {},
    },
  };
  const bytes = Uint8Array.of(0x25, 0x50, 0x44, 0x46, 0x2d, 0xff, 0x00);
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.href, 'https://open.feishu.cn/open-apis/drive/v1/files/fixture/download?version=1');
    assert.equal(options.headers.Authorization, 'Bearer fixture-user-token');
    return new Response(bytes, { headers: { 'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="fixture.pdf"', 'Content-Length': String(bytes.byteLength) } });
  });
  const origin = 'https://private.example';
  const mint = new Request(origin + '/mcp', { method: 'POST', headers: { 'oai-authenticated-user-id': 'owner' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'feishu_read', arguments: {
      operation: 'drive.files.download', identity: 'user', path: { file_token: 'fixture' }, query: { version: '1' },
    } } }) });
  const rpc = await (await worker.fetch(mint, env)).json();
  const url = new URL(JSON.parse(rpc.result.content[0].text).download_url);
  const ticket = new URLSearchParams(url.hash.slice(1)).get('download');
  const post = (viewer, ticket, requestOrigin = origin, fetchSite = 'same-origin') => new Request(origin + '/api/drive-download', {
    method: 'POST', headers: { 'oai-authenticated-user-id': viewer, origin: requestOrigin, 'sec-fetch-site': fetchSite },
    body: new URLSearchParams({ ticket }),
  });
  const actual = await worker.fetch(post('owner', ticket, 'null'), env);
  assert.equal(actual.status, 200);
  assert.match(actual.headers.get('content-disposition'), /fixture\.pdf/);
  assert.equal(actual.headers.get('content-length'), String(bytes.byteLength));
  assert.deepEqual(new Uint8Array(await actual.arrayBuffer()), bytes);
  assert.equal((await worker.fetch(post('other', ticket), env)).status, 400);
  assert.equal((await worker.fetch(post('owner', ticket, 'https://foreign.example', 'cross-site'), env)).status, 403);
  const expired = await cipher.seal({ expires: Date.now() - 10 }, 'feishu-download:owner');
  assert.equal((await worker.fetch(post('owner', expired), env)).status, 410);
});

test('chat reads enumerate attachments and download original bytes with the existing user grant', async (t) => {
  const origin = 'https://private.example';
  const secret = '02'.repeat(32);
  const cipher = encryptedRecords(secret);
  const data = await cipher.seal({ grants: { 1: { token: 'user-fixture', expires: Date.now() + 600_000,
    scopes: ['im:message:readonly', 'im:message.group_msg:get_as_user', 'im:message.p2p_msg:get_as_user'],
  } }, pending: {} }, 'feishu-oauth:owner');
  const env = { FEISHU_APP_ID: 'cli_fixture', FEISHU_APP_SECRET: 'test-only', TOKEN_ENCRYPTION_KEY: secret,
    DB: { prepare: () => ({ bind: () => ({ first: () => data }) }), batch: async () => {} } };
  const message = (id, type, content) => ({ message_id: 'om_' + id, msg_type: type,
    body: { content: JSON.stringify(content) } });
  const messages = [message('image', 'image', { image_key: 'img_fixture' }),
    message('file', 'file', { file_key: 'file_fixture', file_name: 'Report.pdf' }),
    message('audio', 'audio', { file_key: 'file_audio' }),
    message('video', 'media', { file_key: 'file_video', image_key: 'img_cover' }),
    message('post', 'post', { content: [[{ tag: 'img', image_key: 'img_post' }, { tag: 'img', image_key: 'img_post' },
      { tag: 'media', file_key: 'file_post' }, { tag: 'file', file_key: 'file_folder', is_folder: true },
      { tag: 'md', text: '![fixture](img_md)' }]] }),
    message('card', 'interactive', { elements: [{ tag: 'img', img_key: 'img_card' }] }),
    message('sticker', 'sticker', { file_key: 'file_sticker' })];
  const bytes = Uint8Array.from(Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/tWoAAAAASUVORK5CYII=', 'base64'));
  const fileBytes = Uint8Array.of(0, 99, 128, 255);
  const upstream = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer user-fixture');
    if (url.pathname === '/open-apis/im/v1/messages') {
      return Response.json({ code: 0, data: { items: messages, has_more: true, page_token: 'next' } });
    }
    if (url.pathname.endsWith('/om_file/resources/file_fixture')) {
      assert.equal(url.searchParams.get('type'), 'file');
      return new Response(fileBytes, { headers: { 'Content-Type': 'application/octet-stream',
        'Content-Disposition': "attachment; filename*=UTF-8''%E6%B5%8B%E8%AF%95.dat" } });
    }
    if (url.pathname.endsWith('/om_file/resources/file_large')) {
      return new Response(fileBytes, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '4000001' } });
    }
    assert.equal(url.href, 'https://open.feishu.cn/open-apis/im/v1/messages/om_image/resources/img_fixture?type=image');
    return new Response(bytes, { headers: { 'Content-Type': 'image/png',
      'Content-Disposition': 'attachment; filename="original.png"' } });
  });
  const call = async (operation, args) => {
    const response = await worker.fetch(new Request(origin + '/mcp', { method: 'POST',
      headers: { 'oai-authenticated-user-id': 'owner' }, body: JSON.stringify({ jsonrpc: '2.0', id: 8,
        method: 'tools/call', params: { name: 'feishu_read', arguments: { operation, identity: 'user', ...args } } }),
    }), env);
    return (await response.json()).result;
  };
  const history = await call('im.messages.list', { query: { container_id_type: 'chat', container_id: 'oc_fixture' } });
  const result = JSON.parse(history.content[0].text).data;
  assert.deepEqual(result.items, messages);
  assert.equal(result.page_token, 'next');
  assert.deepEqual(result.attachments.map(({ file_key, type }) => [file_key, type]), [
    ['img_fixture', 'image'], ['file_fixture', 'file'], ['file_audio', 'file'], ['img_cover', 'image'],
    ['file_video', 'file'], ['img_post', 'image'], ['file_post', 'file'], ['file_folder', 'folder'],
    ['img_md', 'image'], ['img_card', 'image'],
  ]);

  const { message_id, file_key, type } = result.attachments[0];
  const path = { message_id, file_key };
  assert.equal((await call('im.messages.resources.download', { path, query: { type: 'video' } })).isError, true);
  const download = await call('im.messages.resources.download', { path, query: { type }, body: { delivery: 'link' } });
  const link = new URL(JSON.parse(download.content[0].text).download_url);
  const ticket = new URLSearchParams(link.hash.slice(1)).get('download');
  assert.equal(upstream.mock.callCount(), 1);
  const post = (viewer) => new Request(origin + '/api/drive-download', { method: 'POST',
    headers: { origin, 'oai-authenticated-user-id': viewer }, body: new URLSearchParams({ ticket }) });
  assert.equal((await worker.fetch(post('other'), env)).status, 400);
  const actual = await worker.fetch(post('owner'), env);
  assert.equal(actual.status, 200);
  assert.match(actual.headers.get('content-disposition'), /original\.png/);
  assert.deepEqual(new Uint8Array(await actual.arrayBuffer()), bytes);
  const image = await call('im.messages.resources.download', { path, query: { type } });
  assert.deepEqual(JSON.parse(image.content[0].text), { filename: 'original.png', mime_type: 'image/png',
    size_bytes: bytes.length, content_type: 'resource' });
  assert.equal(image.content[1].type, 'resource');
  assert.equal(image.content[1].resource.mimeType, 'image/png');
  assert.match(image.content[1].resource.uri, /\/original\.png$/);
  assert.deepEqual(Uint8Array.from(Buffer.from(image.content[1].resource.blob, 'base64')), bytes);
  const file = await call('im.messages.resources.download', { path: { message_id: 'om_file', file_key: 'file_fixture' },
    query: { type: 'file' } });
  assert.equal(JSON.parse(file.content[0].text).filename, '\u6d4b\u8bd5.dat');
  assert.equal(file.content[1].type, 'resource');
  assert.deepEqual(Uint8Array.from(Buffer.from(file.content[1].resource.blob, 'base64')), fileBytes);
  const tooLarge = await call('im.messages.resources.download', { path: { message_id: 'om_file', file_key: 'file_large' },
    query: { type: 'file' } });
  assert.equal(tooLarge.isError, true);
  assert.equal(tooLarge.structuredContent.error.http_status, 413);
});
