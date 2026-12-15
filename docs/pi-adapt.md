# pi 新版本自动适配指南

仓库内置了一套基于 GitHub Actions 的自动适配工作流（`.github/workflows/pi-adapt.yml`），每天北京时间 **13:17 和 01:17** 定时检测 npm 上 `@earendil-works/pi-coding-agent` 是否有新版本，有更新时自动拉取增量 `CHANGELOG.md`、通过 pi CLI 直连 DeepSeek 官方平台分析与适配、跑完仓库门禁后提 PR 通知人工 Review；与插件职责相关、需要产品决策的 P2 新功能另提原生 **Type = Feature** 的 Issue，评论 @ 维护者审批，不自动实现。

定时表达式为 `17 5,17 * * *`（UTC 05:17 / 17:17），每天检查两次，避开 GitHub Actions 整点（`:00`）高峰并安排在 DeepSeek 非高峰时段。GitHub Actions 定时触发可能延迟，实际模型调用与计费时段以请求发生时为准。

**核心原则**：
- 以 `main` 分支 `package.json` 的 `devDependencies["@earendil-works/pi-coding-agent"]` 作为已适配版本基线；PR 合并后即自动记录。
- 无新版本或已有覆盖该版本的未合并 PR（通过 PR 正文里的 `<!-- pi-adapt-target: X.Y.Z -->` 标记判断）时在 `npm install` 之前就退出，**零 AI 消耗**。
- 自动适配 PR 使用 **`deepseek`** 标签，具体模型显示在 PR 正文中；防重仍优先识别 `chore/adapt-pi` 分支，并兼容旧 `pi-adapt` 标签。更新已有 PR 时自动移除旧标签、添加新标签；已覆盖目标版本而跳过的 PR 不会自动改标签，可在 GitHub 页面手动修改。
- 无需修改源码时也会开一个轻量 PR（仅含 `package.json` / `package-lock.json` 与中文分析报告），合并即可更新版本基线，避免定时任务反复触发。

---

## 一、涉及的文件

| 文件 | 作用 |
| :--- | :--- |
| `.github/workflows/pi-adapt.yml` | 定时（每天北京时间 13:17 / 01:17）与手动（`workflow_dispatch`）触发的工作流 |
| `.github/prompts/pi-adapt.md` | AI 适配边界规范（P0/P1/P2 分级、插件职责、P2 JSON 候选、禁区、中文报告模板） |
| `scripts/pi-adapt-core.mjs` + `.d.mts` | 纯函数核心（版本比较、增量 CHANGELOG 提取、防重决策、人工修改分支保护与 lease 参数、引擎选择、Prompt/PR 拼装） |
| `scripts/pi-adapt.mjs` | CLI 编排入口（`check` / `prepare` / `run-agent` / `check-boundaries` / `finalize` / `stamp-pr-body` / `publish-features` / `email` / `diagnostics`） |
| `scripts/pi-adapt-guard.mjs` + `.d.mts` | AI 改动硬边界（升级后基线快照、路径白名单与禁区、依赖与 lockfile 核对、测试删除与新增跳过 AST 检查） |
| `test/scripts/pi-adapt-guard.test.ts` | AI 改动硬边界与越界阻断流程的离线回归测试 |
| `scripts/pi-adapt-diagnostics.mjs` + `.d.mts` | 持久子进程日志、失败阶段记录、脱敏诊断快照与代码 diff |
| `test/scripts/pi-adapt-diagnostics.test.ts` | 失败 / 超时 / 日志落盘 / 脱敏 / 附件收集的离线回归 |
| `scripts/pi-adapt-features.mjs` + `.d.mts` | P2 候选校验、Issue 防重、原生 Feature 类型与审查评论发布 |
| `test/scripts/pi-adapt-features.test.ts` | P2 校验、GitHub 发布与重跑恢复的离线测试 |
| `test/scripts/pi-adapt-protection.test.ts` | 人工修改分支保护、SHA 比对、`manual-in-progress` 暂停、PR 提示防重与 `--force-with-lease` 回归 |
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
| `PI_ADAPT_REVIEWER` | 仓库所有者 | PR Assignee / Reviewer 与 P2 Issue 评论 @ 的单个 GitHub 用户名（本仓库默认 `JessieChan0730`） |

