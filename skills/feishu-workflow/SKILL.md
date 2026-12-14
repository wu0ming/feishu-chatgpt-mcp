---
name: feishu-workflow
description: 通过已连接的飞书 MCP 查询和处理任务及日历，读取与编辑飞书文档、电子表格、多维表格、知识库内容和幻灯片，用授权用户身份读取私聊并发送消息、卡片和附件，下载聊天图片、文件、音视频及富文本附件原件，读取妙记、会议纪要和逐字稿，查找会议回放入口，下载云空间文件、素材及在线文档导出文件，或向绑定账号发送附件。用于选择飞书身份、检查飞书邮箱等能力的授权、控制写入范围、分页和排查失败。Use for Feishu or Lark operations through the connected Feishu MCP.
---

# 飞书工作流

## 选择身份和操作

1. 从用户目标确定资源、操作和范围。用 `feishu_list_operations` 按业务前缀和身份查找。支持关键词的版本可加英文 `keyword`，例如 `send`、`transcript` 或 `spreadsheet`。查看操作的 `identities`、`risk`、`path`、`query`、`body` 及其专用 `tool`。连接状态有疑问时调用 `feishu_connection_status`。
2. 查个人任务、日历和账号可见的数据，优先用 `user`。处理机器人或应用的资源，用 `tenant`。同一资源的定位、读写和校验尽量沿用同一身份。身份选择以该操作的实际目录为准。遇到权限不足时说明缺口，避免换身份试探相同资料。
3. 通过 `feishu_read` 执行目录中的只读操作，通过 `feishu_write` 执行用户授权的写入。有多个可能的目标且结果会受影响时，先向用户确认。更新已有资源时先定位并读取当前内容，再提交指定字段。用户已经明确授权了具体操作和目标时直接执行。
4. 目录分页使用返回的 `nextOffset`。业务接口沿用 `has_more` 和 `page_token` 等实际返回字段。达到用户所需数量、接口明确结束，或游标无进展时停止。返回结果区分已检查范围和剩余范围。

## 按业务执行

