# 飞书 MCP · Sites 原生版

原生版在 ChatGPT Sites Worker 内运行 MCP，复用仓库的权限白名单、接口目录、飞书授权流程和附件处理。用户身份使用当前应用完成两批授权，每批的刷新令牌单独保存。应用身份先核对飞书开放平台实际授予的权限。

## 用通用入口使用飞书 API

先用 `feishu_list_operations` 按身份、业务前缀或英文关键词发现操作，再以相同的操作名调用 `feishu_read` 或 `feishu_write`。例如以用户身份发消息，可查 `prefix: "im.messages.create"`、`identity: "user"`，核对 `receive_id_type`、收件人和 JSON 内容后使用写入工具。[飞书发送消息 API](https://open.feishu.cn/document/uAjLw4CM/ukTMukTMukTM/reference/im-v1/message/create)

| 层 | 所在位置 | 更新方式 |
| --- | --- | --- |
| 飞书 HTTP 请求 | `feishu-http.mjs` | 普通 JSON 业务共用路径参数、查询参数、请求体及响应处理 |
| 接口定义 | `backend/catalog/` | 复用固定版本的官方 Lark CLI 接口目录。补充普通接口时登记方法、路径、身份、权限、风险与字段，然后重建 |
| 授权 | `backend/scope-allowlist.json` 与飞书开放平台 | 接口需要的新权限由部署者在飞书应用中发布，用户身份按需续授权 |
| 使用方法 | [飞书工作流 Skill](../skills/feishu-workflow/SKILL.md) | 记录业务顺序、参数示例和回读方法。Site MCP 同时把通用规则传给会话 |

Worker 使用原生 `fetch` 调用和官方 Node.js SDK 相同的飞书端点。部署包不依赖 Node.js SDK，也不需要启动 Lark CLI。SDK 能简化类型和请求封装。哪些调用能暴露给 ChatGPT、以什么身份执行及可访问哪些资源，由接口目录和飞书授权决定。文件上传、流式下载与多步业务复用相应处理逻辑。[飞书官方 Node.js SDK](https://github.com/larksuite/node-sdk)

```mermaid
flowchart LR
  ChatGPT["ChatGPT 私有 MCP"] --> Worker["Sites Worker"]
  Console["私有站点控制台"] --> Worker
  Worker -->|"固定接口、HTTPS"| Feishu["飞书开放平台"]
  Worker -->|"加密的 OAuth 令牌与刷新锁"| D1["Sites D1"]
  Secrets["Sites 加密变量"] --> Worker
```

## 本地构建与发布

用 Node.js 22 或更新版本，在仓库根目录执行。

```powershell
npm ci --prefix sites-native
node sites-native/build.mjs
node --test sites-native/worker.test.mjs
```

构建时校验并编入固定接口目录，输出 `dist/server/index.js`。创建独立的私有 Site，把 [hosting.example.json](hosting.example.json) 复制到 Site 源码根目录的 `.openai/hosting.json` 并填上项目 ID。源码包含 `drizzle/` 下的 D1 迁移，发布时由 Sites 应用。

通过 Sites 的环境变量设置界面配置 `FEISHU_APP_ID`、`FEISHU_APP_SECRET`、`TOKEN_ENCRYPTION_KEY`。后两项设为加密变量。令牌密钥使用独立的 32 字节随机值，以 64 位小写十六进制表示。同一个飞书自建应用可以复用 App ID 和 App Secret。在控制台用同一飞书账号授权，以实际返回的权限补足缺口。选中已保存的批次，通过「测试续期」检查飞书是否发回新的凭证。

## 验收

1. `/healthz` 返回 Worker 类型、MCP 版本、D1 绑定和已载入目录的接口数量。
2. 私有控制台检查两种身份并校对权限。发布创建的同名 ChatGPT 插件调用 `feishu_connection_status`，随后以用户身份查询任务或指定的会话。
3. 创建一份专用测试文档，写入唯一标记后回读。测试文档保留在原作者的飞书空间，便于核验。
4. 上传一张测试 PNG 和一个接近 30 MB 的合成聊天文件，核对 Feishu 返回的附件键。用云空间测试文件回读流式下载，比较字节数和 SHA-256。ChatGPT 对话附件与控制台上传走不同入口，应分别验收。

聊天图片和聊天文件的应用上限为 10 MB 和 30 MB。云盘下载流式转发，短时下载链接绑定访问该 Site 的 ChatGPT 用户。私有控制台提供分步联通测试、本地多附件直发和调用日志。调用日志按站点用户隔离，保留最近 30 天、最多 500 条最小运行信息。授权与验收工具位于 `/settings`。当前目录里的操作范围以仓库白名单为准，需长期保留文件时可直接使用飞书云空间。


## 私有会话中转站

站点首页 `/` 即为中转站（`/relay` 同样可用）。顶部联通状态可悬停或点击展开；原控制台仍可在 `/console` 访问。可切换两路预设会话、合并时间线、浏览历史与仅附件视图、复制消息正文、直接下载聊天附件原件，并以同一已授权飞书用户向选定会话发送文本、文件或图片。打开页面时先读取 D1 保存的最近一次同步快照，并同时获取实时消息；之后仅在页面打开期间自动刷新。每个账号、每个预设会话在 D1 独立保存最新一页消息及附件元信息（最多 30 条），使用已有独立密钥加密，失败不覆盖有效快照。附件文件原件不缓存，点击时仍由飞书实时下载；浏览器不持久存储消息正文。

部署者在 Sites 的运行时设置中配置以下私有变量，所有值均应设为秘密；不要将真实账户、会话 ID 或消息正文提交到公开仓库。

| 变量 | 含义 |
| --- | --- |
| `FEISHU_RELAY_USER_OPEN_ID` | 绑定的飞书用户 open_id |
| `FEISHU_RELAY_HU_CHAT_ID` | 助手会话 chat_id |
| `FEISHU_RELAY_SELF_CHAT_ID` | 自聊会话 chat_id |
| `FEISHU_RELAY_HU_LABEL`、`FEISHU_RELAY_SELF_LABEL` | 两路会话的显示名称（可选） |

中转站仅允许私有 Site 已登录用户，并验证当前用户授权的飞书身份与配置的绑定账号一致；仅可访问固定两路会话。下载前校验消息归属与附件键，写入前确认同源请求及目标会话，沿用现有 OAuth 凭据，不将访问令牌暴露到客户端。

### Insert a real Docs image from Feishu chat
The private MCP operation `docx.images.insert_from_message` runs under existing
Feishu user OAuth. Pass the original message ID and image key, destination
document ID, current revision, 0-based top-level insertion index, and a stable
UUID in `client_token`. Only genuine PNG/JPEG up to 8 MiB are accepted. It
downloads the original referred to by the readable message, creates an empty
Docs image block, uploads a Docs-specific media token, binds that token, and
reads the block back. Never substitute a chat image key for the Docs media token.
If a partial result includes a block ID, read that block before retrying or
removing it. No public image URL or extra credential sharing is needed.
