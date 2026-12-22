/**
 * pi-lazy-panel — entry point.
 *
 * Registers the `/lazy-panel` command (and a pi-level shortcut that runs the
 * same command, see `registerOpenShortcut`). When invoked, it opens the
 * full-screen lazygit-style panel (see ./ui/app.ts). Everything else lives in
 * sub-modules:
 *
 *   config/   keymap + user configuration
 *   data/     read-only adapters over pi's SessionManager (sessions, tree, content)
 *   actions/  side-effecting operations (resume, restore, label, copy, delete, fork, ...)
 *   ui/       TUI components (panes, dialogs, footer, search bar)
 */

import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { KeyId, OverlayHandle } from "@earendil-works/pi-tui";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	cloneSession,
	compactSession,
	copyLastReply,
	copyText,
	deleteCurrentSession,
	deleteSession,
	forkSession,
	isCurrentSession,
	newSession,
	renameSession,
	resumeSession,
} from "./actions/session-actions.ts";
import { loginRadius, logoutRadius, openExternalUrl } from "./actions/radius-auth.ts";
import { radiusAuthenticated, shareSession } from "./actions/share-actions.ts";
import { exportSession, exportTarget, importProblem, importSession } from "./actions/transfer-actions.ts";
import { copyNodeText, labelNode, restoreNode } from "./actions/tree-actions.ts";
import { loadConfig, loadConfigSync, readConfigSnapshot, saveConfigPatch } from "./config/config.ts";
import { loadSessionFileState, updateSessionFileState } from "./config/archive.ts";
import { loadPiSettings } from "./config/pi-settings.ts";
import { createRunningSessionTracker, listRunningSessions, type RunningSessionTracker } from "./config/running-sessions.ts";
import { COMMAND_NAME } from "./constants.ts";
import { loadChangelog, loadPluginChangelog } from "./data/changelog.ts";
import { loadContent, loadForkPoints, loadSessionInfo } from "./data/content.ts";
import { loadContextUsage } from "./data/context-usage.ts";
import { resolveMarkdownLink } from "./data/links.ts";
import { initI18n, t } from "./i18n/index.ts";
import { filterSessions, listArchivedSessions as loadArchivedSessions, listSessions, sortSessions } from "./data/sessions.ts";
import { createSessionCache } from "./data/session-cache.ts";
import { LazyPanel } from "./ui/app.ts";
import type { ActionSource, DataSource } from "./ui/ports.ts";
import { attachKeyLog } from "./ui/key-log.ts";
import { attachMouse } from "./ui/mouse-input.ts";
import { mountPanelOverlay } from "./ui/overlay-lifecycle.ts";
import { sameSessionFile } from "./utils/session-file-key.ts";

/** 读本插件 package.json 的版本号，展示在 footer 右下角；读不到就返回空串（不显示）。 */
function extensionVersion(): string {
	try {
		const pkgPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json");
		const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as { version?: unknown };
		return typeof pkg.version === "string" ? pkg.version : "";
	} catch {
		return "";
	}
}

/** The tool schemas pi's `pi.share` trailing entry carries: only the tools active in this session. */
function activeToolSchemas(pi: ExtensionAPI): Array<{ name: string; description: string; parameters: unknown }> {
	const active = new Set(pi.getActiveTools());
	return pi
		.getAllTools()
		.filter((tool) => active.has(tool.name))
		.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters }));
}

/**
 * Open the full-screen panel — the body of the `/lazy-panel` command.
 *
 * Kept outside the command registration because the global shortcut re-enters
 * it through `pi.sendUserMessage` (see `registerOpenShortcut`): only the
 * command path hands a handler the session control methods the panel needs.
 */
