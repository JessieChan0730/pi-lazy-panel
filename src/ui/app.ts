/**
 * Root panel component: the three panes, focus, key dispatch and the footer /
 * search bar. Opened from src/index.ts via `ctx.ui.custom(...)`.
 *
 * Layout (see docs/design.md):
 *
 *      25%              75%
 *   ┌──────────────┬────────────────────┐
 *   │ [1] SESSIONS │                    │
 *   ├──────────────┤    [3] CONTENT     │
 *   │ [2] TREE     │                    │
 *   └──────────────┴────────────────────┘
 *   │ NORMAL │ / Search  ? Help ...     │   <- footer, or the search bar in search mode
 *
 * The panel coordinates; the parts it delegates to live next to it:
 *   - ./state.ts                     all mutable UI state (`PanelState`)
 *   - ./ports.ts                     the injected `DataSource` / `ActionSource`: this layer does no I/O
 *   - ./flows/                       every command that opens a prompt / menu or calls an action (Enter, d, r, e, T, …)
 *   - ./tree-view.ts                 TREE rows, folds and outline
 *   - ./content-viewport.ts          CONTENT blocks, layout, scrolling (zz) and line matches
 *   - ./search-controller.ts         per-pane `/` live search, n/N stepping and highlight views
 *   - ./tree-dialog-controller.ts    full tree dialog (`a`), live search and `tree-dialog` key dispatch
 *   - ./archive-dialog-controller.ts archive dialog (`X`), project filter and search sequencer
 *   - ./changelog-controller.ts      changelog dialog (`@`), per-source cache and spinner
 *   - ./help-controller.ts           help overlay (`?`), cursor clamping and command execution
 *   - ./key-sequencer.ts             multi-key sequences such as `gg`
 *   - ./panes/, ./widgets/           rendering
 *
 * Keys: the first open overlay (`overlays`) takes them; otherwise
 * key → KeySequencer (the focused pane's scope, then global) → ActionId →
 * `dispatch`. The default bindings are listed in docs/keybindings.md.
 *
 * 面板只做协调：弹窗流程在 flows/，TREE / CONTENT 视图与各大独立弹窗控制器拆分到同级模块；
 * 每个快捷键的行为见 docs/keybindings.md，这里不再重复。
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Component, Focusable, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import type { ResolvedConfig } from "../config/config.ts";
import { DEFAULT_KEYMAP, FOCUS_ACTIONS, paneTitleText } from "../config/keymap.ts";
import { type Binding, compileKeymap, labelsFor, labelsForFocus, matchesKeyId, resolveKeys } from "../config/keys.ts";
import { DEFAULT_OPEN_SHORTCUT, LEFT_COLUMN_RATIO, PANE_IDS, RUNNING_INTERVAL_MS, RUNNING_POLL_INTERVAL_MS, SESSION_SORT_MODES } from "../constants.ts";
import { findSessionIndex, sortSessions } from "../data/sessions.ts";
import { defaultFolded, nearestListedIndex } from "../data/tree-fold.ts";
import { t } from "../i18n/index.ts";
import type {
	ActionId,
	ContextUsageInfo,
	EnterOutcome,
	KeyHint,
	Keymap,
	ListScope,
	PaneId,
	PanelMode,
	SessionInfo,
	SessionRow,
	StatusTone,
	TreeFilter,
	TreeRow,
} from "../types.ts";
import { clamp, findLastIndex } from "../utils/indices.ts";
import { sameSessionFile, sessionFileKey } from "../utils/session-file-key.ts";
import { ArchiveDialogController } from "./archive-dialog-controller.ts";
import { ChangelogController } from "./changelog-controller.ts";
import { ContentViewport } from "./content-viewport.ts";
import { confirmDeleteArchivedSessions, restoreArchivedSessions, toggleArchive, togglePin } from "./flows/archive-flows.ts";
import type { SettingsFlowHost } from "./flows/host.ts";
import {
	confirmCloneSession,
	confirmDeleteSession,
	copyLastReply,
	openCompactInput,
	openContextUsage,
	openNewSessionInput,
	openRenameInput,
	openSessionInfo,
	resumeSession,
	startFork,
} from "./flows/session-flows.ts";
import { editSetting, exitSettings, readSettings, reloadSettings, restoreSettingsDefaults, retrySettings } from "./flows/settings-flows.ts";
import { confirmShareSession } from "./flows/share-flows.ts";
import { openImportInput, startExport } from "./flows/transfer-flows.ts";
import { copyEntryText, copyTreeNode, openLabelInput, openTreeFilterMenu, restoreTreeNode, type TreeTarget } from "./flows/tree-flows.ts";
import { fit, sideBySide } from "./frame.ts";
import { HelpController } from "./help-controller.ts";
import { KeySequencer } from "./key-sequencer.ts";
import { hitTest, listVisibleRows, type MouseTarget, panelGeometry } from "./mouse.ts";
import { renderContentPane } from "./panes/content-pane.ts";
import { clampFirst, renderSessionsPane, scrollOffset, sessionAtLine, sessionFirstLine, sessionLineCount } from "./panes/sessions-pane.ts";
import { renderTreePane } from "./panes/tree-pane.ts";
import type { ActionSource, DataSource, SettingsSource, ThemeSource } from "./ports.ts";
import { SearchController } from "./search-controller.ts";
import { applySessionFileState, createInitialState, type PanelState } from "./state.ts";
import { TreeDialogController } from "./tree-dialog-controller.ts";
import { TreeView } from "./tree-view.ts";
import { ContextUsageDialog } from "./widgets/context-usage-dialog.ts";
import { renderFooter } from "./widgets/footer.ts";
import { InputDialog, type InputDialogSpec } from "./widgets/input-dialog.ts";
import { NoticeDialog, type NoticeDialogSpec } from "./widgets/notice-dialog.ts";
import { renderSearchStatus } from "./widgets/search-bar.ts";
import { SelectDialog, type SelectDialogSpec } from "./widgets/select-dialog.ts";
import { SessionInfoDialog } from "./widgets/session-info-dialog.ts";
import { SettingsDialog } from "./widgets/settings-dialog.ts";

export interface LazyPanelOptions {
	theme: Theme;
	data: DataSource;
	/** Optional: without it y / T / Enter report that actions are unavailable. */
	actions?: ActionSource;
	/** Terminal height available to the panel, re-read on every render. */
	getHeight: () => number;
	requestRender: () => void;
	onClose: () => void;
	/**
	 * The host tore the panel down (`dispose()`), whether after `onClose` or on
	 * its own: pi 1.5 disposes overlays on session switches and /reload without
	 * resolving `ctx.ui.custom`, so the entry point ends its command here.
	 */
	onDispose?: () => void;
	/**
	 * Temporarily hide / show the panel while pi switches sessions, so prompts pi
	 * raises meanwhile (e.g. "session cwd not found") are visible and get the keys.
	 */
	setHidden?: (hidden: boolean) => void;
	/** Resolved keymap (defaults deep-merged with the user file). */
	keymap?: Keymap;
	initialState?: Partial<PanelState>;
	leftColumnRatio?: number;
	/** Working directory of the pi session that opened the panel, for the archive's "current project" filter. */
	currentProjectCwd?: string;
	/** Configured defaults for settings, independent of browsing state. */
	configDefaults?: Pick<ResolvedConfig, "locale" | "defaultScope" | "defaultSort" | "openShortcut">;
	/** Raw configuration persistence and save-time language application. */
	settingsSource?: SettingsSource;
	/** pi's themes: the settings page lists them and switches to one (the panel has no theme of its own). */
	themeSource?: ThemeSource;
	/** Initial footer status, e.g. config warnings. */
	status?: string;
	/** Extension version, shown muted at the far right of the footer. */
	version?: string;
	/** pi's `branchSummary.skipPrompt`: TREE Enter restores without asking (no summary). */
	skipSummaryPrompt?: boolean;
	/** pi's `markdown.showLinkUrls`: Markdown in the panel prints link targets like pi's own renderer. */
	showLinkUrls?: boolean;
	/**
	 * Markdown link resolver injected by the entry point (data layer): resolves a
	 * link href against a session cwd and returns a terminal-openable URL, or
	 * undefined for a target that points nowhere.
	 */
	resolveLink?: (href: string, cwd: string) => string | undefined;
	/**
	 * File of the session pi currently has open. On the first load the SESSIONS
	 * cursor starts on it (a brand-new session is not listed yet, so the cursor
	 * stays on the first row); `d` refuses to delete it, like pi's /resume.
	 */
	currentSessionFile?: string;
}

/** Delay before (re)loading the session under the cursor while the user is still moving. */
const SESSION_LOAD_DEBOUNCE_MS = 40;

/**
 * A dialog or overlay drawn over the panes. `LazyPanel.overlays` lists them in
 * the order they take the keys; see there for how the four users read it.
 */
interface Overlay {
	isOpen(): boolean;
	/** Every key while this is the first open overlay. */
	handleInput(data: string): void;
	/**
	 * Pointer while this is the first open overlay. The dialogs with a list or
	 * several regions implement it (`SelectDialog`, the tree dialog, help, settings,
	 * context usage, changelog), and so does the input dialog (a click places the
	 * text cursor); the rest keep swallowing clicks and wheels.
	 * `press` / `move` / `drag` never reach it — they stay with the terminal's own
	 * text selection (see `LazyPanel.handleMouse`).
	 */
	handleMouse?(event: TuiMouseEvent): TuiMouseEventResult | undefined;
	/** Draw it over the rendered panel lines. */
	draw(lines: string[], width: number): string[];
	/** Footer hints of the overlay that currently owns the keyboard. */
	hints(): KeyHint[];
	/** Drawn under other overlays: the full tree and settings, which can have prompts/info above them. */
	base?: boolean;
}

