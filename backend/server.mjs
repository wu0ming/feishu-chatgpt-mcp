import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkOperation, compileInvocation, loadOperations, loadScopePolicy, planUserBatches } from './policy.mjs';
import { downloadTickets, downloadTicketMs, driveDownloadUrl, fileDisposition } from './drive-download.mjs';
import { credentialStore } from './credentials.mjs';
import { initResult, rpcResult, tools } from './protocol.mjs';
import { ImageMessageError, imageMessages, messageResource, readChatGPTAttachment, readUpload, sendOperation, uploadScope, userMessagePayload } from './image-messages.mjs';

const exec = promisify(execFile);
const here = (name) => fileURLToPath(new URL(name, import.meta.url));
const { FEISHU_APP_ID: appId, FEISHU_APP_SECRET: appSecret } = process.env;
const encryptionKey = process.env.TOKEN_ENCRYPTION_KEY?.trim();
const relayToken = process.env.SITE_RELAY_TOKEN?.trim();
const adminToken = process.env.ADMIN_TOKEN?.trim();
if (!/^cli_[a-z0-9]+$/.test(appId ?? '') || !appSecret || !/^[a-f0-9]{64}$/.test(encryptionKey ?? '')
    || !/^[a-f0-9]{64}$/.test(relayToken ?? '') || !/^[a-f0-9]{64}$/.test(adminToken ?? '')) {
  throw new Error('Required deployment configuration is missing');
}
const policy = loadScopePolicy(here('scope-allowlist.json'));
const operations = loadOperations(here('catalog'), policy);
const batches = planUserBatches(policy, operations);
const credentials = credentialStore({ appId, appSecret, encryptionKey, policy, batches });
const images = imageMessages(credentials);
const tickets = downloadTickets(relayToken);
const uploadTools = new Map([['feishu_upload_image', 'image'], ['feishu_upload_file', 'file']]);
const uploadRoutes = new Map([['/image-upload', 'image'], ['/file-upload', 'file']]);
let inflightUploads = 0;

async function uploadAttachment(kind, read) {
  if (!policy.scopes.tenant.includes(uploadScope)) throw new ImageMessageError(403, 'Upload is outside the application permission allowlist', 'authorize');
  if (inflightUploads >= 2) throw new ImageMessageError(429, 'Two uploads are in progress. Retry shortly', 'receive_bytes');
  inflightUploads++;
  try { return await images.upload(await read(), kind); } finally { inflightUploads--; }
}

function reportAttachmentFailure(error, id, event = 'attachment_failure') {
  const problem = error instanceof ImageMessageError ? error : new ImageMessageError(500, 'Unexpected attachment processing error', 'server');
  const details = problem.details(id);
  const { stage, http_status, upstream_http_status, provider_code, request_id, input_reason, origin_family } = details;
  console.warn(JSON.stringify({ severity: 'WARNING', event, stage, http_status, upstream_http_status, provider_code, request_id, input_reason, origin_family }));
  return details;
}
const admin = new Map([['/admin/audit', credentials.audit], ['/admin/status', credentials.status]]);
for (const batch of batches.keys()) {
  const number = batch + 1;
  admin.set(`/admin/authorize/${number}`, () => credentials.start(number));
  admin.set(`/admin/complete/${number}`, () => credentials.complete(number));
  admin.set(`/admin/refresh/${number}`, () => credentials.refresh(number));
}
const knownVersions = ['2025-03-26', '2025-06-18', '2025-11-25'];

function reply(res, status, value) {
  const headers = { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8' };
  res.writeHead(status, headers).end(value === undefined ? undefined : JSON.stringify(value));
}

function authorized(req, secret) {
  const expected = Buffer.from(`Bearer ${secret}`);
  const actual = Buffer.from(req.headers.authorization ?? '');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

async function readRequest(req) {
  const parts = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 65_536) throw new Error('Request too large');
    parts.push(chunk);
  }
  return JSON.parse(Buffer.concat(parts).toString('utf8'));
}

