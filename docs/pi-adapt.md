# pi 新版本自动适配指南

仓库内置了一套基于 GitHub Actions 的自动适配工作流（`.github/workflows/pi-adapt.yml`），每 6 小时定时检测 npm 上 `@earendil-works/pi-coding-agent` 是否有新版本，有更新时自动拉取增量 `CHANGELOG.md`、调用 AI Coding Agent（Claude Code 或 Codex）分析与适配、跑完仓库门禁后提 PR 通知人工 Review。

**核心原则**：
- 以 `main` 分支 `package.json` 的 `devDependencies["@earendil-works/pi-coding-agent"]` 作为已适配版本基线；PR 合并后即自动记录。
- 无新版本或已有覆盖该版本的未合并 PR（通过 PR 正文里的 `<!-- pi-adapt-target: X.Y.Z -->` 标记判断）时在 `npm install` 之前就退出，**零 AI 消耗**。
- 无需修改源码时也会开一个轻量 PR（仅含 `package.json` / `package-lock.json` 与中文分析报告），合并即可更新版本基线，避免定时任务反复触发。

---

## 一、涉及的文件

| 文件 | 作用 |
| :--- | :--- |
| `.github/workflows/pi-adapt.yml` | 定时（每 6 小时）与手动（`workflow_dispatch`）触发的工作流 |
| `.github/prompts/pi-adapt.md` | AI 适配边界规范（P0/P1/P2 分级、代码风格、禁区、五段式中文报告模板） |
| `scripts/pi-adapt-core.mjs` + `.d.mts` | 纯函数核心（版本比较、增量 CHANGELOG 提取、防重决策、引擎选择、Prompt/PR 拼装） |
| `scripts/pi-adapt.mjs` | CLI 编排入口（`check` / `prepare` / `run-agent` / `finalize` / `email`） |
| `test/scripts/pi-adapt.test.ts` | 纯函数核心单元测试（随 `npm test` 一起执行） |

调整 AI 的适配边界或报告格式时，只需修改 `.github/prompts/pi-adapt.md`，不需要改脚本。

---

## 二、GitHub 仓库配置

进入仓库页面的 **`Settings` → `Secrets and variables` → `Actions`**。

### 1. AI 凭据（`Secrets` 页签，Claude 与 Codex 二选一或都配）

| Secret 名称 | 适用引擎 | 说明 |
| :--- | :--- | :--- |
| `ANTHROPIC_API_KEY` | Claude | Anthropic 官方 API Key，或兼容中转站的 Key |
| `CLAUDE_CODE_OAUTH_TOKEN` | Claude | 使用 Claude 订阅账号时，本地执行 `claude setup-token` 生成的 OAuth Token |
| `ANTHROPIC_BASE_URL` | Claude | 可选，使用自定义端点 / API 中转时填写 |
| `OPENAI_API_KEY` | Codex | OpenAI 官方 API Key，或兼容中转站的 Key；脚本在启动 Codex 时映射为新版 CLI 要求的 `CODEX_API_KEY`，无需额外登录 |
| `OPENAI_BASE_URL` | Codex | 可选，自定义 Responses API 基础地址（例如 `https://agentrouter.org/v1`）；脚本显式配置自定义 provider，不依赖 CLI 自动读取此变量 |

### 2. 引擎与通知变量（`Variables` 页签，均可留空走默认值）

