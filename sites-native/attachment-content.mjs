import { downloadFilename } from '../backend/drive-file.mjs';
import { identifyImage, ImageMessageError, readBytes } from '../backend/image-messages.mjs';

export async function attachmentContent(response, args) {
  const bytes = await readBytes(response.body, response.headers.get('content-length'), 4_000_000, 'attachment_download');
  let image;
  try { image = identifyImage(bytes); }
  catch (error) { if (!(error instanceof ImageMessageError)) throw error; }
  const upstreamType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
  const mimeType = image?.type || (/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(upstreamType ?? '')
    ? upstreamType : 'application/octet-stream');
  const disposition = response.headers.get('content-disposition');
  let filename = downloadFilename(disposition, args.body?.file_name);
  if (filename === 'feishu-download' && image) filename = image.filename;
  let base64 = '';
  for (let start = 0; start < bytes.byteLength; start += 24_576) {
    base64 += btoa(String.fromCharCode(...bytes.subarray(start, start + 24_576)));
  }
  const type = image ? 'image' : mimeType.startsWith('audio/') ? 'audio' : 'resource';
  const metadata = { filename, mime_type: mimeType, size_bytes: bytes.byteLength, content_type: type };
  const { message_id, file_key } = args.path;
  const block = type === 'resource'
    ? { type, resource: { uri: `feishu-attachment://messages/${encodeURIComponent(message_id)}/${encodeURIComponent(file_key)}/${encodeURIComponent(filename)}`,
      mimeType, blob: base64 } }
    : { type, mimeType, data: base64 };
  return { content: [{ type: 'text', text: JSON.stringify(metadata) }, block] };
}
