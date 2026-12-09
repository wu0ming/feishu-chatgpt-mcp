import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

export const downloadTicketPattern = /^[A-Za-z0-9_-]{39,14000}$/;
export const downloadTicketMs = 8 * 60_000;

export function downloadTickets(relay, now = Date.now) {
  const key = hkdfSync('sha256', Buffer.from(relay, 'hex'), '', 'feishu-drive-download', 32);
  return {
    create(args) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const bytes = Buffer.concat([cipher.update(JSON.stringify({ args, expires: now() + downloadTicketMs })), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), bytes]).toString('base64url');
    },
    open(ticket) {
      if (typeof ticket !== 'string' || !downloadTicketPattern.test(ticket)) throw new Error('Invalid download link');
      let data;
      try {
        const bytes = Buffer.from(ticket, 'base64url');
        if (bytes.toString('base64url') !== ticket) throw new Error();
        const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
        decipher.setAuthTag(bytes.subarray(12, 28));
        data = JSON.parse(Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]));
      } catch {
        throw new Error('Invalid download link');
      }
      if (!Number.isSafeInteger(data.expires) || data.expires <= now()) throw new Error('Download link expired');
      return data.args;
    },
  };
}

export function driveDownloadUrl(command, query) {
  const url = new URL(command[2], 'https://open.feishu.cn');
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

export function fileDisposition(upstream, preferred) {
  let original;
  try { original = decodeURIComponent(/filename\*=UTF-8''([^;]+)/i.exec(upstream ?? '')?.[1] ?? ''); } catch { /* Fallback below. */ }
  original ||= /filename="?([^";]+)"?/i.exec(upstream ?? '')?.[1];
  const name = (preferred || original || 'feishu-download').replace(/[\u0000-\u001f\u007f/\\]/g, '_').trim().slice(0, 180);
  const encoded = encodeURIComponent((name || 'feishu-download').toWellFormed()).replace(/['()*]/g, (value) =>
    '%' + value.charCodeAt(0).toString(16).toUpperCase());
  return "attachment; filename=\"feishu-download\"; filename*=UTF-8''" + encoded;
}
