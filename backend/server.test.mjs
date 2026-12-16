import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkOperation, compileInvocation, loadOperations, loadScopePolicy, planUserBatches } from './policy.mjs';
import { downloadTickets, driveDownloadUrl, fileDisposition } from './drive-download.mjs';
import { imageLimit, imageMessages, messageResource, readChatGPTAttachment, readUpload, userMessagePayload, userSendScopes } from './image-messages.mjs';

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
  assert.ok(operations.get('im.messages.create'));
  assert.equal(operations.get('im.files.create').tool, 'feishu_upload_file');
  const userSend = checkOperation(operations, 'im.messages.create', 'user', true, new Set(policy.scopes.user));
  assert.deepEqual(userSend.scopeOptions.user, [userSendScopes]);
  assert.throws(() => checkOperation(operations, 'im.messages.create', 'user', true, new Set(['im:message'])));
  assert.throws(() => checkOperation(operations, 'im.messages.create', 'user', true, new Set(['im:message.send_as_user'])));
  assert.throws(() => checkOperation(operations, 'contact.users.search', 'tenant', false, new Set(policy.scopes.tenant)));
  const authorized = checkOperation(operations, operation.name, 'user', false, new Set(policy.scopes.user));
  assert.throws(() => checkOperation(operations, operation.name, 'user', false, new Set()));
  assert.throws(() => checkOperation(operations, operation.name, 'user', true, new Set(policy.scopes.user)));
  assert.throws(() => compileInvocation(authorized, 'user', { path: { chat_id: '../invalid' } }));
  assert.throws(() => compileInvocation(authorized, 'user', { path: { chat_id: 'oc_fixture' }, query: { arbitrary: 'value' } }));
  const invocation = compileInvocation(authorized, 'user', { path: { chat_id: 'oc_fixture' } });
  assert.deepEqual(invocation.slice(0, 6), ['api', 'GET', '/open-apis/im/v1/chats/oc_fixture', '--as', 'user', '--format']);
});

test('personal history, meeting notes and Minutes reads stay within the original grants', () => {
  const grants = new Set(policy.scopes.user);
  const search = checkOperation(operations, 'im.messages.search', 'user', false, grants);
  assert.deepEqual(compileInvocation(search, 'user', { body: { query: 'fixture' } }).slice(0, 5),
    ['api', 'POST', '/open-apis/im/v1/messages/search', '--as', 'user']);
  assert.throws(() => checkOperation(operations, search.name, 'tenant', false, new Set(policy.scopes.tenant)));
  assert.throws(() => checkOperation(operations, search.name, 'user', true, grants));
  assert.throws(() => checkOperation(operations, 'im.messages.list', 'user', false, new Set(['im:message:readonly'])));
  const history = checkOperation(operations, 'im.messages.list', 'user', false, grants);
  const selection = { container_id_type: 'thread', container_id: 'omt_fixture', page_size: 1 };
  assert.equal(compileInvocation(history, 'user', { query: selection }).at(-3), JSON.stringify(selection));
  for (const name of ['minutes.minutes.search', 'minutes.minutes.artifacts', 'vc.meetings.search',
    'vc.notes.get', 'vc.notes.unified_transcript']) {
    assert.equal(checkOperation(operations, name, 'user', false, grants).risk, 'read');
  }
  assert.ok(![...operations.keys()].some((name) => name.startsWith('mail.') || name === 'vc.meetings.recording'));
});