export class LazyPanel implements Component, Focusable {
	readonly state: PanelState;
	keymap: Keymap;
	private bindings: Binding[];
	private sessions: SessionRow[] = [];
	/** Discard out-of-order list / metadata reads. */
	private sessionListRequest = 0;
	/** TREE pane: the whole tree of the loaded session, the visible rows once folded, their outline and the fold rules. */
	private readonly treeView: TreeView;
	/** CONTENT pane: blocks of the branch on show, their layout, scrolling and the `/` matches. */
	private readonly contentViewport: ContentViewport;
	/** Per-pane `/` search bar, live jump and match highlights. */
	private readonly search: SearchController;
	private status: string | undefined;
	/** Tone of `status` (footer colour): reset to `info` whenever the text changes without one. */
	private statusTone: StatusTone = "info";
	private loadedSessionFile: string | undefined;
	/** Request identity prevents an older filter load from replacing the latest choice. */
	private pendingTreeFilter: { filter: TreeFilter } | undefined;
	/** Session to put the cursor on at the first load (see `LazyPanelOptions.currentSessionFile`); cleared once used. */
	private locateSessionFile: string | undefined;
	/** Session pi has open (see `LazyPanelOptions.currentSessionFile`): the one `d` must not delete. */
	private readonly currentSessionFile: string | undefined;
	private disposed = false;
	private ratio: number;
	/** Shared centered text prompt: labelling a node, the custom summary instructions, renaming a session. */
	private readonly inputDialog: InputDialog;
	/** Shared centered menu: the "Summarize branch?" choice and the delete confirmation. */
	private readonly selectDialog: SelectDialog;
	/** Centered read-only notice: Radius sign-in URL / device code. */
	private readonly noticeDialog: NoticeDialog;
	/** Full tree in a big box (`a` in the tree pane) with its own cursor, live search and the filter keys. */
	private readonly treeDialog: TreeDialogController;
	/** `X`: archived sessions from every directory; restore / delete only. */
	private readonly archiveDialog: ArchiveDialogController;
	/** `i` in SESSIONS: the read-only Session Info box. */
	private readonly infoDialog: SessionInfoDialog;
	/** `u` in SESSIONS: the read-only Context usage box. */
	private readonly usageDialog: ContextUsageDialog;
	/** `@`: pi's and plugin's changelogs in a big scrollable box. */
	private readonly changelog: ChangelogController;
	/** `?`: keyboard shortcuts overlay. */
	private readonly help: HelpController;
	private readonly settingsDialog: SettingsDialog;
	/** What the dialog flows (./flows/) get from the panel; see `FlowHost`. */
	private readonly flowHost: SettingsFlowHost;
	/**
	 * Every dialog / overlay, in the order they take the keys: the first open one
	 * gets every key (`handleInput`) and gives the footer its hints (`renderBottom`),
	 * any open one blocks the mouse, and `render` draws the open ones bottom-up
	 * (`overlaysBottomUp`). Only the tree dialog can have another one open on top
	 * of it (T / Enter's prompt or menu), so it comes last here and first there.
	 *
	 * 所有弹窗按"谁先拿按键"排列：按键、footer 提示、鼠标屏蔽、叠加绘制都从这一份列表来，新增弹窗只改这里。
	 */
	private readonly overlays: Overlay[];
	/** `overlays` in drawing order: the base layer (the tree dialog) first, then the rest in list order. */
	private readonly overlaysBottomUp: Overlay[];
	/** Ticker behind the SESSIONS "running" spinner; active while any session (local or external) is running. */
	private runningSpinner: ReturnType<typeof setInterval> | undefined;
	/** Periodic cross-terminal poll while the panel is open (only when `listRunningSessions` is injected). */
	private runningPoll: ReturnType<typeof setInterval> | undefined;
	/** Normalized keys of session files currently running in other pi processes. */
	private externalRunningFiles = new Set<string>();
	/** Whether this pi process is currently busy in `currentSessionFile`. */
	private localRunning = false;
	/** Frame of that spinner (see `SessionsPaneProps.runningFrame`). */
	private runningFrame = 0;
	/** True while an Enter action is waiting for pi (keys are ignored, the panel is hidden). */
	private entering = false;
	/** Keys of an unfinished multi-key sequence such as "gg" (panes and tree dialog alike). */
	private keys: KeySequencer;
	private _focused = false;
	/** Debounced reload of tree + content after the sessions cursor moved. */
	private sessionLoadTimer: ReturnType<typeof setTimeout> | undefined;
	private sessionLoadPromise: Promise<void> | undefined;
	private sessionLoadResolve: (() => void) | undefined;
	/** Terminal width from the last render, used to size the help overlay when clamping its scroll. */
	private lastWidth = 80;
	/**
	 * Set while a flow waits on something outside the panel (Radius browser
	 * sign-in): Esc calls it instead of closing the panel.
	 */
	private pendingCancel: (() => void) | undefined;