async function openPanel(
	pi: ExtensionAPI,
	ctx: ExtensionCommandContext,
	args: string,
	runningTracker: RunningSessionTracker,
	setActivePanel: (panel: LazyPanel | undefined) => void,
): Promise<void> {
	// 按系统语言初始化 i18n（一次会话内固定），之后所有 UI 文案走 t()。
	initI18n();
	if (ctx.mode !== "tui") {
		ctx.ui.notify(t("notify.tuiOnly", { command: COMMAND_NAME }), "warning");
		return;
	}
	const agentDir = getAgentDir();
	const currentFile = ctx.sessionManager.getSessionFile();
	// 面板打开时本终端已经在运行的话（如重载前启动），补写一次运行态文件让其他终端可见。
	if (currentFile && typeof ctx.isIdle === "function" && !ctx.isIdle()) {
		runningTracker.markRunning(agentDir, currentFile);
	}
	const config = await loadConfig(agentDir);
	// 用户配置里的 locale（en / zh）覆盖系统语言；没配就沿用上面按系统语言检测的结果。t() 在渲染时才调用，这里切换后面板 UI 即用新语言。
	if (config.locale) initI18n(config.locale);
	// pi 自己的 branchSummary.skipPrompt 打开时，TREE Enter 和内置 /tree 一样不弹摘要菜单；
	// treeFilterMode 是内置 /tree 的默认过滤，面板的 TREE 也从它开始。
	const piSettings = loadPiSettings(ctx.cwd, agentDir, ctx.isProjectTrusted());
	// 单次面板打开期间复用 SessionManager：当前会话直读 pi 内存里的 ctx.sessionManager，
	// 其他历史会话按 (mtimeMs, size) 做小容量 LRU 缓存，避免 TREE / CONTENT / 过滤 / 详情重复解析同一文件。
	const sessions = createSessionCache({ live: ctx.sessionManager });
	const tryGetSession = (file: string) => {
		try {
			return sessions.get(file);
		} catch {
			return undefined;
		}
	};
	const data: DataSource = {
		isAgentIdle: () => ctx.isIdle(),
		// 本进程运行态直接由 isAgentIdle 实时判断，这里只读其他 pi 进程的登记文件（排除本实例自己的文件）。
		listRunningSessions: () => listRunningSessions(agentDir, { excludeInstanceId: runningTracker.instanceId }),
		loadSessionState: async () => loadSessionFileState(agentDir),
		listSessions: async (scope, sort, pinned, filter) => sortSessions(filterSessions(await listSessions({ cwd: ctx.cwd, scope }), filter), sort, pinned),
		// 归档框读取所有目录的归档行（不受 C/A 范围限制），打开时默认只看当前项目，`p` 可切到所有项目。
		// 没有归档时直接返回，不扫全库。
		listArchivedSessions: async (archived) => sortSessions(await loadArchivedSessions(archived), "recent"),
		loadTree: (file, filter) => sessions.getTree(file, filter),
		loadContent: (file, leafEntryId) =>
			loadContent(leafEntryId ? { sessionFile: file, leafEntryId, manager: sessions.get(file) } : { sessionFile: file, manager: sessions.get(file) }),
		loadSessionInfo: (file) => {
			const manager = tryGetSession(file);
			return manager ? loadSessionInfo(file, manager) : Promise.resolve(undefined);
		},
		loadForkPoints: (file) => loadForkPoints(file, sessions.get(file)),
		loadChangelog: (source) => (source === "plugin" ? loadPluginChangelog() : loadChangelog()),
		// 上下文占用：当前会话给 pi footer 那份 + 运行态（系统提示词 / 记忆 / 技能 / 工具定义），其他会话按最后的 model 反查窗口。
		loadContextUsage: (file) => {
			const current = isCurrentSession(ctx, file);
			if (!current && !existsSync(file)) return Promise.resolve(undefined);
			const manager = tryGetSession(file);
			if (!manager) return Promise.resolve(undefined);
			return loadContextUsage(file, {
				manager,
				...(current
					? { live: { usage: ctx.getContextUsage(), systemPrompt: ctx.getSystemPrompt(), systemPromptOptions: ctx.getSystemPromptOptions(), tools: pi.getAllTools() } }
					: {}),
				findContextWindow: (modelId) => ctx.modelRegistry.getAll().find((m) => m.id === modelId)?.contextWindow,
			});
		},
	};
	// 副作用统一走 actions 层；目标是当前会话时用 pi 内存里的 API（setLabel / setSessionName / navigateTree），
	// 其他历史会话则直接读写文件或先 switchSession。写操作完成后主动清理该文件的读缓存。
	const actions: ActionSource = {
		copyNodeText: (file, entryId) => copyNodeText(file, entryId, sessions.get(file)),
		setNodeLabel: async (file, entryId, label) => {
			await labelNode(pi, ctx, file, entryId, label);
			sessions.invalidate(file);
		},
		resumeSession: (file) => resumeSession(ctx, file),
		restoreNode: (file, entryId, options) => restoreNode(ctx, file, entryId, options),
		deleteSession: async (file) => {
			if ((isCurrentSession(ctx, file) && !ctx.isIdle()) || data.listRunningSessions?.().some((running) => sameSessionFile(running, file))) {
				throw new Error(t("alert.cannotDeleteRunning"));
			}
			const method = await deleteSession(ctx, file);
			sessions.invalidate(file);
			return method;
		},
		deleteCurrentSession: (file) => deleteCurrentSession(ctx, file, {
			// withSession 会在旧扩展销毁后执行：这里只捕获普通路径，不使用旧 data / ctx。
			isRunning: () => listRunningSessions(agentDir).some((running) => sameSessionFile(running, file)),
			onDeleted: async () => {
				const saved = await updateSessionFileState(agentDir, { type: "delete", files: [file] });
				return saved.warning ? t("status.sessionStateSavedWarning", { error: saved.warning }) : undefined;
			},
		}),
		updateSessionState: (change) => updateSessionFileState(getAgentDir(), change),
		renameSession: async (file, name) => {
			await renameSession(pi, ctx, file, name);
			sessions.invalidate(file);
		},
		newSession: (name) => newSession(ctx, name),
		forkSession: (file, entryId) => forkSession(ctx, file, entryId),
		cloneSession: (file) => cloneSession(ctx, file),
		compactSession: (file, customInstructions) => compactSession(ctx, file, customInstructions),
		copyLastReply: (file) => copyLastReply(file, sessions.get(file)),
		copyText,
		// 导出 / 分享的 HTML 走 pi 自己的 `pi --export`；相对路径和默认文件名都按 pi 的工作目录算。
		exportTarget: (file, format, input) => exportTarget(ctx.cwd, file, format, input),
		exportSession: (file, format, outputPath) => exportSession(ctx, file, format, outputPath),
		importProblem: (input) => importProblem(ctx.cwd, input),
		importSession: (input) => importSession(ctx, input),
		// 目的地来自 S 菜单（auto / gist / radius；auto 优先 Gist）；凭据用 pi 同一个
		// modelRegistry（Radius 的 OAuth 刷新由它负责）。当前会话的分享带上内存 manager 和
		// 系统提示词 / 工具定义，让 Radius 查看器显示完整信息。
		shareSession: (file, destination) =>
			shareSession(file, {
				destination,
				auth: ctx.modelRegistry,
				...(isCurrentSession(ctx, file)
					? {
							live: {
								manager: ctx.sessionManager,
								systemPrompt: ctx.getSystemPrompt(),
								// pi 的 pi.share 只带当前启用的工具（session.state.tools），不是所有已配置工具。
								tools: activeToolSchemas(pi),
							},
						}
					: {}),
			}),
		// S 选 Radius 时先查凭据；没有就走面板里的 `/login radius`，登录后继续分享。
		radiusAuthenticated: () => radiusAuthenticated(ctx.modelRegistry),
		loginRadius: (method, interaction) => loginRadius(method, interaction),
		logoutRadius: () => logoutRadius(),
		openUrl: openExternalUrl,
		shareDestination: piSettings.shareDestination,
	};
	// overlay 句柄在面板显示后才拿到；Enter 等待 pi 切换时用它暂时隐藏面板。
	let setHidden: ((hidden: boolean) => void) | undefined;
	let onOverlayHandle: ((handle: OverlayHandle) => void) | undefined;
	// regular 模式下 pi 不开鼠标追踪，面板自己开；关闭时再关掉（fullscreen 由 pi 管，不碰）。
	let disableMouse: (() => void) | undefined;
	// 设了 LAZY_PANEL_KEY_LOG 才生效：把原始按键 dump 到文件，排查终端键位编码用。
	let disableKeyLog: (() => void) | undefined;
	const version = extensionVersion();

	await ctx.ui.custom<void>(
		(tui, theme, _keybindings, done) => {
			// 等 onHandle 确认 overlay 已挂载后再强刷，避免只重绘了底下的 pi 对话。
			onOverlayHandle = (handle) => {
				setHidden = mountPanelOverlay(tui, handle);
			};
			// overlay 关闭、底层内容缩短后清理腾空区域；pi 在有 overlay 时跳过此分支，
			// 因此显示边界的错位另由 mountPanelOverlay 强刷处理。旧版本保留存在性判断。
			if (typeof tui.setClearOnShrink === "function") tui.setClearOnShrink(true);
			const panel = new LazyPanel({
				// 回调参数 `theme` 是构造时的快照（pi 换主题时整体替换掉），面板要用 `ctx.ui.theme`
				// 这个 live proxy，否则用户在 pi 的 /settings 里换了主题，面板会一直是旧颜色。
				// 面板不拥有主题：颜色一律取自 pi 的主题，见 docs/theme.md。
				theme: ctx.ui.theme as unknown as typeof theme,
				data,
				actions,
				getHeight: () => tui.terminal.rows,
				requestRender: () => tui.requestRender(),
				onClose: () => done(),
				// pi 1.5 切换会话 / reload 时直接移除 overlay 并 dispose 面板，但不 resolve ctx.ui.custom。
				// 不补调 done() 的话命令永远不结束：panelOpen 不复位（模块被缓存，之后再也打不开）、
				// 鼠标上报不关、手动输入 /lazy-panel 时 pi 的输入循环也一直卡着。pi 的 done 自带
				// closed 标记，正常关闭（done → dispose）时这里的第二次调用是 no-op。
				onDispose: () => done(),
				setHidden: (hidden) => setHidden?.(hidden),
				keymap: config.keymap,
				initialState: { scope: config.defaultScope, sort: config.defaultSort, treeFilter: piSettings.treeFilter },
				leftColumnRatio: config.leftColumnRatio,
				currentProjectCwd: ctx.cwd,
				configDefaults: config,
				settingsSource: {
					read: () => readConfigSnapshot(getAgentDir()),
					save: (baseline, patch) => saveConfigPatch(getAgentDir(), baseline, patch),
					apply: (saved) => { initI18n(saved.locale); },
				},
				// 主题只有一个来源：pi。设置页列出 pi 能加载的主题，选中即切（走
				// ctx.ui.setTheme，由 pi 负责写它自己的 settings.json 和热重载）；
				// 失败时面板留下待重试的主题，s 再试一次。
				themeSource: {
					list: () => ctx.ui.getAllThemes(),
					theme: ctx.ui.theme,
					// 面板不自己记主题：ctx.ui.theme 就是 pi 当前活动（也是它保存）的那个。
					savedName: () => ctx.ui.theme.name,
					set: (name) => {
						const result = ctx.ui.setTheme(name);
						if (result.success) {
							// 换主题后带颜色的缓存（CONTENT 排版 / changelog）要跟着丢，
							// 面板自己的重绘交给 requestRender。
							tui.invalidate();
							tui.requestRender();
						}
						return result;
					},
				},
				skipSummaryPrompt: piSettings.skipBranchSummaryPrompt,
				showLinkUrls: piSettings.showLinkUrls,
				resolveLink: resolveMarkdownLink,
				// 打开时 SESSIONS 光标落到 pi 当前打开的会话上；新会话没有文件 / 还没列出时留在第一行。
				...(currentFile ? { currentSessionFile: currentFile } : {}),
				// 配置文件有问题时在底部提示，但不阻止面板打开。
				...(config.warnings.length ? { status: config.warnings[0] } : {}),
				// footer 右下角的版本号（读不到 package.json 时为空、不显示）。
				...(version ? { version } : {}),
			});
			// fullscreen 模式 pi 已经开了鼠标并派给 overlay 的 handleMouse；regular 模式
			// 由 attachMouse 自己开 SGR 上报并解析（fullscreen 下是 no-op）。
			disableMouse = attachMouse(tui, panel);
			disableKeyLog = attachKeyLog(tui);
			setActivePanel(panel);
			if (args.trim() === "settings") panel.openSettings();
			void panel.load();
			return panel;
		},
		{
			// Full-screen overlay: covers pi's own header/editor/footer instead of
			// being embedded in the editor slot (which would overflow the terminal).
			overlay: true,
			overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 },
			onHandle: (handle) => onOverlayHandle?.(handle),
		},
	);
	setActivePanel(undefined);
	// 面板关闭后恢复终端自己的滚动 / 选择。
	disableMouse?.();
	disableKeyLog?.();
}

