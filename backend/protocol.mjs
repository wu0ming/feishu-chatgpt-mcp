const emptyObject = { type: 'object', additionalProperties: false, properties: {} };
const instructions = [
  '使用 feishu_list_operations 按业务前缀或英文关键词发现可用操作、身份和字段。个人飞书数据用 user，应用资源用 tenant。',
  '找不到操作时，核对业务前缀、身份和分页。区分目录缺少操作、应用没有授权及资源层面的访问限制。',
  '按聊天分页读取 im.messages.list，从 data.attachments 取同一项的 message_id、file_key、type 和可用的 file_name。用 im.messages.resources.download 默认分析图片、文本、Word、Excel 和 PowerPoint；按 next_offset 继续读取。只读图片文字时用 delivery=ocr。用户想亲自查看时用 delivery=preview 返回私有临时链接；需要浏览器下载用 link，明确要求会话原件时才用 attachment。遇到 unsupported 应说明解析限制，不自动交付原件。',
  '需要原件时用 attachment。大附件若被宿主中断，使用 delivery=part，按 next_byte_offset 顺序取回、合并并核对字节数。写入前核对用户授权和具体目标。更新已有资源时先读当前内容，只修改用户指定的字段。',
  '代用户发消息时，先明确收件人及内容并取得授权，再使用 feishu_write 和 user。以机器人身份用 tenant 发送文本、卡片或附件，收件人固定为绑定账号。图片或文件先通过专用工具上传取得 image_key 或 file_key。',
  '按接口实际分页字段读取。写入超时或结果不明确时先查询目标状态或回执，确认执行结果后再决定是否重试。',
].join(' ');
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
const attachedFile = { type: 'object', additionalProperties: false, required: ['file'], properties: {
  file: { type: 'object', additionalProperties: false, required: ['download_url', 'file_id'], properties: {
    download_url: { type: 'string' }, file_id: { type: 'string' }, mime_type: { type: 'string' }, file_name: { type: 'string' },
  } },
} };
const attachedFileTool = (name, title, description) => ({ name, title, description, inputSchema: attachedFile,
  annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: false, idempotentHint: false },
  _meta: { 'openai/fileParams': ['file'] } });
export const tools = [
  { name: 'feishu_list_operations', description: 'List permitted Feishu operations, including their inputs and identity.',
    inputSchema: { type: 'object', additionalProperties: false,
      properties: { identity, prefix: { type: 'string' }, keyword: {
        type: 'string', maxLength: 120, description: 'Search English operation IDs and descriptions.',
      }, offset: { type: 'integer', minimum: 0 } } },
    annotations: { readOnlyHint: true, openWorldHint: true, destructiveHint: false } },
  { name: 'feishu_read', description: 'Run a known read-only Feishu operation. Use the operation list to look up its fields.',
    inputSchema: invocation, annotations: { readOnlyHint: true, openWorldHint: true, destructiveHint: false } },
  { name: 'feishu_write', description: 'Run a known Feishu operation that modifies data. Only call after the user authorizes the specific operation and target.',
    inputSchema: invocation, annotations: { readOnlyHint: false, openWorldHint: true, destructiveHint: true, idempotentHint: false } },
  attachedFileTool('feishu_upload_image', 'Upload a Feishu message image',
    'Use this tool for im.images.create. Pass the actual PNG, JPEG, WebP or GIF attachment via file. Do not supply a /mnt/data path or invent a download URL. Returns image_key. To send after authorization, use im.messages.create with user, the chosen recipient, and msg_type=image, or tenant with only body.image_key to send to the bound account. If the attachment is unavailable, use the private Site.'),
  attachedFileTool('feishu_upload_file', 'Upload a Feishu message file',
    'Use this tool for im.files.create. Pass the actual HTML, PDF, DOCX, XLSX, PPTX, ZIP, CSV or TXT attachment via file. Do not supply a /mnt/data path or invent a download URL. Returns file_key. To send after authorization, use im.messages.create with user, the chosen recipient, and msg_type=file, or tenant with only body.file_key to send to the bound account. If the attachment is unavailable, use the private Site.'),
  { name: 'feishu_connection_status', description: 'Check which Feishu identities have usable credentials.',
    inputSchema: emptyObject, annotations: { readOnlyHint: true, openWorldHint: true, destructiveHint: false } },
];

export function rpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

export function initResult(version) {
  return { protocolVersion: version, capabilities: { tools: {} }, instructions,
    serverInfo: { name: 'feishu-mcp-private', version: '0.1.0' } };
}