	constructor(private readonly o: LazyPanelOptions) {
		this.state = createInitialState(o.initialState);
		this.keymap = o.keymap ?? DEFAULT_KEYMAP;
		this.bindings = compileKeymap(this.keymap);
		this.keys = new KeySequencer(this.bindings, () => this.o.requestRender());
		this.treeView = new TreeView(this.state);
		const markdownLink = o.resolveLink && o.currentProjectCwd
			? (href: string) => o.resolveLink!(href, o.currentProjectCwd!)
			: undefined;
		const markdown = {
			...(o.showLinkUrls ? { showLinkUrls: true } : {}),
			...(o.resolveLink ? { resolveLink: o.resolveLink } : {}),
			...(o.currentProjectCwd ? { fallbackCwd: o.currentProjectCwd } : {}),
		};
		this.contentViewport = new ContentViewport({
			theme: o.theme,
			state: this.state,
			onChange: () => this.o.requestRender(),
			markdown,
		});
		this.ratio = o.leftColumnRatio ?? LEFT_COLUMN_RATIO;
		this.status = o.status;
		this.locateSessionFile = o.currentSessionFile;
		this.currentSessionFile = o.currentSessionFile;
		this.search = new SearchController({
			theme: o.theme,
			state: this.state,
			treeView: this.treeView,
			contentViewport: this.contentViewport,
			getSessions: () => this.sessions,
			getKeymap: () => this.keymap,
			getFocused: () => this._focused,
			setSessionsCursor: (index) => this.setSessionsCursor(index),
			placeTreeCursor: (index) => this.placeTreeCursor(index),
			setStatus: (text, tone) => this.setStatus(text, tone),
			requestRender: () => this.o.requestRender(),
		});
		this.inputDialog = new InputDialog({
			theme: o.theme,
			onChange: () => this.o.requestRender(),
		});
		this.selectDialog = new SelectDialog({
			theme: o.theme,
			onChange: () => this.o.requestRender(),
		});
		this.noticeDialog = new NoticeDialog({ theme: o.theme });
		this.treeDialog = new TreeDialogController({
			theme: o.theme,
			state: this.state,
			treeView: this.treeView,
			getKeymap: () => this.keymap,
			getKeys: () => this.keys,
			getLoadedSessionFile: () => this.loadedSessionFile,
			getFocused: () => this._focused,
			clearStatus: () => this.clearStatus(),
			setStatus: (text, tone) => this.setStatus(text, tone),
			syncContentToTree: () => this.syncContentToTree(),
			toggleFold: (base, entryId) => this.toggleFold(base, entryId),
			toggleLabelTimestamps: () => this.toggleLabelTimestamps(),
			setTreeFilter: (filter) => this.setTreeFilter(filter),
			toggleTreeFilter: (filter) => this.toggleTreeFilter(filter),
			onCopyNode: (target) => void copyTreeNode(this.flowHost, target),
			onLabelNode: (target) => openLabelInput(this.flowHost, target),
			onRestoreNode: (target) => restoreTreeNode(this.flowHost, target),
			requestRender: () => this.o.requestRender(),
		});
		this.archiveDialog = new ArchiveDialogController({
			theme: o.theme,
			state: this.state,
			data: o.data,
			...(o.currentProjectCwd ? { currentProjectCwd: o.currentProjectCwd } : {}),
			isDisposed: () => this.disposed,
			canOpen: () => !this.disposed && !this.entering && !this.state.sessionStateBusy && this.state.mode !== "search" && !this.activeOverlay(),
			getKeymap: () => this.keymap,
			getBindings: () => this.bindings,
			getFocused: () => this._focused,
			clearGlobalKeys: () => this.keys.clear(),
			baseMode: () => this.baseMode(),
			dialogMaxRows: () => this.dialogMaxRows(),
			openMenu: (mode, spec) => this.openMenu(mode, spec),
			closeDialogs: () => this.closeDialogs(),
			clearStatus: () => this.clearStatus(),
			setStatus: (text, tone) => this.setStatus(text, tone),
			onRestore: (rows) => void restoreArchivedSessions(this.flowHost, rows),
			onDelete: (rows) => confirmDeleteArchivedSessions(this.flowHost, rows),
			requestRender: () => this.o.requestRender(),
		});
		this.infoDialog = new SessionInfoDialog({ theme: o.theme });
		this.usageDialog = new ContextUsageDialog({
			theme: o.theme,
			...(o.showLinkUrls ? { showLinkUrls: true } : {}),
			...(markdownLink ? { resolveLink: markdownLink } : {}),
		});
		this.changelog = new ChangelogController({
			theme: o.theme,
			state: this.state,
			...(o.showLinkUrls ? { showLinkUrls: true } : {}),
			...(markdownLink ? { resolveLink: markdownLink } : {}),
			...(o.data.loadChangelog ? { loadChangelog: o.data.loadChangelog } : {}),
			isDisposed: () => this.disposed,
			isCloseKey: (data) => this.isAction(data, "global", "changelog"),
			baseMode: () => this.baseMode(),
			clearStatus: () => this.clearStatus(),
			setStatus: (text, tone) => this.setStatus(text, tone),
			requestRender: () => this.o.requestRender(),
		});
		this.help = new HelpController({
			theme: o.theme,
			state: this.state,
			getKeymap: () => this.keymap,
			getWidth: () => this.lastWidth,
			getHeight: () => this.o.getHeight(),
			isHelpKey: (data) => this.isAction(data, "global", "help"),
			clearKeys: () => this.keys.clear(),
			clearStatus: () => this.clearStatus(),
			dispatch: (action) => this.dispatch(action),
			requestRender: () => this.o.requestRender(),
		});
		this.settingsDialog = new SettingsDialog({
			state: this.state.settings,
			config: {
				defaultScope: this.state.scope,
				defaultSort: this.state.sort,
				...o.configDefaults,
				openShortcut: o.configDefaults?.openShortcut ?? DEFAULT_OPEN_SHORTCUT,
				leftColumnRatio: this.ratio,
				keymap: this.keymap,
			},
			theme: o.theme,
			onChange: () => this.o.requestRender(),
			onClose: () => {
				if (this.state.mode === "settings") this.state.mode = this.baseMode();
			},
			onExit: () => exitSettings(this.flowHost),
			onEdit: (id) => editSetting(this.flowHost, id),
			onRetry: () => retrySettings(this.flowHost),
			onDefaults: () => restoreSettingsDefaults(this.flowHost),
			onReload: () => reloadSettings(this.flowHost),
		});
		this.overlays = [
			{ ...widgetOverlay(this.inputDialog), handleMouse: (event) => this.inputDialogMouse(event) },
			{ ...widgetOverlay(this.selectDialog), handleMouse: (event) => this.selectDialogMouse(event) },
			widgetOverlay(this.noticeDialog),
			widgetOverlay(this.infoDialog),
			{ ...widgetOverlay(this.usageDialog), handleMouse: (event) => this.usageMouse(event) },
			{
				isOpen: () => this.changelog.isOpen,
				handleInput: (data) => this.changelog.handleInput(data),
				handleMouse: (event) => this.changelog.handleMouse(event),
				draw: (lines, width) => this.changelog.overlay(lines, width),
				hints: () => this.changelog.hints,
			},
			// A previously requested async info/prompt may arrive while settings is open.
			// Keep those dialogs above settings in both paint order and input priority.
			{ ...widgetOverlay(this.settingsDialog), base: true, handleMouse: (event) => this.settingsMouse(event) },
			{
				isOpen: () => this.help.isOpen,
				handleInput: (data) => this.help.handleInput(data),
				handleMouse: (event) => this.help.handleMouse(event),
				draw: (lines, width) => this.help.draw(lines, width),
				hints: () => this.help.hints(),
			},
			{
				isOpen: () => this.archiveDialog.isOpen,
				handleInput: (data) => this.archiveDialog.handleInput(data),
				handleMouse: (event) => this.archiveDialog.handleMouse(event),
				draw: (lines, width) => this.archiveDialog.overlay(lines, width),
				hints: () => this.archiveDialog.hints,
				base: true,
			},
			{
				isOpen: () => this.treeDialog.isOpen,
				handleInput: (data) => this.treeDialog.handleInput(data),
				handleMouse: (event) => this.treeDialog.handleMouse(event),
				draw: (lines, width) => this.treeDialog.overlay(lines, width),
				hints: () => this.treeDialog.hints,
				base: true,
			},
		];
		this.overlaysBottomUp = [...this.overlays.filter((ov) => ov.base), ...this.overlays.filter((ov) => !ov.base)];
		// flows 拿到的面板能力：都转发给面板自己的私有方法，flows 本身不存任何状态。
		this.flowHost = {
			state: this.state,
			data: o.data,
			actions: o.actions,
			currentSessionFile: o.currentSessionFile,
			skipSummaryPrompt: o.skipSummaryPrompt ?? false,
			isDisposed: () => this.disposed,
			archiveOpenHint: () => this.archiveDialog.openHint(),
			removeArchivedRows: (files) => this.archiveDialog.removeRows(files),
			setStatus: (text, tone) => this.setStatus(text, tone),
			sessionRows: () => this.sessions,
			currentSessionRow: () => this.currentSessionRow(),
			openPrompt: (mode, spec) => this.openPrompt(mode, spec),
			openMenu: (mode, spec) => this.openMenu(mode, spec),
			openNotice: (mode, spec) => this.openNotice(mode, spec),
			setPendingCancel: (cancel) => {
				this.pendingCancel = cancel;
			},
			closeDialogs: () => this.closeDialogs(),
			openInfo: (info, onCopy) => this.openInfo(info, onCopy),
			openUsage: (info, onCopy) => this.openUsage(info, onCopy),
			dialogMaxRows: () => this.dialogMaxRows(),
			enter: (what, run, progress) => this.enter(what, run, progress),
			relist: (keepFile) => this.listSessions(keepFile),
			followSessionsCursor: () => this.followSessionsCursor(),
			reloadTree: (file, entryId) => this.reloadTree(file, entryId),
			setTreeFilter: (filter) => this.setTreeFilter(filter),
			refreshSession: (file) => this.refreshSession(file),
			settingsSource: o.settingsSource,
			themeSource: o.themeSource,
			closeSettings: () => {
				this.settingsDialog.close();
			},
			refreshSettings: () => this.o.requestRender(),
			refreshConfig: (config) => {
				// 重建键位让编辑过的快捷键立即生效（未完成的多键序列被丢弃）。
				this.keys.clear();
				this.keymap = config.keymap;
				this.bindings = compileKeymap(this.keymap);
				this.keys = new KeySequencer(this.bindings, () => this.o.requestRender());
				this.archiveDialog.rebuildKeys();
				this.ratio = config.leftColumnRatio;
				// 正文排版含角色等本地化标题，但 ContentViewport 把当前语言算进了排版缓存的键里：
				// 换语言下次渲染会自己重排；这里不再无条件清缓存，否则改键位、保存任意一项都会
				// 把整篇 Markdown 重排一遍（长会话不划算）。会话和滚动位置照旧不动。
				// footer 的 status 不能无条件清掉：启动时它就是 config.warnings[0]（index.ts），
				// 这里是配置刚被重读后的警告，清掉等于"改任意一项设置，配置里的问题就不提示了"；
				// 没有警告时仍然是 undefined，保存前的临时提示照旧被顶掉。
				this.status = config.warnings[0];
				this.statusTone = "info";
				this.o.requestRender();
			},
		};
	}

	/** Focusable: forwarded to the active prompt so the IME cursor lands in the bar. */
	get focused(): boolean {
		return this._focused;
	}
	set focused(v: boolean) {
		this._focused = v;
		this.search.focused = v;
		this.inputDialog.focused = v && this.inputDialog.isOpen;
		this.treeDialog.focused = v;
		this.archiveDialog.focused = v;
	}

	// -----------------------------------------------------------------------
	// Data loading
	// -----------------------------------------------------------------------

	/** Load sessions, then the tree + content for the cursor session. */
	async load(): Promise<void> {
		this.syncActivity();
		this.startRunningPoll();
		this.setStatus(t("status.loadingSessions"));
		// 首次加载：光标落到 pi 当前打开的会话上（新会话还没列出来时就留在第一行）。
		// 之后 C / A 切范围重新加载时不再定位，光标照旧回到顶部。
		const keep = this.locateSessionFile;
		this.locateSessionFile = undefined;
		if (await this.listSessions(keep)) {
			const archived = keep && [...this.state.archivedFiles].some((f) => sameSessionFile(f, keep));
			this.setStatus(archived ? t("status.currentSessionArchived", { hint: this.archiveDialog.openHint() }) : undefined);
			await this.loadSelectedSession();
		}
	}

	/**
	 * Re-read the sessions list and put the cursor on `keepFile` (or clamp it),
	 * recomputing the pane's search matches; the tree + content follow only if
	 * the session under the cursor changed. Resolves to false when the listing
	 * failed (reported in the footer, the old rows stay).
	 *
	 * 删除 / 改名 / 换排序之后重新拉列表：光标尽量留在同一个会话上，只有光标下的会话
	 * 真的变了（比如删掉的那个）才重新加载 TREE / CONTENT。
	 */
	private async listSessions(keepFile: string | undefined): Promise<boolean> {
		const request = ++this.sessionListRequest;
		const { scope, sort } = this.state;
		try {
			const files = this.o.data.loadSessionState ? await this.o.data.loadSessionState() : undefined;
			const pinned = files?.pinned ?? this.state.pinnedFiles;
			const archived = files ? new Set(files.archived) : this.state.archivedFiles;
			const rows = await this.o.data.listSessions(scope, sort, pinned, { archived });
			if (this.disposed || request !== this.sessionListRequest) return false;
			if (files) applySessionFileState(this.state, files);
			this.sessions = rows;
		} catch (err) {
			if (this.disposed || request !== this.sessionListRequest) return false;
			this.setStatus(t("status.listFailed", { error: (err as Error).message }), "error");
			return false;
		}
		// 多选里已经不在列表中的会话（被删掉、换了范围）一并去掉。
		const listed = new Set(this.sessions.map((r) => r.file));
		for (const file of this.state.selectedSessionFiles) if (!listed.has(file)) this.state.selectedSessionFiles.delete(file);
		const idx = findSessionIndex(this.sessions, keepFile);
		this.state.cursor.sessions = idx >= 0 ? idx : clamp(this.state.cursor.sessions, 0, Math.max(0, this.sessions.length - 1));
		// 列表变了（首次加载、C / A 切范围、删除 / 改名 / 排序）：SESSIONS 的搜索结果按新列表重算，关键字保留。
		this.search.refresh("sessions");
		this.o.requestRender();
		return true;
	}

	/** After the list changed: reload TREE + CONTENT when another session ended up under the cursor. */
	private async followSessionsCursor(): Promise<void> {
		const selected = this.sessions[this.state.cursor.sessions]?.file;
		if (!sameSessionFile(selected, this.loadedSessionFile) && (selected !== undefined || this.loadedSessionFile !== undefined)) {
			await this.loadSelectedSession();
		}
	}

