export async function verifyReads(call, checkUserSend, describe) {
  const checks = [];
  for (const [name, operation, query] of [
    ['tasks', 'task.tasks.list', { page_size: 5 }],
    ['chats', 'im.chats.list', { page_size: 5 }],
  ]) {
    try {
      const { data } = await call('feishu_read', { identity: 'user', operation, query });
      checks.push({ name, ok: true, count: data.items?.length ?? 0 });
      if (name === 'chats') {
        const chat = data.items?.find((item) => typeof item.chat_id === 'string');
        if (chat) {
          try {
            const history = await call('feishu_read', { identity: 'user', operation: 'im.messages.list',
              query: { container_id_type: 'chat', container_id: chat.chat_id, page_size: 5 } });
            checks.push({ name: 'messages', ok: true, count: history.data.items?.length ?? 0 });
          } catch (error) { checks.push({ name: 'messages', ok: false, ...describe(error) }); }
        } else checks.push({ name: 'messages', ok: false, message: '当前页没有可验证的会话' });
      }
    } catch (error) { checks.push({ name, ok: false, ...describe(error) }); }
  }
  try {
    await checkUserSend();
    checks.push({ name: 'user_send_grant', ok: true });
  } catch (error) { checks.push({ name: 'user_send_grant', ok: false, ...describe(error) }); }
  return { checks };
}

export async function verifyDocument(call, fetchDownload, describe) {
  const checks = [];
  const marker = 'Sites MCP ' + crypto.randomUUID();
  let documentId;
  let stage = 'docx_create';
  try {
    const created = await call('feishu_write', { identity: 'user', operation: 'docx.documents.create',
      body: { title: '飞书 MCP 验收 · ' + new Date().toISOString().slice(0, 16).replace('T', ' ') } });
    documentId = created.data.document.document_id;
    checks.push({ name: stage, ok: true });
    stage = 'docx_write_read';
    const path = { document_id: documentId };
    await call('feishu_write', { identity: 'user', operation: 'docx.blocks.children.create',
      path: { ...path, block_id: documentId }, query: { client_token: crypto.randomUUID() },
      body: { index: 0, children: [{ block_type: 2, text: { elements: [{ text_run: { content: marker } }] } }] } });
    const read = await call('feishu_read', { identity: 'user', operation: 'docx.documents.raw_content', path });
    if (!read.data.content?.includes(marker)) throw new Error('文档回读缺少写入的文本');
    checks.push({ name: stage, ok: true });
    stage = 'drive_markdown';
    const { download_url: url } = await call('feishu_read', { identity: 'user', operation: 'drive.documents.markdown', path });
    const ticket = new URLSearchParams(new URL(url).hash.slice(1)).get('download');
    const download = await fetchDownload(ticket);
    if (!download.ok || !(await download.text()).includes(marker)) throw new Error('Markdown 下载回读缺少写入的文本');
    checks.push({ name: stage, ok: true });
  } catch (error) { checks.push({ name: stage, ok: false, ...describe(error) }); }
  return { checks, document_id: documentId };
}

export function largeFileFixture() {
  const chunk = new Uint8Array(1_000_000).fill(65);
  let remaining = 29;
  return new ReadableStream({
    pull(controller) {
      controller.enqueue(chunk);
      if (--remaining === 0) controller.close();
    },
  });
}
