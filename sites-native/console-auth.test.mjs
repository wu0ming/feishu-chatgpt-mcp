import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const read = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');
const html = read('./console.html');
const js = read('./console.js.txt');
const vendor = read('./vendor/qrcode-1.4.4.js');
const authUrl = (batch) => `https://accounts.feishu.cn/activate?user_code=TEST-${batch}`;

async function makeConsole({ blocked = false } = {}) {
  const elements = new Map();
  for (const [, tag, line] of html.matchAll(/<([a-z]+)([^>]*\bid="[^"]+"[^>]*)>/g)) {
    const id = /\bid="([^"]+)"/.exec(line)[1];
    assert.ok(!elements.has(id), `duplicate ${id}`);
    elements.set(id, {
      tag, value: '', hidden: /\bhidden\b/.test(line), disabled: false,
      setAttribute(key, value) { this[key] = value; },
      removeAttribute(key) { delete this[key]; },
      replaceChildren() { this.innerHTML = ''; },
      querySelector(selector) { assert.equal(selector, 'svg'); assert.match(this.innerHTML, /<svg/); return this; },
      focus() {}, select() { this.selected = true; },
    });
  }
  const requests = [], copies = [], timers = new Map();
  let timer = 0;
  const context = vm.createContext({
    document: { getElementById: (id) => elements.get(id) }, location: { hash: '', search: '' }, history: {},
    URL, URLSearchParams, Blob, AbortSignal,
    ClipboardItem: class { constructor(data) { this.data = data; } },
    navigator: { clipboard: {
      async write([item]) {
        if (blocked) throw Error('permission denied');
        copies.push(await (await item.data['text/plain']).text());
      },
      async writeText(url) { if (blocked) throw Error('permission denied'); copies.push(url); },
    } },
    setTimeout(cb) { timers.set(++timer, cb); return timer; },
    clearTimeout(id) { timers.delete(id); },
    async fetch(path) {
      requests.push(path);
      const batch = Number(path.at(-1));
      const data = path === '/api/status'
        ? { tenant: { ready: true }, user: { ready: true, batches: [1, 2].map((n) => ({ batch: n, status: 'authorized' })) } }
        : path.includes('/start/') ? { verificationUrl: authUrl(batch), expiresIn: 240 } : { state: 'authorized' };
      return { ok: true, json: async () => data };
    },
  });
  vm.runInContext(vendor, context);
  await vm.runInContext("(async () => {\n" + js + "\n})()", context);
  return { get: (id) => elements.get(id), requests, copies, timers };
}

test('two independent authorization cards copy and render their own link', async () => {
  const { get, requests, copies, timers } = await makeConsole();
  await get('start-1').onclick();
  await get('start-2').onclick();
  await new Promise(setImmediate);
  assert.deepEqual(copies, [authUrl(1), authUrl(2)]);
  assert.equal(get('auth-url-1').value, authUrl(1));
  assert.equal(get('auth-url-2').value, authUrl(2));
  assert.match(get('auth-result-2').textContent, /已复制/);
  assert.ok(requests.includes('/api/oauth/start/1') && requests.includes('/api/oauth/start/2'));
  get('qr-2').onclick();
  assert.equal(get('qr-box-1').hidden, true);
  assert.equal(get('qr-box-2').hidden, false);
  assert.match(get('qr-box-2').innerHTML, /<svg.*viewBox/);
  assert.ok(!get('qr-box-2').innerHTML.includes(authUrl(2)));
  await get('copy-1').onclick();
  assert.equal(copies.at(-1), authUrl(1));
  await get('complete-1').onclick();
  assert.ok(requests.includes('/api/oauth/complete/1'));
  assert.equal(get('auth-linkbox-1').hidden, true);
  assert.equal(get('auth-linkbox-2').hidden, false);
  assert.equal(timers.size, 1);
  [...timers.values()][0]();
  assert.equal(get('auth-linkbox-2').hidden, true);
  assert.equal(get('qr-box-2').innerHTML, '');
  assert.match(get('auth-result-2').textContent, /过期/);
});

test('blocked clipboard keeps the authorization URL selectable', async () => {
  const { get } = await makeConsole({ blocked: true });
  await get('start-2').onclick();
  await new Promise(setImmediate);
  assert.match(get('auth-result-2').textContent, /未自动复制/);
  await get('copy-2').onclick();
  assert.equal(get('auth-url-2').selected, true);
  assert.equal(get('auth-url-2').value, authUrl(2));
});