	/** Reload tree and content for the session under the cursor. */
	async loadSelectedSession(): Promise<void> {
		this.pendingTreeFilter = undefined;
		const row = this.sessions[this.state.cursor.sessions];
		if (!row) {
			this.setTree([], new Set());
			this.state.cursor.tree = 0;
			this.state.listScroll.tree = null;
			this.contentViewport.setBlocks([], undefined);
			this.contentViewport.highlight(undefined);
			this.loadedSessionFile = undefined;
			this.o.requestRender();
			return;
		}
		const file = row.file;
		try {
			const [tree, content] = await Promise.all([
				this.o.data.loadTree(file, this.state.treeFilter),
				this.o.data.loadContent(file),
			]);
			if (this.disposed) return;
			// Ignore stale results if the cursor moved meanwhile.
			if (!sameSessionFile(this.sessions[this.state.cursor.sessions]?.file, file)) return;
			// 换了会话：旁支折叠、活动分支展开（活动分支上的行因此一定可见）。
			this.setTree(tree, defaultFolded(tree));
			this.contentViewport.setBlocks(content, undefined);
			this.loadedSessionFile = file;
			// Put the tree cursor on the active leaf, like /tree does.
			const leafIdx = findLastIndex(this.treeView.visible, (r) => r.onActiveBranch);
			this.state.cursor.tree = leafIdx >= 0 ? leafIdx : 0;
			this.state.cursor.content = 0;
			// 树光标落在活动叶子上，右侧内容同步滚到并高亮这条消息。
			await this.syncContentToTree();
		} catch (err) {
			if (this.disposed || !sameSessionFile(this.sessions[this.state.cursor.sessions]?.file, file)) return;
			this.setTree([], new Set());
			this.contentViewport.setBlocks([], undefined);
			this.contentViewport.highlight(undefined);
			this.setStatus(t("status.openFailed", { error: (err as Error).message }), "error");
		}
		this.o.requestRender();
	}

	/**
	 * Debounced `loadSelectedSession`: holding j/k in the sessions pane only
	 * opens the session the cursor finally rests on. Returns a promise that
	 * settles once that load has finished (handy for tests).
	 */
	scheduleSessionLoad(): Promise<void> {
		if (this.sessionLoadTimer) clearTimeout(this.sessionLoadTimer);
		if (!this.sessionLoadPromise) {
			this.sessionLoadPromise = new Promise<void>((resolve) => {
				this.sessionLoadResolve = resolve;
			});
		}
		// 只推迟定时器，复用同一个 promise：连续按 j 只会真正加载最后停下的那个会话。
		this.sessionLoadTimer = setTimeout(() => {
			const resolve = this.sessionLoadResolve;
			this.sessionLoadTimer = undefined;
			this.sessionLoadPromise = undefined;
			this.sessionLoadResolve = undefined;
			void this.loadSelectedSession().finally(() => resolve?.());
		}, SESSION_LOAD_DEBOUNCE_MS);
		return this.sessionLoadPromise;
	}

	/** Replace the tree and its fold state, then refresh what the pane lists. */
	private setTree(rows: TreeRow[], folded: Set<string>): void {
		this.treeView.set(rows, folded);
		// 树换了（换会话、打标签、换过滤）：TREE 的搜索结果按新树重算。
		this.search.refresh("tree");
	}

	/**
	 * Make the content pane follow the tree cursor.
	 *
	 * 选中的节点已经在当前显示的分支里 → 只高亮并滚动到那条消息；
	 * 节点在活动分支上但没有消息框（工具结果、空回复等）→ 保持显示完整活动分支，高亮它前面最近的一条消息；
	 * 节点在另一条分支上 → 重新加载“以该节点为叶子”的分支再高亮。
	 */
	private async syncContentToTree(): Promise<void> {
		const node = this.treeView.cursorRow();
		const file = this.loadedSessionFile ?? this.sessions[this.state.cursor.sessions]?.file;
		if (!node || !file) {
			this.state.contentHighlight = undefined;
			this.o.requestRender();
			return;
		}
		const shown = this.contentViewport.blocks.some((b) => b.entryId === node.entryId);
		// 需要的分支：活动分支用 undefined（会话自己的叶子），否则以该节点为叶子。
		const wantLeaf = node.onActiveBranch ? undefined : node.entryId;
		if (!shown && this.contentViewport.leaf !== wantLeaf) {
			try {
				const content = await this.o.data.loadContent(file, wantLeaf);
				if (this.disposed) return;
				// 光标又动了 / 会话换了：丢弃这次结果。
				if (this.treeView.cursorRow()?.entryId !== node.entryId || !sameSessionFile(this.loadedSessionFile, file)) return;
				this.contentViewport.setBlocks(content, wantLeaf);
			} catch (err) {
				this.setStatus(t("status.loadBranchFailed", { error: (err as Error).message }), "error");
				return;
			}
		}
		this.highlightContent(node.entryId);
	}

	/** Highlight the block for `entryId` (or the nearest block before it in the tree) and scroll it to the top. */
	private highlightContent(entryId: string): void {
		const blocks = this.contentViewport.blocks;
		const shown = new Set(blocks.map((b) => b.entryId));
		let targetId: string | undefined = shown.has(entryId) ? entryId : undefined;
		if (!targetId) {
			// 没有对应消息块的节点：沿 tree 往上找最近的一条有消息块的节点。
			for (let i = this.state.cursor.tree - 1; i >= 0 && !targetId; i--) {
				const id = this.treeView.visible[i]?.entryId;
				if (id && shown.has(id)) targetId = id;
			}
			targetId ??= blocks[blocks.length - 1]?.entryId;
		}
		this.contentViewport.highlight(targetId);
	}

	private toggleLabelTimestamps(): void {
		this.state.showLabelTimestamps = !this.state.showLabelTimestamps;
		this.setStatus(this.state.showLabelTimestamps ? t("status.labelTimesShown") : t("status.labelTimesHidden"));
	}

	/** `tone` 决定 footer 里的颜色：完成 = success（绿），失败 = error（红），不传 = 提示 / 进度（warning）。 */
	private setStatus(s: string | undefined, tone: StatusTone = "info"): void {
		this.status = s;
		this.statusTone = tone;
		this.o.requestRender();
	}

	/**
	 * A dialog is about to own the footer: forget the previous result / error
	 * (e.g. a copied share URL) so it cannot push the dialog's own shortcut
	 * hints out of the row.
	 *
	 * 弹窗接管键盘后 footer 只显示它的快捷键；旧的结果提示先清掉，别占位置。
	 */
	private clearStatus(): void {
		this.status = undefined;
	}

	// -----------------------------------------------------------------------
	// Input
	// -----------------------------------------------------------------------

	handleInput(data: string): void {
		if (this.disposed) return;

		// 持久化期间不接受重复操作，避免连按归档误作用到下一行。
		if (this.entering || this.state.sessionStateBusy) return;

		// 搜索模式：所有按键交给输入框（Enter/Esc 由 SearchBar 回调处理）。
		if (this.state.mode === "search") {
			this.search.handleInput(data);
			return;
		}

		// 有弹窗打开时按键全部交给它（输入框、菜单、会话信息、changelog、帮助、树对话框，顺序见 overlays）。
		const overlay = this.activeOverlay();
		if (overlay) {
			overlay.handleInput(data);
			return;
		}

		// Esc 优先：清掉半截序列或当前面板的搜索结果。
		if (matchesKeyId(data, "escape")) {
			// 等待面板外的操作（Radius 浏览器登录）时 Esc 取消它，别把整个面板关掉。
			if (this.pendingCancel) {
				this.cancelPending();
				return;
			}
			if (this.keys.hasPending) {
				this.keys.clear();
				return;
			}
			if (this.state.search[this.state.focus]) {
				this.search.clear(this.state.focus);
				return;
			}
			// SESSIONS 有多选时 Esc 先清空选中，再按一次才退出面板（lazygit 的做法）。
			if (this.state.focus === "sessions" && this.state.selectedSessionFiles.size > 0) {
				this.clearSelection();
				return;
			}
			this.close();
			return;
		}

		// 搜索生效期间 n / N（global 的 search-next / search-prev）优先于面板自己的同键绑定
		// （SESSIONS 里 n 本来是 new session），和 lazygit 搜索模式里的 n / N 一致。
		if (!this.keys.hasPending && this.state.search[this.state.focus]) {
			const g = resolveKeys(this.bindings, "global", [data]);
			if (g.kind === "action" && (g.action === "search-next" || g.action === "search-prev")) {
				this.dispatch(g.action);
				return;
			}
		}

		const result = this.keys.feed(this.state.focus, data);
		if (result.kind === "action") this.dispatch(result.action);
	}

	/** The dialog / overlay that has the keys: the first open one in `overlays`. */
	private activeOverlay(): Overlay | undefined {
		return this.overlays.find((ov) => ov.isOpen());
	}

	/** Does a single raw key resolve to `action` in `scope`? */
	private isAction(data: string, scope: "global" | PaneId, action: ActionId): boolean {
		const r = resolveKeys(this.bindings, scope, [data]);
		return r.kind === "action" && r.action === action;
	}

	/** Return to the underlying settings/tree browser when a prompt or info dialog closes. */
	private baseMode(): PanelMode {
		return this.settingsDialog.isOpen ? "settings" : this.treeDialog.isOpen ? "tree" : this.archiveDialog.isOpen ? "archive" : "normal";
	}

	/**
	 * Show the text prompt of a flow in `mode`. The prompt and the menu are
	 * never up together, so the menu (if any) closes first; the prompt gets the
	 * IME cursor while the panel has focus.
	 */
	private openPrompt(mode: PanelMode, spec: InputDialogSpec): void {
		this.selectDialog.close();
		this.noticeDialog.close();
		this.clearStatus();
		this.state.mode = mode;
		this.inputDialog.open(spec);
		this.inputDialog.focused = this._focused;
		this.o.requestRender();
	}

	/** Show the menu of a flow (a picker, a confirmation, an alert) in `mode`; the text prompt (if any) closes first. */
	private openMenu(mode: PanelMode, spec: SelectDialogSpec): void {
		this.inputDialog.close();
		this.inputDialog.focused = false;
		this.noticeDialog.close();
		this.clearStatus();
		this.state.mode = mode;
		this.selectDialog.open(spec);
		this.o.requestRender();
	}