**从旧配置迁移**：新增 Secret `DEEPSEEK_API_KEY`，将 `PI_ADAPT_MODEL` 清空或改为 `deepseek-flash`。旧的 `deepseek-v4.1-flash` 是非官方调用名称，会在检查阶段被拒绝。删除不再使用的 `PI_ADAPT_AGENT` Variable；旧 Anthropic/OpenAI Secrets 与端点不会被工作流读取。官方模型说明见 [Models & Pricing](https://api-docs.deepseek.com/quick_start/pricing)。

### 3. PR / Issue 权限与可选 Fine-grained PAT

工作流优先使用 `PI_ADAPT_GH_TOKEN`，未配置时自动回退到 GitHub 内置 `GITHUB_TOKEN`：

- **最简方案（不配 PAT）**：在 **`Settings` → `Actions` → `General` → `Workflow permissions`** 中勾选 **Allow GitHub Actions to create and approve pull requests**。
  - PR 由 `github-actions[bot]` 创建，可直接把你设为 Reviewer 触发 GitHub 原生邮件通知；
  - 缺点是内置 `GITHUB_TOKEN` 推的 PR 不会自动触发仓库的 `.github/workflows/ci.yml`（但 `pi-adapt.yml` 提 PR 前已经完整跑过同一套 `scripts/checks.mjs`）。
- **配置 Fine-grained PAT（`PI_ADAPT_GH_TOKEN`）**：
  1. GitHub 个人 **`Settings` → `Developer settings` → `Personal access tokens` → `Fine-grained tokens` → `Generate new token`**。
  2. **Repository access** 仅勾选 `JessieChan0730/pi-lazy-panel`。
  3. **Repository permissions** 开启 **`Contents: Read and write`**、**`Pull requests: Read and write`** 与 **`Issues: Read and write`**（已有 PAT 也需补 Issues 权限）。
  4. 生成后存入仓库 Secret `PI_ADAPT_GH_TOKEN`。
  - 优点：PR 会自动触发 `ci.yml` 展示正式 Checks 状态；
  - 注意：GitHub 不允许 PR 作者 Review 自己的 PR，建议配合下方可选 SMTP 邮件通知。

工作流自身声明 `issues: write`。仓库需要启用 Issues 及原生 **Feature Issue Type**；脚本通过 `type: "Feature"` 创建并核对返回类型，不用 `feature` 标签冒充 Type。不支持该类型或权限不足时明确失败，不悄悄降级。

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
- `force`：勾选后忽略「版本已是最新」和「已有 PR 覆盖」防重检查，适合首次联调或重跑；**不会绕过人工修改分支保护**

### 2. 本地只读验证检查逻辑

不修改任何仓库文件，直接在本地测试版本与 PR 检查（加 `--dry-run` 可跳过 AI 凭据校验）：

```sh
GH_TOKEN=$(gh auth token) node scripts/pi-adapt.mjs check --dry-run
```

临时状态文件默认写在系统临时目录的 `pi-adapt/` 下（可通过 `PI_ADAPT_WORKDIR` 覆盖），不会污染 git 工作区。

---

## 四、P2 功能提案边界与审查

- **插件定位**：lazygit 风格的会话管理与浏览 TUI，SESSIONS / TREE / CONTENT 联动；不是 pi 的全功能控制中心。
- **可评估**：直接改善会话恢复 / 管理 / 归档 / fork / clone、树导航 / 标签 / 摘要、内容浏览 / 搜索、导入导出分享、会话信息 / 上下文 / 压缩，或支撑这些流程的面板设置与交互的新能力。例如新增会话比较或分支预览 API。
- **不提 Issue**：`/mcp` 与 MCP 管理、通用登录 / 登出、模型切换 / thinking / scoped-models、Provider / 价格与无关内置工具更新。新命令或新面板本身不是提案理由。
- **先核对再建议**：AI 必须读项目说明、设计和当前代码 / 测试，说明已有能力、真实缺口、用户收益、最小范围、风险与需维护者决定的事项。已实现的不重复提；P0 破坏性适配与 P1 小同步仍在适配 PR 中完成，不转成 P2。
- **证据与候选**：AI 输出临时 `feature-proposals.json`（最多 5 个独立提案），每项必须有允许领域、稳定 key、本次增量版本、对应 CHANGELOG 原文证据及相关性 / 缺口 / 方案 / 风险。无相关新功能也必须写空数组；缺文件、格式不合法、证据不匹配或包含排除命令时拒绝发布，不从报告自由文本猜 Issue。领域及证据是脚本硬校验，业务相关性和新功能价值仍由 AI 判断、最终人工审查。
- **发布顺序**：外部 workflow 在适配 PR 步骤后创建原生 Type=Feature Issue，再另发评论 `@JessieChan0730`（可用 `PI_ADAPT_REVIEWER` 改）；AI 不直接写 GitHub。正文含版本、上游证据、插件关系、当前缺口、最小接入范围、风险及 PR / Workflow 链接。创建提案不代表批准，不自动实现 / 合并。
- **防重与人工结论**：prepare 给 AI open / closed Issue 快照供语义去重；发布前分页重查全部 Issue，以稳定 key（不含版本）及相同标题防重，排除 PR。已关闭的不重开；人工同名 Issue 只引用，不改正文、不重复 @。已有自动提案不覆盖人工编辑，仅补齐缺失的 Feature 类型或审查评论。同一功能改名的人工 Issue 依赖 AI 的语义判断，不保证机械防重。
- **独立于代码改动**：即使仅升级依赖或 force 后没有代码改动 / 没有 PR，相关候选仍可发布。无新版本或已有适配 PR 覆盖版本时仍在 check 阶段跳过，不调用 AI、不新提 Issue。

## 五、运行诊断附件（Artifact）

工作流在成功、失败或取消后都**尝试**执行诊断收集和上传，在本次 Actions 运行页面底部 **Artifacts** 下载 `pi-adapt-diagnostics-<run_id>-<attempt>`，保留 **14 天**。这是运行附件，不是 Git 提交，不进入 PR 的代码改动。

| 文件 | 内容 |
| :--- | :--- |
| `prompt.md` | 本轮 AI 输入（生成后才存在） |
| `agent.log` | AI stdout / stderr，执行时持续落盘，异常退出仍保留先前输出 |
| `report.md` / `feature-proposals.json` | AI 已写出的报告及 P2 候选（未完成时可能缺失或不完整） |
| `install.log` / `baseline-check.log` / `baseline-test.log` | 安装及升级后基线检查日志 |
| `boundary-check.log` / `boundary-report.json` | AI 改动硬边界检查明细与结构化违规清单 |
| `checks.log` / `failure.log` | 最终门禁结果与命令异常 |
| `changes.patch` | 本轮启动前 HEAD 到当前代码的 diff，含未跟踪的普通文本文件；PR 提交后仍能保留本轮改动 |
| `result.json` | 版本 / 模型、AI 退出码 / 信号 / 超时标记、阶段状态、PR 链接、实际包含文件和收集异常 |

- 原始日志在 runner 临时目录持续写入，上传前只复制固定白名单并脱敏；不上传 `state.json`、环境变量全集、`agent/`、`auth.json` 或其他任意临时文件。每次上传指向新建的独立快照目录，避免夹带旧轮次资料。
- 使用当前配置的 API Key / GitHub Token / SMTP 凭据值（含常见编码形式）做替换，同时过滤常见 token、Bearer、password / API Key 格式及私钥块。脱敏不是针对任意未知敏感内容的完整安全保证；附件仍可能包含仓库源码或业务文字，需注意仓库附件可见范围。
- 单个资料文件超过 **10 MiB** 时不复制，在结果与 Summary 中注明；二进制或凭据路径的未跟踪文件不纳入 patch。没有生成的文件不伪造；某项收集失败尽量保留其他资料。
- Actions Summary 展示版本、模型、失败阶段、超时标记、已有 PR 链接和附件名称。附件以实际上传成功为准：checkout 未完成、runner 崩溃、强制终止、整个 job 超时或上传网络失败，都可能使附件无法保存。
- AI 自身默认 20 分钟超时，子进程超时后终止其进程树，不响应时升级终止；AI 步骤设置 22 分钟上限。整个 job 仍是 35 分钟，附件收集 / 上传分别设置 2 / 3 分钟上限。
- **AI 超时、异常退出或改动越界均停止后续自动提交 / PR / P2 Issue，不自动发布残缺或越界成果**。仅下载诊断资料供人工接手；AI 正常结束且边界检查通过、但门禁失败仍保留原有 Draft PR 行为。脱敏可能改变 patch 内容，应用前必须人工检查。
- 诊断阶段不增加失败邮件或自动重试；无更新或因分支保护跳过的运行只产生小型结果附件，仍不调用 AI。

## 六、AI 改动硬边界

为防止 AI 通过修改规则、门禁、测试配置或依赖声明让有问题的适配“通过检查”，工作流在 `prepare` 完成 pi 依赖升级与 `npm install` 后、启动 AI 前保存基线快照（`baseline.json`，存于临时目录不进工作区）；AI 结束后**先执行 `check-boundaries` 检查改动边界，再运行门禁，最后才允许提交**（`finalize` 也会在加载门禁脚本前再次复核）。

| 对象 | 规则 |
| :--- | :--- |
| `src/`（`.ts` / `.json`）与 `index.ts` | 允许适配修改（禁止删除 `index.ts`） |
| `test/`（`.ts` / `.json`） | 允许补充和调整测试，但禁止删除已有测试文件、清空全部用例，或新增 `test.skip` / `test.todo` / `test.only` / `{ skip / todo / only }` / `t.skip()` 等逃避验证的行为 |
| 普通功能文档 | 允许同步已有文档（`README.md`、`README.zh.md`、`docs/design.md`、`docs/keybindings*.md`、`docs/theme.md` 等），禁止删除或新建未允许文档；禁止修改 `docs/pi-adapt.md` / `docs/release.md` |
| `.github/`、门禁脚本（`scripts/`）、Git hooks（`.husky/`） | 禁止修改 |
| TypeScript、ESLint、测试与工具配置 | 禁止修改（`tsconfig*.json`、`eslint.config.*`、`commitlint.config.*`、`.editorconfig`、`.npmrc`、`.gitignore` 等） |
| `CLAUDE.md`、`AGENTS.md` | 禁止修改，不能让 AI 改自己的约束 |
| `package.json` | AI 阶段不得改变依赖、`scripts`、`peerDependencies` 等配置；两个 pi 包的升级由 `prepare` 完成 |
| `package-lock.json` | 核对与允许的依赖声明和 `prepare` 基线一致，不能借适配引入新依赖 |

同时核对：
- `@earendil-works/pi-coding-agent` 在 `package.json` 与 `package-lock.json` 中均为指定目标版本。
- `@earendil-works/pi-tui` 在 `package.json` 与 `package-lock.json` 中均为指定配套版本。
- 不存在未经允许的新文件、越界路径、符号链接或 AI 自行执行 `git commit` / 切换分支改写历史。
- 基于 TypeScript AST 对比基线与当前测试文件：已有平台跳过（如 Windows 专属测试）不会误报，但任何**新增**的跳过 / todo / only 都会被拦截。

**越界后的处理（不自动回滚）**：
- 绝不自动回滚越界文件后继续提交（剩余代码可能依赖这些修改）。
- 直接列出违规文件与规则，输出到日志、Actions Summary 以及诊断附件中的 `boundary-check.log` / `boundary-report.json`。
- 继续执行 `diagnostics` 上传完整脱敏诊断与 `changes.patch`（完整 diff）。
- 停止后续门禁、提交、推送、PR 创建/更新及 P2 Feature Issue 发布，留给维护者人工判断。

**已知限制**：
- 机械边界检查能阻止改配置、改门禁、改依赖、删测试、新增跳过测试等行为，但无法完全判断断言是否被削弱或业务修改是否合理，这些仍需人工 Review。
- 该检查不是 `bash` 工具的安全沙箱，主要防止 AI 误操作和越界修改。

## 七、人工修改分支保护

当你接手未合并的 `chore/adapt-pi` PR 并向该分支提交人工修改后，后续定时任务或手动 `force` 运行**不会重置并覆盖你的提交**：

1. **发布 SHA 记录**：每次工作流 `git push` 成功后，才将本次自动发布的 40 位 commit SHA 写入 PR 正文隐藏标记 `<!-- pi-adapt-commit: <sha> -->`（紧跟 `<!-- pi-adapt-target: X.Y.Z -->`）。
2. **更新前比对**：下一次准备更新已有 PR 时，`check` 通过 `git ls-remote` 获取远端 `chore/adapt-pi` 当前 SHA 并与 PR 正文里的上次自动发布 SHA 比对；仅当两者一致（且 PR head SHA 一致）时才允许自动重置与更新。不只依赖提交作者，避免个人 PAT 或修改机器人提交导致误判。
3. **人工暂停标签与保守策略**：
   - 给 PR 添加 **`manual-in-progress`** 标签即可明确暂停自动更新。
   - 旧 PR 缺少 `<!-- pi-adapt-commit: ... -->` 标记、标记被手动删除、或 PR 不在 `chore/adapt-pi` 上时，一律采取保守策略，拒绝覆盖。
4. **发现人工修改时的行为**：
   - 不重置分支、不启动 AI、不推送。
   - 在原 PR 留一次提示评论（含隐藏标记 `<!-- pi-adapt-protected-notice: X.Y.Z -->`），按目标版本防重，避免每天重复评论。
   - `force` 仅绕过版本防重，**不绕过**上述任何一项保护。
5. **运行期间防竞争（lease）**：
   - `git push` 显式传入 `--force-with-lease="refs/heads/chore/adapt-pi:${EXPECTED_REMOTE_SHA}"`（新分支时预期值为空，要求远端尚不存在该分支），同时推送前再次校验 PR 是否新增了 `manual-in-progress` 标签。
   - 若你在 AI 运行期间向 `chore/adapt-pi` 推送了新提交，推送会被远端原子拒绝，人工提交保持完好；AI 本轮产物仍通过诊断 Artifact 保留。

## 八、异常与人工介入

- **AI 未能修完所有报错**：`finalize` 不会丢弃成果，而是自动把 PR 设为 **Draft PR**，并在 PR 正文里附上各项检查结果与失败日志折叠块，供人工接手在 `chore/adapt-pi` 分支上继续修复。
- **pi 连续发布多个小版本**：已有未合并的 `chore/adapt-pi` PR 但新版本高于其目标版本时，仅当远端分支 SHA 仍等于上次自动发布 SHA 且未加 `manual-in-progress` 标签，下次定时任务才会基于最新 `main` 重置 `chore/adapt-pi`、提取完整区间的增量 CHANGELOG 并直接更新原 PR，不会刷屏开多个 PR；若分支已有人工提交则停止改写并在原 PR 留言提示。
- **P2 发布失败**：不会阻止已经完成的适配 PR，但会让 workflow 报错；检查 Issues 权限、Feature 类型与候选格式。新建成功但评论失败时重跑可补评论而不重复建 Issue；由于版本防重仍存在，联调重试需要勾选 `force`。没有未解决的候选时不会读写 GitHub Issue API（prepare 的只读快照除外）。
- **AI 凭据失效或 CLI 崩溃**：`run-agent` 步骤直接失败报错，不会提交残缺改动；检查本次运行的诊断 Artifact，其中可能保留部分日志、报告和 diff。
- **未配置 `DEEPSEEK_API_KEY`**：仅在需要适配时校验，未发现新版本仍零 AI 消耗退出；不会尝试旧供应商凭据。
- **模型 ID 无效**：检查 `PI_ADAPT_MODEL`，仅接受上述官方模型 ID，不接受路由前缀、模糊名称或 thinking 后缀。
- **DeepSeek 报 401 / 余额不足 / 限流**：检查官方平台 Key、余额和 API 服务状态。改用官方协议不代表可以消除网络或服务端故障；失败时仍停止流程，不提交残缺改动。
- **执行权限**：pi 的 `bash` 工具不是安全沙箱。只在受控仓库的 GitHub runner 中运行；适配边界由 `.github/prompts/pi-adapt.md` 提示约束与 `check-boundaries` 机械校验双重把关，但无法替代对断言质量与业务合理性的人工 Review。
