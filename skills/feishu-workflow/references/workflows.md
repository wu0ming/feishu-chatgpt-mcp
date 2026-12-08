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

## 查看或修改某个日历

1. 查 `calendar.calendars.list` 或 `calendar.calendars.get`，按 `user` 的可见范围定位明确的日历 ID。存在同名日历时先确认目标。
2. 用户已明确要求改名时，确认 `calendar.calendars.patch` 支持该身份，先读取原值，向 `feishu_write` 传 `path.calendar_id` 和 `body.summary`。
3. 写入后对同一 ID 和身份回读 `calendar.calendars.get`，核对新名称。遇到结果不明确先回读，再判断是否需要重试。

## 按会议纪要整理待办或录入表格

1. 使用用户给的纪要或允许访问的文档。区分已经决定的行动、建议和待确认项。负责人、截止日期或验收条件没有定稿时保留空缺或注明待确认。
2. 仅当用户要求写入时，查找当前目录中对应的任务写入或表格写入工具。普通工作表与多维表格独立识别。先读实际表头或字段，再按已有类型、权限和唯一标识定位要更新的位置。
3. 目录缺少对应写入操作时，交付可复制的待办清单或表格行，并指出具体缺少的能力。支持写入时，保留其他字段，写入后校验每项结果。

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
3. `/mnt/data/...` 路径不会传输文件内容。如果 `attachment_input` 或 `attachment_download` 表示客户端没交付可下载附件，从该私有 Site 的「发送附件」选择实际文件。错误可归属时附上阶段和请求编号。
