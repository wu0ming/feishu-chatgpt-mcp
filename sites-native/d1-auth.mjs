const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function encryptedRecords(secret) {
  if (!/^[a-f0-9]{64}$/.test(secret ?? '')) throw new Error('The Sites token key is missing');
  const bytes = Uint8Array.from(secret.match(/../g), (pair) => parseInt(pair, 16));
  const key = crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']);
  return {
    async seal(value, context) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const data = new Uint8Array(await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: encoder.encode(context) }, await key, encoder.encode(JSON.stringify(value)),
      ));
      const packet = new Uint8Array(12 + data.length);
      packet.set(iv);
      packet.set(data, 12);
      let binary = '';
      for (const byte of packet) binary += String.fromCharCode(byte);
      return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
    },
    async open(packet, context) {
      const bytes = Uint8Array.from(atob(packet.replaceAll('-', '+').replaceAll('_', '/')), (byte) => byte.charCodeAt(0));
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12),
        additionalData: encoder.encode(context) }, await key, bytes.subarray(12));
      return JSON.parse(decoder.decode(plain));
    },
  };
}

export function d1Grants(db, viewer, cipher) {
  const context = 'feishu-oauth:' + viewer;
  const open = (data) => data ? cipher.open(data, context) : { grants: {}, pending: {} };
  return {
    async userState() {
      const data = await db.prepare('SELECT data FROM feishu_oauth WHERE viewer = ?').bind(viewer).first('data');
      return open(data);
    },
    async leased(action) {
      const lease = crypto.randomUUID();
      const now = Date.now();
      const row = await db.prepare(`
        INSERT INTO feishu_oauth (viewer, lease_id, lease_until) VALUES (?, ?, ?)
        ON CONFLICT(viewer) DO UPDATE SET lease_id = excluded.lease_id, lease_until = excluded.lease_until
        WHERE feishu_oauth.lease_until <= ? RETURNING data
      `).bind(viewer, lease, now + 45_000, now).first();
      if (!row) throw new Error('OAuth request already in progress. Retry shortly');
      let data = row.data;
      try {
        const { record, result } = await action(await open(data));
        if (record !== undefined) data = await cipher.seal(record, context);
        return result;
      } finally {
        const update = await db.prepare(`
          UPDATE feishu_oauth SET data = ?, lease_id = NULL, lease_until = 0 WHERE viewer = ? AND lease_id = ?
        `).bind(data, viewer, lease).run();
        if (update.meta.changes !== 1) throw new Error('OAuth lease expired');
      }
    },
  };
}
