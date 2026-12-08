import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkOperation, compileInvocation, loadOperations, loadScopePolicy, planUserBatches } from './policy.mjs';
import { imageKeyFromArgs, imageLimit, imageMessages, readChatGPTImage, readImage } from './image-messages.mjs';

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
  assert.throws(() => checkOperation(operations, 'im.messages.create', 'user', true, new Set(policy.scopes.user)));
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
  const { tools } = (await (await send('tools/list')).json()).result;
  assert.deepEqual(tools.find((tool) => tool.name === 'feishu_upload_image')?._meta['openai/fileParams'], ['file']);
  assert.equal((await send('tools/list', {}, 'incorrect', '/image-upload')).status, 401);
  const invalidImage = await fetch(origin + '/image-upload', {
    method: 'POST', headers: { Authorization: `Bearer ${relay}`, 'Content-Type': 'image/png' }, body: 'not-a-png',
  });
  assert.equal(invalidImage.status, 415);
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
  const downloaded = await readChatGPTImage({ download_url: 'https://files.oaiusercontent.com/example', file_id: 'file-fixture' },
    async (url, options) => {
      assert.equal(url.hostname, 'files.oaiusercontent.com');
      assert.equal(options.redirect, 'error');
      return new Response(png);
    });
  await assert.rejects(readChatGPTImage({ download_url: 'https://files.oaiusercontent.com.example.com/foo', file_id: 'file-fixture' },
    () => assert.fail('untrusted URL was fetched')), /Attach an image file/);
  await assert.rejects(readImage([png], imageLimit + 1), /10 MB/);
  await assert.rejects(readImage([Buffer.from('<svg>fake image</svg>')]), /Choose a PNG/);
  assert.throws(() => imageKeyFromArgs({ body: { image_key: 'img_v3_fixture' }, query: { receive_id_type: 'chat_id' } }));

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
    assert.equal(url, 'https://open.feishu.cn/open-apis/im/v1/messages?receive_id_type=open_id');
    messageRequests.push(JSON.parse(body));
    return Response.json({ code: 0, data: { message_id: 'om_fixture' } });
  });
  const uploaded = await images.upload(downloaded);
  const key = imageKeyFromArgs({ body: uploaded });
  assert.deepEqual(await images.send(key), { sent: true, message_id: 'om_fixture' });
  await images.send(key);
  assert.equal(messageRequests[0].receive_id, 'ou_fixture_owner');
  assert.equal(messageRequests[0].msg_type, 'image');
  assert.deepEqual(JSON.parse(messageRequests[0].content), uploaded);
  assert.equal(messageRequests[0].uuid, messageRequests[1].uuid);
});
