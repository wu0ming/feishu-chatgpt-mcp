import { feishuCredentials } from '../backend/feishu-auth.mjs';
import { checkOperation, invocationParts, listOperations } from '../backend/invocation.mjs';
import { ImageMessageError, imageMessages, messageResource, readChatGPTAttachment, readUpload,
  sendOperation, uploadScope, userSendScopes, userMessagePayload } from '../backend/image-messages.mjs';
import { initResult, rpcResult, tools } from '../backend/protocol.mjs';
import { d1Grants, encryptedRecords } from './d1-auth.mjs';
import { apiRequest, invoke, readText, RequestFailure } from './feishu-http.mjs';
import { attachmentContent, attachmentRange, attachmentText, streamAttachment, streamAttachmentPart } from './attachment-content.mjs';
import { largeFileFixture, verifyReads, verifyDocument } from './verify.mjs';
import { docImageName, docImageOperation, docImageScopes, insertDocImage } from './doc-image.mjs';
import { classifyTool, failureOutcome, listActivity, recordActivity } from './activity.mjs';
import { downloadUrl, fileDisposition, downloadTicketMs, downloadTicketPattern } from '../backend/drive-file.mjs';
import { relayConfigured, relayRoute, relaySnapshot, cacheableRelayRead } from './relay.mjs';
import { relayWatch } from './relay-watch.mjs';
import { relayCache } from './relay-cache.mjs';
import relayHtml from './relay.html';
import relayCss from './relay.css';
import relayJs from './relay.js.txt';
import consoleHtml from './console.html';
import consoleCss from './console.css';
import consoleJs from './console.js.txt';
import qrcodeJs from './vendor/qrcode-1.4.4.js';
import dashboardHtml from '../chatgpt-site/dashboard.html';
import dashboardCss from '../chatgpt-site/dashboard.css';
import dashboardJs from '../chatgpt-site/dashboard.js';

const { policy, operations: catalog, batches } = __FEISHU_CATALOG__;
const operations = new Map(catalog);
operations.set(docImageName, docImageOperation);
const version = '2026-07-28';
const messageDownload = 'im.messages.resources.download';
const privateHeaders = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer' };
const json = (value, status = 200) => Response.json(value, { status, headers: privateHeaders });
const uploadKinds = new Map([['feishu_upload_image', 'image'], ['feishu_upload_file', 'file']]);
const browserUploads = new Map([
  ['/api/images', 'image'], ['/api/files', 'file'], ['/api/upload/image', 'image'], ['/api/upload/file', 'file'],
]);
let uploadInProgress = false;

function openSession(env, viewer) {
  if (!env.DB || !/^cli_[a-z0-9]+$/.test(env.FEISHU_APP_ID ?? '') || !env.FEISHU_APP_SECRET) {
    throw new RequestFailure('Configure the Feishu app and Sites D1', 503);
  }
  const cipher = encryptedRecords(env.TOKEN_ENCRYPTION_KEY);
  const credentials = feishuCredentials({
    appId: env.FEISHU_APP_ID, appSecret: env.FEISHU_APP_SECRET, policy, batches, ...d1Grants(env.DB, viewer, cipher),
  });
  return { credentials, cipher, ticketContext: 'feishu-download:' + viewer };
}

async function upload(credentials, kind, read, fileTimeoutMs = 50_000) {
  if (!policy.scopes.tenant.includes(uploadScope)) throw new RequestFailure('Upload is outside the permission allowlist', 403);
  if (uploadInProgress) throw new RequestFailure('An upload is in progress. Retry shortly', 429);
  uploadInProgress = true;
  try { return await imageMessages(credentials, fetch, { fileTimeoutMs }).upload(await read(), kind); }
  finally { uploadInProgress = false; }
}

