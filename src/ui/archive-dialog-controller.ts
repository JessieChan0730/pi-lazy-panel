/**
 * Archive dialog (`X`) coordinator: wraps `ArchiveDialog`, manages the global
 * search key sequencer used inside the archive view, loads archived sessions
 * across directories, opens the project filter menu, and routes key / mouse
 * events.
 *
 * 归档弹窗控制器：协调 `X` 归档管理框的加载、项目筛选菜单、搜索多键序列与鼠标操作。
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import type { TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { type Binding, labelsFor, matchesKeyId } from "../config/keys.ts";
import { t } from "../i18n/index.ts";
import type { KeyHint, Keymap, PanelMode, SessionRow, StatusTone } from "../types.ts";
import { KeySequencer } from "./key-sequencer.ts";
import type { DataSource } from "./ports.ts";
import { applySessionFileState, type PanelState } from "./state.ts";
import { ArchiveDialog } from "./widgets/archive-dialog.ts";
import type { SelectDialogSpec } from "./widgets/select-dialog.ts";

export interface ArchiveDialogControllerOptions {
	theme: Theme;
	state: PanelState;
	data: DataSource;
	currentProjectCwd?: string;
	isDisposed: () => boolean;
	canOpen: () => boolean;
	getKeymap: () => Keymap;
	getBindings: () => Binding[];
	getFocused: () => boolean;
	clearGlobalKeys: () => void;
	baseMode: () => PanelMode;
	dialogMaxRows: () => number;
	openMenu: (mode: PanelMode, spec: SelectDialogSpec) => void;
	closeDialogs: () => void;
	clearStatus: () => void;
	setStatus: (text: string | undefined, tone?: StatusTone) => void;
	onRestore: (rows: readonly SessionRow[]) => void;
	onDelete: (rows: readonly SessionRow[]) => void;
	requestRender: () => void;
}

export class ArchiveDialogController {
	private readonly dialog: ArchiveDialog;
	/** Only global search bindings are active alongside the archive's fixed list keys. */
	private keys: KeySequencer;

	constructor(private readonly o: ArchiveDialogControllerOptions) {
		this.dialog = new ArchiveDialog({
			theme: o.theme,
			onChange: () => o.requestRender(),
		});
		this.keys = this.createSearchKeys();
	}

	get isOpen(): boolean {
		return this.dialog.isOpen;
	}

	get hints(): KeyHint[] {
		return this.dialog.hints;
	}

	get searchKeys(): KeySequencer {
		return this.keys;
	}

	set focused(v: boolean) {
		this.dialog.focused = v && this.dialog.isOpen;
	}

	/** Remove rows that were restored or deleted while the archive box stays open. */
	removeRows(files: readonly string[]): void {
		this.dialog.removeRows(files);
	}

	/** Rebuild the search-key sequencer after the user edits keybindings in settings. */
	rebuildKeys(): void {
		this.keys.clear();
		this.keys = this.createSearchKeys();
	}

	/** Drop any pending multi-key prefix (called on panel close / dispose). */
	clearKeys(): void {
		this.keys.clear();
	}

	/** Hint naming the configured global key that opens the archive dialog (empty when unbound). */
	openHint(): string {
		const key = labelsFor(this.o.getKeymap(), "global", "archive-open")[0];
		return key ? t("hint.openArchive", { key }) : "";
	}

	/**
	 * X: load the archived sessions of every directory and open the management
	 * dialog. It starts filtered to the current project; `p` reaches the others.
	 * Read-only until the user restores / deletes something, so this only reads
	 * the metadata and the session list.
	 */
	async open(): Promise<void> {
		if (!this.o.canOpen()) return;
		const load = this.o.data.listArchivedSessions;
		if (!load) {
			this.o.setStatus(t("status.archiveUnavailable"));
			return;
		}
		this.o.clearGlobalKeys();
		this.keys.clear();
		this.o.state.sessionStateBusy = true;
		this.o.setStatus(t("status.loadingSessions"));
		try {
			const files = this.o.data.loadSessionState ? await this.o.data.loadSessionState() : undefined;
			if (files) applySessionFileState(this.o.state, files);
			const rows = await load(new Set(this.o.state.archivedFiles));
			if (this.o.isDisposed()) return;
			this.o.state.mode = "archive";
			this.o.clearStatus();
			const searchKey = labelsFor(this.o.getKeymap(), "global", "search")[0];

			this.dialog.open({
				rows,
				...(this.o.currentProjectCwd ? { currentProject: this.o.currentProjectCwd } : {}),
				...(searchKey ? { searchKey } : {}),
				onRestore: (selected) => this.o.onRestore(selected),
				onDelete: (selected) => this.o.onDelete(selected),
				onProjectMenu: () => this.openProjectMenu(),
				onClose: () => this.close(),
			});
			this.dialog.focused = this.o.getFocused();
			this.o.requestRender();
		} catch (err) {
			if (!this.o.isDisposed()) this.o.setStatus(t("status.listFailed", { error: (err as Error).message }), "error");
		} finally {
			this.o.state.sessionStateBusy = false;
			this.o.requestRender();
		}
	}

	close(): void {
		this.keys.clear();
		this.dialog.close();
		this.dialog.focused = false;
		this.o.state.mode = this.o.baseMode();
		this.o.requestRender();
	}

	/** The search field owns text input; otherwise buffer search sequences before trying fixed list keys. */
	handleInput(data: string): void {
		if (this.dialog.searchFocused) {
			this.dialog.handleSearchInput(data);
			return;
		}
		if (matchesKeyId(data, "escape")) {
			this.dialog.handleInput(data);
			return;
		}
		const pending = this.keys.hasPending;
		const result = this.keys.feed("global", data);
		if (result.kind === "action") {
			this.dialog.focusSearch();
			return;
		}
		// Never replay an invalid sequence's last key as a restore or delete.
		if (result.kind === "none" && (!pending || matchesKeyId(data, "q"))) this.dialog.handleInput(data);
	}

	/** Archive dialog mouse: click a search row / list row, double-click restores, wheel moves. */
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel") {
			this.dialog.wheel(event.x, event.y, event.wheelDelta ?? 0);
		} else if (event.type === "click") {
			const hit = this.dialog.indexAt(event.x, event.y);
			if (hit !== undefined) {
				this.keys.clear();
				if (hit === "search") {
					this.dialog.focusSearch();
				} else {
					this.dialog.leaveSearch();
					this.dialog.moveTo(hit);
					if ((event.clickCount ?? 1) >= 2) {
						const row = this.dialog.selectedRow;
						if (row) this.o.onRestore([row]);
					}
				}
			}
		} else {
			return undefined;
		}
		this.o.requestRender();
		return { handled: true };
	}

	overlay(lines: string[], width: number): string[] {
		return this.dialog.overlay(lines, width);
	}

	private createSearchKeys(): KeySequencer {
		return new KeySequencer(
			this.o.getBindings().filter((binding) => binding.scope === "global" && binding.action === "search"),
			() => this.o.requestRender(),
		);
	}

	/** p in the archive dialog: the current project first, then all projects, then every other archived project. */
	private openProjectMenu(): void {
		const choices = this.dialog.projectChoices;
		const selected = choices.findIndex((choice) => choice.value === this.dialog.projectFilter);
		this.o.openMenu("archive", {
			title: t("archive.projectTitle"),
			items: choices.map((choice) => choice.label),
			maxRows: this.o.dialogMaxRows(),
			...(selected >= 0 ? { initialIndex: selected } : {}),
			hints: [["Enter", t("hint.choose")], ["Esc", t("hint.cancel")]],
			onSelect: (index) => {
				const choice = choices[index];
				this.o.closeDialogs();
				if (choice) this.dialog.setProject(choice.value);
				this.o.requestRender();
			},
			onCancel: () => this.o.closeDialogs(),
		});
	}
}
