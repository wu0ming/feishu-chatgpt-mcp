# 飞书 MCP for ChatGPT

在 ChatGPT 中通过私有插件调用飞书。代码保留了已通过手机验收的架构，ChatGPT Sites 负责连接与访问控制，Cloud Run 调用官方 Lark CLI，Firestore 保存加密的用户授权令牌。两个服务都在云端运行。

```mermaid
flowchart LR
  A["手机 / 电脑 ChatGPT"] --> B["私有 Sites MCP"]
  B --> C["Cloud Run"]
  C --> D["官方 Lark CLI → 飞书"]
  C --> E["Firestore 加密授权"]
  C --> F["Secret Manager"]
```

## 仓库内容

- `backend/` 包含 Cloud Run 服务、权限检查、OAuth 分批与续期、容器构建和已有测试。
- `chatgpt-site/` 包含私有插件入口和站点配置示例。
- `deploy-cloud-run.ps1` 构建并部署后端，使用调用时指定的项目和飞书 App ID。
- `backend/scope-allowlist.json` 保留原始授权清单，包含 306 项应用权限和 300 项用户权限。上线版本映射了 151 个有官方元数据的操作，白名单是许可上限，清单内的权限可能还需要新增明确的接口映射。

## 本地验证

使用 Node.js 22 或更新版本。测试使用临时凭据。

```powershell
Push-Location backend
npm ci --ignore-scripts
npm test
Pop-Location
node chatgpt-site/build.mjs
node --check chatgpt-site/dist/server/index.js
```

原始清单和官方接口目录的字节内容有校验。为其他应用替换授权清单时，应同步更新测试中的预期数量和文件摘要，并核对应用后台实际启用的权限。

## 新环境部署

### Google Cloud 和飞书

1. 准备有 Billing 的 Google Cloud 项目，启用 `run.googleapis.com`、`artifactregistry.googleapis.com`、`cloudbuild.googleapis.com`、`firestore.googleapis.com` 和 `secretmanager.googleapis.com`。
2. 在所选区域创建名为 `feishu-mcp` 的 Docker 镜像仓库，在同一区域创建 Firestore Native 的 `(default)` 数据库。创建 `feishu-mcp-runtime` 服务账号，授予该账号项目内的 `roles/datastore.user`。构建身份需要能写入这个镜像仓库。
3. 在 Secret Manager 建立下列密钥，为运行身份逐个授予 `roles/secretmanager.secretAccessor`，并添加可用版本。

| Secret Manager 条目 | 值 |
| --- | --- |
| `feishu-app-secret` | 对应飞书自建应用的 App Secret |
| `mcp-site-relay` | 随机 32 字节，编码为 64 字符小写十六进制，与私有 Site 共用 |
| `mcp-operator` | 独立的随机 32 字节，编码为 64 字符小写十六进制，用于运营接口 |
| `feishu-token-encryption` | 独立的随机 32 字节，编码为 64 字符小写十六进制，用于 Firestore 令牌加密 |

4. 对照 `scope-allowlist.json`，核对飞书自建应用已发布的应用与用户权限。录入新密钥时直接使用 Secret Manager 的安全界面。保留加密密钥旧版本直到完成令牌迁移或重新授权，否则已有加密令牌将无法解密。
5. 使用支持 PowerShell 的终端运行下列命令。后端按请求计费，实例数设置为 0 到 1。HTTPS 地址用于连接私有 Site，MCP 和管理接口各自校验凭据。

```powershell
./deploy-cloud-run.ps1 -ProjectId '<google-project-id>' -FeishuAppId '<cli_app_id>'
```

需要费用提醒时，在 Cloud Billing 的 **Budgets & alerts** 为此项目单独建立预算和邮件阈值。

### 按白名单完成飞书用户授权

使用部署输出的 Cloud Run 域名。在本地终端加载运营凭据，Cloud Run 安全地向飞书交换并保存令牌。

```powershell
$projectId = '<google-project-id>'
$backend = 'https://<your-cloud-run-host>'
$operator = (gcloud secrets versions access latest --secret=mcp-operator --project=$projectId).Trim()
$headers = @{ Authorization = "Bearer $operator" }
Invoke-RestMethod -Method Post -Uri "$backend/admin/audit" -Headers $headers
```

确认两种身份的 `missing` 和 `extra` 均为空，再依次处理批次 1 和 2。授权 URL 短时有效，由同一个飞书账号打开并确认。需要从手机唤起飞书时，使用 [飞书 AppLink](https://open.feishu.cn/document/uAjLw4CM/uYjL24iN/mobile-app) 将原始授权 URL 包装成飞书客户端链接。

```powershell
$batch = 1 # 完成后改成 2
Invoke-RestMethod -Method Post -Uri "$backend/admin/authorize/$batch" -Headers $headers
# 在飞书确认后，执行一次。若仍 pending，等几秒重试。
Invoke-RestMethod -Method Post -Uri "$backend/admin/complete/$batch" -Headers $headers
Invoke-RestMethod -Method Post -Uri "$backend/admin/status" -Headers $headers
```

后端按请求续期。如果需要验证某一批的刷新流程，可调用 `POST /admin/refresh/1` 或 `POST /admin/refresh/2`。

### 发布 ChatGPT 入口

1. 创建一个仅所有者可访问的 ChatGPT Site。在 Site 源码仓库的根目录准备 `chatgpt-site/` 中的文件，并把 `backend/protocol.mjs` 复制为同目录的 `protocol.mjs`。
2. 将 `.openai/hosting.example.json` 复制为该 Site 源码的 `.openai/hosting.json`，填入新 Site 的项目 ID。在 Site 工作区执行 `node build.mjs`。
3. 在 Site 生产环境配置 `FEISHU_BACKEND` 为实际 Cloud Run HTTPS 地址加 `/mcp`，把 `SITE_RELAY_TOKEN` 作为加密变量填入与 Secret Manager 相同的转发密钥，再私有发布启用了 MCP 的站点。
4. 在手机或电脑的 ChatGPT 中选择该插件。例如可以问「以用户身份读取飞书任务列表，最多 5 条，只告诉我条数」。

Cloud Run 的 `/mcp` 在缺少正确转发凭据时应返回 401。私有站点的 `/backend-status` 可用来检查站点能否和 Cloud Run 完成握手。

## 上游

官方 [Lark CLI v1.0.100](https://github.com/larksuite/cli/releases/tag/v1.0.100) 固定在提交 `ac22a60a23d66c37d43a7ec6d9e99b99a4320356`。容器构建校验 Linux 二进制的 SHA-256，接口目录沿用上游快照。上游 MIT 许可见 [licenses/lark-cli-MIT.txt](licenses/lark-cli-MIT.txt)。