async function connection(credentials) {
  const [tenant, user] = await Promise.allSettled([credentials.get('tenant'), credentials.status()]);
  return {
    runtime: 'chatgpt-sites-worker',
    tenant: tenant.status === 'fulfilled' ? { ready: true, scopes: tenant.value.scopes.size }
      : { ready: false, reason: problem(tenant.reason).message },
    user: user.status === 'fulfilled' ? user.value : { ready: false, reason: problem(user.reason).message },
  };
}

async function getOperation(args, writes, credentials) {
  const { operation: name, identity } = args;
  if (identity !== 'tenant' && identity !== 'user') throw new RequestFailure('Invalid identity');
  const operation = checkOperation(operations, name, identity, writes, new Set(policy.scopes[identity]));
  if (operation.tool) throw new RequestFailure('Use ' + operation.tool + ' with the actual attachment');
  if (name === sendOperation) return { operation };
  invocationParts(operation, args);
  const grant = await credentials.get(identity, operation.scopeOptions[identity]);
  checkOperation(operations, name, identity, writes, grant.scopes);
  return { operation, grant };
}

async function callTool(name, args, env, viewer, request, rpcId = null) {
  if (name === 'feishu_list_operations') return listOperations(operations, args);
  const { credentials, cipher, ticketContext } = openSession(env, viewer);
  if (name === 'feishu_connection_status') {
    const state = await connection(credentials);
    const configured = relayConfigured(env);
    const boundAccountMatches = configured && await credentials.ownerOpenId().catch(() => null) === env.FEISHU_RELAY_USER_OPEN_ID;
    let cacheAvailable = false, cachedChats = 0, watchStorageAvailable = false, watchedChats = 0;
    if (boundAccountMatches) {
      try {
        await env.DB.prepare('SELECT 1 FROM relay_cache LIMIT 1').first(); cacheAvailable = true;
        const cache = relayCache(env.DB, cipher, viewer);
        const found = await Promise.all([env.FEISHU_RELAY_HU_CHAT_ID, env.FEISHU_RELAY_SELF_CHAT_ID]
          .map(id => cache.get(id, env.FEISHU_RELAY_USER_OPEN_ID)));
        cachedChats = found.filter(Boolean).length;
      }
      catch { /* Cache migration may not yet be installed. */ }
      try {
        watchedChats = Number(await env.DB.prepare('SELECT COUNT(*) AS total FROM relay_watch WHERE viewer = ? AND subject = ?')
          .bind(viewer, env.FEISHU_RELAY_USER_OPEN_ID).first('total')) || 0;
        watchStorageAvailable = true;
      } catch { /* Watch migration may not yet be installed. */ }
    }
    return { ...state, relay: { configured, boundAccountMatches, cacheAvailable, cachedChats, watchStorageAvailable, watchedChats } };
  }
  const kind = uploadKinds.get(name);
  if (kind) return upload(credentials, kind, () => readChatGPTAttachment(args.file, kind));
  if (!['feishu_read', 'feishu_write'].includes(name)) throw new RequestFailure('Unknown tool');
  if (name === 'feishu_write' && args.operation === docImageName) {
    invocationParts(docImageOperation, args);
    return insertDocImage(args, {
      mediaGrant: async () => {
        const grant = await credentials.get('user', docImageScopes);
        checkOperation(operations, docImageName, 'user', true, grant.scopes);
        return grant.token;
      },
      call: async (operation, input, writes) => {
        const signed = { ...input, operation, identity: 'user' };
        const checked = await getOperation(signed, writes, credentials);
        return invoke(checked.operation, signed, checked.grant.token);
      },
      download: async (message_id, file_key) => {
        const source = { operation: messageDownload, identity: 'user', path: { message_id, file_key }, query: { type: 'image' } };
        const checked = await getOperation(source, false, credentials);
        return fetchDownload(checked.operation, source, checked.grant.token, request.signal, 20_000);
      },
    });
  }
  const { operation, grant } = await getOperation(args, name === 'feishu_write', credentials);
  if (operation.name === sendOperation) {
    const messages = imageMessages(credentials);
    return args.identity === 'user' ? messages.sendAsUser(userMessagePayload(args)) : messages.send(messageResource(args));
  }
  if (!operation.download) {
    const startedAt = Date.now();
    const result = await invoke(operation, args, grant.token);
    // Reuse an already-authorized latest-page read of either preset conversation.
    if (name === 'feishu_read' && args.identity === 'user' && operation.name === 'im.messages.list') {
      const chat = cacheableRelayRead(env, args.query);
      if (chat) {
        try {
          const subject = await credentials.ownerOpenId();
          if (subject === env.FEISHU_RELAY_USER_OPEN_ID)
            await relayCache(env.DB, cipher, viewer).put(args.query.container_id, subject, relaySnapshot(env, chat, result.data), startedAt);
        } catch { /* Cache failure must not block the authorized Feishu read. */ }
      }
    }
    return result;
  }
  downloadUrl(invocationParts(operation, args).route, args.query);
  if (args.body?.file_name !== undefined && (typeof args.body.file_name !== 'string' || args.body.file_name.length > 180)) {
    throw new RequestFailure('Invalid download filename');
  }
  if ((args.body?.byte_offset !== undefined || args.body?.byte_length !== undefined) && args.body.delivery !== 'part') {
    throw new RequestFailure('Byte offsets require delivery=part');
  }
  const preview = operation.name === messageDownload && args.body?.delivery === 'preview';
  if (operation.name === messageDownload && args.body?.delivery !== 'link' && !preview) {
    const { delivery = 'analyze' } = args.body ?? {};
    if (delivery === 'part') {
      const range = attachmentRange(args.body);
      const response = await fetchDownload(operation, args, grant.token, request.signal, 300_000,
        args.query.type === 'file' ? range : undefined);
      return streamAttachmentPart(response, args, range, rpcId, privateHeaders);
    }
    if (delivery === 'ocr') {
      if (args.query?.type !== 'image') throw new RequestFailure('Image recognition requires query.type=image');
      const appGrant = args.identity === 'tenant' ? grant : await credentials.get('tenant');
      const response = await fetchDownload(operation, args, grant.token, request.signal, 30_000);
      return { ok: true, identity: args.identity === 'tenant' ? 'bot' : 'user', data: await attachmentText(response, appGrant) };
    }
    if (delivery !== 'attachment' && delivery !== 'analyze') {
      throw new RequestFailure('Invalid attachment delivery');
    }
    const response = await fetchDownload(operation, args, grant.token, request.signal, 300_000);
    if (delivery === 'attachment' || args.query?.type === 'image') {
      return streamAttachment(response, args, rpcId, privateHeaders);
    }
    return { attachmentResult: await attachmentContent(response, args) };
  }
  const ticket = await cipher.seal({ args, expires: Date.now() + downloadTicketMs }, ticketContext);
  if (!downloadTicketPattern.test(ticket)) throw new RequestFailure('Download link exceeds the permitted size');
  const url = new URL('/console', request.url);
  url.hash = new URLSearchParams({ [preview ? 'preview' : 'download']: ticket }).toString();
  return { [preview ? 'preview_url' : 'download_url']: url.href, expires_in_seconds: downloadTicketMs / 1_000 };
}

