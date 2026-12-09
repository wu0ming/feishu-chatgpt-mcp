const driveTicketPattern = /^[A-Za-z0-9_-]{39,14000}$/;
const callKinds = new Map([
  ['feishu_read', 'read'], ['feishu_write', 'write'],
  ['feishu_list_operations', 'catalog'], ['feishu_connection_status', 'status'],
  ['feishu_upload_image', 'upload'], ['feishu_upload_file', 'upload'],
]);
const retentionMs = 30 * 86_400_000;
const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
const dashboardJson = (data, status = 200) => Response.json(data, { status, headers });
const imageMime = /^(?:image\/(?:png|jpeg|webp|gif)|application\/octet-stream)$/;
const documentMime = /^(?:text\/(?:html|plain|csv)|application\/(?:pdf|zip|x-zip-compressed|octet-stream|vnd\.openxmlformats-officedocument\.(?:presentationml\.presentation|wordprocessingml\.document|spreadsheetml\.sheet)))$/;
const attachmentKeys = { image_key: /^img_[A-Za-z0-9_-]{1,192}$/, file_key: /^file_[A-Za-z0-9_-]{1,192}$/ };
const transferStages = new Set(['site_relay', 'attachment_input', 'attachment_download', 'receive_bytes', 'validation',
  'authorize', 'recipient', 'feishu_upload', 'feishu_send', 'server']);

function transferDetails({ result, error, status, requestId }) {
  const details = result?.result?.structuredContent?.error;
  if (transferStages.has(details?.stage)) return details;
  if (!error) return null;
  return { stage: 'site_relay', http_status: error === 'upstream-timeout' ? 504 : 502,
    upstream_http_status: status, request_id: requestId, message: 'Site could not obtain a response from Cloud Run' };
}

function upstreamOutcome(reply) {
  if (reply.error === 'configuration') return 'configuration';
  if (reply.status === 401 || reply.status === 403) return 'relay_auth';
  if (!reply.result) return 'unreachable';
  if (reply.result.error) return 'protocol_error';
  if (reply.result.result?.isError) {
    const message = reply.result.result.content?.[0]?.text;
    if (typeof message === 'string' && /^Feishu user authorization/.test(message)) return 'user_auth';
    if (typeof message === 'string' && /^(Not permitted|Operation unavailable)/.test(message)) return 'denied';
    return 'operation_failed';
  }
  return reply.result.result ? 'ok' : 'protocol_error';
}