test('task writes reuse the existing user grant and keep their fixed routes', () => {
  const readable = new Set(['task:task:read']);
  const writable = new Set(['task:task']);
  const create = checkOperation(operations, 'task.tasks.create_v1', 'user', true, writable);
  const complete = checkOperation(operations, 'task.tasks.complete', 'user', true, writable);
  assert.equal(create.route, '/open-apis/task/v1/tasks');
  const args = { body: { summary: 'fixture' } };
  const invocation = compileInvocation(create, 'user', args);
  const task = JSON.parse(invocation.at(-1));
  assert.deepEqual(JSON.parse(invocation[invocation.indexOf('--params') + 1]), { user_id_type: 'open_id' });
  assert.equal(task.summary, 'fixture');
  assert.equal(task.origin.href.url, 'https://github.com/wu0ming/feishu-chatgpt-mcp');
  assert.throws(() => compileInvocation(create, 'user', { body: { ...args.body, origin: {} } }), /Unexpected body parameter/);
  assert.deepEqual(compileInvocation(complete, 'user', { path: { task_id: 'fixture' } }).slice(0, 3),
    ['api', 'POST', '/open-apis/task/v1/tasks/fixture/complete']);
  for (const name of [create.name, complete.name]) {
    assert.throws(() => checkOperation(operations, name, 'user', true, readable));
    assert.throws(() => checkOperation(operations, name, 'user', false, writable));
    assert.throws(() => checkOperation(operations, name, 'tenant', true, writable));
  }
});

test('online document reads and writes use fixed routes, scopes and selected ranges', () => {
  const grants = new Set(policy.scopes.user);
  const range = { spreadsheet_token: 'sheet_fixture', range: 'tab1!A1:B4' };
  const read = checkOperation(operations, 'sheets.values.get', 'user', false, grants);
  assert.equal(compileInvocation(read, 'user', { path: range })[2],
    '/open-apis/sheets/v2/spreadsheets/sheet_fixture/values/tab1!A1%3AB4');
  assert.throws(() => compileInvocation(read, 'user', { path: { ...range, range: 'tab1!A1/../x' } }));
  assert.throws(() => checkOperation(operations, 'sheets.values.update', 'user', true,
    new Set(['sheets:spreadsheet:readonly'])));
  assert.throws(() => checkOperation(operations, 'sheets.values.update', 'user', false, grants));
  assert.throws(() => checkOperation(operations, 'docx.blocks.batch_update', 'user', false, grants));
  assert.throws(() => checkOperation(operations, 'docx.blocks.batch_update', 'user', true,
    new Set(['docx:document:readonly'])));
  assert.equal(checkOperation(operations, 'bitable.records.search', 'user', false, grants).method, 'POST');
  assert.equal(checkOperation(operations, 'docx.blocks.convert', 'user', false, grants).method, 'POST');
  assert.equal(checkOperation(operations, 'docx.blocks.children.delete', 'user', true, grants).risk, 'high-risk-write');
  assert.equal(checkOperation(operations, 'wiki.nodes.update_title', 'user', true, grants).method, 'POST');
  assert.deepEqual(planUserBatches(policy, operations).map((batch) => batch.length), [200, 101]);
});

test('Drive download tickets are authenticated, opaque and expire within the export window', () => {
  let time = 1_000;
  const relay = randomBytes(32).toString('hex');
  const signer = downloadTickets(relay, () => time);
  const args = { identity: 'user', operation: 'drive.files.download', path: { file_token: 'fixture_token' }, query: { version: '4' } };
  const ticket = signer.create(args);
  assert.doesNotMatch(Buffer.from(ticket, 'base64url').toString(), /fixture_token/);
  assert.deepEqual(signer.open(ticket), args);
  assert.throws(() => signer.open((ticket[0] === 'x' ? 'y' : 'x') + ticket.slice(1)), /Invalid download link/);
  assert.throws(() => downloadTickets(randomBytes(32).toString('hex'), () => time).open(ticket), /Invalid download link/);
  const op = checkOperation(operations, args.operation, 'user', false, new Set(['drive:file:download']));
  const url = driveDownloadUrl(compileInvocation(op, 'user', args), args.query);
  assert.equal(url.href, 'https://open.feishu.cn/open-apis/drive/v1/files/fixture_token/download?version=4');
  assert.throws(() => driveDownloadUrl(compileInvocation(op, 'user', args), { version: '../4' }));
  assert.throws(() => checkOperation(operations, args.operation, 'user', false, new Set(['docs:document:export'])));
  assert.equal(checkOperation(operations, 'drive.export_tasks.create', 'user', false, new Set(['docs:document:export'])).method, 'POST');
  assert.match(fileDisposition("attachment; filename*=UTF-8''sheet.xlsx"), /filename\*=UTF-8''sheet\.xlsx$/);
  assert.doesNotMatch(fileDisposition(null, 'folder/line\nbreak.pdf'), /folder\/line|\n/);
  time += 8 * 60_000;
  assert.throws(() => signer.open(ticket), /expired/);
});

