export const uploadScope = 'im:resource';
export const sendScope = 'im:message:send_as_bot';
export const userSendScopes = ['im:message', 'im:message.send_as_user'];
export const sendOperation = 'im.messages.create';
export const imageLimit = 10_000_000;
export const fileLimit = 30_000_000;
const endpoint = 'https://open.feishu.cn/open-apis/im/v1';
const decoder = new TextDecoder();
const encoder = new TextEncoder();

function containsBytes(bytes, text) {
  const pattern = encoder.encode(text);
  let offset = bytes.indexOf(pattern[0]);
  while (offset !== -1) {
    if (pattern.every((byte, index) => bytes[offset + index] === byte)) return true;
    offset = bytes.indexOf(pattern[0], offset + 1);
  }
  return false;
}

export class ImageMessageError extends Error {
  constructor(status, message, stage = 'validation', upstream = {}) {
    super(message);
    this.status = status;
    this.stage = stage;
    this.upstream = upstream;
  }

  details(id) {
    return { stage: this.stage, http_status: this.status, ...this.upstream, request_id: id, message: this.message };
  }
}

export async function readBytes(body, length, limit, stage = 'receive_bytes') {
  const overLimit = () => new ImageMessageError(413, `Attachment exceeds the ${limit / 1_000_000} MB limit`, stage);
  if (Number(length) > limit) {
    if (typeof body.cancel === 'function') await body.cancel().catch(() => {});
    throw overLimit();
  }
  const chunks = [];
  let size = 0;
  try {
    for await (const chunk of body) {
      size += chunk.byteLength;
      if (size > limit) throw overLimit();
      chunks.push(chunk);
    }
  } catch (error) {
    if (error instanceof ImageMessageError) throw error;
    throw new ImageMessageError(422, 'Attachment transfer ended before the file could be read', stage);
  }
  if (size === 0) throw new ImageMessageError(400, 'Attachment is empty', stage);
  if (globalThis.Buffer) return globalThis.Buffer.concat(chunks, size);
  if (chunks.length === 1) return chunks[0];
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export function identifyImage(bytes) {
  const size = bytes.length;
  const header = decoder.decode(bytes.subarray(0, 12));
  if (size > 24 && [0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10].every((byte, index) => bytes[index] === byte)
      && new DataView(bytes.buffer, bytes.byteOffset).getUint32(8) === 13
      && decoder.decode(bytes.subarray(12, 16)) === 'IHDR') {
    return { bytes, type: 'image/png', filename: 'image.png' };
  }
  if (size > 12 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { bytes, type: 'image/jpeg', filename: 'image.jpg' };
  }
  if (size > 16 && header.startsWith('RIFF') && header.endsWith('WEBP')) {
    return { bytes, type: 'image/webp', filename: 'image.webp' };
  }
  if (size > 13 && (header.startsWith('GIF87a') || header.startsWith('GIF89a'))) {
    return { bytes, type: 'image/gif', filename: 'image.gif' };
  }
  throw new ImageMessageError(415, 'Choose a PNG, JPEG, WebP or GIF image');
}

const documentTypes = {
  html: { mime: 'text/html', type: 'stream' },
  pdf: { mime: 'application/pdf', type: 'pdf' },
  pptx: { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', type: 'ppt' },
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', type: 'doc' },
  xlsx: { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', type: 'xls' },
  zip: { mime: 'application/zip', type: 'stream' },
  csv: { mime: 'text/csv', type: 'stream' },
  txt: { mime: 'text/plain', type: 'stream' },
};

function identifyFile(bytes, name, mime) {
  const isPdf = decoder.decode(bytes.subarray(0, 5)) === '%PDF-';
  const isZip = bytes.length >= 4 && [0x04034b50, 0x06054b50].includes(new DataView(bytes.buffer, bytes.byteOffset).getUint32(0, true));
  const isHtml = /^\s*(?:<!doctype\s+html\b|<!--|<[a-z][\w-]*[\s>/])/i.test(decoder.decode(bytes.subarray(0, 4096))) && !bytes.includes(0);
  // Feishu's filename is a display label, not a local path. Preserve valid Unicode,
  // punctuation and spaces; refuse path components and unsafe multipart characters.
  if (name != null && name !== '' && (typeof name !== 'string' || !name.trim()
      || /[\\/\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u.test(name)
      || /^\.{1,2}$/.test(name.trim()))) {
    throw new ImageMessageError(400, 'Choose a filename without paths or control characters');
  }
  const extension = name?.match(/\.([a-z0-9]+)$/i)?.[1]?.toLowerCase();
  const expected = extension === 'htm' ? 'html' : extension;
  let actual;
  if (isPdf) actual = 'pdf';
  else if (isZip) {
    if (expected === 'zip') actual = 'zip';
    else if (containsBytes(bytes, 'ppt/presentation.xml')) actual = 'pptx';
    else if (containsBytes(bytes, 'word/document.xml')) actual = 'docx';
    else if (containsBytes(bytes, 'xl/workbook.xml')) actual = 'xlsx';
    else actual = 'zip';
  } else if (isHtml) actual = 'html';
  else if (['csv', 'txt'].includes(expected) && !bytes.includes(0)) actual = expected;
  if (!actual || (expected && expected !== actual)) {
    throw new ImageMessageError(415, 'Choose HTML, PDF, Office (DOCX, XLSX, PPTX), ZIP, CSV or TXT with matching file contents');
  }
  const type = documentTypes[actual];
  if (mime && mime !== 'application/octet-stream' && Object.values(documentTypes).some((entry) => entry.mime === mime) && mime !== type.mime) {
    throw new ImageMessageError(415, 'The file media type does not match its contents');
  }
  const filename = name || `attachment.${actual}`;
  return { bytes, filename, type: type.mime, fileType: type.type };
}

export async function readUpload(body, length, kind, name, mime, stage) {
  const bytes = await readBytes(body, length, kind === 'file' ? fileLimit : imageLimit, stage);
  return kind === 'file' ? identifyFile(bytes, name, mime) : identifyImage(bytes);
}

export async function readChatGPTAttachment(file, kind, request = fetch) {
  const failInput = (input_reason, message) => new ImageMessageError(400, message, 'attachment_input', { input_reason });
  if (file == null) throw failInput('missing_file', 'ChatGPT did not supply an attachment argument. Select the file in the private Site if the host did not attach it.');
  if (typeof file === 'string') throw failInput('reference_only', 'ChatGPT passed a text reference instead of an attachment with a download URL. Select the actual file in the private Site.');
  if (typeof file !== 'object' || Array.isArray(file)) {
    throw failInput('invalid_file_object', 'ChatGPT did not supply an attachment object. Select the actual file in the private Site.');
  }
  if (typeof file.download_url !== 'string' || !file.download_url) {
    throw failInput('missing_download_url', 'The attachment object did not include a download URL. Select the file in the private Site if the host only supplied a file ID.');
  }
  if (typeof file.file_id !== 'string' || !file.file_id) {
    throw failInput('missing_file_id', 'The attachment object did not include a file ID. Select the file in the private Site.');
  }
  let url;
  try { url = new URL(file.download_url); } catch { /* not an absolute URL */ }
  if (!url) {
    const reason = file.download_url.startsWith('/') ? 'local_download_path' : 'invalid_download_url';
    throw failInput(reason, 'The attachment download value is not an absolute HTTPS URL. Select the file in the private Site.');
  }
  if (url.protocol !== 'https:') {
    const reason = { 'file:': 'file_scheme', 'sandbox:': 'sandbox_scheme', 'blob:': 'blob_scheme', 'data:': 'data_scheme', 'http:': 'http_scheme' }[url.protocol];
    throw failInput(reason ?? 'unsupported_download_scheme', 'The attachment URL did not use HTTPS. Select the file in the private Site.');
  }
  if (url.username || url.password || url.port || url.hash) {
    throw failInput('unsupported_download_url_options', 'The attachment URL contains unsupported options. Select the file in the private Site.');
  }
  if (/^[a-z0-9]{3,24}\.blob\.core\.windows\.net$/.test(url.hostname)) {
    // Azure validates the signature. Restrict the request to one signed blob with read-only permissions.
    const sasParam = (name) => url.searchParams.getAll(name).length === 1 ? url.searchParams.get(name) : null;
    if (!/^\/[^/]+\/.+/.test(url.pathname) || sasParam('sp') !== 'r' || sasParam('sr') !== 'b'
        || !/^\d{4}-\d{2}-\d{2}$/.test(sasParam('sv') ?? '') || !/^[A-Za-z0-9+/]{43}=$/.test(sasParam('sig') ?? '')
        || !Number.isFinite(Date.parse(sasParam('se')))) {
      throw failInput('invalid_blob_read_signature', 'The Azure attachment URL did not include a read-only signature for a single file. Select the file in the private Site.');
    }
  } else if (!/^([a-z0-9-]+\.)+oaiusercontent\.com$/.test(url.hostname)) {
    const knownOrigins = ['chatgpt.com', 'openai.com', 'oaistatic.com', 'chatgptusercontent.com',
      'blob.core.windows.net', 'amazonaws.com', 'googleusercontent.com', 'cloudfront.net'];
    const origin_family = knownOrigins.find((suffix) => url.hostname === suffix || url.hostname.endsWith(`.${suffix}`)) ?? 'other';
    throw new ImageMessageError(400, 'The attachment URL uses an unverified host. Select the file in the private Site.',
      'attachment_input', { input_reason: 'untrusted_download_host', origin_family });
  }
  let response;
  try {
    response = await request(url, { redirect: 'manual', signal: AbortSignal.timeout(20_000) });
  } catch {
    throw new ImageMessageError(422, 'Could not download the attachment. Attach it again or use the private Site', 'attachment_download');
  }
  if (!response.ok || !response.body) {
    if (response.body) await response.body.cancel().catch(() => {});
    throw new ImageMessageError(422, 'Attachment expired or is unavailable', 'attachment_download', { upstream_http_status: response.status });
  }
  return readUpload(response.body, response.headers.get('content-length'), kind, file.file_name, file.mime_type, 'attachment_download');
}

const keyPatterns = { image_key: /^img_[A-Za-z0-9_-]{1,192}$/, file_key: /^file_[A-Za-z0-9_-]{1,192}$/ };

const botMessageFields = new Set(['msg_type', 'text', 'content', 'uuid']);

export function messageResource({ path = {}, query = {}, body }) {
  if (!isObject(body) || [path, query].some((value) => !isObject(value) || Object.keys(value).length)
      || Object.hasOwn(body, 'receive_id')) {
    throw new ImageMessageError(400, 'The bot recipient is the authorized account. Supply message fields in body');
  }
  const fields = Object.keys(body);
  if (['text', 'interactive'].includes(body.msg_type) && fields.every((field) => botMessageFields.has(field))) {
    return { message: body };
  }
  const field = fields[0];
  if (fields.length === 1 && Object.hasOwn(keyPatterns, field) && typeof body[field] === 'string'
      && keyPatterns[field].test(body[field])) {
    return { field, key: body[field], type: field === 'image_key' ? 'image' : 'file' };
  }
  throw new ImageMessageError(400, 'Supply msg_type text or interactive with its content, or one uploaded image_key or file_key');
}

const recipientPatterns = {
  open_id: /^ou_[A-Za-z0-9_-]{1,128}$/,
  chat_id: /^oc_[A-Za-z0-9_-]{1,128}$/,
  union_id: /^on_[A-Za-z0-9_-]{1,128}$/,
  user_id: /^[A-Za-z0-9_-]{1,128}$/,
  email: /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/,
};
const userMessageTypes = new Set(['text', 'post', 'interactive', 'image', 'file', 'audio', 'media', 'share_chat', 'share_user']);
const userBodyFields = new Set(['receive_id', 'msg_type', 'text', 'content', 'image_key', 'file_key', 'uuid']);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function userMessagePayload({ path = {}, query = {}, body }) {
  const fail = (message) => { throw new ImageMessageError(400, message); };
  if (!isObject(path) || Object.keys(path).length || !isObject(query)
      || Object.keys(query).some((field) => field !== 'receive_id_type')
      || !isObject(body) || Object.keys(body).some((field) => !userBodyFields.has(field))) {
    return fail('Use the user message fields for im.messages.create');
  }
  const { receive_id_type: recipientType } = query;
  const { receive_id, msg_type = 'text', uuid = crypto.randomUUID() } = body;
  if (!Object.hasOwn(recipientPatterns, recipientType) || typeof receive_id !== 'string' || receive_id.length > 254
      || !recipientPatterns[recipientType].test(receive_id)) return fail('Supply one explicit recipient ID and its matching receive_id_type');
  if (!userMessageTypes.has(msg_type)) return fail('Unsupported user message type');
  if (typeof uuid !== 'string' || !/^[A-Za-z0-9_-]{1,50}$/.test(uuid)) return fail('Use a valid uuid of at most 50 characters');
  const entries = ['text', 'content', 'image_key', 'file_key'].filter((field) => Object.hasOwn(body, field));
  if (entries.length !== 1) return fail('Provide exactly one text, content, image_key or file_key field');
  const field = entries[0];
  let content = { [field]: body[field] };
  if (field === 'content') {
    try { content = typeof body.content === 'string' ? JSON.parse(body.content) : body.content; }
    catch { return fail('Message content must be a JSON object'); }
  } else if (field === 'text' ? msg_type !== 'text' : field === 'image_key' ? msg_type !== 'image' : msg_type !== 'file') {
    return fail('The supplied input field does not match msg_type');
  }
  if (!isObject(content) || !Object.keys(content).length) return fail('Message content must be a nonempty JSON object');
  if (msg_type === 'text' && (Object.keys(content).length !== 1 || typeof content.text !== 'string' || !content.text.trim())) {
    return fail('Text content must contain one nonempty text field');
  }
  const keyField = msg_type === 'image' ? 'image_key' : ['file', 'audio', 'media'].includes(msg_type) ? 'file_key' : null;
  if (keyField && (typeof content[keyField] !== 'string' || !keyPatterns[keyField].test(content[keyField]))) {
    return fail('Supply an uploaded message attachment key for this message type');
  }
  if (['image', 'file'].includes(msg_type) && Object.keys(content).length !== 1) {
    return fail('Provide only the uploaded key for an image or file message');
  }
  const requestBody = JSON.stringify({ receive_id, msg_type, content: JSON.stringify(content), uuid });
  if (encoder.encode(requestBody).byteLength > (['post', 'interactive'].includes(msg_type) ? 30_000 : 150_000)) {
    return fail('Message exceeds the Feishu size limit for this type');
  }
  return { recipientType, requestBody, uuid };
}

export function imageMessages(credentials, request = fetch, { fileTimeoutMs = 20_000 } = {}) {
  async function feishu(path, token, body, mime, stage, includeProviderMessage = true) {
    const headers = { Authorization: `Bearer ${token}` };
    if (mime) headers['Content-Type'] = mime;
    let response;
    const signal = AbortSignal.timeout(path === '/files' ? fileTimeoutMs : 20_000);
    try {
      response = await request(endpoint + path, {
        method: 'POST', headers, body, redirect: 'manual', signal,
      });
    } catch (error) {
      const elapsed = signal.aborted || error?.name === 'TimeoutError';
      throw new ImageMessageError(elapsed ? 504 : 502,
        elapsed ? 'Feishu did not respond before the request deadline' : 'Could not reach the Feishu API', stage);
    }
    const result = await response.json().catch(() => null);
    if (response.ok && result?.code === 0) return result.data;
    const provider = { upstream_http_status: response.status };
    if (Number.isSafeInteger(result?.code)) provider.provider_code = result.code;
    if (includeProviderMessage && typeof result?.msg === 'string') {
      provider.provider_message = result.msg.replaceAll(token, '[redacted]')
        .replace(/https?:\/\/\S+|Bearer\s+\S+|[\w.+-]+@[\w.-]+|[\w-]{26,}/gi, '[redacted]')
        .replace(/[\r\n\t\u0000-\u001f]/g, ' ').slice(0, 240);
    }
    throw new ImageMessageError(502, 'Feishu API rejected the request or returned an invalid response', stage, provider);
  }

  async function requireGrant(scope) {
    const grant = await credentials.get('tenant').catch(() => {
      throw new ImageMessageError(503, 'Unable to obtain or verify the Feishu application credential', 'authorize');
    });
    if (!grant.scopes.has(scope)) throw new ImageMessageError(403, 'The Feishu application permission allowlist excludes this operation', 'authorize');
    return grant.token;
  }

  return {
    async upload(resource, kind = 'image') {
      const token = await requireGrant(uploadScope);
      const form = new FormData();
      const field = kind === 'file' ? 'file_key' : 'image_key';
      if (kind === 'file') {
        form.append('file_type', resource.fileType);
        form.append('file_name', resource.filename);
      } else {
        form.append('image_type', 'message');
      }
      form.append(kind, new Blob([resource.bytes], { type: resource.type }), resource.filename);
      const data = await feishu(kind === 'file' ? '/files' : '/images', token, form, null, 'feishu_upload');
      if (typeof data?.[field] !== 'string' || !keyPatterns[field].test(data[field])) {
        throw new ImageMessageError(502, 'Feishu did not return the upload key', 'feishu_upload', { upstream_http_status: 200, provider_code: 0 });
      }
      return { [field]: data[field] };
    },
    async sendAsUser({ recipientType, requestBody, uuid }) {
      const grant = await credentials.get('user', [userSendScopes]).catch(() => {
        throw new ImageMessageError(503, 'Unable to obtain or verify the Feishu user credential', 'authorize');
      });
      if (!userSendScopes.every((scope) => grant.scopes.has(scope))) {
        throw new ImageMessageError(403, 'Feishu user message sending requires both user message scopes', 'authorize');
      }
      try {
        const data = await feishu('/messages?receive_id_type=' + recipientType, grant.token, requestBody,
          'application/json', 'feishu_send', false);
        if (typeof data?.message_id !== 'string' || !/^om_[A-Za-z0-9_]{1,128}$/.test(data.message_id)) {
          throw new ImageMessageError(502, 'Feishu did not return a message ID', 'feishu_send', { upstream_http_status: 200, provider_code: 0 });
        }
        return { sent: true, identity: 'user', message_id: data.message_id, uuid };
      } catch (error) {
        if (error instanceof ImageMessageError) error.upstream.uuid = uuid;
        throw error;
      }
    },
    async send({ field, key, type, message }) {
      const token = await requireGrant(sendScope);
      const recipient = await credentials.ownerOpenId().catch(() => {
        throw new ImageMessageError(503, 'Unable to read the linked Feishu account', 'recipient');
      });
      if (typeof recipient !== 'string' || !/^ou_[a-zA-Z0-9_]{1,128}$/.test(recipient)) {
        throw new ImageMessageError(409, 'Authorize your Feishu account before sending as the bot', 'recipient');
      }
      let body;
      if (message) {
        body = userMessagePayload({ query: { receive_id_type: 'open_id' }, body: { ...message, receive_id: recipient } }).requestBody;
      } else {
        const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(`${recipient}:${key}`)));
        const uuid = Array.from(hash.subarray(0, 20), (byte) => byte.toString(16).padStart(2, '0')).join('');
        body = JSON.stringify({ receive_id: recipient, msg_type: type, content: JSON.stringify({ [field]: key }), uuid });
      }
      const data = await feishu('/messages?receive_id_type=open_id', token, body, 'application/json', 'feishu_send');
      if (typeof data?.message_id !== 'string' || !/^om_[a-zA-Z0-9_]{1,128}$/.test(data.message_id)) {
        throw new ImageMessageError(502, 'Feishu did not return a message ID', 'feishu_send', { upstream_http_status: 200, provider_code: 0 });
      }
      return { sent: true, message_id: data.message_id };
    },
  };
}
