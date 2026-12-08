const emptyObject = { type: 'object', additionalProperties: false, properties: {} };
const identity = { type: 'string', enum: ['user', 'tenant'], description: 'Choose the Feishu identity explicitly.' };
const invocation = {
  type: 'object', additionalProperties: false, required: ['operation', 'identity'],
  properties: {
    operation: { type: 'string', description: 'Operation name returned by feishu_list_operations.' },
    identity,
    path: { type: 'object', description: 'Named path parameters.' },
    query: { type: 'object', description: 'Named query parameters.' },
    body: { type: 'object', description: 'Named request body fields.' },
  },
};
export const tools = [
  { name: 'feishu_list_operations', description: 'List permitted Feishu operations, including their inputs and identity.',
    inputSchema: { type: 'object', additionalProperties: false,
      properties: { identity, prefix: { type: 'string' }, offset: { type: 'integer', minimum: 0 } } },
    annotations: { readOnlyHint: true, openWorldHint: true, destructiveHint: false } },
  { name: 'feishu_read', description: 'Run a known read-only Feishu operation. Use the operation list to look up its fields.',
    inputSchema: invocation, annotations: { readOnlyHint: true, openWorldHint: true, destructiveHint: false } },
  { name: 'feishu_write', description: 'Run a known Feishu operation that modifies data. Only call after the user authorizes the specific operation and target.',
    inputSchema: invocation, annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: true, idempotentHint: false } },
  { name: 'feishu_connection_status', description: 'Check which Feishu identities have usable credentials.',
    inputSchema: emptyObject, annotations: { readOnlyHint: true, openWorldHint: true, destructiveHint: false } },
];

export function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

export function initResult(version) {
  return { protocolVersion: version, capabilities: { tools: {} },
    serverInfo: { name: 'feishu-mcp-private', version: '0.1.0' } };
}
