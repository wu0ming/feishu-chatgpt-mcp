// Optional integration check. Build first, then run with node --test sites-native/relay-send.browser.mjs.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import test from 'node:test';
import { chromium } from 'playwright';
import worker from '../dist/server/index.js';
import { encryptedRecords } from './d1-auth.mjs';

async function fixture(t, mobile, failAt = 2) {
  const viewer = 'fixture-viewer', subject = 'ou_fixture';
  const secret = '1'.repeat(64);
  const data = await encryptedRecords(secret).seal({ subject, grants: { 1: {
    token: 'test-only', expires: Date.now() + 3600_000, scopes: ['im:message', 'im:message.send_as_user'],
  } } }, 'feishu-oauth:' + viewer);
  const env = { FEISHU_RELAY_USER_OPEN_ID: subject, FEISHU_RELAY_HU_CHAT_ID: 'oc_inbox',
    FEISHU_RELAY_SELF_CHAT_ID: 'oc_notes', FEISHU_APP_ID:'cli_fixture', FEISHU_APP_SECRET:'test-only',
    TOKEN_ENCRYPTION_KEY:secret, DB:{ prepare: () => ({ bind: () => ({ first: () => data }) }) } };
  const { tenant } = JSON.parse(readFileSync(new URL('../backend/scope-allowlist.json', import.meta.url))).scopes;
  const writes = [], uploads = [], forms = [], errors = [];
  // All upstream calls are local fixtures. Fail exactly one delivery attempt.
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/tenant_access_token/internal'))
      return Response.json({ code:0, tenant_access_token:'fixture' });
    if (path.endsWith('/applications/cli_fixture'))
      return Response.json({ code:0, data:{ app:{ scopes:tenant.map(scope => ({scope, token_types:['tenant']})) } } });
    if (path.endsWith('/files')) {
      const file = options.body.get('file');
      uploads.push([file.name, await file.text()]);
      return Response.json({ code:0, data:{ file_key:'file_fixture' } });
    }
    if (path.endsWith('/messages')) {
      writes.push(JSON.parse(options.body));
      if (writes.length === failAt) return new Response(null, { status:502 });
      return Response.json({ code:0, data:{ message_id:'om_fixture_' + writes.length } });
    }
    throw new Error('Unexpected upstream request');
  });
  const server = createServer(async (req, res) => {
    try {
      const url = 'http://' + req.headers.host + req.url;
      const request = new Request(url, { method:req.method, headers:{ ...req.headers,
        'oai-authenticated-user-id':viewer }, body:req.method === 'POST' ? req : null, duplex:'half' });
      if (req.url === '/api/relay/send') forms.push([...(await request.clone().formData()).keys()].sort());
      const reply = req.url === '/api/status' ? Response.json({ connection:{outcome:'ok'}, tenant:{ready:true}, user:{ready:true} }) :
        req.url.startsWith('/api/') && req.method === 'GET' ? Response.json({ items:[] }) :
        await worker.fetch(request, env);
      res.writeHead(reply.status, Object.fromEntries(reply.headers));
      res.end(Buffer.from(await reply.arrayBuffer()));
    } catch (error) {
      errors.push(error.message);
      res.writeHead(500).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath:process.env.CHROMIUM_PATH });
  t.after(() => browser.close());
  const page = await browser.newPage({ isMobile:mobile, hasTouch:mobile, viewport:mobile ?
    { width:375, height:812 } : { width:1280, height:800 } });
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.waitForSelector('#sync-label[data-state=ok]');
  await page.click('[data-scope=self]');
  const draft = page.locator('#draft');
  await draft.fill('合成测试正文');
  await page.setInputFiles('#file-input', { name:'示例.txt', mimeType:'text/plain', buffer:Buffer.from('fixture') });
  await page.click('#send');
  await page.waitForSelector('#send-status[data-state=error]');
  t.after(() => assert.deepEqual(errors, []));
  return { page, draft, writes, uploads, forms };
}

for (const mobile of [false, true]) {
  test('partial send and manual retry on ' + (mobile ? 'mobile' : 'desktop'), async t => {
    const { page, draft, writes, uploads, forms } = await fixture(t, mobile);
    assert.equal(await draft.inputValue(), '');
    assert.match(await page.textContent('#retry-summary'), /自聊/);
    assert.ok(await page.isVisible('#send-text'));
    assert.ok(await page.isVisible('#cancel-retry'));
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await page.click('[data-scope=hu]');
    await page.getByRole('button', { name:'补发附件' }).click();
    await page.waitForSelector('#send-status[data-state=ok]');
    assert.deepEqual(forms[1], ['chat','kind','retryTicket','uuid']);
    assert.deepEqual(writes.map(w => w.msg_type), ['text','file','file']);
    assert.equal(writes[1].receive_id, 'oc_notes');
    assert.deepEqual(writes[2], writes[1]);
    assert.deepEqual(uploads, [['示例.txt','fixture']]);
    assert.ok(await page.isHidden('#file-chip'));
    assert.ok(await page.isVisible('#draft'));
  });
}

test('expiry requires another click before resending only the original file', async t => {
  const { page, writes, uploads, forms } = await fixture(t, true);
  const later = Date.now() + 11 * 60_000;
  t.mock.method(Date, 'now', () => later);
  await page.click('#send');
  await page.getByText(/重新上传原附件/).waitFor();
  assert.equal(uploads.length, 1);
  assert.equal(writes.length, 2);
  await page.click('#send');
  await page.waitForSelector('#send-status[data-state=ok]');
  assert.deepEqual(forms[2], ['chat','file','kind','uuid']);
  assert.equal(uploads.length, 2);
  assert.deepEqual(writes[2], writes[1]);
});

test('no text receipt keeps the entire draft and original send IDs for a manual retry', async t => {
  const { page, draft, writes, forms } = await fixture(t, false, 1);
  assert.equal(await draft.inputValue(), '合成测试正文');
  assert.ok(await page.isVisible('#file-chip'));
  assert.ok(await page.isHidden('#cancel-retry'));
  assert.equal(writes.length, 1);
  await page.click('#send');
  await page.waitForSelector('#send-status[data-state=ok]');
  assert.deepEqual(forms[1], forms[0]);
  assert.deepEqual(writes[1], writes[0]);
  assert.equal(writes[2].msg_type, 'file');
});

test('cancel restores composing without sending the file or reusing its UUID', async t => {
  const { page, draft, writes, forms } = await fixture(t, false);
  await page.click('#cancel-retry');
  assert.ok(await page.isHidden('#file-chip'));
  await draft.fill('新消息');
  await draft.press('Enter');
  await page.waitForSelector('#send-status[data-state=ok]');
  assert.deepEqual(forms[1], ['chat','text','uuid']);
  assert.equal(writes[2].msg_type, 'text');
  assert.notEqual(writes[2].uuid, writes[0].uuid);
});