function listOperations(args) {
  const prefix = args.prefix ?? '';
  const offset = args.offset ?? 0;
  if (typeof prefix !== 'string' || !Number.isSafeInteger(offset) || offset < 0
      || (args.identity !== undefined && !['tenant', 'user'].includes(args.identity))) throw new Error('Invalid filters');
  const matching = [...operations.values()].filter((op) =>
    op.name.startsWith(prefix) && (!args.identity || Object.hasOwn(op.scopeOptions, args.identity)));
  return { operations: matching.slice(offset, offset + 15).map((op) => {
    const selected = args.identity && op.inputsByIdentity?.[args.identity];
    return {
      name: op.name, description: selected?.description ?? op.description, identities: Object.keys(op.scopeOptions), risk: op.risk,
      path: op.route.match(/\{\w+\}/g)?.map((value) => value.slice(1, -1)) ?? [],
      query: selected?.query ?? Object.keys(op.parameters).filter((name) => op.parameters[name].location === 'query'),
      body: selected?.body ?? Object.keys(op.body), ...(op.tool ? { tool: op.tool } : {}),
      ...(!selected && op.inputsByIdentity ? { inputs_by_identity: op.inputsByIdentity } : {}),
    };
  }), nextOffset: offset + 15 < matching.length ? offset + 15 : null };
}

function cliFailure(error) {
  let problem;
  try { problem = JSON.parse(error.stderr).error; } catch { /* No structured diagnostic. */ }
  const category = ['api', 'validation', 'authentication', 'authorization', 'policy', 'network'].includes(problem?.type)
    ? problem.type : undefined;
  const code = Number.isSafeInteger(problem?.code) && problem.code > 0 ? problem.code : undefined;
  const detail = [category, code].filter(Boolean).join(', ');
  return new Error(detail ? `Feishu CLI request failed (${detail})` : 'Feishu CLI request failed');
}

async function callTool(name, args) {
  if (name === 'feishu_list_operations') return listOperations(args);
  const uploadKind = uploadTools.get(name);
  if (uploadKind) return uploadAttachment(uploadKind, () => readChatGPTAttachment(args.file, uploadKind));
  if (name === 'feishu_connection_status') {
    const probes = await Promise.allSettled([
      credentials.get('tenant').then(({ scopes }) => ({ ready: true, scopes: scopes.size })),
      credentials.status(),
    ]);
    return Object.fromEntries(probes.map((probe, index) => [
      ['tenant', 'user'][index], probe.status === 'fulfilled' ? probe.value : { ready: false },
    ]));
  }
  if (!['feishu_read', 'feishu_write'].includes(name) || !['tenant', 'user'].includes(args.identity)) {
    throw new Error('Unknown tool or identity');
  }
  const mutates = name === 'feishu_write';
  const ceiling = new Set(policy.scopes[args.identity]);
  const attachmentOperation = operations.get(args.operation);
  if (attachmentOperation?.tool || args.operation === sendOperation) {
    try { checkOperation(operations, args.operation, args.identity, mutates, ceiling); } catch {
      throw new ImageMessageError(403, 'Use the write tool and an identity authorized for this operation', 'authorize');
    }
    if (attachmentOperation?.tool) {
      throw new ImageMessageError(400, `Call ${attachmentOperation.tool} with a real ChatGPT attachment. A /mnt/data path or filename does not carry file bytes. You can also select the file in the private Site`, 'attachment_input');
    }
    return args.identity === 'user' ? images.sendAsUser(userMessagePayload(args)) : images.send(messageResource(args));
  }
  const operation = checkOperation(operations, args.operation, args.identity, mutates, ceiling);
  const command = compileInvocation(operation, args.identity, args);
  const credential = await credentials.get(args.identity, operation.scopeOptions[args.identity]);
  checkOperation(operations, args.operation, args.identity, mutates, credential.scopes);
  if (operation.download) {
    driveDownloadUrl(command, args.query);
    const name = args.body?.file_name;
    if (name !== undefined && (typeof name !== 'string' || name.length > 180)) throw new Error('Invalid download filename');
    const key = operation.download === 'markdown' ? 'document_id' : 'file_token';
    const request = { operation: operation.name, identity: args.identity, path: { [key]: args.path[key] },
      query: args.query, body: args.body };
    return { drive_download_ticket: tickets.create(request), expires_in_seconds: downloadTicketMs / 1000 };
  }
  const variable = args.identity === 'tenant' ? 'LARKSUITE_CLI_TENANT_ACCESS_TOKEN' : 'LARKSUITE_CLI_USER_ACCESS_TOKEN';
  const { stdout } = await exec('/usr/local/bin/lark-cli', command, {
    timeout: 32_000, maxBuffer: 768 * 1024,
    env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/tmp',
      LARKSUITE_CLI_BRAND: 'feishu', LARKSUITE_CLI_APP_ID: appId,
      LARKSUITE_CLI_STRICT_MODE: args.identity === 'tenant' ? 'bot' : 'user',
      [variable]: credential.token },
  }).catch((error) => { throw cliFailure(error); });
  if (Buffer.byteLength(stdout) > 250_000) throw new Error('Result exceeds the permitted response size');
  return JSON.parse(stdout);
}

