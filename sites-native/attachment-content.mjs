import { downloadFilename } from '../backend/drive-file.mjs';
import { identifyImage, ImageMessageError, readBytes } from '../backend/image-messages.mjs';
import { invoke, RequestFailure } from './feishu-http.mjs';
import { documentText } from './document-content.mjs';

const ocrScope = 'optical_char_recognition:image';
const transferLimit = 100 * 1024 * 1024;
const ocrOperation = {
  method: 'POST', route: '/open-apis/optical_char_recognition/v1/image/basic_recognize', body: { image: {} },
};

function encode(bytes) {
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
  let base64 = '';
  for (let start = 0; start < bytes.byteLength; start += 24_576) {
    base64 += btoa(String.fromCharCode(...bytes.subarray(start, start + 24_576)));
  }
  return base64;
}

export async function attachmentText(response, grant) {
  if (!grant.scopes.has(ocrScope)) {
    await response.body?.cancel().catch(() => {});
    throw new RequestFailure('Feishu application is missing the image recognition permission', 403);
  }
  const bytes = await readBytes(response.body, response.headers.get('content-length'), 5_000_000, 'attachment_ocr');
  if (bytes.length === 5_000_000) throw new RequestFailure('Feishu OCR requires an image smaller than 5 MB', 413);
  identifyImage(bytes);
  const { data } = await invoke(ocrOperation, { identity: 'tenant', body: { image: encode(bytes) } }, grant.token);
  if (!Array.isArray(data?.text_list) || !data.text_list.every((line) => typeof line === 'string')) {
    throw new RequestFailure('Feishu did not return image recognition text', 502);
  }
  return { text_list: data.text_list };
}

function fileInfo(response, args, bytes) {
  let image;
  try { image = identifyImage(bytes); }
  catch (error) { if (!(error instanceof ImageMessageError)) throw error; }
  const upstreamType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  const mimeType = image?.type || (/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(upstreamType ?? '')
    ? upstreamType : 'application/octet-stream');
  const disposition = response.headers.get('content-disposition');
  let filename = downloadFilename(disposition, args.body?.file_name);
  if (filename === 'feishu-download' && image) filename = image.filename;
  return { filename, mimeType, image };
}

function contentLength(response) {
  const length = response.headers.get('content-length');
  return !response.headers.has('content-encoding') && /^\d+$/.test(length ?? '') ? Number(length) : null;
}

export function attachmentRange(body) {
  const { byte_offset: start = 0, byte_length: length = 1024 * 1024 } = body;
  if (!Number.isSafeInteger(start) || start < 0 || start >= transferLimit
      || !Number.isSafeInteger(length) || length < 1) {
    throw new RequestFailure('Invalid attachment byte range');
  }
  return { start, end: start + Math.min(length, transferLimit - start) };
}

export async function streamAttachmentPart(response, args, { start, end }, id, headers) {
  let total = contentLength(response);
  const partial = response.status === 206;
  const reader = response.body.getReader();
  const close = (reason) => reader.cancel(reason).catch(() => {});
  let used = 0;
  async function* chunks() {
    if (partial) {
      const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
      total = Number(match?.[3]);
      if (!match || !Number.isSafeInteger(total) || Number(match[1]) !== start
          || Number(match[2]) !== Math.min(end, total) - 1 || response.headers.has('content-encoding')) {
        throw new RequestFailure('Feishu returned an invalid byte range', 502);
      }
    }
    if (total !== null && total > transferLimit) throw new RequestFailure('Attachment exceeds the 100 MiB transfer limit', 413);
    if (total !== null && start >= total) throw new RequestFailure('Attachment byte offset is outside the file', 416);
    // Some resources ignore Range and return 200. Discard preceding bytes without buffering them.
    let position = partial ? start : 0;
    for (;;) {
      const { value: chunk, done } = await reader.read();
      if (done) break;
      const from = Math.max(start - position, 0), to = Math.min(end - position, chunk.length);
      position += chunk.length;
      if (position > transferLimit || (total !== null && position > total) || (partial && position > end)) {
        throw new RequestFailure('Feishu returned an inconsistent attachment size', 502);
      }
      if (to > from) {
        used += to - from;
        yield chunk.subarray(from, to);
      }
      if (position > end || (position === end && total !== null)) break;
    }
    if (total !== null && used !== Math.min(end, total) - start) {
      throw new RequestFailure('Attachment transfer ended before the requested part was complete', 502);
    }
    if (total === null && position <= end) total = position;
  }
  const source = chunks();
  let first;
  try {
    first = await source.next();
    if (first.done) throw new RequestFailure('Attachment byte offset is outside the file', 416);
  } catch (error) {
    await close();
    throw error;
  }
  const filename = downloadFilename(response.headers.get('content-disposition'), args.body?.file_name);
  const { message_id, file_key } = args.path;
  const uri = 'feishu-attachment://messages/' + [message_id, file_key, filename + '.' + start + '.part'].map(encodeURIComponent).join('/');
  const size = total === null ? null : Math.min(end, total) - start;
  const metadata = () => {
    const bytes = size ?? used;
    const next = start + bytes;
    return { filename, content_type: 'part', byte_offset: start, part_bytes: bytes, total_bytes: total,
      next_byte_offset: next === total ? null : next };
  };
  async function* selected() {
    yield first.value;
    yield* source;
  }
  return streamBinaryResult({ id, headers, uri, mimeType: 'application/octet-stream', metadata,
    metadataFirst: size !== null, chunks: selected(), close });
}