async function download(request, env, viewer) {
  const { credentials, cipher, ticketContext } = openSession(env, viewer);
  const ticket = new URLSearchParams(await readText(request, 14_050)).get('ticket');
  if (!ticket || !downloadTicketPattern.test(ticket)) throw new RequestFailure('Invalid download link');
  const saved = await cipher.open(ticket, ticketContext).catch(() => null);
  if (!saved) throw new RequestFailure('Invalid download link');
  if (saved.expires <= Date.now()) throw new RequestFailure('Download link expired', 410);
  const { args } = saved;
  const { operation, grant } = await getOperation(args, false, credentials);
  if (!operation.download) throw new RequestFailure('Download is not permitted', 403);
  const result = await fetchDownload(operation, args, grant.token, request.signal, 300_000);
  const markdown = operation.download === 'markdown';
  const headers = { ...privateHeaders, 'Content-Type': 'application/octet-stream',
    'Content-Disposition': fileDisposition(result.headers.get('content-disposition'),
      args.body?.file_name || (markdown ? 'feishu-document.md' : undefined)) };
  if (operation.name === messageDownload && args.body?.delivery === 'preview') {
    const mime = result.headers.get('content-type')?.split(';')[0].toLowerCase();
    const fileName = decodeURIComponent(headers['Content-Disposition'].split("UTF-8''")[1]);
    const type = ({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp',
      gif: 'image/gif', pdf: 'application/pdf', txt: 'text/plain', md: 'text/plain', csv: 'text/plain' })[fileName.split('.').pop().toLowerCase()];
    const safe = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf', 'text/plain'];
    const previewMime = safe.includes(mime) ? mime : type;
    if (typeof previewMime === 'string' && safe.includes(previewMime)) {
      headers['Content-Type'] = previewMime;
      headers['Content-Disposition'] = headers['Content-Disposition'].replace(/^attachment/, 'inline');
      headers['Content-Security-Policy'] = "sandbox; default-src 'none'";
    }
  }
  if (markdown) {
    const payload = JSON.parse(await readText(result, 24_000_000));
    const document = payload.data?.document;
    if (payload.code !== 0 || typeof document?.content !== 'string' || document.is_truncated === true) {
      throw new RequestFailure('Feishu did not return complete Markdown', 502, payload.code);
    }
    return new Response(document.content, { headers });
  }
  const size = result.headers.get('content-length');
  if (!result.headers.has('content-encoding') && /^\d+$/.test(size ?? '')) headers['Content-Length'] = size;
  return new Response(result.body, { headers });
}

