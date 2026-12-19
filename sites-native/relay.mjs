import { RequestFailure, readText } from './feishu-http.mjs';
import { chatAttachments } from './chat-attachments.mjs';
import { fileDisposition } from '../backend/drive-file.mjs';
import { fileLimit } from '../backend/image-messages.mjs';

function chatName(env, chat) {
  return (chat === 'hu' ? env.FEISHU_RELAY_HU_LABEL : env.FEISHU_RELAY_SELF_LABEL) || (chat === 'hu' ? '助手会话' : '自聊');
}
export function relayConfigured(env) {
  return /^ou_[\w-]{1,128}$/.test(env.FEISHU_RELAY_USER_OPEN_ID ?? '') &&
    [env.FEISHU_RELAY_HU_CHAT_ID, env.FEISHU_RELAY_SELF_CHAT_ID].every(id => /^oc_[\w-]{1,128}$/.test(id ?? ''));
}
function destination(env, chat) {
  const id = chat === 'hu' ? env.FEISHU_RELAY_HU_CHAT_ID : chat === 'self' ? env.FEISHU_RELAY_SELF_CHAT_ID : null;
  if (!/^oc_[\w-]{1,128}$/.test(id ?? '')) throw new RequestFailure('会话不可用', 404);
  return id;
}
function parse(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
}
export function relayText(message) {
  const content = parse(message.body?.content) ?? parse(message.body?.content_v2);
  if (!content || typeof content !== 'object') return '';
  if (typeof content.text === 'string') return content.text;
  const parts = [];
  function walk(value) {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach(walk); return; }
    for (const [key, v] of Object.entries(value)) {
      if (typeof v === 'string' && ['text','title','content','markdown','md'].includes(key)) parts.push(v);
      else if (typeof v === 'object') walk(v);
    }
  }
  walk(content);
  return parts.join('\n').slice(0, 32_000);
}
function normalized(message, chat, label, attachments) {
  return { id: message.message_id, chat, chatName: label, sender: message.sender?.sender_name || (message.sender?.sender_type === 'app' ? label : '我'),
    text: relayText(message), time: Number(message.create_time), type: message.msg_type,
    attachments: attachments.filter(a => a.message_id === message.message_id && ['file','image'].includes(a.type)).map(a => ({
      messageId: a.message_id, key: a.file_key, type: a.type, name: a.file_name || (a.type === 'image' ? '图片' : '附件'),
    })) };
}
export function relaySnapshot(env, chat, data) {
  return snapshotFor(destination(env, chat), chat, chatName(env, chat), data);
}
function snapshotFor(id, chat, label, data) {
  const items = (data?.items ?? []).filter(row => row?.chat_id === id && !row.deleted);
  return { chatName: label, items: items.map(row => normalized(row, chat, label, chatAttachments([row]))),
    hasMore: Boolean(data?.has_more && data?.page_token), cursor: data?.page_token ?? null };
}
export function cacheableRelayRead(env, query) {
  if (!relayConfigured(env) || query?.container_id_type !== 'chat' || Number(query.page_size) !== 30 ||
      query.sort_type !== 'ByCreateTimeDesc' || query.page_token || query.start_time || query.end_time) return null;
  return query.container_id === env.FEISHU_RELAY_HU_CHAT_ID ? 'hu' :
    query.container_id === env.FEISHU_RELAY_SELF_CHAT_ID ? 'self' : null;
}
const readArgs = (operation, fields) => ({ identity: 'user', operation, ...fields });
const validUuid = /^[A-Za-z0-9_-]{1,45}$/;
const retryPurpose = 'attachment-retry';
// relayWatch authenticates the Site viewer, linked user, purpose and expiry.
// Also pin the resolved receiver in case a preset was reconfigured.
async function retryKeys(watch, subject, ticket, { chatKey, receiver, uuid, kind }) {
  if (!watch) return null;
  let saved;
  try { saved = await watch.open(retryPurpose, subject, ticket); }
  catch (error) {
    if (error instanceof RequestFailure && error.status === 400) return null;
    throw error;
  }
  if (saved.chatKey !== chatKey || saved.receiver !== receiver || saved.uuid !== uuid || saved.kind !== kind)
    throw new RequestFailure('补发凭证与原消息不匹配', 409);
  return saved.keys;
}

