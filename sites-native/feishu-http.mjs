import { invocationParts } from '../backend/invocation.mjs';
import { chatAttachments } from './chat-attachments.mjs';

const messageReads = new Set(['im.messages.list', 'im.messages.get', 'im.messages.mget']);

export class RequestFailure extends Error {
  constructor(message, status = 400, providerCode) {
    super(message);
    this.status = status;
    this.providerCode = providerCode;
  }
}

export async function readText(message, limit) {
  if (Number(message.headers.get('content-length')) > limit) {
    await message.body?.cancel().catch(() => {});
    throw new RequestFailure('Body exceeds the permitted size', 413);
  }
  if (!message.body) return '';
  const decoder = new TextDecoder();
  let count = 0;
  let text = '';
  for await (const chunk of message.body) {
    count += chunk.byteLength;
    if (count > limit) throw new RequestFailure('Body exceeds the permitted size', 413);
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}

export function apiRequest(operation, args, token, signal = AbortSignal.timeout(32_000)) {
  const { route, query, body } = invocationParts(operation, args);
  const url = new URL(route, 'https://open.feishu.cn');
  for (const [name, raw] of Object.entries(query)) {
    for (const value of Array.isArray(raw) ? raw : [raw]) {
      if (value === null || typeof value === 'object') throw new RequestFailure('Invalid query parameter: ' + name);
      url.searchParams.append(name, String(value));
    }
  }
  const headers = { Authorization: 'Bearer ' + token, Accept: 'application/json' };
  const options = { method: operation.method, headers, redirect: 'manual', signal };
  if (operation.method !== 'GET') {
    headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(body);
  }
  return { url, options };
}

export async function invoke(operation, args, token, request = fetch) {
  const { url, options } = apiRequest(operation, args, token);
  const response = await request(url, options);
  const text = await readText(response, 250_000);
  let payload;
  try { payload = JSON.parse(text); } catch {
    throw new RequestFailure('Feishu did not return JSON', 502);
  }
  if (!response.ok || (payload?.code !== undefined && payload.code !== 0)) {
    const failure = new RequestFailure('Feishu rejected the operation', 502, Number.isSafeInteger(payload?.code) ? payload.code : undefined);
    const violations = payload?.error?.field_violations;
    if (payload?.code === 99992402 && Array.isArray(violations)) {
      failure.providerFields = violations.slice(0, 10).map((violation) => violation?.field)
        .filter((field) => typeof field === 'string' && /^[\w.[\]-]{1,80}$/.test(field));
    }
    throw failure;
  }
  const data = payload?.data ?? (payload && typeof payload === 'object' && !Array.isArray(payload)
    ? Object.fromEntries(Object.entries(payload).filter(([key]) => key !== 'code' && key !== 'msg')) : payload);
  if (messageReads.has(operation.name) && Array.isArray(data?.items)) data.attachments = chatAttachments(data.items);
  return { ok: true, identity: args.identity === 'tenant' ? 'bot' : 'user', data };
}
