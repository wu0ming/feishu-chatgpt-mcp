import { test } from 'node:test';
import assert from 'node:assert/strict';
import { relayRoute, cacheableRelayRead } from './relay.mjs';

const env = { FEISHU_RELAY_OWNER_ID: 'fixture-owner', FEISHU_RELAY_USER_OPEN_ID: 'ou_fixture_user',
  FEISHU_RELAY_HU_CHAT_ID: 'oc_fixture_assistant', FEISHU_RELAY_SELF_CHAT_ID: 'oc_fixture_self' };
const fixture = { chat_id: env.FEISHU_RELAY_HU_CHAT_ID, message_id: 'om_fixture_file', msg_type: 'file',
  create_time: '123', body: {content: JSON.stringify({file_key:'file_fixture', file_name:'文件.pptx'})} };
const req = (path, init) => new Request('https://relay.example' + path, init);
const setup = () => ({ json: Response.json.bind(Response), privateHeaders: {'Cache-Control':'private, no-store'},
  read: async () => ({data:{items:[fixture], has_more: true, page_token: 'next-fixture'}}),
  linkedUser: async () => env.FEISHU_RELAY_USER_OPEN_ID, download: async () => new Response('fixture'),
  upload: async () => { throw new Error('unexpected upload'); }, send: async () => { throw new Error('unexpected send'); },
  verifySend: async () => {},
});
const run = (request, deps = setup(), owner = env.FEISHU_RELAY_OWNER_ID) => relayRoute(request, env, owner, deps);
test('only owner and bound user can read', async () => {
  await assert.rejects(() => run(req('/api/relay/messages?chat=hu'), setup(), null), {status:401});
  await assert.rejects(() => run(req('/api/relay/messages?chat=hu'), {...setup(), linkedUser:async () => 'not-user'}), {status:403});
  await assert.rejects(() => run(req('/api/relay/messages?chat=other')), {status:404});
});
test('maps messages and matching attachments', async () => {
  const page = await (await run(req('/api/relay/messages?chat=hu&cursor=previous'))).json();
  assert.equal(page.cursor, 'next-fixture');
  assert.equal(page.items[0].attachments[0].name, '文件.pptx');
  const other = await (await run(req('/api/relay/messages?chat=self'))).json();
  assert.deepEqual(other.items, []);
});
test('downloads only the matching message, key and chat', async () => {
  const make = (chat,key) => req('/api/relay/download?chat='+chat+'&messageId=om_fixture_file&key='+key+'&type=file');
  await assert.rejects(() => run(make('self','file_fixture')), {status:404});
  await assert.rejects(() => run(make('hu','file_wrong')), {status:404});
  const result = await run(make('hu','file_fixture'));
  assert.match(result.headers.get('content-disposition'), /%E6%96%87%E4%BB%B6.pptx/);
  assert.equal(await result.text(),'fixture');
});
test('same-origin text and image only go to fixed recipient with stable IDs', async () => {
  const form = new FormData();
  form.set('chat','self'); form.set('uuid','fixture-uuid'); form.set('text','fixture text');
  form.set('kind','image'); form.set('file', new Blob(['fixture'], {type:'image/png'}),'fixture.png');
  const make = (origin) => req('/api/relay/send', {method:'POST', body:form, headers:{origin}});
  await assert.rejects(() => run(make('https://else.example')), {status:403});
  const writes = [];
  const result = await run(make('https://relay.example'), {
    ...setup(), upload: async (kind, file) => { assert.equal(kind,'image'); assert.equal(file.name,'fixture.png'); return {image_key:'img_fixture'}; },
    send: async ({body}) => { writes.push(body); return {message_id:'om_fixture_sent'}; },
  });
  assert.equal((await result.json()).ok,true);
  assert.deepEqual(writes.map(w => [w.receive_id,w.msg_type,w.uuid]), [
    ['oc_fixture_self','text','fixture-uuid-t'], ['oc_fixture_self','image','fixture-uuid-f'],
  ]);
});

test('owner-private sites can use the bound Feishu identity without assuming an unrelated Sites account ID', async () => {
  const privateEnv = { ...env }; privateEnv.FEISHU_RELAY_OWNER_ID = 'irrelevant-legacy-id';
  await assert.rejects(() => relayRoute(req('/api/relay/messages?chat=hu'), privateEnv, null, setup()), {status:401});
  await assert.rejects(() => relayRoute(req('/api/relay/messages?chat=hu'), privateEnv, 'site-scoped-viewer', {...setup(), linkedUser:async () => 'else'}), {status:403});
  assert.equal((await relayRoute(req('/api/relay/messages?chat=hu'), privateEnv, 'site-scoped-viewer', setup())).status, 200);
});

test('MCP cache warmup only accepts exact configured latest user-chat pages', () => {
  const query = {container_id_type:'chat',container_id:env.FEISHU_RELAY_HU_CHAT_ID,page_size:30,sort_type:'ByCreateTimeDesc'};
  assert.equal(cacheableRelayRead(env,query),'hu');
  assert.equal(cacheableRelayRead(env,{...query,container_id:'oc_unrelated'}),null);
  assert.equal(cacheableRelayRead(env,{...query,page_token:'old'}),null);
  assert.equal(cacheableRelayRead(env,{...query,start_time:'123'}),null);
  assert.equal(cacheableRelayRead(env,{...query,page_size:20}),null);
});
