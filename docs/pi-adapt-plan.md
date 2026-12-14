# `pi-lazy-panel` 自动适配 pi 新版本 —— 实现计划书

> **历史设计，供应商部分已被替换**：当前实现仅通过 pi CLI 直连 DeepSeek 官方平台，不再支持下文的 Claude Code / Codex 引擎选择与凭据配置。工作流仅保留 `target_version` / `force` 两个手动参数；配置与迁移步骤以 [当前指南](./pi-adapt.md) 为准。

## 背景与目标

pi 的更新迭代很快，每次版本升级都可能引入 API 变更或值得跟进的新特性。为了降低手动追踪和适配成本，本计划在当前仓库内通过 GitHub Actions 搭建一套端到端的自动化适配流程：

1. **定时检测**：每天多次定时检查 npm 上 `@earendil-works/pi-coding-agent` 是否有新版本，并拉取增量 `CHANGELOG.md`。
2. **AI 自动分析与适配**：调用 AI Coding Agent（支持 **Claude Code** 与 **Codex**）结合增量 Changelog、新版 pi 文档 / `.d.ts` 类型定义和本仓库代码，判断是否需要适配并自动修改代码与补测。
3. **自动提 PR 与通知**：统一通过本地 CI 门禁后自动创建（或更新）PR，PR 正文写清本次修改与适配细节，并通过 GitHub 通知 / 邮件通知人工 Review。
4. **合并即记录版本**：以 `main` 分支 `package.json` 中的 `devDependencies["@earendil-works/pi-coding-agent"]` 作为已适配版本基线；PR 合并后即自动记录，下次定时任务跳过该版本直到 pi 发布更新。
5. **可重复执行、平时零消耗**：未检测到新版本或已有覆盖该版本的未合并 PR 时直接退出，不调用大模型。

> 本方案直接落在当前仓库内（无需新开项目），复用仓库现有的 `package.json` 版本锁、`scripts/checks.mjs` 六项检查体系和 GitHub Actions。

---

## 一、拟新增的文件清单

遵循当前仓库 `scripts/` + `test/scripts/` + `.github/workflows/` + `docs/` 的分层习惯：

| 文件 | 职责 |
| :--- | :--- |
| `.github/prompts/pi-adapt.md` | **AI 边界与适配规范（Prompt 模板）**，独立 Markdown 文件，便于随时审阅与调整边界规则，无需改动脚本代码 |
| `.github/workflows/pi-adapt.yml` | GitHub Actions 定时工作流（`schedule` 每天北京时间 13:00 / 00:00 执行 + `workflow_dispatch` 手动触发） |
| `scripts/pi-adapt-core.mjs` + `.d.mts` | 纯函数核心：semver 比较、增量 CHANGELOG 提取、触发与防重判断、Agent 选择、Prompt 拼装、Commit / PR 标题与正文生成 |
| `scripts/pi-adapt.mjs` | CLI 编排脚本，供 workflow 分步调用：`check` / `prepare` / `run-agent` / `finalize` |
| `test/scripts/pi-adapt.test.ts` | 针对 `pi-adapt-core.mjs` 的单元测试（纳入 `npm test` 和现有 CI） |
| `docs/pi-adapt.md` | 中文配置与运维指南（类似 `docs/release.md`） |

---

## 二、端到端执行流程