async function streamDriveDownload(req, res) {
  let args;
  try {
    const input = await readRequest(req);
    args = tickets.open(input?.ticket);
  } catch (error) {
    return reply(res, error.message === 'Download link expired' ? 410 : 400, {
      error: error.message === 'Download link expired' ? error.message : 'Invalid download link',
    });
  }
  const { operation: name, identity, query, body } = args;
  const operation = operations.get(name);
  if (!operation?.download || !operation.scopeOptions[identity]) return reply(res, 403, { error: 'Download is not permitted' });
  const user = await credentials.get(identity, operation.scopeOptions[identity]);
  checkOperation(operations, name, identity, false, user.scopes);
  const url = driveDownloadUrl(compileInvocation(operation, identity, args), query);
  // Stop the upstream transfer promptly if the Site or browser disconnects.
  const controller = new AbortController();
  res.once('close', () => controller.abort());
  const request = { redirect: 'error', headers: { Authorization: `Bearer ${user.token}` },
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(300_000)]) };
  if (operation.download === 'markdown') return await streamMarkdown(url, request, res, body?.file_name);
  const response = await fetch(url, request);
  const disposition = response.headers.get('content-disposition');
  const mime = response.headers.get('content-type') ?? '';
  if (!response.ok || !response.body || (!disposition && /^application\/json\b/i.test(mime))) {
    let code;
    if (response.body && /^application\/json\b/i.test(mime)) {
      const reader = response.body.getReader();
      try {
        const { value } = await reader.read();
        if (value && value.byteLength < 16_384) {
          const result = JSON.parse(new TextDecoder().decode(value));
          if (Number.isSafeInteger(result.code)) code = result.code;
        }
      } catch { /* HTTP status is still available. */ }
      await reader.cancel().catch(() => {});
    } else {
      await response.body?.cancel().catch(() => {});
    }
    return reply(res, response.status >= 400 && response.status < 600 ? response.status : 502,
      { error: 'Feishu did not return a downloadable file', upstream_http_status: response.status, ...(code ? { provider_code: code } : {}) });
  }
  const bytes = response.headers.get('content-length');
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': fileDisposition(disposition, body?.file_name),
    'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
    ...(!response.headers.has('content-encoding') && /^\d+$/.test(bytes ?? '') ? { 'Content-Length': bytes } : {}) });
  await pipeline(Readable.fromWeb(response.body), res);
}

async function streamMarkdown(url, request, res, name) {
  const response = await fetch(url, { ...request, method: 'POST', headers: { ...request.headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ format: 'markdown', export_option: { export_block_id: false, export_style_attrs: false },
      extra_param: JSON.stringify({ enable_user_cite_reference_map: true, return_html5_block_data: true }) }) });
  const parts = [];
  let bytes = 0;
  for await (const chunk of response.body ?? []) {
    bytes += chunk.byteLength;
    if (bytes > 24_000_000) return reply(res, 413, { error: 'Markdown export exceeds the response limit' });
    parts.push(chunk);
  }
  const data = JSON.parse(Buffer.concat(parts));
  const document = data.data?.document;
  if (!response.ok || data.code !== 0 || typeof document?.content !== 'string' || document.is_truncated === true) {
    return reply(res, response.ok ? 502 : response.status, { error: 'Feishu did not return complete Markdown',
      ...(Number.isSafeInteger(data.code) && data.code ? { provider_code: data.code } : {}) });
  }
  res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': fileDisposition(null, name || 'feishu-document.md'),
    'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
  res.end(document.content);
}

