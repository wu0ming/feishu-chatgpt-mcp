import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { d1Grants, encryptedRecords } from './d1-auth.mjs';
import { apiRequest, invoke } from './feishu-http.mjs';
import { listActivity, recordActivity } from './activity.mjs';
import { attachmentRange, streamAttachment, streamAttachmentPart } from './attachment-content.mjs';
import worker from '../dist/server/index.js';

test('attachment parts reassemble identically with or without HTTP Range and reject incomplete ranges', async () => {
  const file = Buffer.from('0123456789abcdef');
  const args = { path: { message_id: 'om_test', file_key: 'file_test' }, body: { file_name: 'qa.txt' } };
  for (const ranged of [true, false]) {
    let offset = 0;
    const pieces = [];
    do {
      const range = attachmentRange({ byte_offset: offset, byte_length: 5 });
      const stop = Math.min(file.length, range.end);
      const response = ranged ? new Response(file.subarray(offset, stop), { status: 206,
        headers: { 'Content-Range': 'bytes ' + offset + '-' + (stop - 1) + '/' + file.length } }) : new Response(file);
      const { attachmentResponse, transferDone } = await streamAttachmentPart(response, args, range, 1, {});
      const { result: { content } } = await attachmentResponse.json();
      assert.equal(await transferDone, null);
      const meta = JSON.parse(content.find(({ type }) => type === 'text').text);
      assert.equal(meta.byte_offset, offset);
      pieces.push(Buffer.from(content.find(({ type }) => type === 'resource').resource.blob, 'base64'));
      offset = meta.next_byte_offset;
      if (offset === null) assert.equal(meta.total_bytes, file.length);
    } while (offset !== null);
    assert.deepEqual(Buffer.concat(pieces), file);
  }
  const range = attachmentRange({ byte_offset: 2, byte_length: 5 });
  const broken = await streamAttachmentPart(new Response(file.subarray(2, 4), { status: 206,
    headers: { 'Content-Range': 'bytes 2-6/16' } }), args, range, 2, {});
  await assert.rejects(broken.attachmentResponse.json(), /complete/);
  assert.match((await broken.transferDone).message, /complete/);
  assert.throws(() => attachmentRange({ byte_offset: -1 }), /Invalid/);
});

test('a requested part above 4 MiB streams original bytes and clamps only to the file transfer limit', async () => {
  const start = 3;
  const total = 29_000_000;
  const range = attachmentRange({ byte_offset: start, byte_length: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(range, { start, end: 100 * 1024 * 1024 });
  const block = Buffer.alloc(131_071, 0xa7);
  const expected = createHash('sha256');
  let sent = start;
  const upstream = new ReadableStream({ pull(controller) {
    if (sent === total) return controller.close();
    const bytes = block.subarray(0, total - sent);
    sent += bytes.length;
    expected.update(bytes);
    controller.enqueue(bytes);
  } });
  const args = { path: { message_id: 'om_test', file_key: 'file_test' }, body: { file_name: 'qa.bin' } };
  const { attachmentResponse, transferDone } = await streamAttachmentPart(new Response(upstream, { status: 206,
    headers: { 'Content-Range': `bytes ${start}-${total - 1}/${total}` } }), args, range, 1, {});
  const { result: { content } } = await attachmentResponse.json();
  assert.equal(await transferDone, null);
  assert.deepEqual(JSON.parse(content[0].text), { filename: 'qa.bin', content_type: 'part', byte_offset: start,
    part_bytes: total - start, total_bytes: total, next_byte_offset: null });
  const bytes = Buffer.from(content[1].resource.blob, 'base64');
  assert.equal(bytes.length, total - start);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), expected.digest('hex'));
});

