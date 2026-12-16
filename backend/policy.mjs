import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sendOperation, sendScope, uploadScope, userSendScopes } from './image-messages.mjs';

const scopeFormat = /^[a-z][a-z0-9_.:-]+$/;
const operationFormat = /^[a-z][a-z0-9_.-]+$/;
const allowedMethods = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const identities = ['tenant', 'user'];
const unpack = (value) => JSON.parse(Buffer.from(value).toString('utf8').replace(/^\uFEFF/, ''));
const asDigest = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function loadScopePolicy(path) {
  const bytes = readFileSync(path);
  const { scopes } = unpack(bytes);
  for (const identity of identities) {
    const grants = scopes?.[identity];
    if (!Array.isArray(grants) || !grants.length || !grants.every((grant) => scopeFormat.test(grant))
        || new Set(grants).size !== grants.length) {
      throw new Error(`Invalid ${identity} scope allowlist`);
    }
  }
  return { scopes, digest: asDigest(bytes) };
}

export function loadOperations(catalogRoot, policy) {
  const { services } = unpack(readFileSync(join(catalogRoot, 'manifest.json')));
  const result = new Map();
  for (const entry of services) {
    if (!/^services\/[a-z0-9_]+\.json$/.test(entry.file)) throw new Error('Invalid catalog filename');
    const bytes = readFileSync(join(catalogRoot, entry.file));
    if (asDigest(bytes) !== entry.sha256) throw new Error('Catalog digest mismatch');
    const service = unpack(bytes);
    for (const [resource, { methods }] of Object.entries(service.resources ?? {})) {
      for (const [method, meta] of Object.entries(methods ?? {})) {
        const name = `${entry.name}.${resource}.${method}`;
        const route = `${service.servicePath.replace(/\/$/, '')}/${meta.path?.replace(/^\//, '')}`;
        if (!operationFormat.test(name) || !meta.path || !allowedMethods.has(meta.httpMethod)
            || !/^\/open-apis\/[a-zA-Z0-9_./{}:-]+$/.test(route) || route.includes('..')
            || !['read', 'write', 'high-risk-write'].includes(meta.risk) || meta.fileUpload) continue;
        const scopeOptions = {};
        for (const identity of identities) {
          if (!meta.accessTokens?.includes(identity)) continue;
          const configured = new Set(policy.scopes[identity]);
          const conjunction = meta.requiredScopes ?? [];
          if (conjunction.length) {
            if (conjunction.every((scope) => configured.has(scope))) scopeOptions[identity] = [conjunction];
          } else {
            const choices = (meta.scopes ?? []).filter((scope) => configured.has(scope));
            if (choices.length) scopeOptions[identity] = choices.map((scope) => [scope]);
          }
        }
        if (!Object.keys(scopeOptions).length) continue;
        const mutates = meta.risk !== 'read' || meta.httpMethod === 'DELETE';
        result.set(name, { name, route, method: meta.httpMethod, mutates, scopeOptions, risk: meta.risk,
          description: meta.description, parameters: meta.parameters ?? {}, body: meta.requestBody ?? {} });
      }
    }
  }
  // Verified operations outside the pinned catalog.
  const extraOperations = ['read-operations.json', 'document-operations.json', 'download-operations.json', 'task-operations.json']
    .flatMap((file) => unpack(readFileSync(join(catalogRoot, file))));
  for (const { name, route, method, description, scopes, query, body, risk = 'read', download = false } of extraOperations) {
    if (result.has(name) || !operationFormat.test(name) || !allowedMethods.has(method)
        || !['read', 'write', 'high-risk-write'].includes(risk)
        || (risk === 'read' && !['GET', 'POST'].includes(method))
        || (download && (risk !== 'read' || (download === 'markdown' ? method !== 'POST' : download !== true || method !== 'GET')))
        || !/^\/open-apis\/[a-zA-Z0-9_./{}:-]+$/.test(route) || route.includes('..')) {
      throw new Error('Invalid supplemental operation');
    }
    const scopeOptions = {};
    for (const identity of identities) {
      const choices = (scopes[identity] ?? []).filter((required) =>
        required.length && required.every((scope) => policy.scopes[identity].includes(scope)));
      if (choices.length) scopeOptions[identity] = choices;
    }
    if (!Object.keys(scopeOptions).length) continue;
    result.set(name, { name, route, method, description, scopeOptions, risk, mutates: risk !== 'read', download,
      parameters: Object.fromEntries(query.map((field) => [field, { location: 'query' }])),
      body: Object.fromEntries(body.map((field) => [field, {}])) });
  }
  const sendScopes = {};
  const sendInputs = {};
  if (userSendScopes.every((scope) => policy.scopes.user.includes(scope))) {
    sendScopes.user = [userSendScopes];
    sendInputs.user = {
      description: 'Send as the authorized user to one explicit recipient. Use text, post, interactive, image, file, audio, media, share_chat or share_user. Reuse uuid when retrying the same message.',
      query: ['receive_id_type'],
      body: ['receive_id', 'msg_type', 'text', 'content', 'image_key', 'file_key', 'uuid'],
    };
  }
  if (policy.scopes.tenant.includes(sendScope)) {
    sendScopes.tenant = [[sendScope]];
    sendInputs.tenant = {
      description: 'Send as the bot to the bound Feishu account. For text use msg_type=text and text; for cards use msg_type=interactive and content. Reuse uuid on retry. For attachments pass one image_key or file_key.',
      query: [], body: ['msg_type', 'text', 'content', 'uuid', 'image_key', 'file_key'],
    };
  }
  if (Object.keys(sendScopes).length) {
    result.set(sendOperation, {
      name: sendOperation, route: '/open-apis/im/v1/messages', method: 'POST', mutates: true,
      scopeOptions: sendScopes, risk: 'high-risk-write', inputsByIdentity: sendInputs,
      description: 'Send using the explicitly selected identity. Check inputs_by_identity for its recipient and content fields.',
      parameters: {}, body: {},
    });
  }
  if (policy.scopes.tenant.includes(uploadScope)) {
    for (const [resource, tool] of [['images', 'feishu_upload_image'], ['files', 'feishu_upload_file']]) {
      const name = `im.${resource}.create`;
      result.set(name, { name, tool, route: `/open-apis/im/v1/${resource}`, method: 'POST', mutates: true,
        scopeOptions: { tenant: [[uploadScope]] }, risk: 'write', description: `Use ${tool} with the actual attachment.`, parameters: {}, body: {} });
    }
  }
  return result;
}

export function planUserBatches(policy, operations) {
  const offline = 'offline_access';
  if (!policy.scopes.user.includes(offline)) throw new Error('The user allowlist requires offline_access');
  const ordinary = policy.scopes.user.filter((scope) => scope !== offline);
  const batches = [new Set([offline, ...ordinary.slice(0, 199)]), new Set([offline, ...ordinary.slice(199)])];
  for (const operation of operations.values()) {
    const choices = operation.scopeOptions.user ?? [];
    if (choices.length !== 1 || choices[0].length < 2) continue;
    const required = choices[0];
    if (batches.some((batch) => required.every((scope) => batch.has(scope)))) continue;
    const batch = batches[1];
    if (new Set([...batch, ...required]).size > 200) throw new Error('The authorization partition is too large');
    for (const scope of required) batch.add(scope);
  }
  return batches.map((scopes) => [...scopes]);
}

export { checkOperation, compileInvocation } from './invocation.mjs';
