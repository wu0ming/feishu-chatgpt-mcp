const element = (id) => document.getElementById(id);
const statusButton = element('refresh-status');
const testButton = element('run-test');
const logButton = element('refresh-logs');
const logFilter = element('log-filter');
const checkedAt = element('checked-at');
const testFeedback = element('test-feedback');
const logFeedback = element('log-feedback');
const testSteps = [...document.querySelectorAll('.checks li')];
const dateTime = new Intl.DateTimeFormat('zh-CN', {
  month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
});
const kinds = { read: '读取操作', write: '写入操作', upload: '附件上传', status: '授权状态', catalog: '操作目录', test: '联通测试', other: '其他调用' };
const stageLabels = { site_relay: 'Site 转发', attachment_input: '附件入参', attachment_download: '附件下载',
  receive_bytes: '接收二进制', validation: '文件校验', authorize: '飞书鉴权', recipient: '收件人确认',
  feishu_upload: '飞书上传', feishu_send: '飞书发送', server: '服务端处理' };

function diagnosis(details) {
  if (!details?.stage) return '';
  const http = details.upstream_http_status ?? details.http_status;
  return [stageLabels[details.stage] ?? details.stage, http != null ? `HTTP ${http}` : null,
    details.provider_code != null ? `飞书码 ${details.provider_code}` : null,
    details.request_id ? `编号 ${details.request_id.slice(0, 8)}` : null].filter(Boolean).join(' · ');
}
const identities = { tenant: '应用身份', user: '用户身份' };
const outcomes = {
  ok: '通过', configuration: '转发配置缺失', relay_auth: '转发鉴权失败', unreachable: '服务不可达',
  protocol_error: 'MCP 响应异常', user_auth: '用户需要授权', denied: '权限拦截',
  operation_failed: '飞书检查失败', skipped: '未执行',
};

function timeLabel(time) {
  return Number.isFinite(time) ? dateTime.format(time) : '—';
}

async function fetchJson(path, options) {
  const response = await fetch(path, { cache: 'no-store', ...options });
  if (response.status === 401 || response.status === 403 || response.redirected) throw new Error('请登录此 Site 的所有者账号');
  if (!response.ok) throw new Error('暂时无法读取，请重试');
  return response.json();
}

function showMetric(id, state, badge, value, detail) {
  const card = element(id);
  const label = card.querySelector('[data-field="badge"]');
  label.dataset.state = state;
  label.textContent = badge;
  card.querySelector('[data-field="value"]').textContent = value;
  card.querySelector('[data-field="detail"]').textContent = detail;
}

function showStatus({ runtime, connection, tenant, user, checkedAt: time, relayAvailable }) {
  element('settings-link').hidden = runtime !== 'chatgpt-sites-worker';
  element('relay-link').hidden = !relayAvailable;
  element('relay-hero').hidden = !relayAvailable;
  const connected = connection.outcome === 'ok';
  showMetric('cloud-card', connected ? 'ok' : 'bad', connected ? '已连通' : '异常',
    connected ? `${connection.ms} ms` : '—', connected ? `MCP ${connection.protocol}` : outcomes[connection.outcome]);
  showMetric('tenant-card', tenant?.ready ? 'ok' : tenant ? 'bad' : '',
    tenant?.ready ? '可用' : tenant ? '检查未通过' : '未确认', tenant?.scopes ?? '—',
    tenant?.ready ? '当前授权权限条目' : '检查应用令牌和权限白名单');
  const batches = user?.batches?.filter((batch) => batch.authorized ?? (batch.status === 'authorized' && batch.missing === 0)).length ?? 0;
  const complete = user?.ready && user.scopes === user.expected && user.batches.length > 0 && batches === user.batches.length;
  showMetric('user-card', complete ? 'ok' : user ? 'warning' : '',
    complete ? '已授权' : user?.ready ? '部分授权' : '未确认',
    user?.expected == null ? '—' : `${user.scopes ?? 0} / ${user.expected}`,
    user?.batches?.length ? `已完成 ${batches} / ${user.batches.length} 批授权` : '已保存的用户授权');
  checkedAt.textContent = `最后检查 ${timeLabel(time)}`;
}