async function fetchDownload(operation, args, token, signal, timeout, range) {
  const { route } = invocationParts(operation, args);
  const url = downloadUrl(route, args.query);
  const options = apiRequest(operation, { ...args, query: {} }, token,
    AbortSignal.any([signal, AbortSignal.timeout(timeout)])).options;
  if (range) {
    options.headers.Range = 'bytes=' + range.start + '-' + (range.end - 1);
    options.headers['Accept-Encoding'] = 'identity';
  }
  const markdown = operation.download === 'markdown';
  if (markdown) {
    options.body = JSON.stringify({ format: 'markdown', export_option: { export_block_id: false, export_style_attrs: false },
      extra_param: JSON.stringify({ enable_user_cite_reference_map: true, return_html5_block_data: true }) });
  }
  const result = await fetch(url, options);
  const disposition = result.headers.get('content-disposition');
  if (!result.ok || !result.body || (!markdown && !disposition && /^application\/json\b/i.test(result.headers.get('content-type') ?? ''))) {
    let code;
    if (/^application\/json\b/i.test(result.headers.get('content-type') ?? '')) {
      try { code = JSON.parse(await readText(result, 16_384)).code; } catch { /* Keep the HTTP status. */ }
    } else await result.body?.cancel().catch(() => {});
    // Feishu may reject a range ending beyond EOF. Stream and trim the full response on that error.
    if (range && (code === 234046 || result.status === 416)) {
      return fetchDownload(operation, args, token, options.signal, timeout);
    }
    throw new RequestFailure('Feishu did not return a downloadable file', result.ok ? 502 : result.status, code);
  }
  return result;
}

function problem(error) {
  if (error instanceof RequestFailure) return { message: error.message, http_status: error.status,
    ...(Number.isSafeInteger(error.providerCode) ? { provider_code: error.providerCode } : {}),
    ...(error.providerFields?.length ? { provider_fields: error.providerFields } : {}) };
  const safe = /^(Operation unavailable|Not permitted|Invalid |Unexpected |Expected parameter|Feishu (rejected|granted|did not return|user authorization)|Live Feishu|Unable to verify|OAuth |Unsupported route|The Sites token key)/;
  return { message: safe.test(error.message) ? error.message : 'Feishu operation failed', http_status: 502 };
}

