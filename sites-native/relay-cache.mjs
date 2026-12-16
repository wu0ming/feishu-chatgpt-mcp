const encoder = new TextEncoder();
const limit = 430_000; // Keeps serialized ciphertext below the conservative D1 bound.
export function relayCache(db, cipher, viewer) {
  const context = (chatId, subject) => JSON.stringify(['feishu-relay-cache', viewer, chatId, subject]);
  return {
    async get(chatId, subject) {
      const row = await db.prepare('SELECT data, cached_at FROM relay_cache WHERE viewer = ? AND chat = ?')
        .bind(viewer, chatId).first();
      if (!row) return null;
      const saved = await cipher.open(row.data, context(chatId, subject)).catch(() => null);
      return saved ? { ...saved, cachedAt: row.cached_at } : null;
    },
    async put(chatId, subject, snapshot, startedAt, dynamic = false) {
      const data = { ...snapshot, items: [...new Map(snapshot.items.map(item => [item.id, item])).values()].slice(0, 30) };
      if (encoder.encode(JSON.stringify(data)).length > limit) return;
      const encrypted = await cipher.seal(data, context(chatId, subject));
      const guard = dynamic ? ' WHERE EXISTS (SELECT 1 FROM relay_watch WHERE viewer = ? AND subject = ? AND watch_key = ?)' : ' WHERE 1';
      await db.prepare(`
        INSERT INTO relay_cache (viewer, chat, cached_at, data)
        SELECT ?, ?, ?, ?${guard}
        ON CONFLICT (viewer, chat) DO UPDATE SET cached_at = excluded.cached_at, data = excluded.data
        WHERE relay_cache.cached_at <= excluded.cached_at
      `).bind(viewer, chatId, startedAt, encrypted, ...(dynamic ? [viewer, subject, chatId] : [])).run();
    },
  };
}