const publicChat = ({key,label,canSend,removable,type}) => ({key,label,canSend,removable,type});
const builtInChats = (env) => ['hu','self'].map(key => ({
  id: destination(env,key), key, label: chatName(env,key), type:'p2p', removable:false, canSend:true,
}));
async function watchBody(request) {
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json')
    throw new RequestFailure('发送格式无效',415);
  try {
    const body = JSON.parse(await readText(request, 8192));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('invalid');
    return body;
  } catch (error) {
    if (error instanceof RequestFailure) throw error;
    throw new RequestFailure('无效的设置请求');
  }
}
async function watchRoutes(request,url,env,subject,{read,json,watch,verifySend}) {
  const builtin = builtInChats(env);
  if (!watch) throw new RequestFailure('会话管理暂不可用',503);
  const {method} = request;
  if (method === 'GET' && url.pathname === '/api/relay/chats') {
    return json({items:[...builtin, ...await watch.list(subject)].map(publicChat)});
  }
  if (method === 'GET' && url.pathname === '/api/relay/chats/search') {
    const q = (url.searchParams.get('q') ?? '').trim().toLocaleLowerCase();
    if (q.length > 120) throw new RequestFailure('搜索词过长');
    const cursor = url.searchParams.get('cursor');
    const state = cursor ? await watch.open('cursor',subject,cursor) : {type:'group',q};
    if (state.q !== q || !['group','p2p'].includes(state.type)) throw new RequestFailure('无效的搜索页码');
    const chosen = new Set([...builtin, ...await watch.list(subject)].map(c => c.id));
    const candidates = new Map();
    let next = state;
    const seen = new Set();
    for (let i = 0; next && i < (q ? 4 : 1) && candidates.size < 10; i++) {
      const current = next;
      const position = JSON.stringify([current.type,current.page ?? '']);
      if (seen.has(position)) { next = null; break; }
      seen.add(position);
      const {data} = await read(readArgs('im.chats.list',{query:{page_size:50,types:current.type,
        ...(current.page ? {page_token:current.page} : {}),
      }}));
      if (!Array.isArray(data?.items)) throw new RequestFailure('飞书未返回会话列表',502);
      for (const c of data.items.slice(0,50)) {
        if (/^oc_[\w-]{1,128}$/.test(c?.chat_id ?? '') && typeof c.name === 'string' &&
            c.name.trim() && c.name.toLocaleLowerCase().includes(q)) {
          candidates.set(c.chat_id,{id:c.chat_id,label:c.name.slice(0,160),
            type:['group','p2p'].includes(c.chat_mode) ? c.chat_mode : current.type});
        }
      }
      next = data.has_more && data.page_token && data.page_token !== current.page &&
        !seen.has(JSON.stringify([current.type,data.page_token])) ? {...current,page:data.page_token} :
        current.type === 'group' ? {q,type:'p2p'} : null;
    }
    const items = await Promise.all([...candidates.values()].map(async value => {
      const added = chosen.has(value.id);
      return {label:value.label,type:value.type, ticket:added ? null : await watch.token('add',subject,value), added};
    }));
    return json({items,hasMore:Boolean(next),cursor:next ? await watch.token('cursor',subject,next) : null});
  }
  if (method === 'POST' && url.pathname === '/api/relay/chats') {
    const {ticket} = await watchBody(request);
    const candidate = await watch.open('add',subject,ticket);
    if (builtin.some(c => c.id === candidate.id)) throw new RequestFailure('该会话已内置',409);
    return json({chat:publicChat(await watch.add(subject,candidate))});
  }
  if (method === 'DELETE' && url.pathname === '/api/relay/chats') {
    await watch.remove(subject,url.searchParams.get('chat'));
    return json({ok:true});
  }
  if (method === 'POST' && url.pathname === '/api/relay/chats/send-enabled') {
    const {chat,enabled} = await watchBody(request);
    if (typeof chat !== 'string' || typeof enabled !== 'boolean') throw new RequestFailure('无效的发送授权请求');
    if (!await watch.byKey(subject,chat)) throw new RequestFailure('此会话无法修改发送权限',404);
    if (enabled) await verifySend();
    return json({chat:publicChat(await watch.enable(subject,chat,enabled))});
  }
  throw new RequestFailure('未找到会话管理接口',404);
}
export async function relayRoute(request, env, viewer, { read, download, upload, send, verifySend, linkedUser, json, privateHeaders, cache, watch }) {
  if (!viewer) throw new RequestFailure('请登录私有站点', 401);
  if (!relayConfigured(env)) throw new RequestFailure('中转站尚未配置目标会话或飞书账号', 503);
  const url = new URL(request.url);
  const fetchSite = request.headers.get('sec-fetch-site');
  const origin = request.headers.get('origin');
  if (fetchSite === 'cross-site' || (origin && origin !== url.origin)) throw new RequestFailure('请求来源不匹配', 403);
  if (['POST','DELETE'].includes(request.method) && origin !== url.origin &&
      !(origin == null && fetchSite === 'same-origin')) throw new RequestFailure('请从中转站操作',403);
  const subject = await linkedUser();
  if (!subject) throw new RequestFailure('请先在控制台完成飞书用户授权', 403);
  if (subject !== env.FEISHU_RELAY_USER_OPEN_ID) {
    throw new RequestFailure('飞书账号与中转站不匹配', 403);
  }
  if (url.pathname === '/api/relay/chats' || url.pathname.startsWith('/api/relay/chats/'))
    return watchRoutes(request,url,env,subject,{read,json,watch,verifySend});
  const resolve = async key => {
    const target = builtInChats(env).find(c => c.key === key) ?? await watch?.byKey(subject,key);
    if (!target) throw new RequestFailure('会话未添加或不可用',404);
    return target;
  };
  const chat = url.searchParams.get('chat');
  if (request.method === 'GET' && url.pathname === '/api/relay/cache') {
    const target = await resolve(chat);
    const cached = await cache?.get(target.removable ? target.key : target.id, subject);
    return json({ items: [], hasMore: false, cursor: null, cachedAt: null, ...cached, chatName: target.label });
  }
  if (request.method === 'GET' && url.pathname === '/api/relay/messages') {
    const startedAt = Date.now();
    const target = await resolve(chat), id = target.id;
    const cursor = url.searchParams.get('cursor');
    if (cursor && (cursor.length > 2048 || /[\x00-\x1f]/.test(cursor))) throw new RequestFailure('无效页码');
    const { data } = await read(readArgs('im.messages.list', { query: {
      container_id_type: 'chat', container_id: id, sort_type: 'ByCreateTimeDesc', with_sender_name: true,
      page_size: 30, ...(cursor ? { page_token: cursor } : {}),
    } }));
    if (target.removable) await resolve(chat);
    const snapshot = snapshotFor(id, chat, target.label, data);
    if (!cursor && cache) await cache.put(target.removable ? target.key : id, subject, snapshot, startedAt, target.removable).catch(() => {});
    return json(snapshot);
  }
  if (request.method === 'GET' && url.pathname === '/api/relay/download') {
    const target = await resolve(chat), id = target.id;
    const messageId = url.searchParams.get('messageId'), key = url.searchParams.get('key'), type = url.searchParams.get('type');
    if (!/^om_[\w-]{1,128}$/.test(messageId ?? '') || !/^[\w-]{1,256}$/.test(key ?? '') || !['file','image'].includes(type)) {
      throw new RequestFailure('附件信息无效');
    }
    const { data } = await read(readArgs('im.messages.get', { path: { message_id: messageId } }));
    const message = data?.items?.find(row => row.message_id === messageId && row.chat_id === id && !row.deleted);
    const att = message && chatAttachments([message]).find(a => a.file_key === key && a.type === type);
    if (!att) throw new RequestFailure('该附件不在指定会话', 404);
    if (target.removable) await resolve(chat);
    const result = await download(readArgs('im.messages.resources.download',
      { path: { message_id: messageId, file_key: key }, query: { type } }));
    return new Response(result.body, { headers: { ...privateHeaders,
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': fileDisposition(result.headers.get('content-disposition'), att.file_name),
    } });
  }
  if (request.method === 'POST' && url.pathname === '/api/relay/send') {
    if (origin !== url.origin && !(origin == null && fetchSite === 'same-origin')) throw new RequestFailure('请从中转站发送', 403);
    const max = fileLimit + 200_000;
    if (!/^multipart\/form-data;/i.test(request.headers.get('content-type') ?? '')) throw new RequestFailure('发送格式无效', 415);
    if (Number(request.headers.get('content-length')) > max) throw new RequestFailure('附件超过大小限制', 413);
    let form;
    try {
      let count = 0;
      const limited = request.body.pipeThrough(new TransformStream({transform(chunk, controller) {
        count += chunk.byteLength;
        if (count > max) throw new RequestFailure('附件超过大小限制', 413);
        controller.enqueue(chunk);
      }}));
      form = await new Response(limited, {headers: {'content-type': request.headers.get('content-type')}}).formData();
    } catch (error) {
      if (error instanceof RequestFailure) throw error;
      throw new RequestFailure('发送内容无效');
    }
    const chatKey = form.get('chat');
    const sendTarget = async () => {
      const target = await resolve(chatKey);
      if (!target.canSend) throw new RequestFailure('此会话只监听，未启用发送',403);
      return target.id;
    };
    const receiver = await sendTarget();
    const uuid = form.get('uuid'), msg = form.get('text'), file = form.get('file'), kind = form.get('kind') || 'file';
    const ticket = form.get('retryTicket');
    if (typeof uuid !== 'string' || !validUuid.test(uuid) || (msg !== null && typeof msg !== 'string') ||
        (msg?.length ?? 0) > 24_000 || (file !== null && typeof file === 'string') ||
        !['file','image'].includes(kind)) throw new RequestFailure('发送内容无效');
    if (ticket !== null) {
      if (typeof ticket !== 'string' || !ticket || file !== null || msg !== null)
        throw new RequestFailure('补发附件时不能同时提交文字或文件');
    } else if (!msg?.trim() && !file?.size) throw new RequestFailure('发送内容无效');
    if (file && !file.size) throw new RequestFailure('文件不能为空');
    await verifySend();
    const messages = [];
    const args = (msg_type, body, suffix) => ({ query: { receive_id_type: 'chat_id' },
      body: { receive_id: receiver, msg_type, uuid: uuid + suffix, ...body } });
    const binding = { chatKey, receiver, uuid, kind };
    let keys;
    if (ticket !== null) {
      keys = await retryKeys(watch, subject, ticket, binding);
      if (!keys) return json({ ok: false, retryUnavailable: true, message: '补发凭证无效或已过期' }, 409);
    } else if (file) {
      // Upload before delivering text so upload failures leave the draft intact.
      keys = await upload(kind, file);
    }
    if (msg?.trim()) { await sendTarget(); messages.push(await send(args('text', { text: msg }, '-t'))); }
    if (keys) {
      try { await sendTarget(); messages.push(await send(args(kind, keys, '-f'))); }
      catch (error) {
        if (!messages.length) throw error;
        // Preserve the confirmed text receipt even if ticket creation fails.
        let retryTicket;
        try { retryTicket = await watch?.token(retryPurpose, subject, { ...binding, keys }); }
        catch { /* The browser can still resend only the local file. */ }
        return json({ ok: false, partial: true, messages, retryTicket,
          message: '文字已发送，附件未确认。请核对会话后按需补发附件。' }, 502);
      }
    }
    return json({ ok: true, messages });
  }
  throw new RequestFailure('未找到中转站接口', 404);
}