async function tracked(ctx, env, viewer, { kind, identity }, run) {
  const start = Date.now();
  let value, details;
  try { value = await run(); }
  catch (error) {
    const id = crypto.randomUUID();
    details = error instanceof ImageMessageError ? error.details(id) : { ...problem(error), stage: 'server', request_id: id };
  }
  const record = (outcome) => recordActivity(env.DB, viewer, kind, identity, failureOutcome(outcome), Date.now() - start, outcome);
  const save = value?.transferDone ? value.transferDone.then((error) => record(error
    ? { ...problem(error), stage: 'attachment_download', request_id: crypto.randomUUID() } : null)) : record(details);
  if (ctx?.waitUntil) ctx.waitUntil(save);
  else if (!value?.transferDone) await save;
  return { value, details };
}

async function consoleStatus(env, viewer, request, testRead = false) {
  const start = Date.now();
  const probe = await mcp(new Request(new URL('/mcp', request.url), {
    method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
  }), env, viewer);
  const protocol = (await probe.json()).result?.protocolVersion ?? null;
  const handshake = { outcome: probe.ok && protocol ? 'ok' : 'protocol_error', ms: Date.now() - start, protocol };
  const status = await connection(openSession(env, viewer).credentials);
  const data = { ...status, connection: handshake, checkedAt: Date.now(), relayAvailable: relayConfigured(env) };
  if (!testRead) return data;

  const tenant = { outcome: status.tenant.ready ? 'ok' : 'operation_failed', ms: Date.now() - start };
  const readStart = Date.now();
  let user;
  try {
    await callTool('feishu_read', { identity: 'user', operation: 'task.tasks.list', query: { page_size: 1 } }, env, viewer, request);
    user = { outcome: 'ok', ms: Date.now() - readStart };
  } catch (error) { user = { outcome: failureOutcome(problem(error)), ms: Date.now() - readStart }; }
  const checks = [handshake, tenant, user];
  const failed = checks.find(({ outcome }) => outcome !== 'ok');
  const logged = await recordActivity(env.DB, viewer, 'test', null, failed?.outcome ?? 'ok', Date.now() - start);
  return { ...data, checks, logged, checkedAt: Date.now() };
}

function browserResponse({ value, details }) {
  return details ? json({ ...details, error: details.message, details }, details.http_status) : json(value);
}

async function mcp(request, env, viewer, ctx) {
  const fail = (id, code, message, status = 200) => json({ jsonrpc: '2.0', id, error: { code, message } }, status);
  if (request.headers.get('sec-fetch-site') === 'cross-site') return fail(null, -32001, 'Use the private Site', 403);
  let rpc;
  try { rpc = JSON.parse(await readText(request, 65_536)); } catch (error) {
    return fail(null, error.status === 413 ? -32600 : -32700, error.status === 413 ? error.message : 'Invalid JSON', error.status ?? 400);
  }
  const id = rpc?.id ?? null;
  if (rpc?.jsonrpc !== '2.0') return fail(id, -32600, 'Invalid request');
  switch (rpc.method) {
    case 'server/discover': return json(rpcResult(id, { ...initResult(version), supportedVersions: [version] }));
    case 'initialize': return json(rpcResult(id, initResult(version)));
    case 'notifications/initialized': return new Response(null, { status: 202 });
    case 'ping': return json(rpcResult(id, {}));
    case 'tools/list': return json(rpcResult(id, { tools }));
    case 'tools/call': {
      if (!viewer) return fail(id, -32001, 'Sign in as the Site owner', 401);
      const args = rpc.params?.arguments ?? {};
      if (typeof args !== 'object' || Array.isArray(args)) return fail(id, -32602, 'Invalid arguments');
      const name = rpc.params?.name;
      const { value, details } = await tracked(ctx, env, viewer, classifyTool(name, args),
        () => callTool(name, args, env, viewer, request, id));
      if (value?.attachmentResponse) return value.attachmentResponse;
      if (name === 'feishu_read' && args.operation === messageDownload && value?.attachmentResult) {
        return json(rpcResult(id, value.attachmentResult));
      }
      return json(rpcResult(id, {
        ...(details ? { isError: true, structuredContent: { error: details } } : {}),
        content: [{ type: 'text', text: JSON.stringify(details ?? value) }],
      }));
    }
    default: return fail(id, -32601, 'Method not found');
  }
}

