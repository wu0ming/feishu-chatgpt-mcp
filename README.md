# 飞书 MCP for ChatGPT

通过私有 ChatGPT 插件调用飞书，在手机或电脑上查询任务、日历和消息，直接读写白名单支持的飞书资源。

**默认部署使用 [ChatGPT Sites 原生版](sites-native/README.md)。** 准备一个中国版飞书自建应用和能发布私有 MCP 的 ChatGPT Sites 账号。Sites Worker 直接调用飞书 HTTP API，D1 保存加密的 OAuth 授权和按账号隔离的调用记录。私有控制台提供联通测试、授权管理、日志和附件直发。

```mermaid
flowchart LR
  A["ChatGPT"] --> B["私有 Sites MCP 与控制台"]
  B --> C["飞书开放平台"]
  B --> D["Sites D1"]
```

下文的 Cloud Run 部署供兼容与回滚使用。

## Cloud Run 兼容版架构

![飞书 MCP 云端架构图，展示从 ChatGPT 到飞书的调用链、身份授权和按需启动](docs/feishu-mcp-architecture.png)

<details>
<summary>查看 Mermaid 架构图</summary>

```mermaid
flowchart LR
  A["手机 / 电脑 ChatGPT"] --> B["私有 Sites MCP"]
  B --> C["Cloud Run"]
  C --> D["官方 Lark CLI → 飞书"]
  C --> E["Firestore 加密授权"]
  C --> F["Secret Manager"]
```

</details>

## 项目结构

| 路径 | 用途 |
| --- | --- |
| [sites-native/](sites-native/) | Sites Worker、原生 OAuth 存储、控制台和发布测试 |
| [backend/](backend/) | 两个版本共享的接口目录、权限和消息模块，以及 Cloud Run 兼容服务 |
| [chatgpt-site/](chatgpt-site/) | 私有 MCP 插件入口、运维控制台和站点配置模板 |
| [skills/feishu-workflow/](skills/feishu-workflow/) | 飞书工作流 Skill 与场景示例 |
| [deploy-cloud-run.ps1](deploy-cloud-run.ps1) | 构建并部署后端 |
| [backend/catalog/document-operations.json](backend/catalog/document-operations.json) | 在线文档补充操作及所需权限 |
| [backend/scope-allowlist.json](backend/scope-allowlist.json) | 分别配置应用和用户身份的权限白名单 |

后端按飞书身份、具体接口和实际授权范围校验每次调用。仓库内的默认清单包含 306 项应用权限和 300 项用户权限。部署新应用时，先按实际需求缩小清单，再让飞书后台使用同一份权限配置。

## 任务与日历

