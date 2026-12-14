# 场景示例

工具参数以当前 `feishu_list_operations` 的返回为准。以下标识均为示例。

## 查看我的未完成任务

1. 用 `feishu_list_operations` 查询 `prefix: "task.tasks.list"`、`identity: "user"`。
2. 若目录仍提供该操作，调用 `feishu_read`。

   ```json
   {
     "operation": "task.tasks.list",
     "identity": "user",
     "query": { "completed": false, "page_size": 10 }
   }
   ```

3. 根据用户要求和返回的 `has_more` / `page_token` 继续。只使用响应中确实存在的标题、日期和负责人。需要单条详情时先确认目录里的 `task.tasks.get` 和该任务的 `task_guid`。

## 新建或完成我的任务

1. 用户要求新建时，使用 `feishu_write`、`identity: "user"` 和 `task.tasks.create_v1`。传 `body.summary`，按需填写 `body.description`。若用户指定了截止日期，可传 `body.due`，其中 `time` 是 Unix 秒字符串，`timezone` 是时区，`is_all_day` 表示全天。记下返回的 `task.id`。
2. 完成任务前，先用 `task.tasks.get` 与 `path.task_guid` 核实标题和 `completed_at`。任务已完成时报告现有状态。多个任务标题匹配时，先核对目标。
3. 使用 `feishu_write` 和 `task.tasks.complete`，把同一个任务 GUID 放入 `path.task_id`。完成操作更新整个任务的状态。再用 `task.tasks.get` 核对 `completed_at`。写入超时后先查结果，确认需要再重试。