test('user sends use a user token, preserve recipient and type, and never retry as the bot', async () => {
  const requests = [];
  const credential = { token: 'user_fixture', scopes: new Set(userSendScopes) };
  let rejected = false;
  const sender = imageMessages({
    get: async (identity, options) => {
      assert.equal(identity, 'user');
      assert.deepEqual(options, [userSendScopes]);
      return credential;
    },
    ownerOpenId: () => assert.fail('User send must use the selected recipient'),
  }, async (url, options) => {
    assert.equal(options.headers.Authorization, 'Bearer user_fixture');
    assert.equal(options.redirect, 'manual');
    const body = JSON.parse(options.body);
    requests.push({ url, body, content: JSON.parse(body.content) });
    return rejected
      ? Response.json({ code: 230027, msg: 'Test private contents' }, { status: 400 })
      : Response.json({ code: 0, data: { message_id: 'om_fixture_receipt' } });
  });
  const text = '  你好，第一行\n第二行 ';
  const card = { schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'card test' }] } };
  for (const [type, receive_id_type, receive_id, content] of [
    ['text', 'open_id', 'ou_fixture_coworker', { text }],
    ['post', 'chat_id', 'oc_fixture_group', { zh_cn: { content: [[{ tag: 'text', text }]] } }],
    ['interactive', 'chat_id', 'oc_fixture_group', card],
    ['file', 'open_id', 'ou_fixture_coworker', { file_key: 'file_v2_fixture' }],
    ['image', 'open_id', 'ou_fixture_coworker', { image_key: 'img_v3_fixture' }],
  ]) {
    const q = { query: { receive_id_type }, body: { receive_id, msg_type: type, content, uuid: 'user-intent-1' } };
    const receipt = await sender.sendAsUser(userMessagePayload(q));
    assert.deepEqual(receipt, { sent: true, identity: 'user', message_id: 'om_fixture_receipt', uuid: 'user-intent-1' });
    assert.deepEqual(requests.at(-1), { url: `https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=${receive_id_type}`,
      content, body: { receive_id, msg_type: type, content: JSON.stringify(content), uuid: 'user-intent-1' } });
  }
  rejected = true;
  const target = { query: { receive_id_type: 'open_id' }, body: { receive_id: 'ou_fixture_coworker', text, uuid: 'one-attempt' } };
  await assert.rejects(sender.sendAsUser(userMessagePayload(target)), (error) => {
    assert.equal(error.upstream.provider_code, 230027);
    assert.equal(error.upstream.uuid, 'one-attempt');
    assert.equal(error.upstream.provider_message, undefined);
    return true;
  });
  assert.equal(requests.length, 6);
  assert.throws(() => userMessagePayload({ ...target, query: { receive_id_type: 'chat_id' } }), /recipient ID/);
  assert.throws(() => userMessagePayload({ ...target, body: { ...target.body, msg_type: 'system' } }), /type/);
  assert.throws(() => userMessagePayload({ ...target, body: { ...target.body, content: { text } } }), /exactly one/);
  assert.throws(() => userMessagePayload({ ...target, body: { ...target.body, msg_type: 'interactive', text: undefined } }));
  assert.equal((await readUpload([Buffer.from('a,b\n1,2')], undefined, 'file', 'record.csv')).fileType, 'stream');
  assert.equal((await readUpload([Buffer.from('504b0304776f72642f646f63756d656e742e786d6c', 'hex')], undefined, 'file', 'record.docx')).fileType, 'doc');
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
  const initialization = (await (await send('initialize', { protocolVersion: '2025-06-18' })).json()).result;
  assert.equal(initialization.protocolVersion, '2025-06-18');
  assert.match(initialization.instructions, /feishu_list_operations/);
  assert.match(initialization.instructions, /image_key/);
  const discovery = (await (await send('server/discover')).json()).result;
  assert.equal(discovery.instructions, initialization.instructions);
  const { tools } = (await (await send('tools/list')).json()).result;
  assert.deepEqual(tools.find((tool) => tool.name === 'feishu_upload_image')?._meta['openai/fileParams'], ['file']);
  assert.deepEqual(tools.find((tool) => tool.name === 'feishu_upload_file')?._meta['openai/fileParams'], ['file']);
  assert.equal((await send('tools/list', {}, 'incorrect', '/image-upload')).status, 401);
  assert.equal((await send('tools/list', {}, 'incorrect', '/drive-download')).status, 401);
  assert.equal((await send('tools/list', {}, relay, '/drive-download')).status, 400);
  const invalidImage = await fetch(origin + '/image-upload', {
    method: 'POST', headers: { Authorization: `Bearer ${relay}`, 'Content-Type': 'image/png' }, body: 'not-a-png',
  });
  assert.equal(invalidImage.status, 415);
  assert.equal((await invalidImage.json()).details.stage, 'validation');
  const badPath = await (await send('tools/call', { name: 'feishu_write', arguments: {
    identity: 'tenant', operation: 'im.images.create', body: { image_type: 'message', image: '/mnt/data/private.png' },
  } })).json();
  assert.equal(badPath.result.structuredContent.error.stage, 'attachment_input');
  assert.match(badPath.result.structuredContent.error.message, /feishu_upload_image/);
  assert.doesNotMatch(JSON.stringify(badPath), /private\.png/);
  const userSendList = await (await send('tools/call', { name: 'feishu_list_operations',
    arguments: { prefix: 'im.messages.create', identity: 'user' } })).json();
  const sendOperation = JSON.parse(userSendList.result.content[0].text).operations[0];
  assert.deepEqual(sendOperation.query, ['receive_id_type']);
  assert.ok(sendOperation.body.includes('content'));
  const invalidUserSend = await (await send('tools/call', { name: 'feishu_write', arguments: {
    identity: 'user', operation: 'im.messages.create', query: { receive_id_type: 'open_id' },
    body: { receive_id: 'oc_invalid_for_open_id', text: 'private fixture' },
  } })).json();
  assert.equal(invalidUserSend.result.structuredContent.error.http_status, 400);
  assert.doesNotMatch(JSON.stringify(invalidUserSend), /private fixture/);
  const sendElsewhere = await (await send('tools/call', { name: 'feishu_write', arguments: {
    identity: 'tenant', operation: 'im.messages.create', body: { image_key: 'img_v3_fixture', receive_id: 'ou_elsewhere' },
  } })).json();
  assert.equal(sendElsewhere.result.isError, true);
  const blocked = await (await send('tools/call', { name: 'feishu_read', arguments: { identity: 'tenant', operation: 'unlisted' } })).json();
  assert.equal(blocked.result.isError, true);
  assert.equal(blocked.result.content[0].text, 'Operation unavailable');
});