```text
Step 1: 检查新版本（scripts/pi-adapt.mjs check）
  ├─ 读 main 分支 package.json 的 devDependencies["@earendil-works/pi-coding-agent"] 作为当前已适配版本
  ├─ 请求 npm registry 获取最新版 pi-coding-agent 及其配套的 pi-tui 版本
  ├─ 查询当前仓库是否已有 chore/adapt-pi 分支或 label=deepseek 且带版本标记的未合并 PR（兼容旧 pi-adapt 标签，从 PR 正文的隐藏标记读取它已覆盖的目标版本）
  └─ 决策：
      ├─ 最新版 <= 当前已适配版本            → 退出（0 AI 消耗，约 10 秒结束）
      ├─ 已有未合并 PR 且目标版本 >= 最新版   → 退出（避免定时任务重复烧 token）
      └─ 有更新版本（无 PR，或旧 PR 已过期）  → 继续后续步骤

Step 2: 准备分支与上下文（scripts/pi-adapt.mjs prepare）
  ├─ 基于最新 main 重置固定分支 chore/adapt-pi
  ├─ 更新 package.json 中 pi-coding-agent 与 pi-tui 到新版本，运行 npm install 更新 lockfile
  ├─ 从 node_modules/@earendil-works/pi-coding-agent/CHANGELOG.md 提取 (旧版本..新版本] 的全部增量条目
  ├─ 先跑一遍基线 npm run check 与 npm test，收集真实的编译/测试报错（如有）
  └─ 结合 .github/prompts/pi-adapt.md + 动态上下文生成临时 prompt 文件（放 /tmp，不污染 git）

Step 3: 运行 AI Coding Agent（scripts/pi-adapt.mjs run-agent）
  ├─ 按配置自动选择 Claude Code CLI（@anthropic-ai/claude-code）或 Codex CLI（@openai/codex）
  ├─ 非交互式执行，允许 AI 读源码、读新版 node_modules/@earendil-works/pi-coding-agent/docs/ 与 .d.ts、修改代码、跑单测
  ├─ 严格禁止 AI 自己执行 git commit / git push / gh pr
  └─ 要求 AI 把中文分析与修改报告写入 /tmp/pi-adapt/report.md

Step 4: 统一门禁校验 & 生成 PR 内容（scripts/pi-adapt.mjs finalize）
  ├─ 复用项目现有的 scripts/checks.mjs 跑全套检查：
  │   eslint / i18n 写死文案 / i18n key 对齐 / tsc --noEmit / 全部单测
  ├─ 统计改动文件，区分“有源码改动”与“仅升级版本基线（无需改代码）”
  └─ 生成合规的 Conventional Commit 消息、PR 标题、PR 正文（内嵌 <!-- pi-adapt-target: X.Y.Z --> 标记 + AI 中文报告 + 失败日志折叠块）

Step 5: 提交、推送、开/更新 PR
  ├─ 由 workflow 统一提交 1 个干净的 Conventional Commit 并 force-with-lease 推到 chore/adapt-pi
  ├─ 全检通过 → 开正式 PR；若 AI 未能修完所有报错 → 开 Draft PR（带报错详情，不静默失败）
  └─ 已有未合并的 chore/adapt-pi PR 时直接更新原 PR 标题与正文，不刷屏开多个 PR

Step 6: 通知 Review
  ├─ 方式 A（GitHub 原生）：给 PR 加 Assignee / Reviewer（差异见第五节）
  └─ 方式 B（直发邮件，可选）：配置 SMTP Secrets 后，把 PR 链接、版本区间、状态与中文摘要直接发到邮箱

Step 7: 人工 Review 并合并 PR（自动记录版本）
  └─ PR 合入 main 后，main 的 package.json 即更新为新版本 → 下次定时检查自动跳过
```

### 关键边界情况处理

- **pi 连续跳版本**（如 `1.6.0` → `1.6.1` → `1.7.0`）：增量提取会按 `## [x.y.z]` 切分规则收集 `(1.6.0, 1.7.0]` 之间的所有版本段，不会遗漏中间变更。
- **无需改源码时仍提轻量 PR**：仅包含 `package.json` / `package-lock.json` 版本基线升级与 AI 的“为何无需改代码”分析报告。人工扫一眼点击 Merge 即可完成版本记录，避免定时任务重复触发，也防止 AI 漏判。
- **手动触发调试**：`workflow_dispatch` 提供 `agent`（`auto` / `claude` / `codex`）、`target_version`、`force` 三个输入参数，便于随时手动测试或重跑。

---

## 三、边界 Prompt 的存放与规范

边界 Prompt 存放在独立文件 **`.github/prompts/pi-adapt.md`** 中，而不写死在 JS 脚本里。