test('original file stream transfers 100 MiB exactly and rejects a truncated upstream body', async () => {
  const total = 100 * 1024 * 1024;
  const block = Buffer.alloc(128 * 1024, 0xa7);
  const expected = createHash('sha256');
  let remaining = total;
  const upstream = new ReadableStream({ pull(controller) {
    if (!remaining) return controller.close();
    expected.update(block);
    controller.enqueue(block);
    remaining -= block.byteLength;
  } });
  const args = { path: { message_id: 'om_test', file_key: 'file_test' }, body: { delivery: 'attachment' } };
  const { attachmentResponse, transferDone } = await streamAttachment(
    new Response(upstream, { headers: { 'Content-Length': String(total) } }), args, 4, {});
  const actual = createHash('sha256');
  let inside = false, decoded = 0;
  for await (const chunk of attachmentResponse.body) {
    const text = Buffer.from(chunk).toString();
    if (text.endsWith('"blob":"')) inside = true;
    else if (text.startsWith('"')) inside = false;
    else if (inside) {
      const bytes = Buffer.from(text, 'base64');
      actual.update(bytes);
      decoded += bytes.length;
    }
  }
  assert.equal(await transferDone, null);
  assert.equal(decoded, total);
  assert.equal(actual.digest('hex'), expected.digest('hex'));
  const broken = await streamAttachment(new Response(block, { headers: { 'Content-Length': String(total) } }), args, 5, {});
  await assert.rejects(broken.attachmentResponse.arrayBuffer(), /ended before/);
  assert.match((await broken.transferDone).message, /ended before/);
});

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
  assert.match(await (await call('/console', 'owner')).text(), /调用日志/);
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
  const largeImage = Buffer.alloc(6_200_003, 0x9a);
  largeImage.set(bytes);
  const scopes = JSON.parse(readFileSync(new URL('../backend/scope-allowlist.json', import.meta.url), 'utf8')).scopes;
  const upstream = t.mock.method(globalThis, 'fetch', async (input, options) => {
    const url = new URL(input);
    if (url.pathname === '/open-apis/auth/v3/tenant_access_token/internal') {
      return Response.json({ code: 0, tenant_access_token: 'ocr-tenant-fixture' });
    }
    if (url.pathname === '/open-apis/application/v6/applications/cli_fixture') {
      return Response.json({ code: 0, data: { app: { scopes: scopes.tenant.map((scope) => ({
        scope, token_types: ['tenant'],
      })) } } });
    }
    if (url.pathname === '/open-apis/optical_char_recognition/v1/image/basic_recognize') {
      assert.equal(options.headers.Authorization, 'Bearer ocr-tenant-fixture');
      assert.equal(options.method, 'POST');
      assert.deepEqual(Buffer.from(JSON.parse(options.body).image, 'base64'), Buffer.from(bytes));
      return Response.json({ code: 0, data: { text_list: ['OCR fixture'] } });
    }
    assert.equal(options.headers.Authorization, 'Bearer user-fixture');
    if (url.pathname === '/open-apis/im/v1/messages') {
      return Response.json({ code: 0, data: { items: messages, has_more: true, page_token: 'next' } });
    }
    if (url.pathname.endsWith('/om_file/resources/file_fixture')) {
      assert.equal(url.searchParams.get('type'), 'file');
      if (options.headers.Range) {
        assert.equal(options.headers.Range, 'bytes=2-104857599');
        return Response.json({ code: 234046 }, { status: 400 });
      }
      return new Response(fileBytes, { headers: { 'Content-Type': 'application/octet-stream',
        'Content-Disposition': "attachment; filename*=UTF-8''%E6%B5%8B%E8%AF%95.dat" } });
    }
    if (url.pathname.endsWith('/om_file/resources/file_large')) {
      return new Response(fileBytes, { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '104857601' } });
    }
    if (url.pathname.endsWith('/om_image/resources/img_large')) {
      let cursor = 0;
      return new Response(new ReadableStream({
        pull(controller) {
          if (cursor === largeImage.length) return controller.close();
          const end = Math.min(largeImage.length, cursor + (cursor < 8 ? 1 : 32_771));
          controller.enqueue(largeImage.subarray(cursor, end));
          cursor = end;
        },
      }), { headers: { 'Content-Type': 'application/octet-stream' } });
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
  assert.equal(link.pathname, '/console');
  const ticket = new URLSearchParams(link.hash.slice(1)).get('download');
  assert.equal(upstream.mock.callCount(), 1);
  const post = (viewer) => new Request(origin + '/api/drive-download', { method: 'POST',
    headers: { origin, 'oai-authenticated-user-id': viewer }, body: new URLSearchParams({ ticket }) });
  assert.equal((await worker.fetch(post('other'), env)).status, 400);
  const actual = await worker.fetch(post('owner'), env);
  assert.equal(actual.status, 200);
  assert.match(actual.headers.get('content-disposition'), /original\.png/);
  assert.deepEqual(new Uint8Array(await actual.arrayBuffer()), bytes);
  const analyzed = await call('im.messages.resources.download', { path, query: { type } });
  assert.equal(analyzed.content[1].type, 'image');
  assert.deepEqual(Uint8Array.from(Buffer.from(analyzed.content[1].data, 'base64')), bytes);
  const viewed = await call('im.messages.resources.download', { path, query: { type }, body: { delivery: 'preview' } });
  const previewTicket = new URLSearchParams(new URL(JSON.parse(viewed.content[0].text).preview_url).hash.slice(1)).get('preview');
  const previewPost = (viewer) => new Request(origin + '/api/drive-download', { method: 'POST',
    headers: { origin, 'oai-authenticated-user-id': viewer }, body: new URLSearchParams({ ticket: previewTicket }) });
  assert.equal((await worker.fetch(previewPost('other'), env)).status, 400);
  const previewResponse = await worker.fetch(previewPost('owner'), env);
  assert.equal(previewResponse.status, 200);
  assert.match(previewResponse.headers.get('content-disposition'), /^inline/);
  assert.deepEqual(new Uint8Array(await previewResponse.arrayBuffer()), bytes);
  const image = await call('im.messages.resources.download', { path, query: { type }, body: { delivery: 'attachment' } });
  assert.deepEqual(JSON.parse(image.content[0].text), { filename: 'original.png', mime_type: 'image/png',
    size_bytes: bytes.length, content_type: 'resource' });
  assert.equal(image.content[1].type, 'resource');
  assert.equal(image.content[1].resource.mimeType, 'image/png');
  assert.match(image.content[1].resource.uri, /\/original\.png$/);
  assert.deepEqual(Uint8Array.from(Buffer.from(image.content[1].resource.blob, 'base64')), bytes);
  const ocr = await call('im.messages.resources.download', { path, query: { type }, body: { delivery: 'ocr' } });
  assert.equal(ocr.content.length, 1);
  assert.equal(ocr.content[0].type, 'text');
  assert.deepEqual(JSON.parse(ocr.content[0].text), { ok: true, identity: 'user', data: { text_list: ['OCR fixture'] } });
  const invalidOcr = await call('im.messages.resources.download', { path, query: { type: 'file' }, body: { delivery: 'ocr' } });
  assert.equal(invalidOcr.structuredContent.error.http_status, 400);
  const file = await call('im.messages.resources.download', { path: { message_id: 'om_file', file_key: 'file_fixture' },
    query: { type: 'file' }, body: { delivery: 'attachment' } });
  assert.equal(JSON.parse(file.content[0].text).filename, '\u6d4b\u8bd5.dat');
  assert.equal(file.content[1].type, 'resource');
  assert.deepEqual(Uint8Array.from(Buffer.from(file.content[1].resource.blob, 'base64')), fileBytes);
  const finalPart = await call('im.messages.resources.download', { path: { message_id: 'om_file', file_key: 'file_fixture' },
    query: { type: 'file' }, body: { delivery: 'part', byte_offset: 2, byte_length: 100 * 1024 * 1024 } });
  const partInfo = JSON.parse(finalPart.content.find(({ type }) => type === 'text').text);
  assert.equal(partInfo.next_byte_offset, null);
  assert.equal(partInfo.total_bytes, fileBytes.length);
  const partData = finalPart.content.find(({ type }) => type === 'resource').resource.blob;
  assert.deepEqual(Uint8Array.from(Buffer.from(partData, 'base64')), fileBytes.subarray(2));
  const tooLarge = await call('im.messages.resources.download', { path: { message_id: 'om_file', file_key: 'file_large' },
    query: { type: 'file' }, body: { delivery: 'attachment' } });
  assert.equal(tooLarge.isError, true);
  assert.equal(tooLarge.structuredContent.error.http_status, 413);
  for (const delivery of ['attachment', 'analyze']) {
    const streamed = await call('im.messages.resources.download', {
      path: { message_id: 'om_image', file_key: 'img_large' }, query: { type: 'image' }, body: { delivery },
    });
    const meta = JSON.parse(streamed.content.find(part => part.type === 'text').text);
    assert.equal(meta.mime_type, 'image/png');
    assert.equal(meta.size_bytes, largeImage.length);
    const block = streamed.content.find(part => part.type !== 'text');
    assert.deepEqual(Buffer.from(block.resource?.blob ?? block.data, 'base64'), largeImage);
  }
});

