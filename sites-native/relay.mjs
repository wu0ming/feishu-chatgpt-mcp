import { RequestFailure } from './feishu-http.mjs';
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
  const id = destination(env, chat), label = chatName(env, chat);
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
export async function relayRoute(request, env, viewer, { read, download, upload, send, verifySend, linkedUser, json, privateHeaders, cache }) {
  if (!viewer) throw new RequestFailure('请登录私有站点', 401);
  if (!relayConfigured(env)) throw new RequestFailure('中转站尚未配置目标会话或飞书账号', 503);
  const url = new URL(request.url);
  const fetchSite = request.headers.get('sec-fetch-site');
  const origin = request.headers.get('origin');
  if (fetchSite === 'cross-site' || (origin && origin !== url.origin)) throw new RequestFailure('请求来源不匹配', 403);
  const subject = await linkedUser();
  if (!subject) throw new RequestFailure('请先在控制台完成飞书用户授权', 403);
  if (subject !== env.FEISHU_RELAY_USER_OPEN_ID) {
    throw new RequestFailure('飞书账号与中转站不匹配', 403);
  }
  const chat = url.searchParams.get('chat');
  if (request.method === 'GET' && url.pathname === '/api/relay/cache') {
    const id = destination(env, chat);
    const cached = await cache?.get(id, subject);
    return json({ items: [], hasMore: false, cursor: null, cachedAt: null, ...cached, chatName: chatName(env, chat) });
  }
  if (request.method === 'GET' && url.pathname === '/api/relay/messages') {
    const startedAt = Date.now();
    const id = destination(env, chat);
    const cursor = url.searchParams.get('cursor');
    if (cursor && (cursor.length > 2048 || /[\x00-\x1f]/.test(cursor))) throw new RequestFailure('无效页码');
    const { data } = await read(readArgs('im.messages.list', { query: {
      container_id_type: 'chat', container_id: id, sort_type: 'ByCreateTimeDesc', with_sender_name: true,
      page_size: 30, ...(cursor ? { page_token: cursor } : {}),
    } }));
    const snapshot = relaySnapshot(env, chat, data);
    if (!cursor && cache) await cache.put(id, subject, snapshot, startedAt).catch(() => {});
    return json(snapshot);
  }
  if (request.method === 'GET' && url.pathname === '/api/relay/download') {
    const id = destination(env, chat);
    const messageId = url.searchParams.get('messageId'), key = url.searchParams.get('key'), type = url.searchParams.get('type');
    if (!/^om_[\w-]{1,128}$/.test(messageId ?? '') || !/^[\w-]{1,256}$/.test(key ?? '') || !['file','image'].includes(type)) {
      throw new RequestFailure('附件信息无效');
    }
    const { data } = await read(readArgs('im.messages.get', { path: { message_id: messageId } }));
    const message = data?.items?.find(row => row.message_id === messageId && row.chat_id === id && !row.deleted);
    const att = message && chatAttachments([message]).find(a => a.file_key === key && a.type === type);
    if (!att) throw new RequestFailure('该附件不在指定会话', 404);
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
    const receiver = destination(env, form.get('chat'));
    const uuid = form.get('uuid'), msg = form.get('text'), file = form.get('file'), kind = form.get('kind') || 'file';
    if (typeof uuid !== 'string' || !validUuid.test(uuid) || (msg !== null && typeof msg !== 'string') ||
        (msg?.length ?? 0) > 24_000 || (file !== null && typeof file === 'string') ||
        !['file','image'].includes(kind) || (!msg?.trim() && !file?.size)) throw new RequestFailure('发送内容无效');
    if (file && !file.size) throw new RequestFailure('文件不能为空');
    await verifySend();
    const messages = [];
    const args = (msg_type, body, suffix) => ({ query: { receive_id_type: 'chat_id' },
      body: { receive_id: receiver, msg_type, uuid: uuid + suffix, ...body } });
    // Upload before sending either message. Reuse the same two UUIDs on retry.
    const keys = file ? await upload(kind, file) : null;
    if (msg?.trim()) messages.push(await send(args('text', { text: msg }, '-t')));
    if (keys) {
      try { messages.push(await send(args(kind, keys, '-f'))); }
      catch (error) {
        if (messages.length) return json({ ok: false, partial: true, messages, message: '文字已发送；附件未确认。可重试，文字不会重复发送。' }, 502);
        throw error;
      }
    }
    return json({ ok: true, messages });
  }
  throw new RequestFailure('未找到中转站接口', 404);
}