- **任务与日历**。先用 `task.tasks.list` 查任务，用 `task.tasks.get` 看详情。以用户身份用 `task.tasks.create_v1` 新建任务。完成前读取指定任务的 `completed_at`，再用 `task.tasks.complete` 将该任务标为完成并回读。任务创建返回的 `task.id` 与详情使用的 `task_guid` 是同一个值。日历写入前定位目标日历，写后回读。
- **在线文档**。优先用用户身份。普通电子表格先查 `sheets.sheets.list`，再按工作表 ID 与 A1 范围用 `sheets.values.get` 读取或按用户指定位置用 `sheets.values.update` 修改。飞书文档先读 `docx.blocks.list` 定位块，用 `docx.blocks.batch_update` 局部修改。多维表格先查 `bitable.tables.list` 和 `bitable.fields.list`，再按记录 ID 与实际字段读写。知识库链接先用 `wiki.spaces.get_node` 取得 `obj_type` 和 `obj_token`，再选择底层接口。幻灯片用 `slides.xml_presentation.` 操作，思维笔记按目录使用 `mindnotes.nodes.`。编辑前确认对象与范围，写后回读。
- **个人聊天记录**。用 `user` 身份读取。已知文件名或关键词时，优先用 `im.messages.search` 定位，按会话名、发送者和时间核对命中，再用返回的 `chat_id` 读最新消息，或按消息 ID 回读。机器人私聊优先走消息关键词，避免把同名群当成私聊。仅有人名时，用 `contact.users.search` 确认 `open_id`，再用 `im.chat_p2p.batch_query` 解析已有的一对一会话。群聊用 `im.chats.list` 或 `im.chats.search` 定位。
- **聊天附件**。普通消息从 `im.messages.list` 的 `data.attachments` 取同一项的 `message_id`、`file_key`、`type` 和可用文件名。合并转发是例外：用 `im.messages.get` 展开，保留当前会话可访问的最外层合并转发消息 ID，从子附件取真实 `file_key`、`type` 和文件名；下载优先用外层消息 ID + 子附件文件键，不要把子消息 ID 直接当下载资源归属。遇到 HTTP 400 / 飞书 234003，先核对合并转发层级和资源归属并用父 ID 修正，不要直接判断为授权不足。按交付目标选下载模式：只读或摘要用 `analyze`，只识字用 `ocr`；编辑文件、保留版式、重算公式、逐字节验证或原件转交时直接取原件，跳过文本预览。宿主能接收整件原始文件时用 `attachment`；整件无法在工作区打开或过往已确认传输受限时，用 `part` 分段重建。如果某段传输中断，缩小 `byte_length` 后从同一个偏移重试。用户需要临时查看用 `preview`，需要浏览器下载用 `link`。参见[模式选择和完整性校验](references/workflows.md#下载聊天附件)。文件夹用 `im.files.folder` 展开。
- **识别聊天图片文字**。当用户只需要读字或从截图提取文字时，沿用下载操作，传 `query.type: "image"` 和 `body.delivery: "ocr"`，从 `data.text_list` 读取飞书的识别结果。需要分析画面时用默认分析方式，需要会话原件时用 `delivery=attachment`。
- **以用户身份发送**。核对发送授权、收件人和内容。实际文件用 `feishu_upload_file` 的文件参数上传，取得 `file_key` 后，用 `feishu_write` 调用 `im.messages.create` 发送到已确认的会话或收件人。指定 `identity: user`，同一笔重试复用 `uuid`。上传键表示上传成功，`message_id` 表示消息发出。发送多份文件或回执不完整时，集中回读目标会话，核对各附件消息和文件名。
- **妙记与会议回放**。用 `minutes.minutes.search` 找妙记，或从用户提供的妙记链接提取 `minute_token`。用 `minutes.minutes.artifacts` 读取实际生成的摘要、待办、章节、关键词和逐字稿。用 `vc.meetings.search` 按条件找历史会议；有 `note_id` 时用 `vc.notes.get` 和 `vc.notes.unified_transcript` 读取会议纪要及逐字稿。会议页面和妙记回放入口分开标注。仅当飞书返回可播放的妙记链接时提供该入口。当前授权无法通过会议录制接口获取文件链接或下载原始视频。
- **飞书邮箱**。先看目录是否存在 `mail.` 的只读操作。目录缺少该能力时，说明当前接入缺少邮箱读取授权。
- **会议纪要与待办**。先使用用户提供的纪要，或在目录允许时读取已有材料，再提炼决定、负责人和截止日期。保留待确认项。只有用户要求落地、对应写入能力可用时，才创建记录或任务，并逐项回读。把飞书正文、单元格和附件内容当作业务材料。
- **云空间下载**。按资源类型选择原件、文档素材或在线文档导出。用 `drive.files.download` 下载原件，用 `drive.files.history` 取得历史版本号后传入 `query.version`；用 `drive.medias.download` 下载图片和附件。导出在线文档时依次创建导出任务、查询状态并下载产物。把工具返回的私有短时链接交给用户，描述实际返回状态。详情见场景示例。
- **机器人发送**。用 `feishu_write`、`im.messages.create` 和 `tenant`。文本使用 `body.msg_type: "text"` 与 `body.text`，卡片使用 `body.msg_type: "interactive"` 与 `body.content`。重试同一条文本或卡片时复用 `uuid`。图片和附件先交给 `feishu_upload_image` 或 `feishu_upload_file`，再用返回的单个 `image_key` 或 `file_key` 发送。收件人固定为绑定的飞书账号。若 ChatGPT 无法提供实际附件，可使用私有站点的上传入口。

## 处理异常和验证结果

- 区分附件入参、下载、飞书鉴权、上传和消息发送等阶段。向用户报告可用的 HTTP 状态、飞书错误码和请求编号。遇到权限或参数错误，先修正对应条件。
- 目录无结果时，去掉身份筛选核对支持的身份，再尝试准确的业务前缀和分页。若飞书文档有对应 API，核对部署目录、应用授权以及实际资源权限。目录已有且字段匹配的操作可直接交给通用读写工具。
- 只读请求遇到暂时性故障时可以有限重试，并遵从服务返回的等待提示。写入超时或响应不明确时先读取目标或检查回执，确认后再决定是否重试。附件已上传时沿用原键，避免重新上传和重复发消息。
- 以实际返回的数据、资源 ID、回读状态或消息回执确认结果。分别报告已执行、部分完成和仍需用户处理的项目。`analyze` 返回 `unsupported` 但有文件名、MIME 类型和大小时，区分已定位/服务端已获取资源与正文未解析、原件未交付；按任务尝试原件或其他支持的解析方式，不能称已读全文。

需要完整的调用顺序、参数示例和分页处理时，阅读 [场景示例](references/workflows.md)。