const assets = new Map([
  ['/console', [dashboardHtml, 'text/html']], ['/dashboard.css', [dashboardCss, 'text/css']],
  ['/dashboard.js', [dashboardJs, 'text/javascript']],
  ['/', [relayHtml, 'text/html']], ['/relay', [relayHtml, 'text/html']], ['/relay.css', [relayCss, 'text/css']],
  ['/relay.js', [relayJs, 'text/javascript']],
  ['/settings', [consoleHtml, 'text/html']], ['/console.css', [consoleCss, 'text/css']],
  ['/console.js', [consoleJs, 'text/javascript']],
  ['/qrcode.js', [qrcodeJs, 'text/javascript']],
]);

export default {
  async fetch(request, env, ctx) {
    const { pathname, origin } = new URL(request.url);
    const viewer = request.headers.get('oai-authenticated-user-id');
    if (pathname === '/mcp' && request.method === 'POST') return mcp(request, env, viewer, ctx);
    if (pathname === '/healthz' && request.method === 'GET') {
      return json({ runtime: 'chatgpt-sites-worker', mcp: version, d1: Boolean(env.DB),
        configured: Boolean(env.FEISHU_APP_ID && env.FEISHU_APP_SECRET && env.TOKEN_ENCRYPTION_KEY),
        operations: operations.size, relayHomepage: true, relayConfigured: relayConfigured(env) });
    }
    if (!viewer) return json({ message: 'Sign in as the Site owner' }, 401);
    if (pathname === '/backend-status' && request.method === 'GET') {
      return json({ ready: true, protocol: version });
    }
    if (request.method === 'GET' && assets.has(pathname)) {
      const [body, type] = assets.get(pathname);
      const page = pathname === '/console' && relayConfigured(env)
        ? body.replace('id="relay-link" href="/relay" hidden', 'id="relay-link" href="/relay"')
          .replace('href="/relay" hidden>打开中转站', 'href="/relay">打开中转站') : body;
      return new Response(page, { headers: { ...privateHeaders, 'Content-Type': type + '; charset=utf-8',
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'" } });
    }
    try {
      if (pathname.startsWith('/api/relay/')) {
        if (!relayConfigured(env)) throw new RequestFailure('中转站尚未配置目标会话或飞书账号', 503);
        const { credentials, cipher } = openSession(env, viewer);
        return await relayRoute(request, env, viewer, {
          json, privateHeaders, linkedUser: () => credentials.ownerOpenId(),
          cache: relayCache(env.DB, cipher, viewer), watch: relayWatch(env.DB, cipher, viewer),
          read: async (args) => {
            const { operation, grant } = await getOperation(args, false, credentials);
            return invoke(operation, args, grant.token);
          },
          download: async (args) => {
            const { operation, grant } = await getOperation(args, false, credentials);
            return fetchDownload(operation, args, grant.token, request.signal, 300_000);
          },
          upload: (kind, file) => upload(credentials, kind,
            () => readUpload(file.stream(), file.size, kind, file.name, file.type), 90_000),
          verifySend: async () => {
            const grant = await credentials.get('user', [userSendScopes]);
            checkOperation(operations, sendOperation, 'user', true, grant.scopes);
            if (!userSendScopes.every(scope => grant.scopes.has(scope)))
              throw new RequestFailure('缺少飞书用户发送权限', 403);
          },
          send: (args) => imageMessages(credentials).sendAsUser(userMessagePayload(args)),
        });
      }
      if (request.method === 'GET' && pathname === '/api/status') return json(await consoleStatus(env, viewer, request));
      if (request.method === 'GET' && pathname === '/api/activity') {
        const entries = await listActivity(env.DB, viewer, new URL(request.url).searchParams.get('result') === 'failed');
        return json({ entries });
      }
      if (pathname === '/api/audit' && request.method === 'GET') return json(await openSession(env, viewer).credentials.audit());
      if (request.method !== 'POST') return json({ message: 'Not found' }, 404);
      const requestOrigin = request.headers.get('origin');
      const fetchSite = request.headers.get('sec-fetch-site');
      const sameOrigin = requestOrigin === origin || ((!requestOrigin || requestOrigin === 'null') && fetchSite === 'same-origin');
      if (!sameOrigin || fetchSite === 'cross-site') throw new RequestFailure('Use the private Site console', 403);
      const mime = request.headers.get('content-type')?.split(';')[0];
      if (pathname === '/api/test' && mime === 'application/json') return json(await consoleStatus(env, viewer, request, true));
      if (pathname === '/api/drive-download' && mime === 'application/x-www-form-urlencoded') return await download(request, env, viewer);
      if (pathname === '/api/send-image' && mime === 'application/json') {
        const result = await tracked(ctx, env, viewer, { kind: 'write', identity: 'tenant' }, async () => {
          let body;
          try { body = JSON.parse(await readText(request, 2048)); }
          catch { throw new RequestFailure('需要一项有效的图片或文件上传凭据。'); }
          if (!body || typeof body !== 'object' || Object.keys(body).length !== 1
              || !(Object.hasOwn(body, 'image_key') || Object.hasOwn(body, 'file_key'))) {
            throw new RequestFailure('需要一项有效的图片或文件上传凭据。');
          }
          return callTool('feishu_write', { identity: 'tenant', operation: sendOperation, body }, env, viewer, request);
        });
        return browserResponse(result);
      }
      if (pathname === '/api/verify/file') {
        const { credentials } = openSession(env, viewer);
        return json(await upload(credentials, 'file', () => readUpload(
          largeFileFixture(), 29_000_000, 'file', 'sites-mcp-test-29mb.txt', 'text/plain',
        ), 90_000));
      }
      if (pathname === '/api/verify/read' || pathname === '/api/verify/document') {
        const call = (name, args) => callTool(name, args, env, viewer, request);
        if (pathname.endsWith('/read')) {
          const checkUserSend = async () => {
            const { credentials } = openSession(env, viewer);
            const scopes = operations.get(sendOperation)?.scopeOptions.user;
            if (!scopes) throw new RequestFailure('User message sending is not in the catalog', 403);
            const grant = await credentials.get('user', scopes);
            checkOperation(operations, sendOperation, 'user', true, grant.scopes);
          };
          return json(await verifyReads(call, checkUserSend, problem));
        }
        const fetchDownload = (ticket) => download(new Request(request.url, {
          method: 'POST', body: new URLSearchParams({ ticket }), signal: request.signal,
        }), env, viewer);
        return json(await verifyDocument(call, fetchDownload, problem));
      }
      const auth = /^\/api\/oauth\/(start|complete|refresh)\/(\d+)$/.exec(pathname);
      if (auth && batches[Number(auth[2]) - 1]) {
        return json(await openSession(env, viewer).credentials[auth[1]](Number(auth[2])));
      }
      const kind = browserUploads.get(pathname);
      if (kind && request.body) {
        return browserResponse(await tracked(ctx, env, viewer, { kind: 'upload', identity: 'tenant' }, () => {
          const name = request.headers.get('x-file-name') ?? request.headers.get('x-upload-name') ?? '';
          return upload(openSession(env, viewer).credentials, kind, () => readUpload(
            request.body, request.headers.get('content-length'), kind, decodeURIComponent(name), mime,
          ), 90_000);
        }));
      }
      return json({ message: 'Not found' }, 404);
    } catch (error) {
      const details = error instanceof ImageMessageError ? error.details(crypto.randomUUID()) : problem(error);
      return json(details, details.http_status);
    }
  },
};