test('private Site opens the relay at root, retains the old console, and protects relay APIs', async () => {
  const make = (path, viewer) => new Request('https://private.example' + path, {
    headers: viewer ? { 'oai-authenticated-user-id': viewer } : {},
  });
  for (const path of ['/', '/relay', '/relay.js', '/relay.css', '/console', '/api/relay/messages?chat=hu']) {
    assert.equal((await worker.fetch(make(path), {})).status, 401);
  }
  for (const path of ['/', '/relay']) {
    const page = await worker.fetch(make(path, 'fixture-viewer'), {});
    assert.equal(page.status, 200);
    assert.match(page.headers.get('cache-control'), /no-store/);
    assert.match(await page.text(), /<title>飞书中转站<\/title>/);
  }
  const old = await worker.fetch(make('/console', 'fixture-viewer'), {});
  assert.equal(old.status, 200);
  assert.match(await old.text(), /\/dashboard.js/);
  const api = '/api/relay/cache?chat=hu';
  assert.equal((await worker.fetch(make(api, 'fixture-viewer'), {})).status, 503);
  const sqlite = new DatabaseSync(':memory:');
  for (const migration of ['0000_feishu_oauth', '0002_relay_cache']) {
    sqlite.exec(readFileSync(new URL('../drizzle/'+migration+'.sql', import.meta.url), 'utf8'));
  }
  const db = { prepare: sql => ({bind: (...args) => ({
    first: async (field) => { const result = sqlite.prepare(sql).get(...args); return field ? result?.[field] : result; },
    run: async () => ({ meta: sqlite.prepare(sql).run(...args) }),
  }) }) };
  const owner = 'fixture-viewer';
  const secret = Buffer.alloc(32, 5).toString('hex');
  const env = { DB: db, FEISHU_RELAY_OWNER_ID: 'irrelevant-legacy-id', TOKEN_ENCRYPTION_KEY: secret,
    FEISHU_APP_ID: 'cli_fixture', FEISHU_APP_SECRET: 'fixture', FEISHU_RELAY_USER_OPEN_ID: 'ou_fixture',
    FEISHU_RELAY_HU_CHAT_ID: 'oc_fixture_hu', FEISHU_RELAY_SELF_CHAT_ID: 'oc_fixture_self' };
  assert.equal((await worker.fetch(make(api, owner), env)).status, 403);
  const cipher = encryptedRecords(secret);
  const writeOwner = async (viewer, subject) => sqlite.prepare('INSERT INTO feishu_oauth(viewer,data) VALUES (?,?)')
    .run(viewer, await cipher.seal({subject}, 'feishu-oauth:' + viewer));
  await writeOwner(owner, 'ou_fixture');
  await writeOwner('other-viewer', 'ou_wrong');
  const {relayCache} = await import('./relay-cache.mjs');
  const snapshot = { items: [{id: 'om_example', text: 'fixture private'}], hasMore: true, cursor: 'next' };
  const cache = relayCache(db, cipher, owner);
  await cache.put('oc_fixture_hu', 'ou_fixture', snapshot, 200);
  await cache.put('oc_fixture_hu', 'ou_fixture', {...snapshot, items: []}, 100);
  assert.doesNotMatch(sqlite.prepare('SELECT data FROM relay_cache').get().data, /fixture private/);
  assert.equal(await cache.get('oc_fixture_hu', 'ou_wrong'), null);
  const response = await worker.fetch(make(api, owner), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {...snapshot, cachedAt: 200, chatName: '助手会话'});
  assert.equal((await worker.fetch(make(api, 'other-viewer'), env)).status, 403);
  assert.equal((await worker.fetch(make('/api/relay/cache?chat=other', owner), env)).status, 404);
  assert.equal((await (await worker.fetch(make('/api/relay/cache?chat=self', owner), env)).json()).cachedAt, null);
});
