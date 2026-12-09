import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

import { downloadTicketMs, downloadTicketPattern, downloadUrl } from './drive-file.mjs';
export { downloadTicketMs, downloadTicketPattern, fileDisposition } from './drive-file.mjs';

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
  return downloadUrl(command[2], query);
}
