/**
 * Full tree dialog (`a`) coordinator: wraps `TreeDialog`, wires live search
 * against `TreeView`'s fold suspension, resolves keys in the `tree-dialog`
 * scope, and handles pointer interactions.
 *
 * 树对话框控制器：协调完整树弹窗的开关、实时搜索与折叠暂停/恢复、`tree-dialog` 快捷键分发与鼠标操作。
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import type { TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { isDisabledIn, TREE_DIALOG_FOOTER, treeDialogHintText } from "../config/keymap.ts";
import { labelsForFocus, matchesKeyId } from "../config/keys.ts";
import { TREE_DIALOG_SCOPE } from "../constants.ts";
import { matchTreeRow, parseSearchQuery } from "../data/search.ts";
import { applyTreeFold, filterTreeRows, nearestListedIndex } from "../data/tree-fold.ts";
import { t } from "../i18n/index.ts";
import type { ActionId, KeyHint, Keymap, StatusTone, TreeFilter, TreeRow } from "../types.ts";
import type { TreeTarget } from "./flows/tree-flows.ts";
import type { KeySequencer } from "./key-sequencer.ts";
import type { PanelState } from "./state.ts";
import type { TreeView } from "./tree-view.ts";
import { compactKeys } from "./widgets/help-overlay.ts";
import { TreeDialog } from "./widgets/tree-dialog.ts";

export interface TreeDialogControllerOptions {
	theme: Theme;
	state: PanelState;
	treeView: TreeView;
	getKeymap: () => Keymap;
	getKeys: () => KeySequencer;
	getLoadedSessionFile: () => string | undefined;
	getFocused: () => boolean;
	clearStatus: () => void;
	setStatus: (text: string | undefined, tone?: StatusTone) => void;
	syncContentToTree: () => Promise<void>;
	toggleFold: (base: TreeRow[], entryId: string) => string | undefined;
	toggleLabelTimestamps: () => void;
	setTreeFilter: (filter: TreeFilter) => Promise<void>;
	toggleTreeFilter: (filter: TreeFilter) => Promise<void>;
	onCopyNode: (target: TreeTarget | undefined) => void;
	onLabelNode: (target: TreeTarget | undefined) => void;
	onRestoreNode: (target: TreeTarget | undefined) => void;
	requestRender: () => void;
}

export class TreeDialogController {
	private readonly dialog: TreeDialog;

	constructor(private readonly o: TreeDialogControllerOptions) {
		this.dialog = new TreeDialog({
			theme: o.theme,
			onChange: () => o.requestRender(),
		});
	}

	get isOpen(): boolean {
		return this.dialog.isOpen;
	}

	get selectedRow(): TreeRow | undefined {
		return this.dialog.selectedRow;
	}

	get hints(): KeyHint[] {
		return this.dialog.hints;
	}

	set focused(v: boolean) {
		this.dialog.focused = v && this.dialog.isOpen;
	}

	/** a: show the whole tree of the loaded session with the cursor on the pane's node (same fold state as the pane). */
	open(): void {
		if (!this.o.getLoadedSessionFile()) {
			this.o.setStatus(t("status.noSessionLoaded"));
			return;
		}
		this.o.state.mode = "tree";
		this.o.treeView.dropSuspendedFolds();
		// 面板里的旧提示（比如"按 a 打开对话框"）到这里已经没用了，别留在对话框下面。
		this.o.clearStatus();
		const searchKey = labelsForFocus(this.o.getKeymap(), TREE_DIALOG_SCOPE, "search")[0];
		this.dialog.open({
			// 刚打开时没有搜索，列出的行和小面板一样。
			rows: this.o.treeView.visible,
			folded: this.o.state.treeFolded,
			initialIndex: this.o.state.cursor.tree,
			filter: this.o.state.treeFilter,
			hints: this.buildHints(),
			...(searchKey ? { searchKey } : {}),
			onQueryChange: (q) => this.onQueryChange(q),
		});
		this.dialog.focused = this.o.getFocused();
		this.o.requestRender();
	}

	/**
	 * Esc / q on the list: back to the pane with its cursor on the dialog's row —
	 * unfolding whatever hides it, so a node found by searching stays selected
	 * and the content pane shows it. The search ends with the dialog: the folds
	 * from before it come back (then the chosen row is revealed).
	 */
	close(): void {
		const row = this.dialog.selectedRow;
		this.o.state.mode = "normal";
		this.dialog.close();
		this.dialog.focused = false;
		// 搜索期间折叠是清空的：对话框一关搜索也就结束了，恢复搜索前的折叠状态（再展开选中行所在的段）。
		this.o.treeView.resumeFolds();
		if (row) this.o.treeView.reveal(row.entryId);
		else this.o.treeView.refresh();
		this.o.treeView.keepCursorOn(row?.entryId);
		this.o.requestRender();
		void this.o.syncContentToTree();
	}

	/** Update the displayed filter badge when a filter switch completes while the dialog is open. */
	setFilter(filter: TreeFilter): void {
		this.dialog.setFilter(filter);
	}

	/** Recompute what the dialog lists (search → fold) and keep its cursor on `keepEntryId` or the nearest listed ancestor. */
	refresh(keepEntryId: string | undefined): void {
		const rows = applyTreeFold(this.baseRows(), this.o.state.treeFolded);
		this.dialog.setRows(rows, this.o.state.treeFolded, nearestListedIndex(rows, this.o.treeView.rows, keepEntryId));
	}

	/** Overlay the dialog over the panel lines. */
	overlay(lines: string[], width: number): string[] {
		return this.dialog.overlay(lines, width, this.o.state.showLabelTimestamps);
	}

	/**
	 * Keys while the dialog is open: the search row takes them all while it is
	 * focused (Esc there only hands them back to the list); otherwise Esc closes
	 * and everything else goes through the keymap with the `tree-dialog` scope
	 * in front (then `tree`, then `global`).
	 */
	handleInput(data: string): void {
		if (this.dialog.searchFocused) {
			this.dialog.handleSearchInput(data);
			return;
		}
		const keys = this.o.getKeys();
		if (matchesKeyId(data, "escape")) {
			if (keys.hasPending) keys.clear();
			else this.close();
			return;
		}
		const result = keys.feed(TREE_DIALOG_SCOPE, data);
		if (result.kind !== "action") return;
		// 外层 scope 里在对话框中关掉的动作（切面板、退出面板、n/N…）直接吞掉。
		if (result.scope !== TREE_DIALOG_SCOPE && isDisabledIn(TREE_DIALOG_SCOPE, result.action)) return;
		this.dispatch(result.action);
	}

	/**
	 * 树对话框：单击行选中（并像搜索框里按 Esc 一样把按键交还给列表，关键字保留），
	 * 单击搜索行聚焦它，双击 = Enter（恢复节点），滚轮移动光标。
	 */
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel") {
			this.dialog.wheel(event.x, event.y, event.wheelDelta ?? 0);
		} else if (event.type === "click") {
			const hit = this.dialog.indexAt(event.x, event.y);
			if (hit === "search") {
				this.dialog.focusSearch();
			} else if (hit !== undefined) {
				this.dialog.leaveSearch();
				this.dialog.moveTo(hit);
				if ((event.clickCount ?? 1) >= 2) this.o.onRestoreNode(this.selectedNode());
			}
		} else {
			return undefined;
		}
		this.o.requestRender();
		return { handled: true };
	}

	/** Footer hints of the dialog, from the resolved keymap (`/ search`, `d/t/u/l/a filter`…). */
	private buildHints(): KeyHint[] {
		const keymap = this.o.getKeymap();
		const out: KeyHint[] = [];
		for (const group of TREE_DIALOG_FOOTER) {
			const keys = group.flatMap((a) => labelsForFocus(keymap, TREE_DIALOG_SCOPE, a).slice(0, 1));
			// Esc 关对话框是写死在 handleInput 里的（关闭键改绑 / 解绑也仍然生效），所以一并提示。
			const shown = group.includes("tree-dialog-close") ? [...new Set(["Esc", ...keys])] : keys;
			// 组里只要还有一个动作绑了键就显示，文字取组里第一个动作的。
			if (shown.length === 0) continue;
			out.push([compactKeys(shown), treeDialogHintText(group[0]!)]);
		}
		return out;
	}

	/** The dialog's actions: its own keys plus the tree pane's, acting on the dialog's cursor. */
	private dispatch(action: ActionId): void {
		switch (action) {
			case "move-down":
				this.dialog.move(1);
				return;
			case "move-up":
				this.dialog.move(-1);
				return;
			case "go-top":
				this.dialog.moveTo(0);
				return;
			case "go-bottom":
				this.dialog.moveTo(Number.MAX_SAFE_INTEGER);
				return;
			case "search":
				this.dialog.focusSearch();
				return;
			case "tree-copy":
				this.o.onCopyNode(this.selectedNode());
				return;
			case "tree-toggle-label-time":
				this.o.toggleLabelTimestamps();
				return;
			case "tree-label":
				this.o.onLabelNode(this.selectedNode());
				return;
			case "tree-restore":
				this.o.onRestoreNode(this.selectedNode());
				return;
			case "tree-fold":
				this.toggleFold();
				return;
			case "tree-filter-default":
				void this.o.setTreeFilter("default");
				return;
			case "tree-filter-no-tools":
				void this.o.toggleTreeFilter("no-tools");
				return;
			case "tree-filter-user":
				void this.o.toggleTreeFilter("user-only");
				return;
			case "tree-filter-labeled":
				void this.o.toggleTreeFilter("labeled");
				return;
			case "tree-filter-all":
				void this.o.toggleTreeFilter("all");
				return;
			case "tree-dialog-close":
				this.close();
				return;
			default:
				// 其余动作（比如 tree-open）在对话框里没有意义。
				return;
		}
	}

	/** The dialog's cursor row plus the loaded session, or undefined with a footer hint. */
	private selectedNode(): TreeTarget | undefined {
		const row = this.dialog.selectedRow;
		const file = this.o.getLoadedSessionFile();
		if (!row || !file) {
			this.o.setStatus(t("status.noTreeNode"));
			return undefined;
		}
		return { file, row };
	}

	/** Rows of the dialog before folding: the tree, narrowed to the search matches (re-parented) while a query is active. */
	private baseRows(): TreeRow[] {
		const raw = this.dialog.searchQuery;
		if (!raw) return this.o.treeView.rows;
		const query = parseSearchQuery(raw);
		return filterTreeRows(this.o.treeView.rows, (r) => matchTreeRow(r, query));
	}

	/**
	 * Live search: every keystroke in the search row lands here. Like pi's
	 * /tree, a search clears the folds so every match is visible; the fold state
	 * from before the search comes back once the query is empty again (or the
	 * dialog closes).
	 */
	private onQueryChange(query: string): void {
		const keep = this.dialog.selectedRow?.entryId;
		if (query) this.o.treeView.suspendFolds();
		else this.o.treeView.resumeFolds();
		this.o.treeView.refresh();
		this.refresh(keep);
	}

	/**
	 * z in the dialog: the pane's fold toggle on the shared fold state, with the
	 * segment head looked up in the search-narrowed rows; the cursor lands on
	 * that head.
	 */
	private toggleFold(): void {
		const row = this.dialog.selectedRow;
		if (!row) {
			this.o.setStatus(t("status.noTreeNode"));
			return;
		}
		const target = this.o.toggleFold(this.baseRows(), row.entryId);
		if (!target) return;
		this.o.treeView.refresh();
		this.refresh(target);
	}
}