| Variable 名称 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PI_ADAPT_AGENT` | `auto` | `auto`（优先 Claude，否则 Codex）/ `claude` / `codex` |
| `PI_ADAPT_MODEL` | *(空，用 CLI 默认)* | 可选，显式指定模型 ID |
| `PI_ADAPT_REVIEWER` | 仓库所有者 | 自动指派 Assignee / Reviewer 的 GitHub 用户名 |

### 3. PR 权限与可选 Fine-grained PAT

工作流优先使用 `PI_ADAPT_GH_TOKEN`，未配置时自动回退到 GitHub 内置 `GITHUB_TOKEN`：

- **最简方案（不配 PAT）**：在 **`Settings` → `Actions` → `General` → `Workflow permissions`** 中勾选 **Allow GitHub Actions to create and approve pull requests**。
  - PR 由 `github-actions[bot]` 创建，可直接把你设为 Reviewer 触发 GitHub 原生邮件通知；
  - 缺点是内置 `GITHUB_TOKEN` 推的 PR 不会自动触发仓库的 `.github/workflows/ci.yml`（但 `pi-adapt.yml` 提 PR 前已经完整跑过同一套 `scripts/checks.mjs`）。
- **配置 Fine-grained PAT（`PI_ADAPT_GH_TOKEN`）**：
  1. GitHub 个人 **`Settings` → `Developer settings` → `Personal access tokens` → `Fine-grained tokens` → `Generate new token`**。
  2. **Repository access** 仅勾选 `JessieChan0730/pi-lazy-panel`。
  3. **Repository permissions** 仅开启 **`Contents: Read and write`** 与 **`Pull requests: Read and write`**。
  4. 生成后存入仓库 Secret `PI_ADAPT_GH_TOKEN`。
  - 优点：PR 会自动触发 `ci.yml` 展示正式 Checks 状态；
  - 注意：GitHub 不允许 PR 作者 Review 自己的 PR，建议配合下方可选 SMTP 邮件通知。

### 4. 可选：SMTP 直发邮件通知（`Secrets` 页签）

四个必填项（`SMTP_HOST`、`SMTP_USERNAME`、`SMTP_PASSWORD`、`NOTIFY_EMAIL`）全部配置后，工作流会在 PR 创建 / 更新后把 PR 链接与中文摘要直发到指定邮箱；缺少任意一项时自动跳过。

- `SMTP_HOST`：SMTP 服务器地址（如 `smtp.qq.com`、`smtp.gmail.com`、`smtp.resend.com`）
- `SMTP_PORT`：可选，默认 `465`（SSL/TLS；填 `587` 时自动切为非 SSL 直连模式）
- `SMTP_USERNAME`：发信邮箱账号
- `SMTP_PASSWORD`：邮箱授权码 / App Password
- `NOTIFY_EMAIL`：收信邮箱地址

---

## 三、日常使用与手动调试

### 1. 手动触发（`workflow_dispatch`）

将代码合并到 `main` 后，在仓库 **`Actions` → `Pi Auto Adapt` → `Run workflow`** 可按需传入三个参数：

- `agent`：`auto` / `claude` / `codex`
- `target_version`：留空查 npm `latest`，或手动指定某个版本号（如 `1.7.0`）
- `force`：勾选后忽略「版本已是最新」和「已有 PR 覆盖」防重检查，适合首次联调或重跑

### 2. 本地只读验证检查逻辑

不修改任何仓库文件，直接在本地测试版本与 PR 检查（加 `--dry-run` 可跳过 AI 凭据校验）：

```sh
GH_TOKEN=$(gh auth token) node scripts/pi-adapt.mjs check --dry-run
```

临时状态文件默认写在系统临时目录的 `pi-adapt/` 下（可通过 `PI_ADAPT_WORKDIR` 覆盖），不会污染 git 工作区。

---

## 四、异常与人工介入

- **AI 未能修完所有报错**：`finalize` 不会丢弃成果，而是自动把 PR 设为 **Draft PR**，并在 PR 正文里附上各项检查结果与失败日志折叠块，供人工接手在 `chore/adapt-pi` 分支上继续修复。
- **pi 连续发布多个小版本**：已有未合并的 `chore/adapt-pi` PR 但新版本高于其目标版本时，下次定时任务会基于最新 `main` 重置 `chore/adapt-pi`、提取完整区间的增量 CHANGELOG 并直接更新原 PR，不会刷屏开多个 PR。
- **AI 凭据失效或 CLI 崩溃**：`run-agent` 步骤直接失败报错，不会提交残缺改动。
- **Codex 报 `unexpected argument '--full-auto'`**：新版 CLI 已移除该参数。脚本使用 `codex exec --sandbox workspace-write -c 'approval_policy="never"' -`，保留工作区写入沙箱并禁止交互式审批，不使用绕过沙箱的危险参数。
- **Codex 报 `Not logged in`**：新版 CLI 直接读取 `CODEX_API_KEY`，只传 `OPENAI_API_KEY` 不足以完成认证。脚本会自动映射现有 Secret，不打印或落盘凭据；本地若同时设置两者，优先使用 `CODEX_API_KEY`。
- **第三方 Key 报 401，日志却请求 `api.openai.com`**：模型名不会自动切换服务商。设置 GitHub Secret `OPENAI_BASE_URL` 后，脚本会通过 `-c` 显式选择 `pi_adapt` provider，绑定其 `base_url`、`wire_api="responses"` 和 `env_key="CODEX_API_KEY"`，关闭 OpenAI 专属认证；Key 不写进命令参数或配置文件。未设置地址时保留官方默认 provider。
- **第三方 OpenAI 兼容端点**：Codex 使用 Responses API；仅支持 Chat Completions 的端点不能直接兼容。`OPENAI_BASE_URL` 和自定义模型名配置正确也不保证兼容，需要服务端支持相应协议。本机 Magpie 的 `127.0.0.1` 地址不能直接用于 GitHub runner；直连上游时模型名不带 Magpie 的 provider 路由前缀。