const server = createServer(async (req, res) => {
  const path = req.url;
  const uploadKind = uploadRoutes.get(path);
  const download = path === '/drive-download';
  const inputId = req.headers['x-request-id'];
  const requestId = typeof inputId === 'string' && /^[a-f0-9-]{36}$/.test(inputId) ? inputId : randomUUID();
  if (path === '/healthz' && req.method === 'GET') return reply(res, 200, { ready: true });
  if (!admin.has(path) && path !== '/mcp' && !uploadKind && !download) return reply(res, 404);
  const isAdmin = admin.has(path);
  if (!authorized(req, isAdmin ? adminToken : relayToken)) return reply(res, 401, { error: 'Authentication required' });
  if (req.method !== 'POST') return reply(res, 405, { error: 'POST required' });
  try {
    if (isAdmin) return reply(res, 200, await admin.get(path)());
    if (download) {
      if (req.headers['content-type'] !== 'application/json') return reply(res, 415);
      return await streamDriveDownload(req, res);
    }
    if (uploadKind) {
      let filename;
      try { filename = decodeURIComponent(req.headers['x-upload-name'] ?? ''); } catch {
        throw new ImageMessageError(400, 'Invalid upload filename encoding', 'receive_bytes');
      }
      const resource = await uploadAttachment(uploadKind, () => readUpload(req.iterator({ destroyOnReturn: false }),
        req.headers['content-length'], uploadKind, filename, req.headers['content-type']));
      return reply(res, 200, resource);
    }
    if (!req.headers['content-type']?.toLowerCase().startsWith('application/json')) return reply(res, 415);
    const request = await readRequest(req);
    const id = request?.id ?? null;
    const respond = (value) => reply(res, 200, rpcResult(id, value));
    const fail = (code, message) => reply(res, 200, { jsonrpc: '2.0', id, error: { code, message } });
    if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') return fail(-32600, 'Invalid MCP request');
    if (request.method.startsWith('notifications/') && !Object.hasOwn(request, 'id')) return reply(res, 202);
    switch (request.method) {
      case 'initialize': {
        const requested = request.params?.protocolVersion;
        return respond(initResult(knownVersions.includes(requested) ? requested : knownVersions.at(-1)));
      }
      case 'server/discover': return respond({ ...initResult('2026-07-28'), supportedVersions: ['2026-07-28'] });
      case 'ping': return respond({});
      case 'tools/list': return respond({ tools });
      case 'tools/call': {
        const args = request.params?.arguments ?? {};
        if (!args || typeof args !== 'object' || Array.isArray(args)) return fail(-32602, 'Invalid arguments');
        try {
          const result = await callTool(request.params?.name, args);
          return respond({ content: [{ type: 'text', text: JSON.stringify(result) }] });
        } catch (error) {
          const media = uploadTools.has(request.params?.name) || args.operation === sendOperation || operations.get(args.operation)?.tool;
          if (media) {
            const event = args.operation === sendOperation && args.identity === 'user' ? 'user_message_failure' : undefined;
            const details = reportAttachmentFailure(error, requestId, event);
            return respond({ isError: true, structuredContent: { error: details },
              content: [{ type: 'text', text: JSON.stringify(details) }] });
          }
          const safe = /^(Operation unavailable|Not permitted|Unknown tool|Invalid |Unexpected |Expected parameter|Feishu (CLI request failed|user authorization)|Live Feishu tenant|Unsupported route|Result exceeds)/.test(error.message);
          return respond({ isError: true, content: [{ type: 'text', text: safe ? error.message : 'Feishu operation failed' }] });
        }
      }
      default: return fail(-32601, 'MCP method not found');
    }
  } catch (error) {
    if (download) {
      if (res.headersSent) return res.destroy();
      return reply(res, 502, { error: 'Feishu download failed' });
    }
    if (uploadKind) {
      const details = reportAttachmentFailure(error, requestId);
      return reply(res, details.http_status, { error: details.message, details });
    }
    const safe = isAdmin && /^(Feishu rejected|Unable to verify|Live Feishu|Unexpected Feishu|Invalid authorization|OAuth |Feishu granted|Feishu did not return|Feishu user authorization)/.test(error.message);
    return reply(res, 400, { error: safe ? error.message : 'Request could not be processed' });
  }
});
server.listen(Number(process.env.PORT ?? 8080), '0.0.0.0');
