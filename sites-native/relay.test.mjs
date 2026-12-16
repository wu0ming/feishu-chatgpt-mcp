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

test('discovery never reads messages; persisted watch gates cache, attachments and sending', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { readFileSync } = await import('node:fs');
  const { encryptedRecords } = await import('./d1-auth.mjs');
  const { relayCache } = await import('./relay-cache.mjs');
  const { relayWatch } = await import('./relay-watch.mjs');
  const sqlite = new DatabaseSync(':memory:');
  for (const name of ['0002_relay_cache','0003_relay_watch']) {
    sqlite.exec(readFileSync(new URL('../drizzle/'+name+'.sql',import.meta.url),'utf8'));
  }
  const prepared = sql => ({bind: (...args) => ({
    first: async () => sqlite.prepare(sql).get(...args),
    all: async () => ({results:sqlite.prepare(sql).all(...args)}),
    run: async () => sqlite.prepare(sql).run(...args),
  })});
  const db = {prepare:prepared,batch:async statements => {
    sqlite.exec('BEGIN'); try { const values=await Promise.all(statements.map(s => s.run())); sqlite.exec('COMMIT'); return values; }
    catch(e) { sqlite.exec('ROLLBACK'); throw e; }
  }};
  const cipher = encryptedRecords('9'.repeat(64));
  const owner = env.FEISHU_RELAY_OWNER_ID, subject = env.FEISHU_RELAY_USER_OPEN_ID;
  const member = {chat_id:'oc_fixture_member',name:'Mock group',chat_mode:'group'};
  const otherMember = {chat_id:'oc_fixture_p2p',name:'Mock private',chat_mode:'p2p'};
  const row = {...fixture,chat_id:member.chat_id};
  const watch = relayWatch(db,cipher,owner), cache = relayCache(db,cipher,owner), writes = [];
  const reads = [];
  const deps = {...setup(),watch,cache, read:async args => {
    reads.push(args);
    if (args.operation === 'im.chats.list') return {data:{items:[args.query.types === 'p2p' ? otherMember : member]}};
    if (args.operation === 'im.messages.list') assert.equal(args.query.container_id,member.chat_id);
    return {data:{items:[row]}};
  }, send:async ({body}) => {writes.push(body);return {message_id:'om_fixture_sent'};}};
  const get = (path) => run(req('/api/relay/'+path),deps);
  const post = (path, value) => run(req('/api/relay/'+path, {
    method:'POST',body:JSON.stringify(value),headers:{'content-type':'application/json',origin:'https://relay.example'},
  }),deps);
  const initial = await (await get('chats')).json();
  assert.deepEqual(initial.items.map(c=>c.key),['hu','self']);
  const lookup = await (await get('chats/search?q=mock')).json();
  assert.equal(lookup.items[1].type,'p2p');
  assert.equal(lookup.hasMore,false);
  assert.deepEqual(reads.map(r=>r.operation),['im.chats.list','im.chats.list']);
  await assert.rejects(() => get('messages?chat='+member.chat_id),{status:404});
  const {ticket} = lookup.items[0];
  await assert.rejects(() => relayWatch(db,cipher,'other').open('add',subject,ticket),{status:400});
  await assert.rejects(() => watch.open('add','ou_other',ticket),{status:400});
  await assert.rejects(() => post('chats',{ticket:'forged'}),{status:400});
  const {chat} = await (await post('chats',{ticket})).json();
  assert.equal(chat.canSend,false);
  assert.equal(chat.label,'Mock group');
  assert.doesNotMatch(sqlite.prepare('SELECT data FROM relay_watch').get().data, /Mock group/);
  assert.equal((await (await post('chats',{ticket})).json()).chat.key,chat.key);
  assert.deepEqual((await (await get('messages?chat='+chat.key)).json()).items.map(x=>x.id),[row.message_id]);
  assert.equal((await (await get('cache?chat='+chat.key)).json()).items[0].id,row.message_id);
  assert.equal((await get('download?chat='+chat.key+'&messageId='+row.message_id+'&key=file_fixture&type=file')).status,200);
  const form = new FormData();form.set('chat',chat.key);form.set('uuid','fixture-watch');form.set('text','mock message');
  const send = () => run(req('/api/relay/send',{method:'POST',body:form,headers:{origin:'https://relay.example'}}),deps);
  await assert.rejects(send,{status:403});
  await assert.rejects(() => run(req('/api/relay/chats/send-enabled',{method:'POST',body:JSON.stringify({chat:chat.key,enabled:true}),
    headers:{'content-type':'application/json',origin:'https://untrusted.example'}}),deps),{status:403});
  assert.equal((await (await post('chats/send-enabled',{chat:chat.key,enabled:true})).json()).chat.canSend,true);
  assert.equal((await (await send()).json()).ok,true);
  assert.deepEqual(writes.map(w=>w.receive_id),[member.chat_id]);
  await run(req('/api/relay/chats?chat='+chat.key,{method:'DELETE',headers:{origin:'https://relay.example'}}),deps);
  await cache.put(chat.key,subject,{items:[row]},Date.now(),true);
  assert.equal(await cache.get(chat.key,subject),null);
  for (const endpoint of ['messages','cache','download']) await assert.rejects(() => get(endpoint+'?chat='+chat.key),{status:404});
  await assert.rejects(send,{status:404});
});

test('keyword discovery reads four directory pages at most, retains cursor, and stops early on hits', async () => {
  const queries = [];
  let rapidHits = false;
  const deps = {...setup(),
    watch:{ list: async () => [], token:async(_purpose,_subject,value)=>JSON.stringify(value),
      open:async(_purpose,_subject,ticket)=>JSON.parse(ticket) },
    read:async({operation,query})=>{
      assert.equal(operation,'im.chats.list');
      queries.push(query);
      const page=Number(query.page_token || 0);
      const items=rapidHits ? Array.from({length:10},(_,i)=>({chat_id:'oc_hit'+i,name:'wanted '+i})) : [];
      return {data:{items,has_more:true,page_token:String(page+1)}};
    }};
  const search = async (q,cursor) => (await run(req('/api/relay/chats/search?'+
    new URLSearchParams({q,...(cursor ? {cursor} : {})})),deps)).json();
  assert.equal((await search('')).hasMore,true);
  assert.equal(queries.length,1);
  const result = await search('wanted');
  assert.equal(result.items.length,0);
  assert.equal(result.hasMore,true);
  assert.deepEqual(queries.slice(1).map(q=>q.page_token),[undefined,'1','2','3']);
  rapidHits = true;
  const hit = await search('wanted',result.cursor);
  assert.equal(queries.length,6);
  assert.equal(queries.at(-1).page_token,'4');
  assert.equal(hit.items.length,10);
  assert.equal(hit.hasMore,true);
});