### 为什么单独放 Markdown 文件
后续调整边界策略（例如开启某项暂定命令的适配，或调整 PR 报告结构）时，只需编辑 `.github/prompts/pi-adapt.md` 并提交，无需改动自动化脚本，且能在 Git 历史中清晰追踪规则变化。

### Prompt 内明确定义的四类约束

1. **必读项目规范**：先读 `CLAUDE.md`（目录分层、i18n 中英同步、跨平台、顶级 `function`、tab 缩进、测试规范）和 `docs/design.md`。
2. **三档适配边界**：
   - **P0（必须自动修）**：API / 类型 / 行为变更导致的 `tsc` 失败、测试失败、或已用接口的破坏性回归。
   - **P1（小改动可直接适配）**：明确落在 `pi-lazy-panel` 现有能力范围内的小同步（如已有命令对应的 settings 字段、tree 过滤模式、session 格式新增字段等），同步补测试并更新 `src/i18n/locales/{en,zh}.json`。
   - **P2（只提建议、严禁擅自写代码）**：
     - 直接忽略 `CLAUDE.md` 明确排除的范围（`/login`、`/logout`、`/model`、`/thinking`、`/scoped-models`、各家模型 / Provider 列表增删、与面板无关的内置工具改动）。
     - 涉及新交互或产品决策的大特性，只列在报告的「值得关注但暂未自动实现的新特性」中供人工评估。
3. **操作禁区**：禁止执行 `git commit`、`git push`、`gh pr`、`npm run install:pi`，禁止回退 `package.json` 中的 pi 版本号。
4. **固定中文报告结构**：要求写入临时报告文件，包含以下五节：
   - `## 结论`
   - `## pi 更新摘要`
   - `## 适配修改详情`
   - `## 值得关注但暂未自动实现的新特性`
   - `## 验证结果`

运行时，`scripts/pi-adapt.mjs` 读取 `.github/prompts/pi-adapt.md`，在末尾拼入动态上下文（版本号区间、增量 CHANGELOG、基线 `check`/`test` 输出、报告输出路径）后喂给 Claude Code 或 Codex。

---

## 四、AI Token 与环境变量配置

在 GitHub 仓库页面进入：**`Settings` → `Secrets and variables` → `Actions`**。

### 1. API 凭据（`Secrets` 页签 → `New repository secret`）

Claude 与 Codex 二选一配置即可，也可同时配置方便随时切换：

| Secret 名称 | 适用引擎 | 必填 | 说明 |
| :--- | :--- | :--- | :--- |
| `ANTHROPIC_API_KEY` | Claude | 用 Claude 时二选一 | Anthropic 官方 API Key，或兼容中转站的 Key |
| `CLAUDE_CODE_OAUTH_TOKEN` | Claude | 用 Claude 时二选一 | 使用 Claude 订阅账号时，本地执行 `claude setup-token` 生成的 OAuth Token |
| `ANTHROPIC_BASE_URL` | Claude | 可选 | 使用 API 中转 / 自定义端点时填写 |
| `OPENAI_API_KEY` | Codex | 用 Codex 时必填 | OpenAI 官方 API Key，或兼容中转站的 Key |
| `OPENAI_BASE_URL` | Codex | 可选 | 使用自定义 OpenAI 兼容端点时填写 |

> Secrets 由 GitHub 加密保存并在 Actions 日志中自动脱敏；且定时任务只有在检测到 pi 新版本时才会启动 Agent，平时检查不消耗 Token。

### 2. 引擎与模型控制（`Variables` 页签 → `New repository variable`）

| Variable 名称 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `PI_ADAPT_AGENT` | `auto` | 可选 `auto`（优先 Claude，否则 Codex）、`claude`、`codex` |
| `PI_ADAPT_MODEL` | *(空，使用 CLI 默认)* | 可选，显式指定模型 ID |
| `PI_ADAPT_REVIEWER` | 仓库所有者 | PR 通知的 GitHub 用户名 |

### 3. 可选：SMTP 直发邮件通知（`Secrets` 页签）

