[English](./README.md) | **中文**

# pi-lazy-panel

## 简介

pi-lazy-panel 是 [pi](https://pi.dev) 会话和会话树管理的面板，提供类似于 lazygit 的操作方式和 TUI 风格。安装后在 pi 中执行 `/lazy-panel`（或直接按插件注册的 `alt+l` 快捷键），即可打开一个占满终端的三面板界面：

- 左上 **SESSIONS**：历史会话列表（对应 `/resume`）
- 左下 **TREE**：当前所选会话的对话树（对应 `/tree`，随上方选择自动切换）
- 右侧 **CONTENT**：所选节点的对话详情，用 pi 原生 Markdown 渲染，区分「我」和「AI」

围绕会话的常用操作（新建 / 恢复 / 分叉 / 克隆 / 改名 / 删除 / 压缩 / 导出 / 导入 / 分享 / 复制 / 置顶 / 归档 / 上下文占用）都收敛成单键快捷键，全程无需鼠标。

按 `,`（或执行 `/lazy-panel settings`）打开内置的**设置面板**：常规（语言、默认范围、默认排序）、布局（左侧栏宽度）、快捷键（按作用域，直接按下想绑的键来录入；页面顶部还有 pi 级打开面板的快捷键）、主题（切 pi 自己的主题）。每一处改动立即生效并写回 `~/.pi/agent/lazy-panel.json`，不需要手写 JSON。

## 界面预览

![pi-lazy-panel 界面预览](https://raw.githubusercontent.com/JessieChan0730/pi-lazy-panel/HEAD/assets/readme/preview-zh.png)

## 特点

1. **纯粹的键盘流** — 大部分操作使用单键就能完成（`h`/`j`/`k`/`l` 与方向键移动、`d` 删除、`r` 改名，参考 lazygit）；`?` 列出当前面板的全部命令，并支持选中后直接 `Enter` 执行
2. **三面板联动** — SESSIONS → TREE → CONTENT 随光标移动自动级联刷新
3. **覆盖全套会话命令** — resume / new / fork / clone / rename / delete（支持批量删除及空闲当前会话的强制删除）/ compact / export / import / share / copy
4. **组织管理与安全保护** — 支持会话置顶（`p`）、多选（`Space`）、无破坏性归档与跨目录归档管理器（`x` / `X`）、跨终端实时运行中标记，以及对话运行期间切换会话前的二次确认
5. **会话树导航** — 可折叠大纲（`z`）、五种过滤模式（`f`）、完整树对话框（`a`）、节点标签与修改时间（`L` / `T`），并可恢复到任意节点，选择「不摘要 / 摘要 / 自定义摘要」处理被放弃的分支
6. **上下文占用与更新日志** — 分类查看模型上下文窗口占用并预览/复制 prompt（`u`），以及双标签页同时查看 `pi` 和 `pi-lazy-panel` 更新日志（`@`）
7. **lazygit 风格搜索** — `/` 就地跳转、`n` / `N` 循环，支持 `name:` `model:` `path:` `tag:` `role:` `after:` `before:` 限定词
8. **内置设置面板（`,` 或 `/lazy-panel settings`）** — 就地编辑常规 / 布局 / 快捷键 / 主题；快捷键靠按键录入并在写入前拦截冲突，主题直接切换 pi 内置主题与 `~/.pi/agent/themes/` 自定义主题，改一处立刻落盘一处
9. **双语、高度可定制且开箱即用** — 支持中英文（跟随系统语言），可在 `~/.pi/agent/lazy-panel.json` 覆盖任意键位，支持轻量鼠标操作（滚轮、单击、双击），并提供 pi 级全局快捷键（默认 `alt+l`，可通过 `openShortcut` 修改或关闭）

## 快速开始

需要已安装 [pi](https://pi.dev)，在 pi 中执行安装命令：

```bash
# npm
pi install npm:pi-lazy-panel

# GitHub
pi install git:github.com/JessieChan0730/pi-lazy-panel
```

安装后在 pi 里执行 `/lazy-panel`（或按 `alt+l`）打开面板，`?` 可查看当前面板的全部快捷键，`,`（或 `/lazy-panel settings`）打开设置页。

卸载插件：

```bash
# npm
pi remove npm:pi-lazy-panel

# GitHub
pi remove git:github.com/JessieChan0730/pi-lazy-panel
```

通过 npm 安装时，插件更新后 pi 会在下次启动时显示更新说明；通过 git 安装的不包含这份说明，请查看 [GitHub Releases](https://github.com/JessieChan0730/pi-lazy-panel/releases)。

## 本地开发

pi 相关的包是 `devDependencies`，克隆后必须先安装依赖：

```bash
npm install            # 安装依赖（含 pi 相关包，默认不会自动装）
npm run dev            # 用 pi -e ./index.ts 临时加载插件，不写配置
npm run install:pi     # pi install . 把本目录注册进 pi，只需一次；改完代码在 pi 里 /reload 即最新
npm run uninstall:pi   # pi remove . 从 pi 中移除本目录
```

如果本机同时也装了 npm 版，开发测试本地副本时建议用 `pi config` 禁用 npm 版扩展，或用 `pi remove npm:pi-lazy-panel` 卸载，随后在 pi 中 `/reload` 或重启。多份副本同时启用时，打开面板的全局快捷键会在每次按键时按自身入口路径解析真实的命令名（`/lazy-panel` 或 `/lazy-panel:N`）；多个扩展共用同一个快捷键时仍由 pi 决定后加载者生效，无法唯一匹配时只会显示警告，不会发送无效命令。

提交前请跑全部检查（与 pre-push 钩子一致）：

```bash
npm run lint           # ESLint
npm run check          # tsc --noEmit
npm test               # 单元测试
npm run i18n:check     # 中英文案对齐
```

## 兼容性

- **运行环境**：Node.js ≥ 20。
- **pi 版本**：作为 pi 插件运行，依赖 pi 的会话 API（`@earendil-works/pi-coding-agent`）。
- **运行模式**：仅在 pi 的 TUI 模式下可用（非 TUI 模式下 `/lazy-panel` 会拒绝打开）。
- **操作系统**：跨平台，Windows / macOS / Linux 均可（路径按平台统一处理）。
- **终端**：regular 模式下的鼠标支持需要终端支持 SGR 鼠标上报（现代终端基本都支持）；不支持也不影响键盘操作。
- **可选外部命令**：`/share` 会打开目的地菜单 —— Auto（`gh` 已登录就用私有 GitHub Gist，否则 Radius）/ GitHub Gist / Radius。Radius 使用 pi 的 `/login radius` 凭据，Gist 路径需要已登录的 GitHub CLI（`gh`）；未登录时显式选 Radius 会在面板内直接引导完成登录（账号 / API Key，浏览器或设备码），成功后继续分享。删除会话时若存在 `trash` 则移入回收站，否则直接删除。

## 配置文件

配置文件位于 `~/.pi/agent/lazy-panel.json`，所有字段均为可选，缺省时使用内置默认值：

```json
{
 "locale": "zh",
 "openShortcut": "alt+l",
 "defaultScope": "all",
 "defaultSort": "recent",
 "leftColumnRatio": 0.25,
 "keymap": {
  "global": { "help": "F1", "scope-all": ["A", "ctrl+space"] },
  "sessions": { "session-delete": "ctrl+d", "session-share": null }
 }
}
```

| 字段              | 说明             | 可选值 / 范围                                       | 默认               |
| ----------------- | ---------------- | --------------------------------------------------- | ------------------ |
| `locale`          | UI 语言          | `"en"` / `"zh"`                                     | 跟随系统语言       |
| `openShortcut`    | 在 pi 里打开面板的全局快捷键 | 带修饰键的单个键，或 `F1`–`F12`；`null` 关闭 | `"alt+l"` |
| `defaultScope`    | 打开时的会话范围 | `"current-folder"` / `"all"`                        | `"current-folder"` |
| `defaultSort`     | 会话列表排序     | `"recent"` / `"created"` / `"title"` / `"threaded"` | `"recent"`         |
| `leftColumnRatio` | 左侧列宽占比     | `0.15` ~ `0.6`                                      | `0.25`             |
| `keymap`          | 自定义快捷键     | 见下                                                | 内置键位           |

`keymap` 按 `scope`（`global` / `sessions` / `tree` / `content` / `tree-dialog`）分组，键为动作 id、值为一个或多个 chord（如 `"ctrl+d"`、`["A", "ctrl+space"]`）；用户提供的键位**整体替换**该动作的默认值，`null` 表示解绑。完整的动作 id 与键位说明见 [docs/keybindings.zh.md](./docs/keybindings.zh.md)。

`openShortcut` 在扩展加载时读一次——改完要在 pi 里 `/reload` 才生效；设为 `null` 就只保留 `/lazy-panel` 命令。设置页里也能改（**快捷键 → 打开面板快捷键（pi）**：按下新键 / 关闭 / 恢复默认）。

设置页（`,`）改的就是这个文件：只改动过的字段，其余内容（含缩进、行尾）原样保留；其他窗口的不相交修改会自动合并，同字段冲突时停下写入并提供重试。

## 计划与已知问题

后续工作以适配新版本 pi、细节打磨与问题修复为主。

两个已知的显示问题仍未解决：关掉 `?` 后马上切面板会闪一帧残影；pi 处于 regular（主屏）模式时，会话很长会把面板顶部截断——后者用 `pi --tui-mode fullscreen`（或 pi 的 `settings.json` 里 `"tuiMode": "fullscreen"`）可以避开。

## 贡献

欢迎贡献代码——本地环境、代码规范与提交 / PR 流程见 [CONTRIBUTING.zh.md](./CONTRIBUTING.zh.md)。

## License

基于 [MIT 许可证](./LICENSE)授权。
