// Evaluate this reviewed source in the Codex tool runner, then invoke runFeishuAcceptance.
async function runFeishuAcceptance(call, options) {
  const { mode, subject, fixtures = {}, runId } = options;
  if (!['read', 'live'].includes(mode) || !subject || !/^qa-[a-z0-9-]+$/.test(runId)) throw Error('Invalid acceptance configuration');
  const results = [];
  const resources = {};
  const state = {};
  const only = Array.isArray(options.only) ? new Set(options.only) : null;
  const mark = `飞书 MCP 验收 ${runId}`;
  const uuid = () => 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const value = Math.floor(Math.random() * 16);
    return (c === 'x' ? value : (value & 3) | 8).toString(16);
  });
  const expect = (condition, message) => { if (!condition) throw Error(message); };
  const skip = (message, state = 'skip') => { throw Object.assign(Error(message), { state }); };
  const need = (value, article) => value || skip(`${article}暂不可用`);

  async function test(id, area, name, run) {
    if (only && !only.has(id)) return;
    const start = Date.now();
    try {
      const evidence = await run();
      results.push({ id, area, name, status: 'pass', ms: Date.now() - start, evidence });
    } catch (error) {
      results.push({ id, area, name, status: error.state || 'fail', ms: Date.now() - start,
        evidence: error.message, ...(error.details ? { details: error.details } : {}) });
    }
  }

  async function request(tool, args) {
    const raw = await call(tool, args);
    const first = raw.content?.find((part) => part.type === 'text')?.text;
    let data = raw.structuredContent;
    if (!data && typeof first === 'string') {
      try { data = JSON.parse(first); } catch { data = { message: first.slice(0, 140) }; }
    }
    if (raw.isError || data?.error || data?.ok === false || !data) {
      const d = data?.error ?? data ?? {};
      const details = Object.fromEntries(Object.entries(d).filter(([key]) =>
        ['http_status', 'upstream_http_status', 'provider_code', 'provider_fields', 'request_id', 'stage'].includes(key)));
      const message = `${args.operation || tool} · ${d.message || '调用未返回预期结果'}`;
      throw Object.assign(Error(message), { details });
    }
    return { data: data.data ?? data, content: raw.content ?? [] };
  }

  const read = async (operation, args = {}, identity = 'user') => (await request('read', { identity, operation, ...args })).data;
  const write = async (operation, args = {}, identity = 'user') => {
    expect(mode === 'live', '此运行未启用测试写入');
    return (await request('write', { identity, operation, ...args })).data;
  };

  await test('AUTH-01', '授权', '用户身份与授权批次', async () => {
    state.connection = (await request('connection_status', {})).data;
    const { runtime, user } = state.connection;
    expect(runtime === 'chatgpt-sites-worker' && user?.ready && user.scopes === user.expected, '用户授权未就绪');
    return `${user.scopes} 项权限，已授权 ${user.batches.filter((entry) => entry.status === 'authorized').length} 批`;
  });
  await test('AUTH-02', '授权', '机器人身份', () => {
    const status = state.connection?.tenant;
    expect(status?.ready, '机器人授权未就绪');
    return `${status.scopes} 项权限`;
  });
  await test('CHAT-01', '消息', '找回本人自聊和历史消息', async () => {
    const { users } = await read('contact.users.search', { query: { query: subject, page_size: 10 } });
    const matches = users.filter((entry) => entry.name === subject);
    expect(matches.length === 1 && !!matches[0].open_id, '无法唯一定位本人');
    const id = matches[0].open_id;
    const { p2p_chats } = await read('im.chat_p2p.batch_query', {
      query: { chatter_id_type: 'open_id' }, body: { chatter_ids: [id] },
    });
    const self = p2p_chats.find((entry) => entry.chatter_id1 === id && entry.chatter_id2 === id);
    expect(self?.chat_id, '无法验证会话双方均为本人，禁止发送测试消息');
    state.self = id;
    state.chat = self.chat_id;
    const { items, attachments } = await read('im.messages.list', {
      query: { container_id_type: 'chat', container_id: self.chat_id, page_size: 8, sort_type: 'ByCreateTimeDesc' },
    });
    expect(Array.isArray(items) && Array.isArray(attachments), '历史消息或附件索引格式异常');
    return `自聊抽读 ${items.length} 条，附件索引 ${attachments.length} 项`;
  });
  await test('TASK-01', '任务与日历', '读取任务列表及一条详情', async () => {
    const { items } = await read('task.tasks.list', { query: { page_size: 5 } });
    const task = items?.[0];
    if (!task) skip('列表可读，当前页无任务供详情验证');
    const detail = await read('task.tasks.get', { path: { task_guid: task.guid } });
    expect(detail.task?.guid === task.guid, '详情返回的任务与列表不一致');
    return `${items.length} 条任务，详情 GUID 与列表一致`;
  });
  await test('TASK-02', '任务与日历', '新建任务并验证完成状态', async () => {
    const { data } = await request('list_operations', { prefix: 'task.tasks.', identity: 'user' });
    const available = new Set(data.operations.filter((item) => item.risk !== 'read').map((item) => item.name));
    if (!available.has('task.tasks.create_v1') || !available.has('task.tasks.complete')) {
      skip('当前用户目录缺少任务新建或完成入口', 'unsupported');
    }
    if (mode !== 'live') skip('目录已找到两个写入入口，只读运行未创建任务');
    need(state.self, '经确认的本人账号');
    const summary = `${mark} · 任务`;
    const created = await write('task.tasks.create_v1', { body: { summary } });
    const task_guid = created.task?.id;
    expect(task_guid, '新建任务未返回 ID');
    resources.task = task_guid;
    const get = async () => (await read('task.tasks.get', { path: { task_guid } })).task;
    const before = await get();
    expect(before?.guid === task_guid && before.summary === summary && Number(before.completed_at ?? 0) === 0,
      '新建任务回读不一致或已经完成');
    await write('task.tasks.complete', { path: { task_id: task_guid } });
    const after = await get();
    expect(after?.guid === task_guid && Number(after.completed_at) > 0, '完成后未回读到完成时间');
    return '新建任务标题及 GUID 匹配，回读状态从未完成变为已完成';
  });
  await test('CAL-01', '任务与日历', '读取本人主日历', async () => {
    const { calendars } = await read('calendar.calendars.primary', {});
    state.calendar = calendars?.[0]?.calendar?.calendar_id;
    expect(state.calendar, '未返回当前用户的主日历 ID');
    return '已读取本人主日历';
  });
  await test('MIN-01', '会议与知识库', '搜索妙记并读取产物', async () => {
    let item;
    for (const keyword of options.minutesQueries ?? ['会议', '周会', '讨论']) {
      const page = await read('minutes.minutes.search', { query: { page_size: 5 }, body: { query: keyword } });
      item = page.items?.find((value) => value.minute_token || value.token || value.object?.minute_token);
      if (item) break;
    }
    if (!item) skip('搜索请求成功，查询词未命中可读妙记');
    const minute_token = item.minute_token ?? item.token ?? item.object.minute_token;
    const data = await read('minutes.minutes.artifacts', { path: { minute_token } });
    if (typeof data.transcript !== 'string' || !data.transcript.trim()) skip('已读到妙记产物，该样本无文字逐字稿');
    const keywordCount = Array.isArray(data.keywords) ? data.keywords.length : 0;
    return `读到非空逐字稿及 ${keywordCount} 项关键词`;
  });
  await test('VC-01', '会议与知识库', '查询可访问的历史会议', async () => {
    const { items, meeting_list, meetings } = await read('vc.meetings.search', { query: { page_size: 5 }, body: { query: '会议' } });
    const records = items ?? meeting_list ?? meetings;
    expect(Array.isArray(records), '查询没有返回可识别的会议列表');
    return `当前页 ${records.length} 条，仅核对返回结构`;
  });
  await test('WIKI-01', '会议与知识库', '列出知识库空间', async () => {
    const { items } = await read('wiki.spaces.list', { query: { page_size: 5 } });
    expect(Array.isArray(items), '未返回知识库空间列表');
    return `当前页 ${items.length} 个空间`;
  });
  if (mode !== 'live') return { runId, mode, results };

  async function send(kind, identity) {
    need(state.self, '经确认的自聊');
    const tag = `${mark} ${identity} ${kind}`;
    const card = { config: { wide_screen_mode: true }, elements: [{ tag: 'markdown', content: tag }] };
    const keyField = kind === 'image' ? 'image_key' : kind === 'file' ? 'file_key' : null;
    const key = keyField ? need(fixtures[kind]?.key, `${kind} 合成样本的上传回执`) : null;
    const requestBody = keyField ? { [keyField]: key } : { msg_type: kind, ...(kind === 'text' ? { text: tag } : { content: card }) };
    if (identity === 'user') {
      const content = keyField ? { [keyField]: key } : kind === 'text' ? { text: tag } : card;
      return write('im.messages.create', { query: { receive_id_type: 'open_id' }, body: {
        receive_id: state.self, msg_type: kind, content, uuid: uuid(),
      } }, identity);
    }
    return write('im.messages.create', { body: { ...requestBody, ...(keyField ? {} : { uuid: uuid() }) } }, identity);
  }

  const sent = {};
  for (const identity of ['tenant', 'user']) {
    const label = identity === 'tenant' ? '机器人' : '用户';
    for (const [kind, title] of [['text', '文本'], ['interactive', '卡片'], ['image', '图片'], ['file', '文件']]) {
      const key = `${identity}-${kind}`;
      await test(`SEND-${key}`, '消息', `${label}身份发送${title}给本人`, async () => {
        const data = await send(kind, identity);
        expect(data.sent === true && data.message_id, '飞书未返回成功回执');
        sent[key] = data.message_id;
        if (identity === 'user') {
          const { items } = await read('im.messages.get', { path: { message_id: data.message_id } });
          expect(items?.some((item) => item.message_id === data.message_id && item.msg_type === kind), '已发送，回读类型或 ID 未匹配');
        }
        return '收到发送回执' + (identity === 'user' ? '，消息类型回读一致' : '');
      });
    }
  }
  await test('CHAT-02', '消息', '静默读取前后核对未读状态', async () => {
    const message_id = need(sent['tenant-text'], '机器人测试文本');
    const status = async () => {
      const data = await read('im.messages.read_status', { body: { message_ids: [message_id] } });
      return data.items?.find((item) => item.message_id === message_id)?.is_read;
    };
    const before = await status();
    const { items } = await read('im.messages.get', { path: { message_id } });
    expect(items?.some((item) => item.body?.content?.includes(mark)), '未读到验收消息正文');
    const after = await status();
    if (before === true) skip('验收开始前消息已读，无未读对照条件');
    expect(before === false && after === false, `已读状态核对异常 ${String(before)} → ${String(after)}`);
    return '正文命中验收标记，读取前后均为未读';
  });
  for (const [kind, label] of [['image', '图片'], ['file', '文件']]) {
    await test(`ATTACH-${kind}`, '附件', `${label}附件本体直传`, async () => {
      const message_id = need(sent[`user-${kind}`], '本人自聊附件');
      const { attachments } = await read('im.messages.get', { path: { message_id } });
      const { file_key, type } = need(attachments?.find((item) => item.message_id === message_id), '附件索引');
      const { content, data } = await request('read', { identity: 'user', operation: 'im.messages.resources.download',
        path: { message_id, file_key }, query: { type }, body: { delivery: 'attachment' } });
      expect(content.find((part) => part.type === 'resource')?.resource?.blob === fixtures[kind].base64, 'MCP 返回的文件字节与合成原件不同');
      return `${data.size_bytes} 字节，与上传原件一致`;
    });
  }

  async function docPermission(document, type) {
    const token = need(document, `新建 ${type} 样本`);
    const args = { path: { token }, query: { type } };
    const current = async () => (await read('drive.permission.public.get', args)).permission_public?.comment_entity;
    const before = await current();
    expect(['anyone_can_view', 'anyone_can_edit'].includes(before), '评论权限原值未知');
    const after = before === 'anyone_can_view' ? 'anyone_can_edit' : 'anyone_can_view';
    await write('drive.permission.public.patch', { ...args, body: { comment_entity: after } });
    try { expect(await current() === after, '变更后回读不一致'); }
    finally {
      await write('drive.permission.public.patch', { ...args, body: { comment_entity: before } });
      expect(await current() === before, '还原后回读不一致');
    }
    return `${before} → ${after} → ${before}`;
  }

  await test('DOC-01', '文档', '新建文档、写段落并回读', async () => {
    const made = await write('docx.documents.create', { body: { title: `${mark} · 文档` } });
    const document_id = made.document?.document_id;
    expect(document_id, '创建文档缺少 ID');
    resources.docx = document_id;
    const path = { document_id };
    const before = (await read('docx.documents.raw_content', { path })).content;
    expect(typeof before === 'string' && !before.includes(`${mark} 正文`), '空白文档回读不符合预期');
    await write('docx.blocks.children.create', { path: { ...path, block_id: document_id }, query: { client_token: uuid() },
      body: { index: 0, children: [{ block_type: 2, text: { elements: [{ text_run: { content: `${mark} 正文` } }] } }] } });
    expect((await read('docx.documents.raw_content', { path })).content.includes(`${mark} 正文`), '写入后缺少正文标记');
    return '正文写入后回读匹配';
  });
  await test('DOC-02', '文档', '修改并还原文档评论权限', () => docPermission(resources.docx, 'docx'));
  await test('DOC-03', '文档', '导出 Markdown 并核对导出正文', async () => {
    const document_id = need(resources.docx, '新建文档');
    const verify = need(options.verifyMarkdown, '私有下载验证适配器');
    const ticket = await read('drive.documents.markdown', { path: { document_id }, body: { file_name: `${runId}.md` } });
    expect(await verify(ticket.download_url, `${mark} 正文`), 'Markdown 下载内容未命中测试正文');
    return '实际下载的 Markdown 命中正文标记';
  });
  await test('SHEET-01', '文档', '建电子表格并核对单元格写回', async () => {
    const data = await write('sheets.spreadsheets.create', { body: { title: `${mark} · 电子表格` } });
    const spreadsheet_token = data.spreadsheet?.spreadsheet_token ?? data.spreadsheet_token;
    expect(spreadsheet_token, '创建表格缺少 token');
    resources.sheet = spreadsheet_token;
    const { sheets } = await read('sheets.sheets.list', { path: { spreadsheet_token } });
    const range = `${sheets[0].sheet_id}!A1:B1`;
    const values = [[mark, 42]];
    await write('sheets.values.update', { path: { spreadsheet_token }, body: { valueRange: { range, values } } });
    const got = await read('sheets.values.get', { path: { spreadsheet_token, range } });
    expect(JSON.stringify(got.valueRange?.values) === JSON.stringify(values), '单元格内容与预期不同');
    return 'A1:B1 文本与数字均回读匹配';
  });
  await test('SHEET-02', '文档', '修改并还原电子表格评论权限', () => docPermission(resources.sheet, 'sheet'));
  await test('BASE-01', '文档', '新建多维表格、更新记录并回读', async () => {
    const made = await write('bitable.apps.create', { body: { name: `${mark} · 多维表格`, time_zone: 'Asia/Shanghai' } });
    const app_token = made.app?.app_token;
    expect(app_token, '创建多维表格缺少 token');
    resources.bitable = app_token;
    const tables = await read('bitable.tables.list', { path: { app_token }, query: { page_size: 10 } });
    const path = { app_token, table_id: tables.items?.[0]?.table_id };
    expect(path.table_id, '新表没有返回数据表 ID');
    const columns = await read('bitable.fields.list', { path, query: { page_size: 20 } });
    const field = columns.items?.find((item) => item.type === 1)?.field_name;
    expect(field, '未发现可写文本字段');
    const record = await write('bitable.records.create', { path, query: { client_token: uuid() }, body: { fields: { [field]: mark } } });
    const record_id = record.record?.record_id;
    expect(record_id, '没有返回新记录 ID');
    const updated = `${mark} 已更新`;
    const target = { ...path, record_id };
    await write('bitable.records.update', { path: target, body: { fields: { [field]: updated } } });
    const current = await read('bitable.records.get', { path: target });
    expect(JSON.stringify(current.record?.fields?.[field]).includes(updated), '多维表格回读缺少更新标记');
    return '新建记录和字段更新均有回执，回读匹配';
  });
  await test('BASE-02', '文档', '修改并还原多维表格评论权限', () => docPermission(resources.bitable, 'bitable'));
  await test('CAL-02', '任务与日历', '创建私有空闲日程、更新并清理', async () => {
    const calendar_id = need(state.calendar, '本人主日历');
    const start = Math.floor(Date.now() / 1000) + 7 * 86400;
    const timing = (time) => ({ timestamp: String(time), timezone: 'Asia/Shanghai' });
    const body = { summary: mark, start_time: timing(start), end_time: timing(start + 300),
      visibility: 'private', free_busy_status: 'free', need_notification: false };
    const created = await write('calendar.events.create', { path: { calendar_id }, query: { idempotency_key: uuid() }, body });
    const event_id = created.event?.event_id;
    expect(event_id, '创建日程缺少 ID');
    const path = { calendar_id, event_id };
    resources.calendarEvent = event_id;
    try {
      const summary = `${mark} 已更新`;
      await write('calendar.events.patch', { path, body: { summary, need_notification: false } });
      const detail = await read('calendar.events.get', { path });
      expect(detail.event?.summary === summary, '日程回读标题不一致');
    } finally {
      await write('calendar.events.delete', { path, query: { need_notification: false } });
      delete resources.calendarEvent;
    }
    return '回读新标题，测试日程清理成功';
  });
  return { runId, mode, results, resources, delivery: Object.keys(sent) };
}
