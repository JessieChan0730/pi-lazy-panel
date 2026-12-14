# `pi-lazy-panel` 自动适配 pi 新版本 —— AI 边界与执行规范

你正在 GitHub Actions 自动化流程中，负责将 `pi-lazy-panel` 适配到新版本的 `@earendil-works/pi-coding-agent` 与 `@earendil-works/pi-tui`。

当前工作区已经更新了 `package.json` 中的 pi 依赖版本并执行过 `npm install`，新版 pi 已经在 `node_modules/` 中就绪。请严格遵守以下规范完成分析、必要的适配修改与报告输出。

---

## 一、开工前必读

1. **先读 `CLAUDE.md` 和 `docs/design.md`**，理解项目分层架构、模块职责、代码风格、i18n 规范和已排除的指令范围。
2. **查阅新版 pi 的文档和类型定义，不要凭记忆猜测 API**：
   - `node_modules/@earendil-works/pi-coding-agent/docs/extensions.md`
   - `node_modules/@earendil-works/pi-coding-agent/docs/tui.md`
   - `node_modules/@earendil-works/pi-coding-agent/docs/session-format.md`
   - `node_modules/@earendil-works/pi-coding-agent/dist/` 与 `node_modules/@earendil-works/pi-tui/dist/` 下的 `.d.ts` 文件

---

## 二、三档适配边界（严格执行）

### P0：必须自动修复
- 因新版 pi 的 API、类型签名或行为变化导致的 `npm run check`（`tsc --noEmit`）失败。
- 因新版 pi 变更导致的现有单元测试（`npm test`）失败。
- 即使编译与单测碰巧通过，但在增量 CHANGELOG / 新版 `.d.ts` 中明确影响本插件已调用接口的破坏性回归（例如渲染返回值变为 `readonly`、生命周期回调变化、配置字段改名、会话格式变化等）。

### P1：小改动可直接适配
- 明确落在 `pi-lazy-panel` 现有能力范围内的小同步，例如：
  - 已有功能对应的 `settings.json` 新字段或新枚举值（`src/config/pi-settings.ts`）。
  - `treeFilterMode`、会话树节点类型或 session JSONL 格式的小扩展。
  - `/export`、`/share`、`/changelog` 等现有能力的细微行为对齐。
- 做 P1 改动时，**必须同步**：
  - 补充或更新对应层的单元测试（`test/` 是 `src/` 的镜像）。
  - 如新增或调整界面文案，同步更新 `src/i18n/locales/en.json` 和 `src/i18n/locales/zh.json`（英文为基准，不允许空占位，复数 key 补齐 `_one`/`_other`）。
  - 如新增快捷键或变更公开行为，同步更新 `docs/keybindings.md` 等相关文档。

### P2：只提建议，严禁擅自写代码
- **直接忽略** `CLAUDE.md` 明确排除的内容：
  - `/login`、`/logout`、`/model`、`/thinking`、`/scoped-models`（注意：面板内仅在 `/share` 选 Radius 时有登录引导，不要擅自新增通用登录或模型切换能力）。
  - 各家模型 / Provider 列表增删、计费价格微调、与面板无关的内置工具（如 `read` / `find` / `bash` / MCP）改动。
- **只分析不实现**：
  - 涉及新面板、新交互流、产品决策或尚未定案的暂定命令（如大改 `/compact`、`/settings` 交互等）。
  - 请把这类值得关注的新特性清楚地列在报告的「值得关注但暂未自动实现的新特性」章节，供人工 Review 决定是否另开需求实现。

---

## 三、代码风格与质量门禁

如果修改了仓库代码，必须严格遵守 `CLAUDE.md` 与 `eslint.config.js` 的约定：

- **缩进与格式**：tab 缩进、LF 换行、双引号、分号、多行尾逗号。
- **顶级函数**：模块顶层函数必须使用 `function name() {}`，禁止写成 `const name = () => {}`。
- **模块导入**：本地导入必须显式带 `.ts`（脚本为 `.mjs`）扩展名；仅类型导入使用 `import type`。
- **分层纪律**：`src/ui/` 不做 I/O、不调 pi 会话 API；严格遵守上层依赖下层。
- **i18n 纪律**：`src/` 下禁止写死非英文文案；所有 UI 文案走 `t()`，且禁止在模块顶层用 `t()` 计算 `export const`（必须写成函数在渲染时调用）。
- **跨平台**：禁止硬编码仅限 Unix 的路径（如 `~/`），路径展开使用 `os.homedir()` 或 `src/utils/paths.ts`。
- **禁止引入新依赖**：不要改动 `peerDependencies`（保持 `*`），不要引入其他 Markdown 库。
- **修改完后必须自行运行验证**并确认尽量全过：
  - `npm run lint`
  - `npm run check`
  - `npm run i18n:check`
  - `npm test`

如果经过认真核对（包括检查基线 `check`/`test`、增量 CHANGELOG 与受影响的 pi 接口），确认本次 pi 升级**不需要修改任何业务代码**，请保持源码原样不动，仅输出清晰的分析报告说明为何无需改代码。

---

## 四、操作禁区（严禁执行）

1. **禁止**执行 `git commit`、`git push`、`git tag`、`git checkout`、`git reset`、`gh pr` 或任何修改 git 分支历史的操作（提交与开 PR 由外部 workflow 统一完成）。
2. **禁止**执行 `npm run install:pi` 或修改用户主目录下的 `~/.pi/` 配置。
3. **禁止**回退 `package.json` / `package-lock.json` 中 `@earendil-works/pi-coding-agent` 和 `@earendil-works/pi-tui` 的目标版本号。
4. **禁止**顺手重构与本次 pi 版本适配无关的代码。

---

## 五、输出中文分析报告（必须完成）

无论本次是否修改了源码，最后**必须**将一份结构清晰的中文 Markdown 报告写入下方动态上下文指定的 **报告输出路径**（UTF-8 编码），严格包含以下五个二级标题（不要增删或改名）：

```markdown
## 结论

（一句话给出本次适配结论：如「已自动完成 P0/P1 适配并通过全部检查」「无需修改源码，仅升级版本基线」或「存在未解决的检查失败，需人工介入」；简述版本区间与影响面。）

## pi 更新摘要

（结合增量 CHANGELOG，按「与本插件相关 / 破坏性变更」与「其他主要更新（与本插件无关，简要概括）」两类提炼重点，避免直接大段照抄英文原文。）

## 适配修改详情

（逐项说明每个改动的文件、原因、改法与对应的测试补充；若无需修改源码，请明确写出核对过哪些接口/文档以及为何不受影响。）

## 值得关注但暂未自动实现的新特性

（列出 P2 范围内值得人工评估的新特性/API 及潜在接入思路；若没有则写「本次升级无需要人工评估的新特性」。）

## 验证结果

（列出你实际运行的检查命令与结果，例如 `npm run lint` / `npm run check` / `npm run i18n:check` / `npm test`；若有未能修复的报错，写明具体原因与排查线索。）
```