async function recordActivity(db, kind, identity, outcome, ms, details) {
  try {
    const now = Date.now();
    await db.batch([
      db.prepare(`INSERT INTO activity (time_ms, kind, identity, outcome, duration_ms, stage, http_status, provider_code, request_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(now, kind, identity, outcome, ms, transferStages.has(details?.stage) ? details.stage : null,
          details?.upstream_http_status ?? details?.http_status ?? null, details?.provider_code ?? null, details?.request_id ?? null),
      db.prepare(`DELETE FROM activity WHERE time_ms < ? OR id <= (SELECT id FROM activity ORDER BY id DESC LIMIT 1 OFFSET 500)`)
        .bind(now - retentionMs),
    ]);
    return true;
  } catch {
    console.warn('Feishu activity storage unavailable');
    return false;
  }
}

async function dashboardCall(env, method, params) {
  const start = Date.now();
  const reply = await sendToBackend(env, { jsonrpc: '2.0', id: 1, method, params });
  return { reply, ms: Date.now() - start, outcome: upstreamOutcome(reply) };
}

function readToolResponse(check) {
  if (check.outcome !== 'ok') return null;
  try {
    const data = JSON.parse(check.reply.result.result.content?.[0]?.text);
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;

async function checkConnection(env, testRead) {
  const handshake = await dashboardCall(env, 'initialize', { protocolVersion: '2025-11-25' });
  const protocol = handshake.reply.result?.result?.protocolVersion;
  const connection = { outcome: handshake.outcome, ms: handshake.ms,
    protocol: typeof protocol === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(protocol) ? protocol : null };
  const data = { checkedAt: Date.now(), connection, tenant: null, user: null };
  if (connection.outcome === 'ok' && !connection.protocol) connection.outcome = 'protocol_error';
  if (connection.outcome === 'ok') {
    const auth = await dashboardCall(env, 'tools/call', { name: 'feishu_connection_status', arguments: {} });
    const status = readToolResponse(auth);
    if (status) {
      data.tenant = { ready: status.tenant?.ready === true, scopes: count(status.tenant?.scopes) };
      data.user = { ready: status.user?.ready === true, scopes: count(status.user?.scopes),
        expected: count(status.user?.expected),
        batches: Array.isArray(status.user?.batches) ? status.user.batches.slice(0, 2).map((batch) => ({
          authorized: batch?.status === 'authorized' && batch?.missing === 0,
        })) : [] };
    }
    if (testRead) data.checks = [connection, {
      outcome: data.tenant?.ready ? 'ok' : auth.outcome === 'ok' ? 'operation_failed' : auth.outcome, ms: auth.ms,
    }];
  } else if (testRead) {
    data.checks = [connection, { outcome: 'skipped' }];
  }
  if (!testRead) return data;

  let userRead = { outcome: 'skipped' };
  if (connection.outcome === 'ok') {
    const test = await dashboardCall(env, 'tools/call', { name: 'feishu_read', arguments: {
      operation: 'task.tasks.list', identity: 'user', query: { page_size: 1 },
    } });
    const response = readToolResponse(test);
    const succeeded = response && response.ok !== false && (response.ok === true || response.code === 0);
    userRead = { outcome: test.outcome === 'ok' && !succeeded ? 'operation_failed' : test.outcome, ms: test.ms };
  }
  data.checks.push(userRead);
  data.checkedAt = Date.now();
  return data;
}

function downloadLink(rpcResult, request) {
  const item = rpcResult?.result?.content?.[0];
  if (item?.type !== 'text' || rpcResult?.result?.isError) return;
  let data;
  try { data = JSON.parse(item.text); } catch { return; }
  if (typeof data?.drive_download_ticket !== 'string' || !driveTicketPattern.test(data.drive_download_ticket)) return;
  const url = new URL('/', request.url);
  url.hash = new URLSearchParams({ download: data.drive_download_ticket }).toString();
  item.text = JSON.stringify({ download_url: url.href, expires_in_seconds: data.expires_in_seconds });
}

async function serveDriveDownload(request, env) {
  const site = new URL(request.url).origin;
  const origin = request.headers.get('origin');
  const mime = request.headers.get('content-type')?.split(';')[0];
  if (mime !== 'application/x-www-form-urlencoded' || request.headers.get('sec-fetch-site') === 'cross-site'
      || (origin && origin !== site)) return dashboardJson({ error: '请从私有控制台发起下载。' }, 403);
  const input = await request.text();
  if (input.length > 14_050) return dashboardJson({ error: '下载请求太长。' }, 413);
  const ticket = new URLSearchParams(input).get('ticket');
  if (!ticket || !driveTicketPattern.test(ticket)) return dashboardJson({ error: '下载链接无效。' }, 400);
  const target = relayTarget(env);
  if (!target) return dashboardJson({ error: '下载转发服务尚未配置。' }, 503);
  try {
    const upstream = await fetch(new URL('/drive-download', target.endpoint), {
      method: 'POST', redirect: 'error', signal: request.signal,
      headers: { Authorization: `Bearer ${target.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ticket }),
    });
    if (!upstream.ok || !upstream.body || !upstream.headers.has('content-disposition')) {
      const data = await upstream.json().catch(() => ({}));
      const status = upstream.ok ? 502 : upstream.status;
      const message = status === 410 ? '下载链接已过期，请在 ChatGPT 重新获取。'
        : status === 403 ? '飞书拒绝下载，请检查该文件的下载权限。' : '飞书暂未返回可下载文件。';
      return dashboardJson({ error: message, ...(Number.isSafeInteger(data?.provider_code) ? { provider_code: data.provider_code } : {}) }, status);
    }
    const outgoing = new Headers(headers);
    outgoing.set('Content-Type', 'application/octet-stream');
    outgoing.set('Content-Disposition', upstream.headers.get('content-disposition'));
    const bytes = upstream.headers.get('content-length');
    if (/^\d+$/.test(bytes ?? '')) outgoing.set('Content-Length', bytes);
    return new Response(upstream.body, { status: 200, headers: outgoing });
  } catch {
    return dashboardJson({ error: '暂时无法连接云空间下载服务。' }, 502);
  }
}