如需在 PR 创建 / 更新后直接收到带中文摘要的邮件，可配置以下 Secret（未配置时自动跳过）：

- `SMTP_HOST`（如 QQ 邮箱 `smtp.qq.com`、Gmail `smtp.gmail.com`、Resend `smtp.resend.com`）
- `SMTP_PORT`（如 `465`）
- `SMTP_USERNAME`（发信邮箱账号）
- `SMTP_PASSWORD`（邮箱授权码 / App Password）
- `NOTIFY_EMAIL`（收信邮箱地址）

---

## 五、Fine-grained PAT 说明与配置

### 什么是 Fine-grained PAT？

**Fine-grained PAT（Fine-grained Personal Access Token，精细粒度个人访问令牌）** 是 GitHub 新一代 API 访问凭证。相比老版 Classic PAT 动辄授权账号下全部仓库，Fine-grained PAT 可以**仅绑定到 `pi-lazy-panel` 单一仓库**，并只授予最小必要权限，安全性高得多。

### 配与不配的区别

GitHub Actions 默认提供临时 `GITHUB_TOKEN`，但为了防止工作流死循环，**用默认 `GITHUB_TOKEN` 推送分支或创建的 PR 不会自动触发仓库里已有的 `.github/workflows/ci.yml`**。

| 方案 | PR 页面是否自动触发 `ci.yml` | GitHub 原生 Review 邮件 | 适用场景 |
| :--- | :--- | :--- | :--- |
| **不配 PAT**（回退用内置 `GITHUB_TOKEN`） | ❌ 不自动触发（但 `pi-adapt.yml` 提 PR 前已跑完完整 `checks.mjs`） | ✅ **直接支持**（PR 作者为 `github-actions[bot]`，可直接设你为 Reviewer 并触发邮件） | 最省事，零额外配置 |
| **配置 Fine-grained PAT**（`PI_ADAPT_GH_TOKEN`） | ✅ **自动触发 `ci.yml`**，PR 底部出现正式 Checks 绿勾 | ⚠️ GitHub 不允许作者 Review 自己的 PR，建议配合第四节的 **SMTP 邮件** 通知 | 希望 PR 上展示正式 `ci.yml` 状态，或开启了分支保护强制要求 CI 通过 |

workflow 将兼容两种方式：配置了 `PI_ADAPT_GH_TOKEN` 时优先使用，未配置时自动回退到 `GITHUB_TOKEN`。

> 若使用内置 `GITHUB_TOKEN` 创建 PR，请在仓库 **`Settings` → `Actions` → `General` → `Workflow permissions`** 中勾选 **Allow GitHub Actions to create and approve pull requests**。

### Fine-grained PAT 配置步骤

1. 登录 GitHub → 点击右上角头像 → **`Settings`**。
2. 左侧栏拉到最底 → **`Developer settings`** → **`Personal access tokens`** → **`Fine-grained tokens`** → 点击 **`Generate new token`**。
3. 填写基础信息：
   - **Token name**：`pi-lazy-panel-adapt`
   - **Expiration**：选择有效期（如 90 天或 1 年；到期前 GitHub 会发邮件提醒）
4. **Repository access**：选择 **`Only select repositories`** → 仅勾选 **`JessieChan0730/pi-lazy-panel`**。
5. **Permissions → Repository permissions**，仅开启以下两项（`Metadata` 会自动保持 Read-only，其余全部 `No access`）：
   - **`Contents`** → **`Read and write`**（推送 `chore/adapt-pi` 分支）
   - **`Pull requests`** → **`Read and write`**（创建 / 更新 PR、打标签、指派人员）
6. 点击底部的 **`Generate token`**，复制生成的 `github_pat_...` 字符串（仅显示一次）。
7. 回到 `pi-lazy-panel` 仓库 → **`Settings` → `Secrets and variables` → `Actions` → `New repository secret`**：
   - Name：`PI_ADAPT_GH_TOKEN`
   - Secret：粘贴 token 并保存。
