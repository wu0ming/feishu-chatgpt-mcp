const retentionMs = 30 * 86_400_000;
const toolKinds = new Map([
  ['feishu_read', 'read'], ['feishu_write', 'write'], ['feishu_list_operations', 'catalog'],
  ['feishu_connection_status', 'status'], ['feishu_upload_image', 'upload'], ['feishu_upload_file', 'upload'],
]);

export function classifyTool(name, args) {
  const kind = toolKinds.get(name) ?? 'other';
  const identity = kind === 'upload' ? 'tenant' : ['user', 'tenant'].includes(args?.identity) ? args.identity : null;
  return { kind, identity };
}

export function failureOutcome(details) {
  if (!details) return 'ok';
  if (/^Feishu user authorization/.test(details.message)) return 'user_auth';
  if (details.http_status === 403 || /^(Not permitted|Operation unavailable)/.test(details.message)) return 'denied';
  return 'operation_failed';
}

export async function recordActivity(db, viewer, kind, identity, outcome, duration, details) {
  if (!db) return false;
  const now = Date.now();
  try {
    await db.batch([
      db.prepare(`INSERT INTO activity
        (viewer, time_ms, kind, identity, outcome, duration_ms, stage, http_status, provider_code, request_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .bind(viewer, now, kind, identity, outcome, duration, details?.stage ?? null,
          details?.upstream_http_status ?? details?.http_status ?? null, details?.provider_code ?? null,
          details?.request_id ?? null),
      db.prepare(`DELETE FROM activity WHERE viewer = ? AND
        (time_ms < ? OR id <= (SELECT id FROM activity WHERE viewer = ? ORDER BY id DESC LIMIT 1 OFFSET 500))`)
        .bind(viewer, now - retentionMs, viewer),
    ]);
    return true;
  } catch {
    console.warn('Feishu activity storage unavailable');
    return false;
  }
}

export async function listActivity(db, viewer, failuresOnly) {
  const { results } = await db.prepare(`SELECT time_ms, kind, identity, outcome, duration_ms, stage,
    http_status, provider_code, request_id FROM activity
    WHERE viewer = ? AND time_ms >= ? AND (? = 0 OR outcome <> 'ok') ORDER BY id DESC LIMIT 60`)
    .bind(viewer, Date.now() - retentionMs, failuresOnly ? 1 : 0).all();
  return results;
}