function setButtonsBusy(busy) {
  statusButton.disabled = busy;
  testButton.disabled = busy;
}

async function refreshStatus() {
  setButtonsBusy(true);
  checkedAt.textContent = '正在检查连接';
  try {
    showStatus(await fetchJson('/api/status'));
  } catch (error) {
    checkedAt.textContent = error.message;
    showMetric('cloud-card', 'bad', '未确认', '—', '状态读取失败');
    showMetric('tenant-card', '', '未确认', '—', '应用授权未检查');
    showMetric('user-card', '', '未确认', '—', '用户授权未检查');
  } finally {
    setButtonsBusy(false);
  }
}

function showSteps(checks, waitingText) {
  testSteps.forEach((step, index) => {
    const check = checks[index];
    step.dataset.state = !check || check.outcome === 'skipped' ? '' : check.outcome === 'ok' ? 'ok' : 'bad';
    step.querySelector('.step-result').textContent = check
      ? [outcomes[check.outcome], check.ms === undefined ? null : `${check.ms} ms`].filter(Boolean).join(' · ')
      : waitingText;
  });
}

async function runTest() {
  setButtonsBusy(true);
  testButton.textContent = '测试中…';
  showSteps([], '测试中');
  testFeedback.hidden = false;
  testFeedback.textContent = '正在检查三个环节。';
  try {
    const result = await fetchJson('/api/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    showStatus(result);
    showSteps(result.checks);
    const passed = result.checks.every((check) => check.outcome === 'ok');
    testFeedback.textContent = `${passed ? '联通正常。' : '有步骤未通过，请查看上方结果。'}${result.logged ? '' : '本次测试未能写入日志。'}`;
    await loadLogs();
  } catch (error) {
    showSteps([], '结果未确认');
    testFeedback.textContent = error.message;
  } finally {
    setButtonsBusy(false);
    testButton.textContent = '运行只读测试';
  }
}

function renderLog(entry) {
  const row = document.createElement('tr');
  const values = [timeLabel(entry.time_ms), kinds[entry.kind] ?? '其他调用', identities[entry.identity] ?? '—', null, `${entry.duration_ms} ms`];
  for (const value of values) {
    const cell = row.insertCell();
    if (value !== null) {
      cell.textContent = value;
    } else {
      const badge = document.createElement('span');
      badge.className = 'pill';
      badge.dataset.state = entry.outcome === 'ok' ? 'ok' : 'bad';
      badge.textContent = entry.outcome === 'ok' ? '成功' : outcomes[entry.outcome] ?? '失败';
      cell.append(badge);
      if (entry.stage) {
        const detail = document.createElement('small');
        detail.className = 'log-diagnosis';
        detail.textContent = diagnosis(entry);
        if (entry.request_id) detail.title = entry.request_id;
        cell.append(detail);
      }
    }
  }
  return row;
}

const imageInput = element('image-files');
const imageButton = element('send-images');
const imageResults = element('image-results');
const imageFeedback = element('image-feedback');
let imageItems = [];

function renderImages(busy = false) {
  const pending = imageItems.filter((item) => item.state === 'ready' || item.state === 'failed');
  imageInput.disabled = busy;
  imageButton.disabled = busy || pending.length === 0;
  imageButton.textContent = busy ? '发送中…' : pending.some((item) => item.state === 'failed') ? '重试未发送的附件' : '发送到我的飞书';
  imageResults.hidden = imageItems.length === 0;
  imageResults.replaceChildren(...imageItems.map((item) => {
    const row = document.createElement('li');
    const filename = document.createElement('span');
    const label = document.createElement('span');
    filename.textContent = item.file.name;
    label.textContent = item.label;
    row.dataset.state = item.state;
    row.append(filename, label);
    return row;
  }));
}

async function sendImageRequest(path, body, contentType, name) {
  const headers = { 'Content-Type': contentType };
  if (name) headers['X-Upload-Name'] = encodeURIComponent(name);
  const response = await fetch(path, { method: 'POST', body,
    cache: 'no-store', headers });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || response.redirected) {
    if (response.status === 401 || response.redirected) throw new Error('请重新登录私有站点。');
    throw new Error([diagnosis(result.details), result.details?.provider_message || result.error || '请求失败，请重试。'].filter(Boolean).join('。'));
  }
  return result;
}

