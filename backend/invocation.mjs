export function checkOperation(operations, name, identity, mutates, granted) {
  const operation = operations.get(name);
  if (!operation || operation.mutates !== mutates) throw new Error('Operation unavailable');
  const scopeOptions = operation.scopeOptions[identity];
  if (!scopeOptions || !scopeOptions.some((scopes) => scopes.every((scope) => granted.has(scope)))) {
    throw new Error('Not permitted for this identity');
  }
  return operation;
}

export function invocationParts(operation, input) {
  const path = input.path ?? {};
  const query = input.query ?? {};
  const body = input.body ?? {};
  for (const value of [path, query, body]) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected parameter object');
  }
  const route = operation.route.replace(/\{([\w]+)\}/g, (_, name) => {
    const value = path[name];
    const format = operation.name === 'sheets.values.get' && name === 'range'
      ? /^[A-Za-z0-9_-]+(?:![A-Za-z0-9:$]+)?$/ : /^[A-Za-z0-9_.:@-]+$/;
    if (typeof value !== 'string' || value.length > 256 || !format.test(value)
        || value === '.' || value === '..') throw new Error(`Invalid path parameter: ${name}`);
    return encodeURIComponent(value);
  });
  if (/[{}]/.test(route)) throw new Error('Unsupported route');
  for (const field of Object.keys(query)) {
    if (!Object.hasOwn(operation.parameters, field) || operation.parameters[field].location !== 'query') {
      throw new Error(`Unexpected query parameter: ${field}`);
    }
  }
  for (const field of Object.keys(body)) {
    if (!Object.hasOwn(operation.body, field)) throw new Error(`Unexpected body parameter: ${field}`);
  }
  if (operation.name === 'task.tasks.create_v1') {
    return { route, query: { user_id_type: 'open_id', ...query }, body: { ...body, origin: {
      platform_i18n_name: JSON.stringify({ zh_cn: '飞书 MCP', en_us: 'Feishu MCP' }),
      href: { url: 'https://github.com/wu0ming/feishu-chatgpt-mcp', title: '飞书 MCP' },
    } } };
  }
  return { route, query, body };
}

export function compileInvocation(operation, identity, input) {
  const { route, query, body } = invocationParts(operation, input);
  return ['api', operation.method, route, '--as', identity === 'tenant' ? 'bot' : 'user',
    '--format', 'json', '--params', JSON.stringify(query), '--data', JSON.stringify(body)];
}

export function listOperations(operations, args) {
  const prefix = args.prefix ?? '';
  const keyword = args.keyword ?? '';
  const offset = args.offset ?? 0;
  if (typeof prefix !== 'string' || typeof keyword !== 'string' || keyword.length > 120
      || !Number.isSafeInteger(offset) || offset < 0
      || (args.identity !== undefined && !['tenant', 'user'].includes(args.identity))) throw new Error('Invalid filters');
  const search = keyword.trim().toLowerCase();
  const matching = [...operations.values()].filter((op) =>
    op.name.startsWith(prefix) && (!args.identity || Object.hasOwn(op.scopeOptions, args.identity))
    && (!search || [op.name, op.description, args.identity && op.inputsByIdentity?.[args.identity]?.description]
      .some((value) => typeof value === 'string' && value.toLowerCase().includes(search))));
  return { operations: matching.slice(offset, offset + 15).map((op) => {
    const selected = args.identity && op.inputsByIdentity?.[args.identity];
    return {
      name: op.name, description: selected?.description ?? op.description, method: op.method,
      identities: Object.keys(op.scopeOptions), risk: op.risk,
      path: op.route.match(/\{\w+\}/g)?.map((value) => value.slice(1, -1)) ?? [],
      query: selected?.query ?? Object.keys(op.parameters).filter((name) => op.parameters[name].location === 'query'),
      body: selected?.body ?? Object.keys(op.body), ...(op.tool ? { tool: op.tool } : {}),
      ...(!selected && op.inputsByIdentity ? { inputs_by_identity: op.inputsByIdentity } : {}),
    };
  }), nextOffset: offset + 15 < matching.length ? offset + 15 : null };
}