export async function attachmentContent(response, args) {
  const bytes = await readBytes(response.body, response.headers.get('content-length'), 24_000_000, 'document_analysis');
  const { image, filename, mimeType } = fileInfo(response, args, bytes);
  const metadata = { filename, mime_type: mimeType, size_bytes: bytes.byteLength };
  if (image) {
    metadata.content_type = 'image';
    return { content: [{ type: 'text', text: JSON.stringify(metadata) }, { type: 'image', mimeType, data: encode(bytes) }] };
  }
  const doc = await documentText(bytes, filename, mimeType);
  if (!doc) return { content: [{ type: 'text', text: JSON.stringify({ ...metadata, content_type: 'unsupported',
    reason: 'No content extracted for this format. Use preview for owner access, or attachment for the original if requested.' }) }] };
  const offset = args.body?.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > doc.text.length) throw new RequestFailure('Invalid text offset');
  let end = Math.min(offset + 20_000, doc.text.length);
  if (end < doc.text.length && /[\uD800-\uDBFF]/.test(doc.text.charAt(end - 1))) end--;
  const info = { ...metadata, content_type: 'text', format: doc.format, scope: doc.scope,
    total_characters: doc.text.length, offset, next_offset: end < doc.text.length ? end : null };
  return { content: [{ type: 'text', text: JSON.stringify(info) }, { type: 'text', text: doc.text.slice(offset, end) || '(No extractable text)' }] };
}

// Serialize the binary field incrementally so the Worker never constructs a file-sized JSON string.
export async function streamAttachment(response, args, id, headers) {
  const expected = contentLength(response);
  const reader = response.body.getReader();
  const tooLarge = () => new RequestFailure('Attachment exceeds the 100 MiB transfer limit', 413);
  const incomplete = () => new RequestFailure('Attachment transfer ended before the file could be read', 502);
  const buffered = [];
  let count = 0, done = false;
  async function read() {
    const part = await reader.read();
    done = part.done;
    count += part.value?.length ?? 0;
    if (count > transferLimit) throw tooLarge();
    if (expected !== null && (count > expected || (done && count !== expected))) throw incomplete();
    return part.value;
  }
  try {
    if (expected !== null && expected > transferLimit) throw tooLarge();
    // Small lengthless responses keep their historical metadata-first layout.
    while (!done && count < (expected === null ? 65_536 : 32)) {
      const chunk = await read();
      if (chunk?.length) buffered.push(chunk);
    }
    if (!count) throw new RequestFailure('Attachment is empty', 422);
  } catch (error) {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    throw error;
  }
  const prefix = new Uint8Array(Math.min(count, 32));
  let filled = 0;
  for (const chunk of buffered) {
    const part = chunk.subarray(0, prefix.length - filled);
    prefix.set(part, filled);
    filled += part.length;
    if (filled === prefix.length) break;
  }
  const { filename, mimeType, image } = fileInfo(response, args, prefix);
  const original = args.body?.delivery === 'attachment';
  if (!original && !image) {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
    throw new RequestFailure('Feishu did not return a supported image', 415);
  }
  const { message_id, file_key } = args.path;
  const uri = 'feishu-attachment://messages/' + [message_id, file_key, filename].map(encodeURIComponent).join('/');
  const initialSize = done ? count : expected;
  const metadata = () => ({ filename, mime_type: mimeType, size_bytes: initialSize ?? count,
    content_type: original ? 'resource' : 'image' });
  async function* chunks() {
    yield* buffered;
    buffered.length = 0;
    while (!done) {
      const chunk = await read();
      if (chunk?.length) yield chunk;
    }
  }
  return streamBinaryResult({ id, headers, uri: original ? uri : null, mimeType, metadata,
    metadataFirst: initialSize !== null, chunks: chunks(), close: (reason) => reader.cancel(reason).catch(() => {}) });
}

function streamBinaryResult({ id, headers, uri, mimeType, metadata, metadataFirst, chunks, close }) {
  const metadataBlock = () => JSON.stringify({ type: 'text', text: JSON.stringify(metadata()) });
  async function* jsonParts() {
    try {
      yield '{"jsonrpc":"2.0","id":' + JSON.stringify(id) + ',"result":{"content":[';
      if (metadataFirst) yield metadataBlock() + ',';
      const mime = JSON.stringify(mimeType);
      yield uri ? '{"type":"resource","resource":{"uri":' + JSON.stringify(uri) + ',"mimeType":' + mime + ',"blob":"'
        : '{"type":"image","mimeType":' + mime + ',"data":"';
      let tail = new Uint8Array();
      for await (const chunk of chunks) {
        let start = 0;
        if (tail.length) {
          const joined = new Uint8Array(Math.min(3, tail.length + chunk.length));
          joined.set(tail);
          start = joined.length - tail.length;
          joined.set(chunk.subarray(0, start), tail.length);
          if (joined.length < 3) { tail = joined; continue; }
          yield encode(joined);
        }
        const end = chunk.length - ((chunk.length - start) % 3);
        for (; start < end; start += 49_152) yield encode(chunk.subarray(start, Math.min(end, start + 49_152)));
        tail = chunk.slice(end);
      }
      if (tail.length) yield encode(tail);
      yield uri ? '"}}' : '"}';
      if (!metadataFirst) yield ',' + metadataBlock();
      yield ']}}';
    } finally {
      await close();
    }
  }
  const parts = jsonParts();
  const encoder = new TextEncoder();
  let finish;
  const transferDone = new Promise((resolve) => { finish = resolve; });
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        const part = await parts.next();
        if (part.done) { controller.close(); finish(null); }
        else controller.enqueue(encoder.encode(part.value));
      } catch (error) {
        finish(error);
        controller.error(error);
      }
    },
    async cancel(reason) {
      finish(new RequestFailure('Attachment transfer cancelled', 499));
      await close(reason);
      await parts.return();
    },
  });
  return { attachmentResponse: new Response(stream, { headers: { ...headers, 'Content-Type': 'application/json' } }), transferDone };
}
