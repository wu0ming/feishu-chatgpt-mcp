const protocolVersion = '2026-07-28';

async function sendToBackend(env, rpc) {
  const endpoint = env.FEISHU_BACKEND;
  const token = env.SITE_RELAY_TOKEN?.trim();
  if (!/^https:\/\/[a-z0-9-]+\.(?:[a-z0-9-]+\.)?run\.app\/mcp$/.test(endpoint ?? '')
      || !/^[a-f0-9]{64}$/.test(token ?? '')) {
    console.warn('Feishu relay configuration unavailable', { hasEndpoint: !!endpoint, hasCredential: !!token });
    return { error: 'configuration' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 56_000);
  try {
    const response = await fetch(endpoint, {
      method: 'POST', redirect: 'manual', signal: controller.signal,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream' },
      body: JSON.stringify(rpc),
    });
    if (!response.ok) {
      console.warn('Feishu relay rejected', { status: response.status });
      return { error: 'upstream-status', status: response.status };
    }
    return { result: await response.json() };
  } catch (error) {
    const message = String(error.message ?? '').replaceAll(token, '[redacted]').slice(0, 150);
    console.warn('Feishu relay request failed', { type: error.name, message });
    return { error: 'upstream-network' };
  } finally {
    clearTimeout(timer);
  }
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === '/' && request.method === 'GET') {
      return new Response('飞书 MCP', { headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
    if (path === '/backend-status' && request.method === 'GET') {
      const check = await sendToBackend(env, { jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-11-25' } });
      return Response.json(check.result ? { ready: true, protocol: check.result.result?.protocolVersion }
        : { ready: false, reason: check.error, status: check.status }, { status: check.result ? 200 : 502 });
    }
    if (path !== '/mcp' || request.method !== 'POST') return new Response(null, { status: 404 });
    const fail = (id, code, message, status = 200) =>
      Response.json({ jsonrpc: '2.0', id, error: { code, message } }, { status });
    let rpc;
    try {
      const source = await request.text();
      if (source.length > 65_536) return fail(null, -32600, 'Request too large', 413);
      rpc = JSON.parse(source);
    } catch {
      return fail(null, -32700, 'Invalid JSON', 400);
    }
    const id = rpc?.id ?? null;
    if (rpc?.jsonrpc !== '2.0') return fail(id, -32600, 'Invalid request');
    switch (rpc.method) {
      case 'server/discover':
        return Response.json(rpcResult(id, { ...initResult(protocolVersion), supportedVersions: [protocolVersion] }));
      case 'initialize':
        return Response.json(rpcResult(id, initResult(protocolVersion)));
      case 'tools/list':
        return Response.json(rpcResult(id, { tools }));
      case 'tools/call': {
        const viewer = request.headers.get('oai-authenticated-user-id');
        if (!viewer) return fail(id, -32001, 'Sign in as the Site owner', 401);
        const backend = await sendToBackend(env, rpc);
        if (!backend.result) return fail(id, -32000, 'Feishu backend is unavailable');
        return Response.json(backend.result, { headers: { 'Cache-Control': 'no-store' } });
      }
      default: return fail(id, -32601, 'Method not found');
    }
  },
};
