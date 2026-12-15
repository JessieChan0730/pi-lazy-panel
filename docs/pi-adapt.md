# pi 新版本自动适配指南

仓库内置了一套基于 GitHub Actions 的自动适配工作流（`.github/workflows/pi-adapt.yml`），每天北京时间 **13:00 和 00:00** 定时检测 npm 上 `@earendil-works/pi-coding-agent` 是否有新版本，有更新时自动拉取增量 `CHANGELOG.md`、通过 pi CLI 直连 DeepSeek 官方平台分析与适配、跑完仓库门禁后提 PR 通知人工 Review。

定时表达式为 `0 5,16 * * *`（UTC 05:00 / 16:00），每天检查两次，安排在 DeepSeek 非高峰时段。GitHub Actions 定时触发可能延迟，实际模型调用与计费时段以请求发生时为准。

**核心原则**：
- 以 `main` 分支 `package.json` 的 `devDependencies["@earendil-works/pi-coding-agent"]` 作为已适配版本基线；PR 合并后即自动记录。
- 无新版本或已有覆盖该版本的未合并 PR（通过 PR 正文里的 `<!-- pi-adapt-target: X.Y.Z -->` 标记判断）时在 `npm install` 之前就退出，**零 AI 消耗**。
- 自动适配 PR 使用 **`deepseek`** 标签，具体模型显示在 PR 正文中；防重仍优先识别 `chore/adapt-pi` 分支，并兼容旧 `pi-adapt` 标签。更新已有 PR 时自动移除旧标签、添加新标签；已覆盖目标版本而跳过的 PR 不会自动改标签，可在 GitHub 页面手动修改。
- 无需修改源码时也会开一个轻量 PR（仅含 `package.json` / `package-lock.json` 与中文分析报告），合并即可更新版本基线，避免定时任务反复触发。

---

## 一、涉及的文件

| 文件 | 作用 |
| :--- | :--- |
| `.github/workflows/pi-adapt.yml` | 定时（每天北京时间 13:00 / 00:00）与手动（`workflow_dispatch`）触发的工作流 |
| `.github/prompts/pi-adapt.md` | AI 适配边界规范（P0/P1/P2 分级、代码风格、禁区、五段式中文报告模板） |
| `scripts/pi-adapt-core.mjs` + `.d.mts` | 纯函数核心（版本比较、增量 CHANGELOG 提取、防重决策、引擎选择、Prompt/PR 拼装） |
| `scripts/pi-adapt.mjs` | CLI 编排入口（`check` / `prepare` / `run-agent` / `finalize` / `email`） |
| `test/scripts/pi-adapt.test.ts` | 纯函数核心单元测试（随 `npm test` 一起执行） |

调整 AI 的适配边界或报告格式时，只需修改 `.github/prompts/pi-adapt.md`，不需要改脚本。

---

## 二、GitHub 仓库配置

进入仓库页面的 **`Settings` → `Secrets and variables` → `Actions`**。

### 1. AI 凭据（`Secrets` 页签，目前仅支持 DeepSeek 官方平台）

| Secret 名称 | 说明 |
| :--- | :--- |
| `DEEPSEEK_API_KEY` | 必填，从 [DeepSeek 官方平台](https://platform.deepseek.com/) 创建的 API Key |

工作流复用 `prepare` 安装的 `@earendil-works/pi-coding-agent` CLI，以 `--provider deepseek` 调用内置官方 `https://api.deepseek.com` Chat Completions 接口，保留 `read` / `bash` / `edit` / `write` 工具循环。不安装 Codex 或 Claude Code，不需要登录，也不使用中转站地址。

每次调用使用系统临时目录下独立的 `PI_CODING_AGENT_DIR`，禁用扩展、技能、Prompt 模板和项目配置加载，并使用内存会话。`PI_OFFLINE=1` 仅关闭自动模型目录刷新，不影响 DeepSeek API 请求；API Key 只通过环境变量传递，不写入配置或命令行参数。

### 2. 引擎与通知变量（`Variables` 页签，均可留空走默认值）

| Variable 名称 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PI_ADAPT_MODEL` | `deepseek-flash` | 可选，支持 `deepseek-flash` / `deepseek-v4-pro`；留空使用 Flash |
| `PI_ADAPT_REVIEWER` | 仓库所有者 | 自动指派 Assignee / Reviewer 的 GitHub 用户名 |

**从旧配置迁移**：新增 Secret `DEEPSEEK_API_KEY`，将 `PI_ADAPT_MODEL` 清空或改为 `deepseek-flash`。旧的 `deepseek-v4.1-flash` 是非官方调用名称，会在检查阶段被拒绝。删除不再使用的 `PI_ADAPT_AGENT` Variable；旧 Anthropic/OpenAI Secrets 与端点不会被工作流读取。官方模型说明见 [Models & Pricing](https://api-docs.deepseek.com/quick_start/pricing)。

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

将代码合并到 `main` 后，在仓库 **`Actions` → `Pi Auto Adapt` → `Run workflow`** 可按需传入两个参数（供应商固定为 DeepSeek）：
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
- **未配置 `DEEPSEEK_API_KEY`**：仅在需要适配时校验，未发现新版本仍零 AI 消耗退出；不会尝试旧供应商凭据。
- **模型 ID 无效**：检查 `PI_ADAPT_MODEL`，仅接受上述官方模型 ID，不接受路由前缀、模糊名称或 thinking 后缀。
- **DeepSeek 报 401 / 余额不足 / 限流**：检查官方平台 Key、余额和 API 服务状态。改用官方协议不代表可以消除网络或服务端故障；失败时仍停止流程，不提交残缺改动。
- **执行权限**：pi 的 `bash` 工具不是 Codex 工作区沙箱。只在受控仓库的 GitHub runner 中运行；适配边界由 `.github/prompts/pi-adapt.md` 约束，最终仍需人工 Review。