用 `user` 身份调用 `task.tasks.list` 和 `task.tasks.get` 查询任务。用 `task.tasks.create_v1` 新建个人任务，用 `task.tasks.complete` 完成选定任务。写入沿用现有的 `task:task` 权限，详情使用同一任务 GUID 回读。日历支持定位主日历、创建日程、修改并回读已授权的日程。 [任务工作流示例](skills/feishu-workflow/references/workflows.md#新建或完成我的任务)

## 读取与编辑在线文档

在 ChatGPT 中选择飞书 MCP，提供飞书链接和目标范围。助手用 `feishu_list_operations` 查看可用接口、身份和参数，再用 `feishu_read` 或 `feishu_write` 操作。读取或编辑个人可访问的资源时使用 `user` 身份。

| 资源 | 常用操作 |
| --- | --- |
| 电子表格 | 查询工作表及网格范围，按 A1 范围读取单元格。写入单个或多个区域，追加行，设置样式或调整子表 |
| 飞书文档 | 读取纯文本、富文本块或子块。新建文档、插入内容、修改指定块，支持 Markdown 或 HTML 转换为文档块 |
| 多维表格 | 查询数据表、视图、字段与记录，新建数据表和字段，单条或批量新增、更新记录 |
| 知识库 | 解析节点及底层资源类型，读取或编辑对应的文档、表格或幻灯片，支持更新节点标题 |
| 飞书幻灯片 | 通过飞书的 XML 接口读取和创建演示文稿，按页读取、添加或替换 |
| 思维笔记 | 读取和新增节点，当前默认授权未开放已有节点编辑 |

普通电子表格链接里的 `sheet` 是工作表 ID。例如 `sheet_id!A1:D20` 表示特定工作表的一块区域。大型表格分段读取。编辑前定位具体单元格、文档块或记录，编辑后回读核对。同一用户身份还需要具备目标文档层面的编辑权限。[工作流示例](skills/feishu-workflow/references/workflows.md)

## 读取个人聊天与会议

在 ChatGPT 选择飞书 MCP。用 `feishu_list_operations` 查可用操作，用 `feishu_read` 按 `user` 身份读取。

| 场景 | 可用操作 |
| --- | --- |
| 查私聊、群聊与话题 | `contact.users.search` 定位联系人，`im.chat_p2p.batch_query` 找到与其的一对一会话。用 `im.chats.list`、`im.chats.search` 定位会话，`im.messages.list` 读会话历史和话题回复。用 `im.messages.search` 搜消息，再按 ID 回读正文 |
| 查飞书妙记 | `minutes.minutes.search` 查妙记和跳转入口，`minutes.minutes.artifacts` 读已生成的逐字稿、关键词、摘要、章节和待办 |
| 查历史会议与纪要 | `vc.meetings.search` 搜已结束的会议。已有纪要 ID 时，可用 `vc.notes.get`、`vc.notes.unified_transcript` 读取 |

仓库默认清单缺少飞书邮箱读取、直接获取会议录制链接和原始视频下载的权限。如飞书返回妙记链接，可在飞书内打开，访问权限由飞书校验。具体用法见 [工作流示例](skills/feishu-workflow/references/workflows.md)。

## 私有运维控制台

打开私有 Site 首页检查后端状态、飞书授权、连通测试和近期调用，也可以从设备选择附件并发送至当前绑定账号。控制台使用 Sites 的 D1 数据库保存最近 30 天、最多 500 条调用状态，记录类型、身份、响应时间和诊断编号等，不保存消息正文、文件内容或令牌。

## 下载云空间文件与导出

向 ChatGPT 提供飞书链接、所需文件或导出格式。MCP 返回短时链接，使用同一账号打开私有 Site，点击「下载文件」。文件流经私有站点转发到设备，转发服务不把文件写入磁盘。

| 资源 | 下载方式 |
| --- | --- |
| 普通上传文件 | 原件下载，支持按上传文件历史版本号下载 |
| 文档素材 | 从文档或记录读取素材标识，再下载图片与附件 |
| 飞书文档 | 导出 DOCX、PDF，新版文档还可以导出 Markdown |
| 电子表格 | 导出 XLSX 或指定工作表的 CSV |
| 多维表格 | 导出 XLSX、指定数据表的 CSV 或 BASE，支持仅导出结构 |
| 飞书幻灯片 | 导出 PPTX 或 PDF |
| 知识库附件与文档 | 解析节点后，按底层资源类型下载或导出 |

下载需要飞书授予当前身份的资源权限。服务端目录提供文件与素材下载，以及创建导出任务、查询结果和下载产物。文件夹整体打包与思维笔记原格式导出可在飞书客户端操作。[导出和下载调用顺序](skills/feishu-workflow/references/workflows.md#下载云空间文件和导出在线文档)

## 以用户身份发送消息

使用 `feishu_write` 调用 `im.messages.create`，指定 `identity: "user"`。个人用确认后的 `open_id`，群聊用 `chat_id`，按对应类型设置 `query.receive_id_type`。传 `body.receive_id` 和要发送的文本、富文本、卡片 JSON 或聊天附件键。飞书按授权用户与目标会话的权限校验发送，检查返回的 `message_id` 作为回执。同一笔发送重试时使用原 `uuid`。[消息与私聊工作流](skills/feishu-workflow/references/workflows.md#以我的身份发送消息卡片或附件)

## 发送附件

在 ChatGPT 里选中飞书 MCP 并附上源文件。`feishu_upload_image` 处理 PNG、JPG、WebP 和 GIF，单张最多 10 MB。`feishu_upload_file` 处理 HTML、PDF、DOCX、XLSX、PPTX、ZIP、CSV 和 TXT，单个最多 30 MB。两个工具使用 ChatGPT 的 HTTPS 附件引用下载文件，支持 `oaiusercontent.com` 子域名和带单文件只读签名的 Azure Blob 地址。对于使用 `/mnt/data/...` 的旧调用，工具返回附件入参错误和可用的上传方式。

附件上传由飞书应用身份完成。机器人消息使用 `feishu_write`、`im.messages.create` 和 `tenant` 身份。文本传 `msg_type: "text"` 和 `text`，卡片传 `msg_type: "interactive"` 和 `content`，图片或文件传一个 `image_key` 或 `file_key`。机器人消息的收件人固定为完成当前应用 OAuth 的飞书账号。同一条文本或卡片消息重试时沿用原 `uuid`。已部署控制台的实例也可以让用户直接选择设备里的文件。失败响应包含出错阶段、请求编号和可用的飞书状态码，便于对应运行日志。

## 实际环境验收

2026 年 12 月 10 日用绑定账号的飞书自聊验证大附件。ChatGPT 网页版收到一个完整的 29,000,000 字节原件，在会话中计算的 SHA-256 与生成样本一致。Codex 连接器单次读取同一文件时中断，使用 `delivery=part` 分 7 段取回后，每个字节都与样本一致。本地另以 100 MiB 合成文件验证了站点传输上限和截断检测。本次自动化测试 **21/21 项通过**。[附件接口与大小限制](sites-native/README.md)

分段接口也已改为流式传输。单段与整件共用 100 MiB 的站点上限，省略 `byte_length` 时默认仍为 1 MiB。Codex 连接器通过线上 Site 一次收到 5,950,000 字节，内容与飞书自聊样本逐字节一致。该连接器请求 6 MiB 单段时仍有传输中断，可缩小分段重试。新增回归测试以约 29 MB 的流式分段核对 SHA-256，完整测试共 **22/22 项通过**。

2026 年 12 月 9 日在私有 ChatGPT Sites 环境验证。首轮全套验收有 27 项通过，任务新建与完成是唯一缺项。补齐后在 Sites v13 用现有授权定向复验通过。两轮合计 **28/28 项通过**。开发环境的自动化测试 **16/16 项通过**。

| 范围 | 用例数 | 实测结果 |
| --- | ---: | --- |
| 授权 | 2 | 用户与机器人身份均就绪，沿用各自的现有授权 |
| 消息与附件 | 12 | 自聊历史可读，静默读取前后均为未读。两种身份分别成功发送文本、卡片、图片和文件。图片和普通文件的直传字节与合成样本一致 |
| 在线文档 | 7 | 文档、电子表格和多维表格均通过写入与回读。三类样本的评论权限修改后均恢复原值。Markdown 导出正文匹配 |
| 任务与日历 | 4 | 任务列表和详情可读。新建任务后回读确认从未完成变为已完成。本人主日历可读，测试日程创建、更新后已清理 |
| 妙记、会议与知识库 | 3 | 读到实际妙记逐字稿和关键词，历史会议和知识库空间列表可读 |

发送与写入用例使用绑定账号自己的会话和新建的测试资源。权限结果以测试样本上的实际回读为准。[可复跑的验收脚本](sites-native/live-acceptance.js)

在连接了 Sites MCP 的工具环境中加载脚本的 `runFeishuAcceptance`。将 `call(name, args)` 接到该插件的 `connection_status`、`list_operations`、`read` 和 `write` 工具，传入自己的显示名 `subject` 和唯一的 `qa-` 开头的 `runId`。`mode: "read"` 运行只读部分。`mode: "live"` 运行写入用例，附件检查需要已上传的合成样本，Markdown 检查需要验证私有下载内容的回调。只复验任务时可用 `only: ["CHAT-01", "TASK-02"]`。

## 本地验证

使用 Node.js 22 或更新版本。测试使用临时凭据。

```powershell
Push-Location backend
npm ci --ignore-scripts
npm test
Pop-Location
npm ci --prefix sites-native
node sites-native/build.mjs
node --test sites-native/worker.test.mjs sites-native/document-content.test.mjs
node chatgpt-site/build.mjs
node --check chatgpt-site/dist/server/index.js
node --test chatgpt-site/dashboard.test.mjs
```

测试校验仓库自带清单的文件摘要、身份权限边界、HTTP 认证和未授权调用。替换清单后，请在 [server.test.mjs](backend/server.test.mjs) 更新对应的预期数量和摘要。官方接口目录由上游清单校验。补充操作同样受权限白名单限制。控制台测试覆盖状态探测、附件转发和活动记录。

## Cloud Run 兼容部署

### 1. 准备 Google Cloud 和飞书

1. 准备有 Billing 的 Google Cloud 项目，启用 `run.googleapis.com`、`artifactregistry.googleapis.com`、`cloudbuild.googleapis.com`、`firestore.googleapis.com` 和 `secretmanager.googleapis.com`。
2. 在所选区域创建名为 `feishu-mcp` 的 Docker 镜像仓库，在同一区域创建 Firestore Native 的 `(default)` 数据库。创建 `feishu-mcp-runtime` 服务账号，授予该账号项目内的 `roles/datastore.user`。构建身份需要能写入这个镜像仓库。运行脚本的账号还需要能部署 Cloud Run 并使用该服务账号。
3. 在 Secret Manager 建立下列密钥，为运行身份逐个授予 `roles/secretmanager.secretAccessor`，并添加可用版本。

| Secret Manager 条目 | 值 |
| --- | --- |
| `feishu-app-secret` | 对应飞书自建应用的 App Secret |
| `mcp-site-relay` | 随机 32 字节，编码为 64 字符小写十六进制，与私有 Site 共用 |
| `mcp-operator` | 独立的随机 32 字节，编码为 64 字符小写十六进制，用于运营接口 |
| `feishu-token-encryption` | 独立的随机 32 字节，编码为 64 字符小写十六进制，用于 Firestore 令牌加密 |

4. 对照权限清单，核对飞书自建应用已发布的应用与用户权限。通过 Secret Manager 录入部署凭据。轮换令牌加密密钥前，先安排已有令牌的迁移或重新授权。
5. 在 PowerShell 中运行部署脚本，将输出的 Cloud Run 地址记下。默认区域是 `us-central1`，可用 `-Region` 指定。后端按请求计费，实例数为 0 到 1。

```powershell
./deploy-cloud-run.ps1 -ProjectId '<google-project-id>' -FeishuAppId '<cli_app_id>'
```

需要费用提醒时，在 Cloud Billing 的 **Budgets & alerts** 为此项目单独建立预算和邮件阈值。

### 2. 完成飞书用户授权

使用部署输出的 Cloud Run 域名。在本地终端加载运营凭据，Cloud Run 向飞书交换令牌并加密保存至 Firestore。

```powershell
$projectId = '<google-project-id>'
$backend = 'https://<your-cloud-run-host>'
$operator = (gcloud secrets versions access latest --secret=mcp-operator --project=$projectId).Trim()
$headers = @{ Authorization = "Bearer $operator" }
Invoke-RestMethod -Method Post -Uri "$backend/admin/audit" -Headers $headers
```

确认两种身份的 `missing` 和 `extra` 均为空，再依次处理批次 1 和 2。授权 URL 短时有效，请用同一个飞书账号打开并确认。手机可通过飞书客户端链接进入授权页。[飞书 AppLink 文档](https://open.feishu.cn/document/uAjLw4CM/uYjL24iN/mobile-app)

```powershell
$batch = 1 # 完成后改成 2
Invoke-RestMethod -Method Post -Uri "$backend/admin/authorize/$batch" -Headers $headers
# 在飞书确认后，执行一次。若仍 pending，等几秒重试。
Invoke-RestMethod -Method Post -Uri "$backend/admin/complete/$batch" -Headers $headers
Invoke-RestMethod -Method Post -Uri "$backend/admin/status" -Headers $headers
```

当 `/admin/status` 返回 `ready: true` 时，确认 `scopes` 达到本次预期，且两批的 `missing` 均为 0。后端在使用令牌时检查是否需要续期。也可调用 `POST /admin/refresh/1` 或 `POST /admin/refresh/2` 验证刷新。

### 3. 发布私有 ChatGPT 入口

1. 创建一个仅所有者可访问的 ChatGPT Site。在 Site 源码仓库的根目录准备 `chatgpt-site/` 中的文件，并把 `backend/protocol.mjs` 复制为同目录的 `protocol.mjs`。
2. 将 `.openai/hosting.example.json` 复制为该 Site 源码的 `.openai/hosting.json`，填入新 Site 的项目 ID，保留 `DB` 数据库绑定与 `drizzle/` 数据库迁移文件。在 Site 工作区执行 `node build.mjs`。
3. 在 Site 生产环境配置 `FEISHU_BACKEND` 为实际 Cloud Run HTTPS 地址加 `/mcp`，把 `SITE_RELAY_TOKEN` 作为加密变量填入与 Secret Manager 相同的转发密钥，再私有发布启用了 MCP 的站点。
4. 在手机或电脑的 ChatGPT 中选择该插件，可以先问「以用户身份读取飞书任务列表，最多 5 条，只告诉我条数」。

### 4. 验收连接

- 私有站点的 `/backend-status` 应返回 `ready: true` 和协议版本。
- 直接访问 Cloud Run 的 `/mcp` 时，缺少正确的转发凭据应返回 HTTP 401。
- 在 ChatGPT 中用用户身份发起一次只读查询，确认从插件入口到飞书的整条链路。测试写入时可使用自己创建的私密临时资源，回读后清理。

## 上游

官方 [Lark CLI v1.0.100](https://github.com/larksuite/cli/releases/tag/v1.0.100) 固定在提交 `ac22a60a23d66c37d43a7ec6d9e99b99a4320356`。容器构建校验 Linux 二进制的 SHA-256，接口目录沿用上游快照。上游 MIT 许可见 [licenses/lark-cli-MIT.txt](licenses/lark-cli-MIT.txt)。