/** `pi` surface the shortcut needs; kept minimal so tests can pass a fake. */
export type ShortcutHost = Pick<ExtensionAPI, "registerShortcut" | "sendUserMessage" | "getCommands">;

/** 入口可能经过符号链接；只规范化完整路径，不按目录名猜插件归属。 */
function commandSourcePath(file: string): string {
	try {
		return realpathSync(file);
	} catch {
		return path.resolve(file);
	}
}

/**
 * Register the pi-level shortcut that opens the panel (default `alt+l`, see
 * `DEFAULT_OPEN_SHORTCUT`). `shortcut === null` skips registration.
 *
 * 注册打开面板的 pi 全局快捷键。按键只交给命令路径：`pi.sendUserMessage` 会先尝试
 * 执行扩展命令，这样处理器拿到的 command ctx 才带 newSession / switchSession /
 * navigateTree / fork（快捷键自带的 ctx 没有这些会话控制方法）。
 */
export function registerOpenShortcut(pi: ShortcutHost, shortcut: string | null, entryPath = fileURLToPath(import.meta.url)): void {
	if (!shortcut) return;
	const sourcePath = commandSourcePath(entryPath);
	const commandName = new RegExp(`^${COMMAND_NAME}(?::[0-9]+)?$`);
	pi.registerShortcut(shortcut as KeyId, {
		description: t("command.description"),
		handler: (ctx) => {
			// 重复加载时 pi 会分配 :N，编号可能变化，必须按键时查询而不是注册时缓存。
			const commands = pi.getCommands().filter((command) =>
				command.source === "extension" &&
				commandName.test(command.name) &&
				commandSourcePath(command.sourceInfo.path) === sourcePath,
			);
			// 没有唯一匹配时不猜编号，也不把无效 slash command 发给模型。
			if (commands.length !== 1) {
				ctx.ui.notify(t("notify.openCommandUnavailable", { command: COMMAND_NAME, path: entryPath }), "warning");
				return;
			}
			pi.sendUserMessage(`/${commands[0]!.name}`, { expandPromptTemplates: true });
		},
	});
}

