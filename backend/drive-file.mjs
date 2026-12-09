export const downloadTicketPattern = /^[A-Za-z0-9_-]{39,14000}$/;
export const downloadTicketMs = 8 * 60_000;

export function downloadUrl(route, query) {
  const url = new URL(route, 'https://open.feishu.cn');
  if (route.startsWith('/open-apis/im/v1/messages/')) {
    if (query?.type !== 'image' && query?.type !== 'file') throw new Error('Invalid message resource type: use image or file');
    url.searchParams.set('type', query.type);
  }
  if (query?.version !== undefined) {
    if (typeof query.version !== 'string' || !/^\d{1,19}$/.test(query.version)) throw new Error('Invalid file version');
    url.searchParams.set('version', query.version);
  }
  if (query?.extra !== undefined) {
    const extra = typeof query.extra === 'string' ? query.extra : JSON.stringify(query.extra);
    if (typeof extra !== 'string' || extra.length > 4_000) throw new Error('Invalid attachment extra');
    let item;
    try { item = JSON.parse(extra); } catch { throw new Error('Invalid attachment extra'); }
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Invalid attachment extra');
    url.searchParams.set('extra', extra);
  }
  return url;
}

export function downloadFilename(upstream, preferred) {
  let original;
  try { original = decodeURIComponent(/filename\*=UTF-8''([^;]+)/i.exec(upstream ?? '')?.[1] ?? ''); } catch { /* Fallback below. */ }
  original ||= /filename="?([^";]+)"?/i.exec(upstream ?? '')?.[1];
  const name = (preferred || original || 'feishu-download').replace(/[\u0000-\u001f\u007f/\\]/g, '_').trim().slice(0, 180);
  return (name || 'feishu-download').toWellFormed();
}

export function fileDisposition(upstream, preferred) {
  const encoded = encodeURIComponent(downloadFilename(upstream, preferred)).replace(/['()*]/g, (value) =>
    '%' + value.charCodeAt(0).toString(16).toUpperCase());
  return "attachment; filename=\"feishu-download\"; filename*=UTF-8''" + encoded;
}