	/** Show a read-only notice (Radius sign-in URL / device code); the prompt and menu (if any) close first. */
	private openNotice(mode: PanelMode, spec: NoticeDialogSpec): void {
		this.selectDialog.close();
		this.inputDialog.close();
		this.inputDialog.focused = false;
		this.clearStatus();
		this.state.mode = mode;
		this.noticeDialog.open(spec);
		this.o.requestRender();
	}

	/**
	 * End a flow: close its prompt / menu / notice and go back to the base mode
	 * (`tree` while the tree dialog is still open under it).
	 *
	 * 所有弹窗流程（打标签、恢复、删除、改名、fork、导出……）都从这里收尾；流程的目标由各自的回调闭包带着，不再存字段。
	 */
	private closeDialogs(): void {
		this.state.mode = this.baseMode();
		this.selectDialog.close();
		this.inputDialog.close();
		this.inputDialog.focused = false;
		this.noticeDialog.close();
		this.o.requestRender();
	}

	/** Stop the browser sign-in (if one is waiting) before the panel goes away. */
	private cancelPending(): void {
		const cancel = this.pendingCancel;
		this.pendingCancel = undefined;
		cancel?.();
	}

	// -----------------------------------------------------------------------
	// Mouse (light adaptation; the keyboard stays primary)
	// -----------------------------------------------------------------------