test('real attachment bytes reach Feishu multipart and image messages use only the linked recipient', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMB/6XMNWQAAAAASUVORK5CYII=', 'base64');
  const downloaded = await readChatGPTAttachment({ download_url: 'https://files.oaiusercontent.com/example', file_id: 'file-fixture' }, 'image',
    async (url, options) => {
      assert.equal(url.hostname, 'files.oaiusercontent.com');
      assert.equal(options.redirect, 'manual');
      return new Response(png);
    });
  const blob = new URL('https://fixtureaccount.blob.core.windows.net/fixture/image.webp');
  const sas = { sp: 'r', sr: 'b', sv: '2025-01-05', se: '2030-01-01T00:00:00Z', sig: `${'a'.repeat(43)}=` };
  blob.search = new URLSearchParams(sas).toString();
  const signed = await readChatGPTAttachment({ download_url: blob.href, file_id: 'file-fixture' }, 'image', (url, options) => {
    assert.equal(url.href, blob.href);
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers, undefined);
    return new Response(png);
  });
  assert.deepEqual(signed.bytes, png);
  for (const [file, reason] of [
    [undefined, 'missing_file'], ['file-private-fixture', 'reference_only'],
    [{ file_id: 'file-private-fixture' }, 'missing_download_url'],
    [{ download_url: 'https://files.oaiusercontent.com/fixture' }, 'missing_file_id'],
    [{ download_url: '/mnt/data/private-path', file_id: 'file-private-fixture' }, 'local_download_path'],
    [{ download_url: 'sandbox:/mnt/data/private-path', file_id: 'file-private-fixture' }, 'sandbox_scheme'],
    [{ download_url: 'file:/mnt/data/private-path', file_id: 'file-private-fixture' }, 'file_scheme'],
    [{ download_url: 'https://files.oaiusercontent.com/private-path#hidden', file_id: 'file-private-fixture' }, 'unsupported_download_url_options'],
    [{ download_url: 'https://files.oaiusercontent.com.example.com/private-path', file_id: 'file-private-fixture' }, 'untrusted_download_host'],
    [{ download_url: `${blob.origin}/fixture/private-path`, file_id: 'file-private-fixture' }, 'invalid_blob_read_signature'],
    [{ download_url: `${blob.href}&sp=rw`, file_id: 'file-private-fixture' }, 'invalid_blob_read_signature'],
    [{ download_url: `${blob.origin}/fixture/private-path?${new URLSearchParams({ ...sas, sr: 'c' })}`, file_id: 'file-private-fixture' }, 'invalid_blob_read_signature'],
    [{ download_url: blob.href.replace('windows.net', 'windows.net.example.org'), file_id: 'file-private-fixture' }, 'untrusted_download_host'],
  ]) {
    await assert.rejects(readChatGPTAttachment(file, 'image', () => assert.fail('invalid attachment was fetched')), (error) => {
      assert.equal(error.upstream.input_reason, reason);
      assert.doesNotMatch(JSON.stringify(error.details('safe-reference')), /private-fixture|private-path/);
      return true;
    });
  }
  await assert.rejects(readChatGPTAttachment({ download_url: 'https://files.oaiusercontent.com/example', file_id: 'file-fixture' }, 'image',
    () => new Response(null, { status: 403 })), (error) => error.stage === 'attachment_download' && error.upstream.upstream_http_status === 403);
  await assert.rejects(readUpload([png], imageLimit + 1, 'image'), /10 MB/);
  await assert.rejects(readUpload([Buffer.from('<svg>fake image</svg>')], undefined, 'image'), /Choose a PNG/);
  assert.throws(() => messageResource({ body: { image_key: 'img_v3_fixture' }, query: { receive_id_type: 'chat_id' } }));
  assert.throws(() => messageResource({ body: { image_key: 'img_v3_fixture', file_key: 'file_v2_fixture' } }));
  assert.throws(() => messageResource({ body: { msg_type: 'text', text: 'hello', receive_id: 'ou_other' } }),
    /recipient is the authorized account/);
  assert.throws(() => messageResource({ query: { receive_id_type: 'chat_id' }, body: { msg_type: 'interactive', content: {} } }),
    /recipient is the authorized account/);

  const messageRequests = [];
  const images = imageMessages({
    get: async (identity) => {
      assert.equal(identity, 'tenant');
      return { token: 'fixture', scopes: new Set(['im:resource', 'im:message:send_as_bot']) };
    },
    ownerOpenId: async () => 'ou_fixture_owner',
  }, async (url, { headers, body }) => {
    assert.equal(headers.Authorization, 'Bearer fixture');
    if (url === 'https://open.feishu.cn/open-apis/im/v1/images') {
      assert.equal(body.get('image_type'), 'message');
      assert.deepEqual(Buffer.from(await body.get('image').arrayBuffer()), png);
      return Response.json({ code: 0, data: { image_key: 'img_v3_fixture' } });
    }
    if (url === 'https://open.feishu.cn/open-apis/im/v1/files') {
      assert.equal(body.get('file_type'), 'stream');
      assert.equal(body.get('file_name'), 'test.html');
      assert.equal(await body.get('file').text(), '<!doctype html><p>test</p>');
      return Response.json({ code: 0, data: { file_key: 'file_v2_fixture' } });
    }
    assert.equal(url, 'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=open_id');
    messageRequests.push(JSON.parse(body));
    return Response.json({ code: 0, data: { message_id: 'om_fixture' } });
  });
  const uploaded = await images.upload(downloaded);
  const key = messageResource({ body: uploaded });
  assert.deepEqual(await images.send(key), { sent: true, message_id: 'om_fixture' });
  await images.send(key);
  assert.equal(messageRequests[0].receive_id, 'ou_fixture_owner');
  assert.equal(messageRequests[0].msg_type, 'image');
  assert.deepEqual(JSON.parse(messageRequests[0].content), uploaded);
  assert.equal(messageRequests[0].uuid, messageRequests[1].uuid);
  const file = await readUpload([Buffer.from('<!doctype html><p>test</p>')], undefined, 'file', 'test.html');
  const uploadedFile = await images.upload(file, 'file');
  await images.send(messageResource({ body: uploadedFile }));
  assert.equal(messageRequests[2].msg_type, 'file');
  assert.deepEqual(JSON.parse(messageRequests[2].content), uploadedFile);
  const card = { elements: [{ tag: 'markdown', content: '**Test card**' }] };
  for (const [msg_type, message, content] of [
    ['text', { text: 'Test message' }, { text: 'Test message' }],
    ['interactive', { content: card }, card],
  ]) {
    const uuid = 'bot-fixture-' + msg_type;
    assert.deepEqual(await images.send(messageResource({ body: { msg_type, ...message, uuid } })),
      { sent: true, message_id: 'om_fixture' });
    assert.deepEqual(messageRequests.at(-1), {
      receive_id: 'ou_fixture_owner', msg_type, uuid, content: JSON.stringify(content),
    });
  }
  await assert.rejects(images.send(messageResource({ body: { msg_type: 'interactive', content: 'invalid' } })),
    /Message content must be a JSON object/);
  assert.equal(messageRequests.length, 5);
  const refused = imageMessages({ get: async () => ({ token: 'sensitive-fixture', scopes: new Set(['im:resource']) }) },
    () => Response.json({ code: 234001, msg: 'Invalid request https://private.example?token=hidden sensitive-fixture' }, { status: 400 }));
  await assert.rejects(refused.upload(file, 'file'), (error) => error.stage === 'feishu_upload'
    && error.upstream.upstream_http_status === 400 && error.upstream.provider_code === 234001
    && !/sensitive-fixture|private\.example|token=hidden/.test(error.upstream.provider_message));
});

test('file upload preserves safe Unicode filename in both Feishu multipart fields', async () => {
  const original = '欧洲业务方案【修订版】（2026-12-16）｜#3 + draft，review | final.PPTX';
  const bytes = Buffer.concat([Buffer.from('504b0304', 'hex'), Buffer.from('ppt/presentation.xml')]);
  const read = (name) => readUpload([bytes], undefined, 'file', name);
  const resource = await read(original);
  assert.equal(resource.filename, original);
  assert.equal(resource.fileType, 'ppt');
  const api = imageMessages({ get: async () => ({ token: 'mock', scopes: new Set(['im:resource']) }) },
    async (url, { body }) => {
      assert.match(url, /\/files$/);
      assert.equal(body.get('file_name'), original);
      assert.equal(body.get('file').name, original);
      return Response.json({code:0, data:{file_key:'file_v3_fixture'}});
    });
  assert.deepEqual(await api.upload(resource, 'file'), {file_key:'file_v3_fixture'});
  for (const bad of ['../deck.pptx', 'a\\deck.pptx', 'abc\r\n.pptx', 'abc\u0000.pptx']) {
    await assert.rejects(() => read(bad), /without paths or control characters/);
  }
});