任务写入使用现有 `task:task` 授权，任务读取仍走 `task.tasks.list` 和 `task.tasks.get`。两个版本对同一任务使用相同的 GUID。服务会填写飞书旧版接口要求的任务来源。 [飞书任务 API 说明](https://open.feishu.cn/document/server-docs/task-v2/overview)

## 查看或修改某个日历

1. 查 `calendar.calendars.list` 或 `calendar.calendars.get`，按 `user` 的可见范围定位明确的日历 ID。存在同名日历时先确认目标。
2. 用户已明确要求改名时，确认 `calendar.calendars.patch` 支持该身份，先读取原值，向 `feishu_write` 传 `path.calendar_id` 和 `body.summary`。
3. 写入后对同一 ID 和身份回读 `calendar.calendars.get`，核对新名称。遇到结果不明确先回读，再判断是否需要重试。

## 按会议纪要整理待办或录入表格

1. 使用用户给的纪要或允许访问的文档。区分已经决定的行动、建议和待确认项。负责人、截止日期或验收条件没有定稿时保留空缺或注明待确认。
2. 仅当用户要求写入时，查找当前目录中对应的任务写入或表格写入工具。普通工作表与多维表格独立识别。先读实际表头或字段，再按已有类型、权限和唯一标识定位要更新的位置。
3. 目录缺少对应写入操作时，交付可复制的待办清单或表格行，并指出具体缺少的能力。支持写入时，保留其他字段，写入后校验每项结果。

## 读取与编辑飞书在线文档

优先用 `user` 身份。链接来自知识库时，调用 `wiki.spaces.get_node`，用链接里的节点 token 查 `obj_type` 和实际 `obj_token`。按资源类型选接口，知识库节点 ID 与底层文档、表格 ID 分开使用。

| 资源 | 读取 | 编辑 |
| --- | --- | --- |
| 电子表格 | `sheets.sheets.list` 定位工作表。用 `sheets.values.get` 读取 `sheet_id!A1:D20`；确认公式时传 `valueRenderOption: "Formula"` | `sheets.values.update` 的 `body.valueRange` 放 `range` 和二维 `values`。新增记录用 `sheets.values.append`，需要明确插入新行时用 `insertDataOption: "INSERT_ROWS"`。样式使用 `sheets.values.style` |
| 飞书文档 | 用 `docx.documents.raw_content` 看纯文本，编辑前用 `docx.blocks.list` 和 `docx.blocks.get` 定位精确块和版本 | `docx.blocks.batch_update` 修改指定块，新增用 `docx.blocks.children.create`。Markdown 转块用 `docx.blocks.convert`，有层级时通过 `docx.blocks.descendants.create` 插入；沿用当前版本，保留未修改的段落和样式 |
| 多维表格 | 用 `bitable.tables.list`、`bitable.fields.list` 查数据表和列，用 `bitable.records.search` 查记录 | 用 `bitable.records.create` 或 `bitable.records.update`，`body.fields` 只放实际要变更的字段，再回读目标记录 |
| 幻灯片 | 用 `slides.xml_presentations.get` 获取当前演示文稿和页 ID | 用 `slides.xml_presentation.slide.replace` 用实际页 ID、块 ID 和读取到的版本修改页面；替换整页时，替换 XML 根元素必须带对应页 ID，并保留未修改的元素 |
| 思维笔记 | 用 `mindnotes.nodes.list` 读取节点结构 | 可按目录用 `mindnotes.nodes.create` 增加节点，已有节点修改取决于当前授权和接口目录 |

分块读取大型表格，先确认工作表、有效行列和表头。 写单个单元格时使用完整范围，例如 `sheet_id!B2:B2`，并传入 `[[新值]]`。写入前回读目标范围或记录，写入后复查同一范围。追加、插入或创建遇到超时，先检查结果和可能的重复项。有版本参数时使用读取到的版本，冲突后重新读取再决定如何执行。用户提出删除时，先定位具体对象和范围，仅执行明确授权的删除。

## 读取指定聊天过去三天的讨论

1. 用 `user` 身份。读取与某个人的私聊时，先调用 `contact.users.search`，传 `query.query` 查人并确认其 `open_id`。再调用 `im.chat_p2p.batch_query`，传 `query.chatter_id_type: "open_id"` 和 `body.chatter_ids: [对方的 open_id]`，用返回的一对一 `chat_id`。读取群聊时，用 `im.chats.list` 或 `im.chats.search` 定位明确的群。
2. 调用 `im.messages.list`，设置 `query.container_id_type` 为 `chat`、`query.container_id` 为该 `chat_id`，用 Unix 秒传 `start_time` 和 `end_time`。读取话题回复时用 `thread` 和实际 `thread_id`。继续拉取时沿用原筛选条件与返回的分页标记。
3. 用户给出关键词时，先调用 `im.messages.search`，把关键词放在 `body.query`。需要命中消息正文时，用 `im.messages.get` 或 `im.messages.mget` 回读并按上下文整理。

### 下载聊天附件

1. 已知附件名、关键词或消息 ID 时先定位目标消息。根据实际需求读取目标会话及时间范围内的消息，找到附件即可停止分页。需要读取话题回复时，按接口返回的 `thread_id` 分页。发现合并转发时用 `im.messages.get` 展开，记录当前会话中可访问的最外层合并转发消息 ID，以及子消息的 `upper_message_id`、真实附件键、类型和名称。子消息 ID 用于追踪附件来源，不默认作为下载资源归属。
2. 从每页的 `data.attachments` 收集图片、普通文件、语音、视频、视频封面和富文本内嵌资源。以 `message_id`、`file_key` 和 `type` 去重。普通消息使用附件所在消息 ID；合并转发中的附件优先使用外层合并转发消息 ID，搭配对应子附件的 `file_key` 和 `type`。若返回文件夹，调用 `im.files.folder`，传 `path.file_key`、`query.srctype="message"`、`query.srcid=message_id` 和 `query.recursive=true`。从返回树中取实际文件项的 `file_key` 和名称，沿用原资源归属消息 ID。发现目录结果不完整时按子目录继续列出。
3. 在 `im.messages.resources.download` 中用 `path` 传资源归属消息 ID 和文件键，用 `query.type` 传附件类型，用 `body.delivery` 选模式，有可用原文件名时用 `body.file_name` 传递。若合并转发附件使用子消息 ID 返回 HTTP 400 / 飞书错误码 234003（文件与消息不匹配），优先改用已定位的外层消息 ID 保持附件键、类型和身份不变重试，不重复授权、不要求用户重新转发。若仍失败再核对层级、附件归属和权限，不猜测 ID 或切换身份试探。

   合并转发下载示例（实际 ID 必须来自工具响应）：

   ```json
   {
     "identity": "user",
     "operation": "im.messages.resources.download",
     "path": {
       "message_id": "om_outer_forward_example",
       "file_key": "file_child_attachment_example"
     },
     "query": { "type": "file" },
     "body": { "delivery": "analyze", "file_name": "example.docx" }
   }
   ```

| 用途 | 模式 |
| --- | --- |
| 回答附件内容或做摘要 | `analyze`。有 `next_offset` 时只继续读取任务所需部分。 |
| 修改 Office 文件、保留样式、查看公式或嵌入对象、验证原件字节 | 直接取原件。宿主能接收整件并供本任务使用时用 `attachment`，已知整件传输受限时直接用 `part`。 |
| 从图片提取文字 | `ocr`。查看图片本身时按所需交付方式取图。 |
| 用户在浏览器内查看或下载 | `preview` 提供私有临时预览，`link` 用于浏览器下载。 |

4. 用 `part` 时从 `byte_offset=0` 开始，`byte_length` 默认 1 MiB。Site 支持更长的流式分段，整件上限为 100 MiB。客户端接收中断时，缩小 `byte_length` 后重试同一偏移；成功后再按 `next_byte_offset` 继续，直至为 `null`。按 MCP 内容块的类型取段信息和二进制资源，文本块的位置可能变化。核对各段偏移和解码后的 `part_bytes`，并在 `total_bytes` 可用时核对总长度和最终文件大小。在工具间直接保存或拼接实际二进制内容。编辑前用对应应用或解析器打开原件，Office Open XML 文件可先检查 ZIP 结构。彼此独立的附件可并行处理。
5. 若文本分析返回 `413` 或 `unsupported`，按目标选择可用路径。若已返回文件名、MIME 类型和大小，仅说明服务端资源已获取、分析模式未提取正文，不等于原始文件已交付宿主或全文已读取。需要继续编辑时直接改为取原件。只需文本时可在打开原件后本地提取，或在无法读取时说明具体限制。临时链接和文本预览可以用于各自的阅读场景。


## 查找妙记、会议纪要和回放

1. 默认以 `user` 身份用 `minutes.minutes.search` 按标题或时间范围查找妙记。已知妙记链接时，从 `/minutes/` 后的路径段取 `minute_token`，去掉链接查询参数。用 `minutes.minutes.artifacts` 读取飞书生成的产物，说明哪些字段实际返回。
2. 只有会议名称或时间线索时，可用 `vc.meetings.search`。按时间搜索时，将含时区的 ISO 8601 起止时间放入 `body.meeting_filter.start_time`。会议搜索的 `app_link` 是会议跳转入口。妙记搜索命中且返回妙记页面时，可把它作为回放入口注明打开仍由飞书校验访问权限。
3. 取得会议纪要的 `note_id` 后，用 `vc.notes.get` 读取详情。需要逐字稿时用 `vc.notes.unified_transcript`，设置 `query.format` 为 `markdown` 或 `plain_text`，根据响应中的游标继续。会议 ID、妙记 token 和纪要 ID 分别使用。查不到、内容还在生成、权限不足时，说明具体结果。
4. 如果用户要原始录像文件或录制链接，指出当前账号授权缺少录制文件读取权限，能提供的资料取决于查到的妙记和纪要。视频和文字证据分别标记。

## 下载云空间文件和导出在线文档

1. 从链接、文档块或记录字段确定资源 ID。知识库链接用 `wiki.spaces.get_node` 解析成底层资源。跟随资源自己的下载权限，个人资源默认使用 `user`，已明确由应用持有的文件使用 `tenant`。
2. 上传到云空间的普通文件用 `drive.files.download`。需要历史版本时先用 `drive.files.history` 定位，把结果里的 `version` 作为字符串传入 `query.version`。在线文档里的图片或附件用 `drive.medias.download`。多维表格返回受保护附件参数时，传实际引用里的 `extra`，不要推测权限参数。
3. 导出在线文档用 `drive.export_tasks.create`，在请求体放文件 token、`type` 和 `file_extension`。导出 CSV 时传工作表或数据表 ID 作为 `sub_id`。新版飞书文档支持 DOCX、PDF。Markdown 用 `drive.documents.markdown` 直接生成下载链接，旧版文档支持 DOCX、PDF，电子表格支持 XLSX、CSV，多维表格支持 XLSX、CSV、BASE，飞书幻灯片支持 PPTX、PDF。具体结果由飞书返回。
4. 用 `drive.export_tasks.get` 核验任务，`path.ticket` 传任务 ID，`query.token` 传原文档 token。任务处理中保留同一任务 ID，等待后查询，避免重复创建。任务返回 `job_status = 0` 和产物 `file_token` 时调用 `drive.export_tasks.download`，优先使用返回的文件名。文件产物在飞书端有时限。
5. 给用户提供工具返回的实际 `download_url`。用户在同一 ChatGPT 账号登录私有 Site，点「下载文件」。过期时重新生成相应链接，导出产物过期时则重新导出。文件夹打包、思维笔记原格式导出等没有对应的当前服务端操作时，可给飞书原页面，并明确支持的范围。

## 以我的身份发送消息、卡片或附件

1. 核对用户是否明确要求发送以及目标。只有人名时，用 `contact.users.search` 查到个人 `open_id`，按需核对同名候选。只有群名时，用 `im.chats.search` 定位具体群 `chat_id`。用户指定某个人时，按人与群的区分选 ID。
2. 调用 `feishu_write`，使用以下参数。群聊把 `receive_id_type` 改为 `chat_id`，并传对应群 ID。

   ```json
   {
     "identity": "user",
     "operation": "im.messages.create",
     "query": { "receive_id_type": "open_id" },
     "body": {
       "receive_id": "ou_recipient_example",
       "msg_type": "text",
       "text": "这里填写用户授权发送的正文",
       "uuid": "example-use-a-fresh-uuid"
     }
   }
   ```

3. 发富文本时用 `msg_type: "post"`，在 `body.content` 传飞书富文本 JSON。发卡片时用 `msg_type: "interactive"`，在 `body.content` 传卡片 JSON 或当前应用可用的卡片模板参数。图片和文件通过 `feishu_upload_image` 或 `feishu_upload_file` 上传，上传由应用身份完成。实际发送时仍使用 `identity: "user"`，设置 `msg_type: "image"` 或 `"file"`，传 `body.image_key` 或 `body.file_key`。飞书会检查会话权限和素材归属。
4. 给每次有意的新发送生成一个新 `uuid`。超时后优先检查目标会话，重试同一次发送时使用原来的 `uuid`。确认返回 `sent: true` 和 `message_id` 后再报告发出。发送多个文件时，可集中回读目标会话的最新消息并核对 `data.attachments` 中的消息 ID 和文件名。用户身份发送失败时给出飞书错误码和相应限制。

## 把一张实际图片发到我的飞书

1. 用 `feishu_upload_image` 的 `file` 参数提供本条实际图片附件，由客户端传递可下载的文件。取得 `image_key` 后按下例调用 `feishu_write`。普通附件改用 `feishu_upload_file`，将 `body` 里的键改为 `file_key`。

   ```json
   {
     "operation": "im.messages.create",
     "identity": "tenant",
     "body": { "image_key": "img_v3_example" }
   }
   ```

2. 以真实返回的 `message_id` 确认发送。只取得上传键时，报告已上传，按原发送授权继续。该操作发送给当前绑定账号。遇到其他收件人的需求，说明此操作的实际范围。
3. 在支持工作区文件上传的宿主里，将实际存在的文件绝对路径传给专用工具的 `file` 文件参数，由宿主上传。普通消息里的路径字符串无法代替文件上传。如果 `attachment_input` 或 `attachment_download` 表示客户端没交付可下载附件，从该私有 Site 的「发送附件」选择实际文件。错误可归属时附上阶段和请求编号。