async function serveDashboard(request, env, path) {
  const assets = new Map([
    ['/', ['dashboard.html', 'text/html']],
    ['/dashboard.css', ['dashboard.css', 'text/css']],
    ['/dashboard.js', ['dashboard.js', 'text/javascript']],
  ]);
  const asset = assets.get(path);
  const imageRoute = ['/api/images', '/api/files', '/api/send-image'].includes(path);
  const download = path === '/api/drive-download';
  if (!asset && !imageRoute && !download && !['/api/status', '/api/activity', '/api/test'].includes(path)) return null;
  if (!request.headers.get('oai-authenticated-user-id')) return dashboardJson({ error: 'sign_in' }, 401);
  const method = path === '/api/test' || imageRoute || download ? 'POST' : 'GET';
  if (request.method !== method) return dashboardJson({ error: 'method' }, 405);
  if (download) return serveDriveDownload(request, env);
  if (imageRoute) return serveImages(request, env, path);
  if (asset) {
    const [name, mime] = asset;
    return new Response(dashboardAssets[name], { headers: {
      ...headers, 'Content-Type': `${mime}; charset=utf-8`, 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'",
    } });
  }
  if (path === '/api/status') return dashboardJson(await checkConnection(env, false));
  if (path === '/api/test') {
    if (request.headers.get('content-type') !== 'application/json' || request.headers.get('sec-fetch-site') === 'cross-site') {
      return dashboardJson({ error: 'invalid_request' }, 403);
    }
    const started = Date.now();
    const result = await checkConnection(env, true);
    const failed = result.checks.find((check) => check.outcome !== 'ok');
    result.logged = await recordActivity(env.DB, 'test', null, failed?.outcome ?? 'ok', Date.now() - started);
    return dashboardJson(result);
  }
  try {
    const timespan = Date.now() - retentionMs;
    const failuresOnly = new URL(request.url).searchParams.get('result') === 'failed';
    const { results } = await env.DB.prepare(`SELECT time_ms, kind, identity, outcome, duration_ms, stage, http_status, provider_code, request_id
      FROM activity WHERE time_ms >= ? AND (? = 0 OR outcome <> 'ok') ORDER BY id DESC LIMIT 60`)
      .bind(timespan, failuresOnly ? 1 : 0).all();
    return dashboardJson({ entries: results });
  } catch {
    return dashboardJson({ error: 'activity_unavailable' }, 503);
  }
}

async function serveImages(request, env, path) {
  const origin = request.headers.get('origin');
  if (request.headers.get('sec-fetch-site') === 'cross-site' || (origin && origin !== new URL(request.url).origin)) {
    return dashboardJson({ error: '请在私有控制台内完成操作。' }, 403);
  }
  const mime = request.headers.get('content-type') ?? '';
  if (path !== '/api/send-image') {
    const document = path === '/api/files';
    const field = document ? 'file_key' : 'image_key';
    const limit = document ? 30 : 10;
    const requestId = crypto.randomUUID();
    if (!(document ? documentMime : imageMime).test(mime)) return dashboardJson({ error: '不支持此文件媒体类型。' }, 415);
    if (Number(request.headers.get('content-length')) > limit * 1_000_000) return dashboardJson({ error: `文件不能超过 ${limit} MB。` }, 413);
    const target = relayTarget(env);
    const start = Date.now();
    let outcome = 'unreachable';
    let details = transferDetails({ error: 'upstream-network', requestId });
    let result;
    try {
      if (!target) throw new Error('relay configuration unavailable');
      const upstream = await fetch(new URL(document ? '/file-upload' : '/image-upload', target.endpoint), {
        method: 'POST', body: request.body, headers: { Authorization: `Bearer ${target.token}`, 'Content-Type': mime,
          'X-Request-Id': requestId, 'X-Upload-Name': (request.headers.get('x-upload-name') ?? '').slice(0, 1200) },
        redirect: 'error', signal: AbortSignal.timeout(56_000),
      });
      const data = await upstream.json().catch(() => ({}));
      if (upstream.ok && typeof data[field] === 'string' && attachmentKeys[field].test(data[field])) {
        outcome = 'ok';
        details = null;
        result = dashboardJson({ [field]: data[field] });
      } else {
        outcome = upstream.status === 401 ? 'relay_auth' : 'operation_failed';
        details = transferStages.has(data.details?.stage) ? data.details : transferDetails({ error: 'upstream-status', status: upstream.status, requestId });
      }
    } catch { /* relay may be temporarily offline */ }
    await recordActivity(env.DB, 'upload', 'tenant', outcome, Date.now() - start, details);
    return result ?? dashboardJson({ error: details.message, details }, details.http_status);
  }
  if (mime !== 'application/json') return dashboardJson({ error: '请先上传附件。' }, 415);
  let resource;
  try {
    const data = await request.json();
    const [field] = Object.keys(data);
    if (Object.keys(data).length === 1 && Object.hasOwn(attachmentKeys, field)
      && typeof data[field] === 'string' && attachmentKeys[field].test(data[field])) resource = data;
  } catch { /* invalid request */ }
  if (!resource) return dashboardJson({ error: '需要一项有效的图片或文件上传凭据。' }, 400);
  const check = await dashboardCall(env, 'tools/call', { name: 'feishu_write', arguments: {
    identity: 'tenant', operation: 'im.messages.create', body: resource,
  } });
  const result = readToolResponse(check);
  const sent = result?.sent === true;
  const details = transferDetails(check.reply);
  await recordActivity(env.DB, 'write', 'tenant', sent ? 'ok' : check.outcome === 'ok' ? 'operation_failed' : check.outcome, check.ms, details);
  if (!sent) return dashboardJson({ error: details?.message ?? '附件发送暂未确认。可重试该附件。', details }, details?.http_status ?? 502);
  return dashboardJson({ sent: true });
}
