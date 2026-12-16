import { RequestFailure } from './feishu-http.mjs';

const watchKey = /^watch_[0-9a-f-]{36}$/;
const chatID = /^oc_[\w-]{1,128}$/;
const tokenPattern = /^[\w-]{1,4096}$/;
export const WATCH_LIMIT = 20;
export function relayWatch(db, cipher, viewer) {
  const context = (purpose, subject, extra = '') => JSON.stringify(['feishu-relay-watch', purpose, viewer, subject, extra]);
  const decode = async (row, subject) => row && ({
    ...await cipher.open(row.data, context('record', subject, row.watch_key)),
    key: row.watch_key, id: row.chat_id, removable: true, canSend: row.send_enabled === 1,
  });
  const byKey = async (subject, key) => watchKey.test(key ?? '') ? decode(await db.prepare(
    'SELECT * FROM relay_watch WHERE viewer = ? AND subject = ? AND watch_key = ?'
  ).bind(viewer, subject, key).first(), subject) : null;

  return {
    byKey,
    async list(subject) {
      const { results } = await db.prepare(
        'SELECT * FROM relay_watch WHERE viewer = ? AND subject = ? ORDER BY created_at, watch_key'
      ).bind(viewer, subject).all();
      return Promise.all(results.map(row => decode(row, subject)));
    },
    async token(purpose, subject, value) {
      return cipher.seal({value, expires: Date.now() + 10 * 60 * 1000}, context(purpose, subject));
    },
    async open(purpose, subject, token) {
      const saved = tokenPattern.test(token ?? '') && await cipher.open(token, context(purpose, subject)).catch(() => null);
      if (!saved || (!(saved.expires > Date.now()))) throw new RequestFailure('会话凭证无效或已过期，请重新搜索');
      return saved.value;
    },
    async add(subject, {id, label, type}) {
      if (!chatID.test(id ?? '') || typeof label !== 'string' || !label || label.length > 160 ||
          !['p2p','group','unknown'].includes(type)) throw new RequestFailure('无效的会话信息');
      const key = 'watch_' + crypto.randomUUID();
      const data = await cipher.seal({label,type}, context('record', subject, key));
      await db.prepare(`
        INSERT INTO relay_watch (viewer,subject,watch_key,chat_id,data,created_at)
        SELECT ?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM relay_watch WHERE viewer = ? AND subject = ?) < ?
        ON CONFLICT(viewer,subject,chat_id) DO NOTHING
      `).bind(viewer,subject,key,id,data,Date.now(),viewer,subject,WATCH_LIMIT).run();
      const row = await db.prepare('SELECT * FROM relay_watch WHERE viewer = ? AND subject = ? AND chat_id = ?')
        .bind(viewer,subject,id).first();
      if (!row) throw new RequestFailure('已达到监听会话上限（20 个）', 409);
      return decode(row, subject);
    },
    async remove(subject, key) {
      if (!watchKey.test(key ?? '')) throw new RequestFailure('此会话不可移除', 404);
      await db.batch([
        db.prepare('DELETE FROM relay_watch WHERE viewer = ? AND subject = ? AND watch_key = ?').bind(viewer, subject, key),
        db.prepare('DELETE FROM relay_cache WHERE viewer = ? AND chat = ? AND NOT EXISTS (SELECT 1 FROM relay_watch WHERE viewer = ? AND watch_key = ?)')
          .bind(viewer, key, viewer, key),
      ]);
    },
    async enable(subject, key, enabled) {
      if (!await byKey(subject,key)) throw new RequestFailure('此会话无法修改发送权限', 404);
      await db.prepare('UPDATE relay_watch SET send_enabled = ? WHERE viewer = ? AND subject = ? AND watch_key = ?')
        .bind(enabled ? 1 : 0, viewer, subject, key).run();
      const chat = await byKey(subject,key);
      if (!chat) throw new RequestFailure('会话已移除',404);
      return chat;
    },
  };
}
