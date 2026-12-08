import { createHash } from 'node:crypto';

export const uploadScope = 'im:resource';
export const sendScope = 'im:message:send_as_bot';
export const sendOperation = 'im.messages.create';
export const imageLimit = 10_000_000;
const endpoint = 'https://open.feishu.cn/open-apis/im/v1';

export class ImageMessageError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function readImage(body, length) {
  if (Number(length) > imageLimit) throw new ImageMessageError(413, 'Image exceeds the 10 MB limit');
  const chunks = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.byteLength;
    if (size > imageLimit) throw new ImageMessageError(413, 'Image exceeds the 10 MB limit');
    chunks.push(chunk);
  }
  const bytes = Buffer.concat(chunks, size);
  const header = bytes.toString('ascii', 0, 12);
  if (size > 24 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
      && bytes.readUInt32BE(8) === 13 && bytes.toString('ascii', 12, 16) === 'IHDR') {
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

export async function readChatGPTImage(file, request = fetch) {
  let url;
  try { url = new URL(file?.download_url); } catch { /* incomplete attachment */ }
  if (typeof file?.file_id !== 'string' || !file.file_id || !url || url.protocol !== 'https:'
      || !/^([a-z0-9-]+\.)*files\.oaiusercontent\.com$/.test(url.hostname)
      || url.username || url.password || url.port || url.hash) {
    throw new ImageMessageError(400, 'Attach an image file in ChatGPT or upload it through the private Site');
  }
  let response;
  try {
    response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(20_000) });
  } catch {
    throw new ImageMessageError(422, 'Could not download the attachment. Attach it again or use the private Site');
  }
  if (!response.ok || !response.body) throw new ImageMessageError(422, 'Attachment expired or is unavailable');
  return readImage(response.body, response.headers.get('content-length'));
}

const keyPattern = /^img_[A-Za-z0-9_-]{1,192}$/;

export function imageKeyFromArgs(args) {
  if (args.path !== undefined || args.query !== undefined || !args.body || typeof args.body !== 'object'
      || Object.keys(args.body).length !== 1 || typeof args.body.image_key !== 'string' || !keyPattern.test(args.body.image_key)) {
    throw new ImageMessageError(400, 'Use only body.image_key from an uploaded image. The recipient is the authorized account');
  }
  return args.body.image_key;
}

export function imageMessages(credentials, request = fetch) {
  async function feishu(path, token, body, mime, action) {
    const headers = { Authorization: `Bearer ${token}` };
    if (mime) headers['Content-Type'] = mime;
    try {
      const response = await request(endpoint + path, {
        method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(20_000),
      });
      const result = await response.json();
      if (response.ok && result.code === 0) return result.data;
      const code = Number.isSafeInteger(result.code) ? ` (code ${result.code})` : '';
      throw new ImageMessageError(502, `Feishu ${action} failed${code}`);
    } catch (error) {
      if (error instanceof ImageMessageError) throw error;
      throw new ImageMessageError(502, `Feishu ${action} did not return a usable response`);
    }
  }

  async function requireGrant(scope) {
    const grant = await credentials.get('tenant');
    if (!grant.scopes.has(scope)) throw new ImageMessageError(403, 'Image operation is outside the application permission allowlist');
    return grant.token;
  }

  return {
    async upload(image) {
      const token = await requireGrant(uploadScope);
      const form = new FormData();
      form.append('image_type', 'message');
      form.append('image', new Blob([image.bytes], { type: image.type }), image.filename);
      const data = await feishu('/images', token, form, null, 'image upload');
      if (typeof data?.image_key !== 'string' || !keyPattern.test(data.image_key)) {
        throw new ImageMessageError(502, 'Feishu did not return an image key');
      }
      return { image_key: data.image_key };
    },
    async send(imageKey) {
      const token = await requireGrant(sendScope);
      const recipient = await credentials.ownerOpenId();
      if (typeof recipient !== 'string' || !/^ou_[a-zA-Z0-9_]{1,128}$/.test(recipient)) {
        throw new ImageMessageError(409, 'Authorize your Feishu account before sending an image');
      }
      const uuid = createHash('sha256').update(`${recipient}:${imageKey}`).digest('hex').slice(0, 40);
      const body = JSON.stringify({ receive_id: recipient, msg_type: 'image', content: JSON.stringify({ image_key: imageKey }), uuid });
      const data = await feishu('/messages?receive_id_type=open_id', token, body, 'application/json', 'image message');
      if (typeof data?.message_id !== 'string' || !/^om_[a-zA-Z0-9_]{1,128}$/.test(data.message_id)) {
        throw new ImageMessageError(502, 'Feishu did not return a message ID');
      }
      return { sent: true, message_id: data.message_id };
    },
  };
}