	/**
	 * 鼠标只做三件事：滚轮 / 三指滚动指针下的面板；单击切焦点并选中列表项；
	 * 双击 SESSIONS 进入会话、双击 TREE 折叠 / 展开分支。press / drag / move 不处理，
	 * 交回终端做文本选择。两种 TUI 模式的事件都汇到这里：fullscreen 由 pi 派给 overlay，
	 * regular（默认）由 index.ts 的 attachMouse 自己开 SGR 上报、解析后喂进来（关闭面板时
	 * 恢复终端自己的滚动 / 选择）。
	 *
	 * 弹窗打开时按同一份 `overlays` 顺序（最上层先拿，和按键 / footer 提示同序）交给它：
	 * 带列表 / 多区域的弹窗自己处理，其余（输入框、会话信息）继续吞掉点击 / 滚轮，
	 * 点击落在弹窗外面或边框上什么都不做，绝不关闭弹窗。
	 */
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.disposed || this.entering) return undefined;
		const overlay = this.activeOverlay();
		if (overlay) {
			if (event.type !== "wheel" && event.type !== "click") return undefined; // 交回终端做文本选择
			if (!this.state.sessionStateBusy) overlay.handleMouse?.(event);
			return { handled: true };
		}
		// 搜索输入 / 会话状态写入期间：吞掉面板区域的滚轮和点击，避免误动下面的列表，但不做交互。
		if (this.state.sessionStateBusy || this.state.mode !== "normal") {
			return event.type === "wheel" || event.type === "click" ? { handled: true } : undefined;
		}
		if (event.type === "wheel") return this.handleWheel(event);
		if (event.type === "click") return this.handleClick(event);
		return undefined;
	}

	/** Map an event to the pane / row under the pointer, using the same window offsets as render(). */
	private hitTarget(event: TuiMouseEvent): MouseTarget | undefined {
		const height = Math.max(8, this.o.getHeight());
		const visible = listVisibleRows(height);
		const target = hitTest({
			width: event.width,
			height,
			ratio: this.ratio,
			x: event.x,
			y: event.y,
			sessionsFirst: this.listFirst("sessions", visible.sessions),
			// SESSIONS 按行命中：总数是渲染的行数（会话 2 行 + 分隔线），命中的行号再翻译回会话下标。
			sessionsTotal: sessionLineCount(this.sessions.length, this.pinnedCount()),
			treeFirst: this.listFirst("tree", visible.tree),
			treeTotal: this.treeView.visible.length,
		});
		if (target?.pane === "sessions" && target.row !== undefined) {
			// 分隔线 / 留白行 → undefined：点它只切焦点、不移光标。
			const index = sessionAtLine(target.row, this.sessions.length, this.pinnedCount());
			return { pane: "sessions", ...(index !== undefined ? { row: index } : { row: undefined }) };
		}
		return target;
	}

	/** How many of the leading (sorted-to-front) sessions are pinned; drives the group rules and line geometry. */
	private pinnedCount(): number {
		if (this.state.pinnedFiles.length === 0) return 0;
		const pinned = new Set(this.state.pinnedFiles.map(sessionFileKey));
		return this.sessions.filter((r) => pinned.has(sessionFileKey(r.file))).length;
	}

	/** First visible line/row of a list pane: the wheel offset when set, else the cursor-centered window; always clamped. */
	private listFirst(pane: "sessions" | "tree", visible: number): number {
		const override = this.state.listScroll[pane];
		if (pane === "sessions") {
			// SESSIONS 在"行空间"里滚动：总数含分隔线，居中用光标所在会话的首行。
			const total = sessionLineCount(this.sessions.length, this.pinnedCount());
			const cursorLine = sessionFirstLine(this.state.cursor.sessions, this.sessions.length, this.pinnedCount());
			const raw = override ?? scrollOffset(cursorLine, total, visible);
			return clampFirst(raw, total, visible);
		}
		const total = this.treeView.visible.length;
		const raw = override ?? scrollOffset(this.state.cursor.tree, total, visible);
		return clampFirst(raw, total, visible);
	}

	/** Wheel: scroll the pane under the pointer without changing focus or the selection (click owns those). */
	private handleWheel(event: TuiMouseEvent): TuiMouseEventResult {
		const delta = event.wheelDelta ?? 0;
		if (delta === 0) return { handled: true };
		const target = this.hitTarget(event);
		if (target?.pane === "sessions") this.scrollList("sessions", delta);
		else if (target?.pane === "tree") this.scrollList("tree", delta);
		else if (target?.pane === "content") this.contentViewport.scrollBy(delta);
		return { handled: true };
	}

	/** Scroll a list pane's viewport by `delta` rows, leaving the selection where it is (wheel only). */
	private scrollList(pane: "sessions" | "tree", delta: number): void {
		const visible = listVisibleRows(Math.max(8, this.o.getHeight()))[pane];
		// SESSIONS 的滚动范围是渲染行数（含分隔线）。
		const total = pane === "sessions" ? sessionLineCount(this.sessions.length, this.pinnedCount()) : this.treeView.visible.length;
		const next = clampFirst(this.listFirst(pane, visible) + delta, total, visible);
		if (next === this.state.listScroll[pane]) return;
		this.state.listScroll[pane] = next;
		this.o.requestRender();
	}

	/** Click: focus the pane under the pointer + select the row; double-click enters (sessions) / folds (tree). */
	private handleClick(event: TuiMouseEvent): TuiMouseEventResult {
		const target = this.hitTarget(event);
		if (!target) return { handled: true };
		const double = (event.clickCount ?? 1) >= 2;
		// 点在面板任意位置都切焦点到对应面板（含边框 / 空白处）。
		this.setFocus(target.pane);
		if (target.pane === "sessions") {
			if (target.row !== undefined) this.setSessionsCursor(target.row);
			if (double) void resumeSession(this.flowHost); // 双击进入会话（等价于 Enter / resume）
		} else if (target.pane === "tree") {
			if (target.row !== undefined) this.setTreeCursor(target.row);
			if (double) this.toggleTreeFold(); // 双击折叠 / 展开分支
		}
		return { handled: true };
	}

	// -----------------------------------------------------------------------
	// Mouse in shared dialogs (widgets without a dedicated controller)
	// -----------------------------------------------------------------------

	/**
	 * 弹窗鼠标的统一外壳：只处理滚轮和点击（press / move / drag 交回终端做文本选择），
	 * 处理完重画并吞掉事件 —— 无论指针落在哪儿，点击都不会落到下面的面板上。
	 * 指针在弹窗外面 / 边框上时各 handler 什么都不做（点空白绝不关闭弹窗）。
	 */
	private overlayMouse(event: TuiMouseEvent, wheel: () => void, click: (double: boolean) => void): TuiMouseEventResult | undefined {
		if (event.type === "wheel") wheel();
		else if (event.type === "click") click((event.clickCount ?? 1) >= 2);
		else return undefined;
		this.o.requestRender();
		return { handled: true };
	}

	/** 输入框：单击输入行把光标放到点击处；滚轮、点边框 / 外面都不做事（也不重画）。 */
	private inputDialogMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "click" && this.inputDialog.click(event.x, event.y)) this.o.requestRender();
		return { handled: true };
	}

	/** 确认框 / 警告框 / 恢复菜单 / fork 选择器 / TREE 过滤：单击选中，双击 = Enter，滚轮移动光标。 */
	private selectDialogMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		return this.overlayMouse(
			event,
			() => this.selectDialog.wheel(event.x, event.y, event.wheelDelta ?? 0),
			(double) => {
				const index = this.selectDialog.indexAt(event.x, event.y);
				// 双击的两下都要点在同一项上才算 Enter（SelectDialog.click）：打开菜单的那次连击不会顺手把它答了。
				if (index !== undefined) this.selectDialog.click(index, double);
			},
		);
	}

	/** 设置页：点分类栏切分类、点设置行放光标、点按钮栏选按钮（双击 = Enter：进列表 / 编辑 / 运行）。 */
	private settingsMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		return this.overlayMouse(
			event,
			() => this.settingsDialog.wheel(event.x, event.y, event.wheelDelta ?? 0),
			(double) => {
				const hit = this.settingsDialog.hitAt(event.x, event.y);
				if (!hit) return;
				this.settingsDialog.focusHit(hit);
				if (double) this.settingsDialog.activate();
			},
		);
	}

	/** 上下文占用：单击选中分类行，双击预览它的 prompt（没有 prompt 的统计行没有可看的），滚轮移动选中项。 */
	private usageMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		return this.overlayMouse(
			event,
			() => this.usageDialog.wheel(event.x, event.y, event.wheelDelta ?? 0),
			(double) => {
				const index = this.usageDialog.categoryAt(event.x, event.y);
				if (index === undefined) return;
				this.usageDialog.select(index);
				if (double) this.usageDialog.activate();
			},
		);
	}

	/**
	 * Execute one logical action of the panes (the tree dialog has its own,
	 * `TreeDialogController.dispatch`). Every ActionId is listed, so adding one
	 * without handling it here fails the type check.
	 */
	dispatch(action: ActionId): void {
		if (this.disposed || this.state.sessionStateBusy) return;
		switch (action) {
			case "quit":
				this.close();
				return;
			case "focus-next":
				this.cycleFocus(1);
				return;
			case "focus-prev":
				this.cycleFocus(-1);
				return;
			case "focus-sessions":
				this.setFocus("sessions");
				return;
			case "focus-tree":
				this.setFocus("tree");
				return;
			case "focus-content":
				this.setFocus("content");
				return;
			case "scope-current":
				void this.setScope("current-folder");
				return;
			case "scope-all":
				void this.setScope("all");
				return;
			case "help":
				this.help.open();
				return;
			case "search":
				this.search.open();
				return;
			case "search-next":
				this.search.step(1);
				return;
			case "search-prev":
				this.search.step(-1);
				return;
			case "move-down":
				this.moveCursor(1);
				return;
			case "move-up":
				this.moveCursor(-1);
				return;
			case "go-top":
				this.moveCursorTo(0);
				return;
			case "go-bottom":
				this.moveCursorTo(Number.MAX_SAFE_INTEGER);
				return;
			case "scroll-content-down":
				this.contentViewport.scrollBy(this.contentViewport.pageStep());
				return;
			case "scroll-content-up":
				this.contentViewport.scrollBy(-this.contentViewport.pageStep());
				return;
			case "content-center":
				// zz：让高亮消息落在窗口正中（允许滚过末尾）；没有高亮的消息时提示一下。
				if (!this.contentViewport.center()) this.setStatus(t("status.noContentSelected"));
				return;
			case "content-copy":
				void this.copyContentBlock();
				return;
			case "tree-copy":
				void copyTreeNode(this.flowHost, this.currentTreeNode());
				return;
			case "tree-toggle-label-time":
				this.toggleLabelTimestamps();
				return;
			case "tree-label":
				openLabelInput(this.flowHost, this.currentTreeNode());
				return;
			case "tree-filter-menu":
				openTreeFilterMenu(this.flowHost, this.loadedSessionFile);
				return;
			case "tree-open":
				this.treeDialog.open();
				return;
			case "tree-fold":
				this.toggleTreeFold();
				return;
			case "session-resume":
				void resumeSession(this.flowHost);
				return;
			case "tree-restore":
				restoreTreeNode(this.flowHost, this.currentTreeNode());
				return;
			case "session-delete":
				confirmDeleteSession(this.flowHost);
				return;
			case "session-rename":
				openRenameInput(this.flowHost);
				return;
			case "session-sort":
				this.cycleSort();
				return;
			case "session-info":
				void openSessionInfo(this.flowHost);
				return;
			case "session-context-usage":
				void openContextUsage(this.flowHost);
				return;
			case "session-new":
				openNewSessionInput(this.flowHost);
				return;
			case "session-fork":
				void startFork(this.flowHost);
				return;
			case "session-clone":
				confirmCloneSession(this.flowHost);
				return;
			case "session-compact":
				openCompactInput(this.flowHost);
				return;
			case "session-copy-last-reply":
				void copyLastReply(this.flowHost);
				return;
			case "session-export":
				startExport(this.flowHost);
				return;
			case "session-import":
				openImportInput(this.flowHost, "");
				return;
			case "session-share":
				confirmShareSession(this.flowHost);
				return;
			case "session-toggle-select":
				this.toggleSelect();
				return;
			case "session-archive":
				if (this.state.focus !== "sessions") {
					this.setStatus(t("status.notImplemented", { action }));
					return;
				}
				void toggleArchive(this.flowHost);
				return;
			case "session-pin":
				void togglePin(this.flowHost);
				return;
			case "archive-open":
				void this.archiveDialog.open();
				return;
			case "settings-open":
				this.openSettings();
				return;
			case "changelog":
				void this.changelog.open();
				return;
			case "tree-filter-default":
			case "tree-filter-no-tools":
			case "tree-filter-user":
			case "tree-filter-labeled":
			case "tree-filter-all":
			case "tree-dialog-close":
				// 只在树对话框里有意义（TreeDialogController）；用户把它们绑到面板 scope 时提示一下。
				this.setStatus(t("status.notImplemented", { action }));
				return;
			default: {
				// 新增 ActionId 却忘了在上面处理时这里编译不过；运行时只可能是用户配置里写错的动作名（config 不校验名字）。
				const unknown: never = action;
				this.setStatus(t("status.notImplemented", { action: String(unknown) }));
				return;
			}
		}
	}

	// -----------------------------------------------------------------------
	// Cursor movement
	// -----------------------------------------------------------------------

	/** j/k: list panes move the cursor one row, the content pane scrolls one line. */
	private moveCursor(delta: number): void {
		if (this.state.focus === "content") {
			this.contentViewport.scrollBy(delta);
			return;
		}
		this.moveCursorTo(this.state.cursor[this.state.focus] + delta);
	}

	/** gg/G and absolute moves; the index is clamped to the focused list. */
	private moveCursorTo(index: number): void {
		const pane = this.state.focus;
		if (pane === "content") this.contentViewport.scrollTo(index);
		else if (pane === "sessions") this.setSessionsCursor(index);
		else this.setTreeCursor(index);
	}

	/** Move the sessions cursor (clamped) and reload TREE + CONTENT for the session it lands on. */
	private setSessionsCursor(index: number): void {
		// 光标一动就取消滚轮的独立滚动，重新按光标居中。
		this.state.listScroll.sessions = null;
		const next = clamp(index, 0, Math.max(0, this.sessions.length - 1));
		if (next === this.state.cursor.sessions) {
			this.o.requestRender();
			return;
		}
		this.state.cursor.sessions = next;
		this.o.requestRender();
		void this.scheduleSessionLoad();
	}

	/** Move the tree cursor (clamped, an index into the visible rows) and make the content pane follow. */
	private setTreeCursor(index: number): void {
		this.state.listScroll.tree = null;
		const next = this.treeView.clampIndex(index);
		if (next === this.state.cursor.tree) {
			this.o.requestRender();
			return;
		}
		this.state.cursor.tree = next;
		this.o.requestRender();
		void this.syncContentToTree();
	}

	/** Put the tree cursor on visible row `index` and sync the content pane even if the index did not change (the rows under it may have). */
	private placeTreeCursor(index: number): void {
		this.state.cursor.tree = this.treeView.clampIndex(index);
		this.o.requestRender();
		void this.syncContentToTree();
	}

	/** y (content pane): copy the highlighted message's full text (same as TREE y). */
	private copyContentBlock(): Promise<void> {
		const file = this.loadedSessionFile;
		const entryId = this.state.contentHighlight;
		if (!file || !entryId) {
			this.setStatus(t("status.noContentSelected"));
			return Promise.resolve();
		}
		return copyEntryText(this.flowHost, file, entryId);
	}

	private cycleFocus(delta: 1 | -1): void {
		const i = PANE_IDS.indexOf(this.state.focus);
		this.setFocus(PANE_IDS[(i + delta + PANE_IDS.length) % PANE_IDS.length]!);
	}

	private setFocus(pane: PaneId): void {
		this.state.focus = pane;
		this.o.requestRender();
	}

	/** Switch the list scope; C / A are one-way so pressing the current one is a no-op. */
	private async setScope(scope: ListScope): Promise<void> {
		if (this.state.scope === scope || this.state.sessionStateBusy) return;
		const previous = this.state.scope;
		this.state.scope = scope;
		this.state.sessionStateBusy = true;
		this.setStatus(t("status.loadingSessions"));
		try {
			if (!await this.listSessions(undefined)) {
				this.state.scope = previous;
				return;
			}
			this.state.cursor.sessions = 0;
			this.state.listScroll.sessions = null;
			this.state.selectedSessionFiles.clear();
			this.search.refresh("sessions");
			this.setStatus(undefined);
			await this.loadSelectedSession();
		} finally {
			this.state.sessionStateBusy = false;
			this.o.requestRender();
		}
	}

	// -----------------------------------------------------------------------
	// Tree node under the cursor, tree reloads, folding and filtering
	// -----------------------------------------------------------------------

	/** Tree row under the pane's cursor plus the file it belongs to, or undefined with a footer hint. */
	private currentTreeNode(): TreeTarget | undefined {
		const row = this.treeView.cursorRow();
		const file = this.loadedSessionFile;
		if (!row || !file) {
			this.setStatus(t("status.noTreeNode"));
			return undefined;
		}
		return { file, row };
	}

	/**
	 * Re-read the tree of `file` (same filter) and keep the cursor on `entryId`.
	 * 在 labeled 过滤下清掉 label 会让这一行消失，此时光标夹回范围内并同步右侧高亮。
	 * 树对话框开着的话它列出的行也跟着刷新（标签是在对话框里打的）。
	 */
	private async reloadTree(file: string, entryId: string): Promise<void> {
		try {
			const tree = await this.o.data.loadTree(file, this.state.treeFilter);
			if (this.disposed || !sameSessionFile(this.loadedSessionFile, file)) return;
			// 同一个会话：保留折叠状态（不再是段头的 id 会被 applyTreeFold 忽略）。
			this.setTree(tree, this.state.treeFolded);
			this.treeView.keepCursorOn(entryId);
			if (this.treeDialog.isOpen) this.treeDialog.refresh(entryId);
			await this.syncContentToTree();
		} catch (err) {
			this.setStatus(t("status.reloadTreeFailed", { error: (err as Error).message }), "error");
		}
		this.o.requestRender();
	}

	/**
	 * `file` changed on disk (a rename appends a session_info entry): when it is
	 * the loaded session reload its tree with the cursor kept on its node (the
	 * `all` filter lists the new entry), otherwise follow the sessions cursor.
	 */
	private async refreshSession(file: string): Promise<void> {
		if (sameSessionFile(file, this.loadedSessionFile)) {
			const entryId = this.treeView.cursorRow()?.entryId;
			if (entryId) await this.reloadTree(file, entryId);
		} else {
			await this.followSessionsCursor();
		}
	}

	/**
	 * z: fold / unfold the branch segment under the cursor. On a segment head the
	 * fold toggles; anywhere inside a segment it folds that segment and moves the
	 * cursor onto its head (vim's zc). The trunk of a single-root tree has no
	 * segment to fold.
	 */
	private toggleTreeFold(): void {
		const row = this.treeView.cursorRow();
		if (!row) {
			this.setStatus(t("status.noTreeNode"));
			return;
		}
		const target = this.toggleFold(this.treeView.rows, row.entryId);
		if (!target) return;
		this.treeView.refresh();
		this.state.cursor.tree = Math.max(0, this.treeView.indexOf(target));
		this.o.requestRender();
		// 光标从段内跳到了段头：右侧高亮跟着变。
		if (target !== row.entryId) void this.syncContentToTree();
	}

	/**
	 * Toggle the fold of the segment `entryId` is in, looked up in `base` (the
	 * pane's tree, or the dialog's search-narrowed rows). Returns the segment
	 * head the cursor should land on, or undefined (with a footer hint) on the
	 * trunk, where nothing folds.
	 */
	private toggleFold(base: TreeRow[], entryId: string): string | undefined {
		const target = this.treeView.toggleFold(base, entryId);
		if (!target) this.setStatus(t("status.nothingToFold"));
		return target;
	}

	/** t / u / l / a: switch to `filter`, or back to default when it is already active (pi's toggles). */
	private toggleTreeFilter(filter: TreeFilter): Promise<void> {
		const current = this.pendingTreeFilter?.filter ?? this.state.treeFilter;
		return this.setTreeFilter(current === filter ? "default" : filter);
	}

	/**
	 * d (and the toggles): reload the tree with `filter`. Folds are cleared like
	 * pi does (a folded side branch would hide the labeled rows `l` asks for);
	 * the cursor stays on its row or the nearest listed ancestor.
	 */
	private async setTreeFilter(filter: TreeFilter): Promise<void> {
		const file = this.loadedSessionFile;
		if (!file) return;
		// 选回已显示的模式也要取消旧请求；菜单选择是设置，不是 toggle。
		this.pendingTreeFilter = undefined;
		if (filter === this.state.treeFilter) return;
		const request = { filter };
		this.pendingTreeFilter = request;
		try {
			const tree = await this.o.data.loadTree(file, filter);
			if (this.disposed || !sameSessionFile(this.loadedSessionFile, file) || this.pendingTreeFilter !== request) return;
			const previousRows = this.treeView.rows;
			const keep = this.treeDialog.isOpen ? this.treeDialog.selectedRow?.entryId : this.treeView.cursorRow()?.entryId;
			// 加载成功才改状态，避免失败后标题与实际列表不一致。两个视图始终共用这一份过滤。
			this.state.treeFilter = filter;
			this.treeView.dropSuspendedFolds();
			this.setTree(tree, new Set());
			this.state.cursor.tree = nearestListedIndex(this.treeView.visible, previousRows, keep);
			this.state.listScroll.tree = null;
			if (this.treeDialog.isOpen) {
				this.treeDialog.setFilter(filter);
				this.treeDialog.refresh(this.treeView.cursorRow()?.entryId);
			} else {
				await this.syncContentToTree();
			}
			this.o.requestRender();
		} catch (err) {
			if (this.disposed || !sameSessionFile(this.loadedSessionFile, file) || this.pendingTreeFilter !== request) return;
			this.setStatus(t("status.reloadTreeFailed", { error: (err as Error).message }), "error");
		} finally {
			if (this.pendingTreeFilter === request) this.pendingTreeFilter = undefined;
		}
	}

	// -----------------------------------------------------------------------
	// Sessions pane: selection, sort, info/usage boxes, settings, running spinner
	// -----------------------------------------------------------------------

	/** Session row under the cursor, or undefined with a footer hint. */
	private currentSessionRow(): SessionRow | undefined {
		const row = this.sessions[this.state.cursor.sessions];
		if (!row) this.setStatus(t("status.noSessionSelected"));
		return row;
	}

	/** space: toggle the session under the cursor in the multi-selection. */
	private toggleSelect(): void {
		const row = this.currentSessionRow();
		if (!row) return;
		const selected = this.state.selectedSessionFiles;
		if (selected.has(row.file)) selected.delete(row.file);
		else selected.add(row.file);
		this.o.requestRender();
	}

	private clearSelection(): void {
		this.state.selectedSessionFiles.clear();
		this.setStatus(t("status.selectionCleared"));
	}

	/** Also used by /lazy-panel settings, so an unbound shortcut never locks users out. */
	openSettings(): void {
		if (this.disposed || this.entering || this.state.sessionStateBusy || this.state.mode === "search" || this.activeOverlay()) return;
		this.keys.clear();
		this.state.mode = "settings";
		this.clearStatus();
		this.settingsDialog.open();
		void readSettings(this.flowHost);
	}

	/**
	 * Sync local and cross-terminal running session state and drive the SESSIONS
	 * spinner whenever at least one session is busy. Called on load, on pi's
	 * `agent_start` / `agent_settled` events, and on the periodic cross-terminal poll.
	 *
	 * 本进程状态由 isAgentIdle 即时给出（每帧检查），其他终端的运行态由 listRunningSessions
	 * 低频轮询刷新；只要有任意会话在运行就驱动转圈，全部空闲后停掉 80ms 动画定时器。
	 */
	syncActivity(): void {
		if (this.disposed) return;
		const previous = this.activeRunningFiles();
		this.localRunning = this.agentRunning();
		this.externalRunningFiles = this.readExternalRunning();
		const next = this.activeRunningFiles();
		const changed = !sameStringSet(previous, next);
		if (next.size > 0) {
			const started = !this.runningSpinner;
			if (started) {
				const timer = setInterval(() => {
					this.runningFrame++;
					this.localRunning = this.agentRunning();
					if (!this.localRunning && this.externalRunningFiles.size === 0) this.stopRunningSpinner();
					this.o.requestRender();
				}, RUNNING_INTERVAL_MS);
				// unref：不让这个定时器拖住进程（尤其是测试）。
				timer.unref?.();
				this.runningSpinner = timer;
			}
			if (started || changed) this.o.requestRender();
		} else {
			const hadSpinner = this.runningSpinner !== undefined;
			this.stopRunningSpinner();
			if (hadSpinner || changed) this.o.requestRender();
		}
	}

	/** Poll other pi processes' running markers while the panel is open. */
	private startRunningPoll(): void {
		if (this.disposed || this.runningPoll || !this.o.data.listRunningSessions) return;
		const timer = setInterval(() => {
			this.syncActivity();
		}, RUNNING_POLL_INTERVAL_MS);
		timer.unref?.();
		this.runningPoll = timer;
	}

	/** Read running session keys written by other pi processes (never throws into the UI loop). */
	private readExternalRunning(): Set<string> {
		const files = new Set<string>();
		if (!this.o.data.listRunningSessions) return files;
		try {
			for (const file of this.o.data.listRunningSessions()) files.add(sessionFileKey(file));
		} catch {
			// 跨终端状态读取失败时返回空集，不影响面板正常使用。
		}
		return files;
	}

	/** Union of external running sessions and this process's live running session. */
	private activeRunningFiles(): Set<string> {
		const files = new Set<string>(this.externalRunningFiles);
		if (this.localRunning && this.currentSessionFile !== undefined) {
			files.add(sessionFileKey(this.currentSessionFile));
		}
		return files;
	}

	/** True while pi is working in the session it has open. */
	private agentRunning(): boolean {
		return this.currentSessionFile !== undefined && this.o.data.isAgentIdle?.() === false;
	}

	private stopRunningSpinner(): void {
		if (this.runningSpinner) clearInterval(this.runningSpinner);
		this.runningSpinner = undefined;
	}

	private stopActivityTimers(): void {
		this.stopRunningSpinner();
		if (this.runningPoll) clearInterval(this.runningPoll);
		this.runningPoll = undefined;
	}

	/** Rows a centered menu may show at once before it scrolls: leave room for borders + footer. */
	private dialogMaxRows(): number {
		return Math.max(1, this.o.getHeight() - 6);
	}

	/** s: the next sort order (recent → created → title → threaded → …); the cursor follows its session. */
	private cycleSort(): void {
		const i = SESSION_SORT_MODES.indexOf(this.state.sort);
		const next = SESSION_SORT_MODES[(i + 1) % SESSION_SORT_MODES.length]!;
		this.state.sort = next;
		const keep = this.sessions[this.state.cursor.sessions]?.file;
		// 直接对当前已加载的列表在内存里重排，不重扫磁盘上的会话文件；光标和搜索匹配同步跟上。
		this.sessions = sortSessions(this.sessions, next, this.state.pinnedFiles);
		const idx = findSessionIndex(this.sessions, keep);
		this.state.cursor.sessions = idx >= 0 ? idx : clamp(this.state.cursor.sessions, 0, Math.max(0, this.sessions.length - 1));
		this.state.listScroll.sessions = null;
		this.search.refresh("sessions");
		this.setStatus(t("status.sort", { sort: t(`sort.${next}`) }));
		this.o.requestRender();
	}

	/** The read-only Session Info box (i): `onCopy` gets its text on y, Esc / q close it. */
	private openInfo(info: SessionInfo, onCopy: (text: string) => void): void {
		this.clearStatus();
		this.state.mode = "info";
		this.infoDialog.open({ info, onCopy, onClose: () => this.closeSessionInfo() });
		this.o.requestRender();
	}

	private closeSessionInfo(): void {
		this.state.mode = this.baseMode();
		this.infoDialog.close();
		this.o.requestRender();
	}

	/** Context usage (u): y copies the current view; Enter previews a category, Esc returns one level. */
	private openUsage(info: ContextUsageInfo, onCopy: (text: string) => void): void {
		this.clearStatus();
		this.state.mode = "usage";
		this.usageDialog.open({ info, onCopy, onClose: () => this.closeUsage() });
		this.o.requestRender();
	}

	private closeUsage(): void {
		this.state.mode = this.baseMode();
		this.usageDialog.close();
		this.o.requestRender();
	}

	// -----------------------------------------------------------------------
	// Handing control to pi: Enter (resume / restore), n, o, y, c, I
	// -----------------------------------------------------------------------

	/**
	 * Run an action that hands control back to pi.
	 *
	 * 等待期间把面板藏起来并忽略按键：pi 切换时可能自己弹提示（比如会话目录不存在要不要
	 * 继续），藏起来它才看得见、按键才到得了它。成功就关闭面板；失败把原因写进 footer，
	 * 面板重新显示出来。`progress` 是等待期间 footer 的文字，默认 `${what}…`。
	 */
	private async enter(what: string, run: () => Promise<EnterOutcome>, progress?: string): Promise<void> {
		if (this.entering) return;
		this.entering = true;
		const verb = t(`enter.${what}`);
		this.setStatus(progress ?? t("status.working", { what: verb }));
		this.o.setHidden?.(true);
		try {
			await run();
			if (this.disposed) return;
			this.close();
		} catch (err) {
			if (this.disposed) return;
			this.o.setHidden?.(false);
			this.setStatus(t("status.workFailed", { what: verb, error: (err as Error).message }), "error");
		} finally {
			this.entering = false;
		}
	}

	// -----------------------------------------------------------------------
	// Lifecycle
	// -----------------------------------------------------------------------

	private close(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.cancelPending();
		this.settingsDialog.dispose();
		this.stopActivityTimers();
		this.keys.clear();
		this.archiveDialog.clearKeys();
		this.clearSessionLoad();
		this.o.onClose();
	}

	dispose(): void {
		this.disposed = true;
		this.cancelPending();
		this.settingsDialog.dispose();
		this.changelog.dispose();
		this.stopActivityTimers();
		this.keys.clear();
		this.archiveDialog.clearKeys();
		this.clearSessionLoad();
		this.o.onDispose?.();
	}

	private clearSessionLoad(): void {
		if (this.sessionLoadTimer) clearTimeout(this.sessionLoadTimer);
		this.sessionLoadTimer = undefined;
		this.sessionLoadResolve?.();
		this.sessionLoadResolve = undefined;
		this.sessionLoadPromise = undefined;
	}

	/**
	 * pi calls this on invalidations, including every theme change. The panel
	 * itself paints from live state, but two things cache rendered output with
	 * theme colors baked in — the CONTENT layout and the changelog markdown —
	 * and their cache keys (width, highlight, markdown) do not move when the
	 * theme does, so they must be dropped here or those stay in the old colors.
	 */
	invalidate(): void {
		this.contentViewport.invalidate();
		this.changelog.invalidate();
	}

	// -----------------------------------------------------------------------
	// Render
	// -----------------------------------------------------------------------

	render(width: number): string[] {
		this.lastWidth = width;
		const height = Math.max(8, this.o.getHeight());
		const { leftW, rightW, bodyH, sessionsH, treeH } = panelGeometry(width, height, this.ratio);
		const { theme } = this.o;
		const selectedSession = this.sessions[this.state.cursor.sessions];
		const sessionsSearch = this.search.view("sessions");
		const treeSearch = this.search.view("tree");
		// 列表窗口的首行：滚轮滚动时用独立偏移，否则按光标居中（和 hitTarget 一致）。
		const visibleRows = listVisibleRows(height);

		const runningFiles = this.activeRunningFiles();
		const left = [
			...renderSessionsPane(
				{
					rows: this.sessions,
					cursor: this.state.cursor.sessions,
					first: this.listFirst("sessions", visibleRows.sessions),
					focused: this.state.focus === "sessions",
					scope: this.state.scope,
					sort: this.state.sort,
					selected: this.state.selectedSessionFiles,
					pinnedCount: this.pinnedCount(),
					emptyMessage: this.sessionsEmptyMessage(),
					title: this.paneTitle("sessions"),
					theme,
					...(this.currentSessionFile ? { currentFile: this.currentSessionFile } : {}),
					...(runningFiles.size > 0 && this.runningSpinner ? { runningFiles, runningFrame: this.runningFrame } : {}),
					...(sessionsSearch ? { search: sessionsSearch } : {}),
				},
				leftW,
				sessionsH,
			),
			...renderTreePane(
				{
					rows: this.treeView.visible,
					outline: this.treeView.outline,
					cursor: this.state.cursor.tree,
					first: this.listFirst("tree", visibleRows.tree),
					focused: this.state.focus === "tree",
					showLabelTimestamps: this.state.showLabelTimestamps,
					filter: this.state.treeFilter,
					emptyMessage: this.emptyMessage(selectedSession),
					title: this.paneTitle("tree"),
					theme,
					...(treeSearch ? { search: treeSearch } : {}),
				},
				leftW,
				treeH,
			),
		];

		// 先排版（缓存按宽度失效），CONTENT 的搜索结果跟着这份排版算。
		const layout = this.contentViewport.layoutFor(rightW - 2, bodyH - 2);
		const contentSearch = this.search.view("content");
		const right = renderContentPane(
			{
				blocks: this.contentViewport.blocks,
				layout,
				scroll: this.state.cursor.content,
				focused: this.state.focus === "content",
				emptyMessage: this.emptyMessage(selectedSession),
				title: this.paneTitle("content"),
				theme,
				...(this.state.contentHighlight ? { highlightEntryId: this.state.contentHighlight } : {}),
				...(contentSearch ? { search: contentSearch } : {}),
			},
			rightW,
			bodyH,
		);

		let lines = sideBySide(left, right, leftW, rightW);
		// 弹窗按层叠顺序画：树对话框在最底下（输入框 / 菜单可以开在它上面），其余按 overlays 的顺序往上叠。
		for (const overlay of this.overlaysBottomUp) {
			if (overlay.isOpen()) lines = overlay.draw(lines, width);
		}
		return [...lines, this.renderBottom(width)].map((l) => fit(l, width));
	}

	/** Footer row: search bar while typing, the open dialog's keys, the search status of the focused pane, otherwise hints. */
	private renderBottom(width: number): string {
		if (this.state.mode === "search") {
			return this.search.renderBar(width);
		}
		const footer = {
			mode: this.state.mode,
			focus: this.state.focus,
			keymap: this.keymap,
			scope: this.state.scope,
			theme: this.o.theme,
			// 版本号常驻在 footer 最右侧（搜索状态行除外）。
			...(this.o.version ? { version: this.o.version } : {}),
		};
		const keys = this.archiveDialog.isOpen ? this.archiveDialog.searchKeys : this.keys;
		const pendingHint = keys.hasPending ? t("status.pending", { keys: keys.pendingKeys }) : undefined;
		const status = pendingHint ?? this.status;
		// 待续按键只是提示；其余沿用 setStatus 时给的语气。
		const statusTone: StatusTone = pendingHint ? "info" : this.statusTone;
		// 和按键分发使用同一个最上层弹窗；不能退回显示当前不可用的面板按键。
		const overlay = this.overlays.find((ov) => ov.isOpen());
		if (overlay) {
			return renderFooter({
				...footer,
				modal: true,
				hints: overlay.hints(),
				...(this.state.helpOpen ? { modeLabel: t("help.titlePrefix") } : {}),
				...(status ? { status, statusTone } : {}),
			}, width)[0]!;
		}
		// 当前面板有搜索生效：显示关键字、位置 / 数量和 n / N / Esc 提示（别的面板的搜索不显示）。
		const search = this.state.search[this.state.focus];
		const view = search ? this.search.view(this.state.focus) : undefined;
		if (search && view) {
			return renderSearchStatus(
				{ query: search.query, position: view.position, total: view.total, hints: this.search.hints(), theme: this.o.theme, ...(status ? { status, statusTone } : {}) },
				width,
			);
		}
		return renderFooter({
			...footer,
			...(status ? { status, statusTone } : {}),
		}, width)[0]!;
	}

	/** Empty SESSIONS list: in Current scope point at the scope-all key (rebindable) instead of just "no sessions". */
	private sessionsEmptyMessage(): string {
		if (this.state.scope !== "current-folder") return t("pane.sessionsEmpty");
		const key = labelsForFocus(this.keymap, "sessions", "scope-all")[0];
		return key ? t("pane.sessionsEmptyCurrent", { key }) : t("pane.sessionsEmpty");
	}

	private emptyMessage(selected: SessionRow | undefined): string {
		if (!selected) return t("pane.selectSession");
		if (!sameSessionFile(this.loadedSessionFile, selected.file)) return t("pane.loading");
		return t("pane.nothingToShow");
	}

	/** "[1] SESSIONS": the jump key comes from the resolved keymap, so rebinding shows up here. */
	private paneTitle(pane: PaneId): string {
		const key = labelsFor(this.keymap, "global", FOCUS_ACTIONS[pane])[0];
		const title = paneTitleText(pane);
		return key ? `[${key}] ${title}` : title;
	}
}

/** The `Overlay` of a dialog widget that handles its own keys and brings its own footer hints. */
function widgetOverlay(widget: {
	readonly isOpen: boolean;
	readonly hints: KeyHint[];
	handleInput(data: string): void;
	overlay(lines: string[], termW: number): string[];
}): Overlay {
	return {
		isOpen: () => widget.isOpen,
		handleInput: (data) => widget.handleInput(data),
		draw: (lines, width) => widget.overlay(lines, width),
		hints: () => widget.hints,
	};
}

function sameStringSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
	if (a.size !== b.size) return false;
	for (const item of a) if (!b.has(item)) return false;
	return true;
}
