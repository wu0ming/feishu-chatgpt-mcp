import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import worker from './dist/server/index.js';

test('private dashboard serves live probes and persists only bounded activity metadata', async (t) => {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(readFileSync(new URL('drizzle/0000_activity.sql', import.meta.url), 'utf8'));
  sqlite.exec(readFileSync(new URL('drizzle/0001_activity_diagnostics.sql', import.meta.url), 'utf8'));
  const DB = {
    prepare(sql) {
      const statement = sqlite.prepare(sql);
      return { bind: (...params) => ({
        run: () => statement.run(...params), all: () => ({ results: statement.all(...params) }),
      }) };
    },
    async batch(statements) {
      for (const statement of statements) statement.run();
    },
  };
  const env = { DB, FEISHU_BACKEND: 'https://feishu-mcp-test.run.app/mcp', SITE_RELAY_TOKEN: 'a'.repeat(64) };
  const pending = [];
  const ctx = { waitUntil: (promise) => pending.push(promise) };
  let backendStatus = 200;
  let rejectRead = false;
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    assert.equal(request.headers.Authorization, `Bearer ${env.SITE_RELAY_TOKEN}`);
    if (String(url) === 'https://feishu-mcp-test.run.app/image-upload') {
      assert.deepEqual(Buffer.from(await new Response(request.body).arrayBuffer()), Buffer.from([137, 80, 78, 71]));
      return Response.json({ image_key: 'img_v3_fixture' });
    }
    if (String(url) === 'https://feishu-mcp-test.run.app/file-upload') {
      assert.equal(request.headers['X-Upload-Name'], 'fixture.pdf');
      assert.equal(await new Response(request.body).text(), '%PDF-1.4 fixture');
      return Response.json({ file_key: 'file_v2_fixture' });
    }
    assert.equal(url, env.FEISHU_BACKEND);
    const rpc = JSON.parse(request.body);
    calls.push(rpc);
    if (backendStatus !== 200) return new Response(null, { status: backendStatus });
    const respond = (result) => Response.json({ jsonrpc: '2.0', id: rpc.id, result });
    if (rpc.method === 'initialize') return respond({ protocolVersion: '2025-11-25' });
    if (rpc.params.name === 'feishu_connection_status') {
      return respond({ content: [{ text: JSON.stringify({ tenant: { ready: true, scopes: 306 }, user: {
        ready: true, scopes: 300, expected: 300, batches: [{ status: 'authorized', missing: 0 }, { status: 'authorized', missing: 0 }],
      } }) }] });
    }
    if (rpc.params.name === 'feishu_write') {
      assert.equal(rpc.params.arguments.identity, 'tenant');
      assert.equal(rpc.params.arguments.operation, 'im.messages.create');
      if (rpc.params.arguments.body.file_key) {
        return respond({ isError: true, structuredContent: { error: { stage: 'feishu_send', http_status: 502,
          upstream_http_status: 400, provider_code: 230001, message: 'API rejected request', provider_message: 'invalid parameter', request_id: request.headers['X-Request-Id'],
        } }, content: [{ text: 'invalid parameter' }] });
      }
      assert.deepEqual(rpc.params.arguments.body, { image_key: 'img_v3_fixture' });
      return respond({ content: [{ text: '{"sent":true,"message_id":"om_fixture"}' }] });
    }
    if (rejectRead) return respond({ isError: true, content: [{ text: 'Not permitted for this operation' }] });
    return respond({ content: [{ text: JSON.stringify({ ok: true, data: { items: [{ title: 'private task text' }] } }) }] });
  });
  const request = (path, { signedIn = true, ...init } = {}) => worker.fetch(new Request(`https://test.chatgpt.site${path}`, {
    ...init, headers: { ...(signedIn ? { 'oai-authenticated-user-id': 'owner' } : {}), ...init.headers },
  }), env, ctx);
  const post = (body, headers = {}) => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  for (const path of ['/', '/dashboard.js', '/api/status', '/api/activity', '/api/test', '/api/images', '/api/send-image']) {
    assert.equal((await request(path, { signedIn: false })).status, 401);
  }
  assert.equal((await request('/api/test', post({}, { 'Sec-Fetch-Site': 'cross-site' }))).status, 403);
  assert.equal(calls.length, 0);
  assert.match(await (await request('/')).text(), /飞书 MCP 控制台/);
  assert.equal((await (await request('/api/status')).json()).user.scopes, 300);
  const testResult = await (await request('/api/test', post({}))).json();
  assert.deepEqual(testResult.checks.map(({ outcome }) => outcome), ['ok', 'ok', 'ok']);
  assert.equal(testResult.logged, true);
  assert.equal(calls.at(-1).params.arguments.query.page_size, 1);
  assert.doesNotMatch(JSON.stringify(testResult), /private task text/);

  const rpc = { jsonrpc: '2.0', id: 'mcp-call', method: 'tools/call', params: {
    name: 'feishu_read', arguments: { identity: 'user', operation: 'task.tasks.list', body: { note: 'private request' } },
  } };
  const mcp = await (await request('/mcp', post(rpc))).json();
  assert.equal(mcp.id, 'mcp-call');
  assert.match(mcp.result.content[0].text, /private task text/);
  rejectRead = true;
  await request('/mcp', post(rpc));
  await Promise.all(pending);
  const log = await (await request('/api/activity')).json();
  assert.deepEqual(log.entries.map(({ kind, outcome }) => [kind, outcome]), [['read', 'denied'], ['read', 'ok'], ['test', 'ok']]);
  assert.doesNotMatch(JSON.stringify(log), /private task text|private request|mcp-call/);
  assert.equal((await (await request('/api/activity?result=failed')).json()).entries.length, 1);

  backendStatus = 401;
  const failedTest = await (await request('/api/test', post({}))).json();
  assert.deepEqual(failedTest.checks.map(({ outcome }) => outcome), ['relay_auth', 'skipped', 'skipped']);
  assert.equal((await (await request('/api/activity?result=failed')).json()).entries.length, 2);

  backendStatus = 200;
  const file = { method: 'POST', headers: { 'Content-Type': 'image/png', Origin: 'https://test.chatgpt.site' },
    body: Uint8Array.of(137, 80, 78, 71) };
  assert.equal((await request('/api/images', { ...file, headers: { ...file.headers, Origin: 'https://external.example' } })).status, 403);
  assert.equal((await request('/api/images', { ...file, signedIn: false })).status, 401);
  const uploaded = await (await request('/api/images', file)).json();
  assert.deepEqual(uploaded, { image_key: 'img_v3_fixture' });
  assert.equal((await request('/api/send-image', post({ ...uploaded, receive_id: 'ou_elsewhere' }))).status, 400);
  assert.deepEqual(await (await request('/api/send-image', post(uploaded))).json(), { sent: true });
  const activity = await (await request('/api/activity')).json();
  assert.deepEqual(activity.entries.slice(0, 2).map(({ kind, outcome }) => [kind, outcome]), [['write', 'ok'], ['upload', 'ok']]);
  assert.doesNotMatch(JSON.stringify(activity), /img_v3_fixture|om_fixture|ou_elsewhere/);
  const pdf = await (await request('/api/files', { method: 'POST', headers: { 'Content-Type': 'application/pdf', 'X-Upload-Name': 'fixture.pdf' }, body: '%PDF-1.4 fixture' })).json();
  assert.deepEqual(pdf, { file_key: 'file_v2_fixture' });
  const failedSend = await request('/api/send-image', post(pdf));
  assert.equal(failedSend.status, 502);
  assert.equal((await failedSend.json()).details.provider_code, 230001);
  const failureLog = (await (await request('/api/activity?result=failed')).json()).entries[0];
  assert.deepEqual([failureLog.stage, failureLog.http_status, failureLog.provider_code], ['feishu_send', 400, 230001]);
  assert.doesNotMatch(JSON.stringify(failureLog), /fixture|invalid parameter/);
});

