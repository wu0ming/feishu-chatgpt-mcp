import { readText, RequestFailure } from './feishu-http.mjs';

export const docImageName = 'docx.images.insert_from_message';
export const docImageScopes = [['docs:document.media:upload'], ['docx:document']];
export const docImageOperation = {
  name: docImageName, description: 'Embed a PNG/JPEG from a readable Feishu message as a real image in an editable Docs document. Use user identity; confirm the destination and current revision. Reuse the same client_token on retry.',
  method: 'POST', route: '/docx/{document_id}', mutates: true, risk: 'high-risk-write',
  scopeOptions: { user: docImageScopes }, parameters: {},
  body: Object.fromEntries(['message_id', 'image_key', 'index', 'revision', 'client_token', 'file_name', 'resume_block_id'].map(k => [k, {}])),
};

const id = (value, regex) => typeof value === 'string' && value.length <= 128 && regex.test(value);
const blockId = value => id(value, /^[A-Za-z0-9_-]+$/);
const maxBytes = 8 * 1024 * 1024;

async function boundedImage(response) {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new RequestFailure('Invalid or oversized image resource', 413);
  }
  const reader = response.body.getReader();
  const parts = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new RequestFailure('Image exceeds 8 MiB', 413);
      parts.push(value);
    }
  } catch (e) { await reader.cancel().catch(() => {}); throw e; }
  finally { reader.releaseLock(); }
  const combined = new Blob(parts);
  const sig = new Uint8Array(await combined.slice(0, 8).arrayBuffer());
  const png = [137,80,78,71,13,10,26,10].every((x,i) => sig[i] === x);
  const jpeg = sig[0] === 255 && sig[1] === 216 && sig[2] === 255;
  if (!png && !jpeg) throw new RequestFailure('Invalid image: only PNG and JPEG are supported');
  return { file: new Blob([combined], { type: png ? 'image/png' : 'image/jpeg' }), ext: png ? 'png' : 'jpg' };
}

export async function insertDocImage(args, { call, download, request = fetch, mediaGrant }) {
  const document_id = args.path?.document_id;
  const b = args.body ?? {};
  if (args.identity !== 'user' || !blockId(document_id) || !id(b.message_id, /^om_[a-zA-Z0-9_-]+$/)
      || !id(b.image_key, /^img_[a-zA-Z0-9_-]+$/) ||
      !id(b.client_token, /^[A-Fa-f0-9]{8}(?:-[A-Fa-f0-9]{4}){3}-[A-Fa-f0-9]{12}$/) ||
      !Number.isSafeInteger(b.index) || b.index < 0 || !Number.isSafeInteger(b.revision) || b.revision < 1 ||
      (b.resume_block_id != null && (!blockId(b.resume_block_id) || b.index >= 100)) ||
      (b.file_name != null && (typeof b.file_name !== 'string' || b.file_name.length > 100 ||
        /[\x00-\x1f/\\]/.test(b.file_name)))) throw new RequestFailure('Invalid document image parameters');
  const path = { document_id };
  const token = await mediaGrant();
  const { file, ext } = await boundedImage(await download(b.message_id, b.image_key));
  const fileName = (b.file_name || 'image').replace(/\.(png|jpe?g)$/i, '') + '.' + ext;
  let inserted;
  if (b.resume_block_id) {
    const children = (await call('docx.blocks.children.list', {
      path: { ...path, block_id: document_id }, query: { page_size: 100, document_revision_id: b.revision },
    }, false)).data?.items;
    const existing = children?.[b.index];
    if (existing?.block_id !== b.resume_block_id || existing.block_type !== 27)
      throw new RequestFailure('Invalid resume image block at destination index');
    if (existing.image?.token) throw new RequestFailure('Invalid resume: the image block is already occupied');
    inserted = { children: [existing], document_revision_id: b.revision };
  } else inserted = (await call('docx.blocks.children.create', {
    path: { ...path, block_id: document_id },
    query: { document_revision_id: b.revision, client_token: b.client_token },
    body: { index: b.index, children: [{ block_type: 27, image: {} }] },
  }, true)).data;
  const created = inserted?.children?.[0];
  const block_id = created?.block_id;
  if (!blockId(block_id) || created.block_type !== 27) throw new RequestFailure('Feishu did not return an image block', 502);
  const get = async () => (await call('docx.blocks.get', { path: { ...path, block_id } }, false)).data?.block;
  let stage = 'read_placeholder';
  try {
    let current = await get();
    if (current?.block_type !== 27) throw new RequestFailure('Feishu did not return the image block', 502);
    if (b.resume_block_id && current.image?.token) throw new RequestFailure('Invalid resume: the image block is already occupied');
    if (current.image?.token) return { ok: true, identity: 'user', data: { document_id, block_id, reused: true } };
    stage = 'upload_document_media';
    const form = new FormData();
    for (const [key, val] of Object.entries({ file_name: fileName, parent_type: 'docx_image', parent_node: block_id, size: String(file.size) })) form.set(key, val);
    // Drive uses the owning document to route a block ID to the right shard.
    form.set('extra', JSON.stringify({ drive_route_token: document_id }));
    form.set('file', file, fileName);
    const response = await request('https://open.feishu.cn/open-apis/drive/v1/medias/upload_all', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: form, redirect: 'manual',
      signal: AbortSignal.timeout(25_000),
    });
    const payload = JSON.parse(await readText(response, 24_000));
    const asset = payload?.data?.file_token;
    if (!response.ok || payload.code !== 0 || !blockId(asset))
      throw new RequestFailure('Feishu rejected the document media upload', 502, payload.code);
    stage = 'bind_document_media';
    await call('docx.blocks.batch_update', {
      path, query: { document_revision_id: inserted.document_revision_id },
      body: { requests: [{ block_id, replace_image: { token: asset } }] },
    }, true);
    stage = 'verify_document_image';
    current = await get();
    if (current?.image?.token !== asset) throw new RequestFailure('Feishu did not confirm the document image', 502);
    return { ok: true, identity: 'user', data: { document_id, block_id } };
  } catch (err) {
    // No blind retry or delete: the edit may have committed; report the precise block for reconciliation.
    return { ok: false, identity: 'user', stage, document_id, block_id, message: 'Image insertion is not verified',
      ...(Number.isSafeInteger(err?.providerCode) ? { provider_code: err.providerCode } : {}) };
  }
}