/** 从事件上下文里安全读取会话文件路径（测试里的最小桩可能不带 sessionManager）。 */
function eventSessionFile(ctx: unknown): string | undefined {
	if (typeof ctx !== "object" || ctx === null || !("sessionManager" in ctx)) return undefined;
	const manager = (ctx as { sessionManager?: { getSessionFile?: () => string | undefined } }).sessionManager;
	return typeof manager?.getSessionFile === "function" ? manager.getSessionFile() : undefined;
}

export default function (pi: ExtensionAPI, entryPath = fileURLToPath(import.meta.url)) {
	// 按系统语言初始化 i18n（命令描述和快捷键描述在注册时就要用到）。
	initI18n();
	// 快捷键必须在扩展工厂里同步注册；配置文件也只在这里同步读一次（改键后 /reload 生效）。
	registerOpenShortcut(pi, loadConfigSync(getAgentDir()).openShortcut, entryPath);
	// 面板同一时间只开一个：快捷键连按 / 命令重复触发时忽略后来的请求。
	let panelOpen = false;
	// 当前打开的面板：pi 的事件订阅取消不了，所以只在扩展工厂里注册一次，事件来了再转发给它。
	let activePanel: LazyPanel | undefined;
	// 本实例的跨终端运行态登记器：工厂期零 I/O / 零监听，仅在 agent 运行期间写/删独立文件。
	const runningTracker = createRunningSessionTracker();

	pi.on("agent_start", (_event, ctx) => {
		runningTracker.markRunning(getAgentDir(), eventSessionFile(ctx));
		activePanel?.syncActivity();
	});
	pi.on("turn_start", (_event, ctx) => {
		runningTracker.touch(getAgentDir(), eventSessionFile(ctx));
	});
	pi.on("agent_settled", () => {
		runningTracker.clearRunning();
		activePanel?.syncActivity();
	});
	pi.on("session_shutdown", () => {
		runningTracker.clearRunning();
	});
	pi.registerCommand(COMMAND_NAME, {
		description: t("command.description"),
		handler: async (args, ctx) => {
			// 同一时间只开一个面板（alt+l 连按 / 命令重复触发时忽略后来的）。
			if (panelOpen) return;
			panelOpen = true;
			try {
				await openPanel(pi, ctx, args, runningTracker, (panel) => {
					activePanel = panel;
				});
			} finally {
				panelOpen = false;
			}
		},
	});
}