test('private Drive downloads deliver bytes through the Site and refuse cross-origin forms', async (t) => {
  const root = 'https://fixture.example';
  const ticket = 'a'.repeat(64);
  const env = { FEISHU_BACKEND: 'https://feishu-mcp-test.run.app/mcp', SITE_RELAY_TOKEN: 'a'.repeat(64) };
  const ctx = { waitUntil: () => {} };
  const upstream = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(options.headers.Authorization, `Bearer ${env.SITE_RELAY_TOKEN}`);
    if (String(url).endsWith('/drive-download')) {
      assert.deepEqual(JSON.parse(options.body), { ticket });
      return new Response(new Uint8Array([80, 75, 3, 4]), { headers: {
        'Content-Disposition': "attachment; filename*=UTF-8''fixture.xlsx",
      } });
    }
    return Response.json({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text',
      text: JSON.stringify({ drive_download_ticket: ticket, expires_in_seconds: 480 }),
    }] } });
  });
  const sendForm = (headers = {}) => worker.fetch(new Request(root + '/api/drive-download', {
    method: 'POST', body: new URLSearchParams({ ticket }), headers,
  }), env, ctx);
  assert.equal((await sendForm()).status, 401);
  const viewer = { 'oai-authenticated-user-id': 'fixture-user' };
  assert.equal((await sendForm({ ...viewer, Origin: 'https://elsewhere.example' })).status, 403);
  assert.equal(upstream.mock.callCount(), 0);
  const rpc = await worker.fetch(new Request(root + '/mcp', { method: 'POST', headers: viewer,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'feishu_read',
      arguments: { identity: 'user', operation: 'drive.files.download' },
    } }),
  }), env, ctx);
  const wrapped = JSON.parse((await rpc.json()).result.content[0].text);
  assert.equal(wrapped.download_url, root + '/#download=' + ticket);
  const saved = await sendForm({ ...viewer, Origin: root });
  assert.equal(saved.status, 200);
  assert.equal(saved.headers.get('content-type'), 'application/octet-stream');
  assert.match(saved.headers.get('content-disposition'), /fixture.xlsx/);
  assert.deepEqual(new Uint8Array(await saved.arrayBuffer()), new Uint8Array([80, 75, 3, 4]));
});