imageInput.addEventListener('change', () => {
  imageItems = [...imageInput.files].map((file) => {
    const document = /\.(?:html?|pdf|docx|xlsx|pptx|zip|csv|txt)$/i.test(file.name);
    const supported = document || /\.(?:png|jpe?g|webp|gif)$/i.test(file.name);
    const max = document ? 30 : 10;
    const valid = supported && file.size > 0 && file.size <= max * 1_000_000;
    return { file, document, state: valid ? 'ready' : 'invalid',
      label: valid ? '待发送' : !supported ? '文件格式不受支持' : `文件为空或超过 ${max} MB` };
  });
  imageFeedback.hidden = true;
  renderImages();
});

imageButton.addEventListener('click', async () => {
  renderImages(true);
  imageFeedback.hidden = false;
  imageFeedback.textContent = '正在处理选中的附件。';
  for (const item of imageItems) {
    if (item.state !== 'ready' && item.state !== 'failed') continue;
    try {
      if (!item.resource) {
        item.label = '正在上传';
        renderImages(true);
        const field = item.document ? 'file_key' : 'image_key';
        const data = await sendImageRequest(item.document ? '/api/files' : '/api/images', item.file, 'application/octet-stream', item.file.name);
        if (!data[field]) throw new Error('未收到飞书的上传凭据。');
        item.resource = { [field]: data[field] };
      }
      item.label = '正在发送';
      renderImages(true);
      const { sent } = await sendImageRequest('/api/send-image', JSON.stringify(item.resource), 'application/json');
      if (!sent) throw new Error('飞书发送暂未确认。');
      item.state = 'sent';
      item.label = '已发送';
    } catch (error) {
      item.state = 'failed';
      item.label = error.message;
    }
    renderImages(true);
  }
  const sent = imageItems.filter((item) => item.state === 'sent').length;
  imageFeedback.textContent = `已发送 ${sent} / ${imageItems.length} 个附件。`;
  renderImages();
  await loadLogs();
});

let logRequest = 0;
async function loadLogs() {
  const current = ++logRequest;
  const filter = logFilter.value;
  logButton.disabled = true;
  logFeedback.textContent = '正在读取日志';
  try {
    const data = await fetchJson(`/api/activity?result=${filter}`);
    if (current !== logRequest) return;
    element('log-rows').replaceChildren(...data.entries.map(renderLog));
    logFeedback.textContent = data.entries.length ? `显示最近 ${data.entries.length} 条记录` :
      filter === 'failed' ? '当前保留范围内没有失败记录。' : '暂无调用记录。可先运行一次联通测试。';
  } catch (error) {
    if (current !== logRequest) return;
    element('log-rows').replaceChildren();
    logFeedback.textContent = `日志读取失败。${error.message}`;
  } finally {
    if (current === logRequest) logButton.disabled = false;
  }
}

statusButton.addEventListener('click', refreshStatus);
testButton.addEventListener('click', runTest);
logButton.addEventListener('click', loadLogs);
logFilter.addEventListener('change', loadLogs);
refreshStatus();
loadLogs();

const fragment = new URLSearchParams(location.hash.slice(1));
const previewTicket = fragment.get('preview');
const driveTicket = previewTicket || fragment.get('download');
if (driveTicket && /^[A-Za-z0-9_-]{39,14000}$/.test(driveTicket)) {
  const panel = element('download');
  element('drive-download-ticket').value = driveTicket;
  panel.hidden = false;
  history.replaceState(null, '', location.pathname + location.search);
  panel.scrollIntoView({ block: 'center' });
  if (previewTicket) element('drive-download-ticket').form.requestSubmit();
}
