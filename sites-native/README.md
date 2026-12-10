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

只需要读取聊天截图里的文字时，用 `feishu_read` 调用 `im.messages.resources.download`，提供同一附件的 `message_id` 和 `file_key`，设置 `query.type` 为 `image`、`body.delivery` 为 `ocr`。站点沿用读取消息的身份获取图片，再调用已授权的飞书图片识别接口，返回 `data.text_list`。飞书基础 OCR 要求输入图片小于 5 MB。需要看原图或传输原件时，显式使用 `body.delivery=attachment`。[飞书图片文字识别 API](https://open.feishu.cn/document/server-docs/ai/optical_char_recognition-v1/basic_recognize)

原件和聊天图片按流传输，站点最多接收单件 100 MiB。飞书消息资源接口也会校验文件大小。需要一份完整附件时传 `body.delivery=attachment`。整件传输被客户端中断时，使用 `delivery=part`。从 `byte_offset=0` 开始，按 `next_byte_offset` 获取下一段，直到其为 null。按偏移拼接二进制原件并核对总字节数。每段默认 1 MiB，`byte_length` 可指定更长的流式范围，仍受整件文件上限约束。按 MCP 内容块的类型读取段信息和二进制，飞书未提供总大小时，段信息可能在二进制块之后。客户端接收中断时，可以减小 `byte_length` 后重试同一段。Office 和文本的站内解析支持 24 MB 以内的输入，提取结果按页返回。[飞书消息资源接口](https://open.feishu.cn/document/server-docs/im-v1/message/get-2)

默认读取聊天附件可返回图像，或以纯文本提取 TXT、CSV、DOCX、XLSX、PPTX 的内容。按返回的 next_offset 继续读取。分析模式不会自动发送文件。使用 body.delivery=preview 获取归当前所有者使用的 8 分钟链接，可在浏览器查看图片、PDF 和文本；其他格式可下载。扫描页面和 PDF 正文暂未实现服务端提取。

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
