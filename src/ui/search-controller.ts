/**
 * `/` search coordinator for the three panes (lazygit-style, per pane, jump
 * instead of filter). Keeps the search bar widget and the live-search origin
 * while storing the active per-pane queries and match indices in `PanelState`.
 *
 * 三个面板的 `/` 搜索控制器：管理底部搜索栏、实时跳转与原位置回退、`n`/`N` 步进以及各面板的高亮视图。
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import { labelsFor } from "../config/keys.ts";
import { cycleMatch, firstMatchFrom, highlightTerms, matchSessionRow, matchTreeRow, parseSearchQuery, stepMatch } from "../data/search.ts";
import { t } from "../i18n/index.ts";
import type { KeyHint, Keymap, PaneId, PaneSearch, SearchView, SessionRow, StatusTone } from "../types.ts";
import { clamp, indicesWhere } from "../utils/indices.ts";
import type { ContentViewport } from "./content-viewport.ts";
import type { PanelState } from "./state.ts";
import type { TreeView } from "./tree-view.ts";
import { SearchBar } from "./widgets/search-bar.ts";

/**
 * Where the focused pane was when `/` opened the search bar: the live search
 * looks for the first match from here, Esc in the bar comes back here.
 */
interface SearchOrigin {
	pane: PaneId;
	/** Cursor row of the sessions list, row index in the whole tree, or first visible content line. */
	index: number;
	/** Tree pane: the row itself and the folds as they were (jumping to a match unfolds branches). */
	entryId?: string;
	folded?: Set<string>;
}

export interface SearchControllerOptions {
	theme: Theme;
	state: PanelState;
	treeView: TreeView;
	contentViewport: ContentViewport;
	getSessions: () => SessionRow[];
	getKeymap: () => Keymap;
	getFocused: () => boolean;
	setSessionsCursor: (index: number) => void;
	placeTreeCursor: (index: number) => void;
	setStatus: (text: string | undefined, tone?: StatusTone) => void;
	requestRender: () => void;
}

export class SearchController {
	private readonly bar: SearchBar;
	/** Set while the search bar is open (`mode === "search"`). */
	private origin: SearchOrigin | undefined;

	constructor(private readonly o: SearchControllerOptions) {
		this.bar = new SearchBar({
			theme: o.theme,
			onSubmit: (q) => this.submit(q),
			onCancel: () => this.cancel(),
			// 每敲一个键就实时搜索（Enter / Esc 的回调先于这里触发，那时已经退出搜索模式）。
			onChange: () => this.onInput(),
		});
	}

	/** Forward terminal focus to the search input while search mode is active. */
	set focused(v: boolean) {
		this.bar.focused = v && this.o.state.mode === "search";
	}

	/** `/`: open the bar pre-filled with the pane's query (cursor at the end) and remember where the pane is. */
	open(): void {
		const pane = this.o.state.focus;
		this.origin = this.snapshotOrigin(pane);
		this.o.state.mode = "search";
		this.bar.reset(this.o.state.search[pane]?.query ?? "", true);
		this.bar.focused = this.o.getFocused();
		this.o.requestRender();
	}

	/** Pass raw key data to the search bar while in search mode. */
	handleInput(data: string): void {
		this.bar.handleInput(data);
	}

	/** Render the single-line bottom search bar. */
	renderBar(width: number): string {
		return this.bar.render(width)[0] ?? "";
	}

	/** Esc in normal mode: end the pane's search, the cursor stays where it is. */
	clear(pane: PaneId): void {
		delete this.o.state.search[pane];
		this.o.requestRender();
	}

	/** Recompute a list pane's matches after its rows changed; the query stays. */
	refresh(pane: "sessions" | "tree"): void {
		const search = this.o.state.search[pane];
		if (!search) return;
		search.matches = this.findMatches(pane, search.query);
		search.current = search.matches.length ? clamp(search.current, 0, search.matches.length - 1) : -1;
	}

	/**
	 * n / N: the next / previous match of the focused pane's search, wrapping
	 * around. The list panes count from the cursor (vim's n / N), the content
	 * pane from the match it last jumped to (its scroll position cannot always
	 * reach the match, so it is no cursor).
	 */
	step(delta: 1 | -1): void {
		const pane = this.o.state.focus;
		const search = this.o.state.search[pane];
		if (!search) {
			this.o.setStatus(t("status.noActiveSearch"));
			return;
		}
		const matches = this.matchesOf(pane, search);
		if (matches.length === 0) {
			this.o.setStatus(t("status.noMatches"));
			return;
		}
		// 列表面板从光标数起（vim 的 n / N）；CONTENT 没有光标，从上次跳到的匹配数起。
		const next =
			pane === "content"
				? cycleMatch(search.current, delta, matches.length)
				: stepMatch(matches, pane === "sessions" ? this.o.state.cursor.sessions : this.o.treeView.cursorTreeIndex(), delta);
		search.current = next;
		this.jumpToMatch(pane, matches[next]!);
	}

	/**
	 * What a pane paints for its search: the matches as indices into what it
	 * renders (the tree pane lists the folded tree, so its matches are mapped
	 * onto the visible rows), the current match and the header counts. For the
	 * list panes the current match is the one the cursor is on, if any.
	 */
	view(pane: PaneId): SearchView | undefined {
		const search = this.o.state.search[pane];
		if (!search) return undefined;
		const terms = highlightTerms(parseSearchQuery(search.query));
		const matches = this.matchesOf(pane, search);
		const total = matches.length;
		if (pane === "sessions") {
			const pos = matches.indexOf(this.o.state.cursor.sessions);
			return { terms, matches: new Set(matches), current: pos >= 0 ? this.o.state.cursor.sessions : undefined, position: pos + 1, total };
		}
		if (pane === "tree") {
			const matched = new Set(matches.map((i) => this.o.treeView.rows[i]?.entryId));
			const visible = new Set<number>();
			this.o.treeView.visible.forEach((r, i) => {
				if (matched.has(r.entryId)) visible.add(i);
			});
			const pos = matches.indexOf(this.o.treeView.cursorTreeIndex());
			return { terms, matches: visible, current: pos >= 0 ? this.o.state.cursor.tree : undefined, position: pos + 1, total };
		}
		const current = search.current >= 0 ? matches[search.current] : undefined;
		return { terms, matches: new Set(matches), current, position: search.current + 1, total };
	}

	/** Footer hints while a search is active: the keys of `search-next` / `search-prev` (global) and Esc. */
	hints(): KeyHint[] {
		const keymap = this.o.getKeymap();
		const out: KeyHint[] = [];
		const next = labelsFor(keymap, "global", "search-next")[0];
		const prev = labelsFor(keymap, "global", "search-prev")[0];
		if (next) out.push([next, t("hint.searchNext")]);
		if (prev) out.push([prev, t("hint.searchPrev")]);
		out.push(["Esc", t("hint.searchClear")]);
		return out;
	}

	/** The focused pane's position as of `/`: the live search starts looking here and Esc comes back here. */
	private snapshotOrigin(pane: PaneId): SearchOrigin {
		if (pane === "tree") {
			const row = this.o.treeView.cursorRow();
			// 树的匹配记的是整棵树的行号，所以原位置也换算成整棵树的行号；折叠状态一并记下。
			const index = this.o.treeView.cursorTreeIndex();
			return { pane, index: Math.max(0, index), ...(row ? { entryId: row.entryId } : {}), folded: new Set(this.o.state.treeFolded) };
		}
		return { pane, index: this.o.state.cursor[pane] };
	}

	/** Every keystroke in the bar: search live (Enter / Esc have already left search mode when their keystroke lands here). */
	private onInput(): void {
		if (this.o.state.mode === "search" && this.origin) this.applyLiveSearch(this.bar.getValue().trim());
		this.o.requestRender();
	}

	/**
	 * Search `query` in the pane the bar was opened for and jump to the first
	 * match at or after the origin (wrapping to the first one). Every change
	 * starts over from the origin, like vim's incsearch: an empty query, or one
	 * without matches, puts the pane back where it was.
	 */
	private applyLiveSearch(query: string): void {
		const origin = this.origin;
		if (!origin) return;
		const pane = origin.pane;
		if (this.o.state.search[pane]?.query === query) return;
		if (!query) {
			delete this.o.state.search[pane];
			this.restoreOrigin(origin);
			return;
		}
		const matches = this.findMatches(pane, query);
		const search: PaneSearch = { query, matches, current: -1 };
		this.o.state.search[pane] = search;
		// 折叠先回到搜索前的样子，再为新的目标展开（上一次按键跳到的匹配可能展开了别的段）。
		if (pane === "tree" && origin.folded) this.o.state.treeFolded = new Set(origin.folded);
		const first = firstMatchFrom(matches, origin.index);
		if (first < 0) {
			this.restoreOrigin(origin);
			return;
		}
		search.current = first;
		this.jumpToMatch(pane, matches[first]!);
	}

	/** Enter in the bar: keep the query (the live search already jumped) and hand the keys back to the pane. */
	private submit(query: string): void {
		const q = query.trim();
		// 一般情况下实时搜索已经跑过；直接回车（比如打开后没改预填的关键字）时补一次。
		if (this.origin && this.o.state.search[this.origin.pane]?.query !== q) this.applyLiveSearch(q);
		this.o.state.mode = "normal";
		this.bar.focused = false;
		this.origin = undefined;
		this.o.requestRender();
	}

	/** Esc in the bar: drop the query and put the pane back where `/` found it. */
	private cancel(): void {
		const origin = this.origin;
		this.o.state.mode = "normal";
		this.bar.focused = false;
		this.origin = undefined;
		if (origin) {
			delete this.o.state.search[origin.pane];
			this.restoreOrigin(origin);
		}
		this.o.requestRender();
	}

	/** Put the pane back to where it was when `/` was pressed (folds included for the tree). */
	private restoreOrigin(origin: SearchOrigin): void {
		switch (origin.pane) {
			case "sessions":
				this.o.setSessionsCursor(origin.index);
				return;
			case "tree": {
				if (origin.folded) this.o.state.treeFolded = new Set(origin.folded);
				this.o.treeView.refresh();
				const idx = this.o.treeView.indexOf(origin.entryId);
				this.o.placeTreeCursor(idx >= 0 ? idx : this.o.state.cursor.tree);
				return;
			}
			case "content":
				this.o.contentViewport.scrollTo(origin.index);
				return;
		}
	}

	/** Matches of `query` in `pane`: row indices of the sessions list / the whole tree, or body lines of the content layout. */
	private findMatches(pane: PaneId, query: string): number[] {
		if (pane === "content") return this.o.contentViewport.matches(query);
		const parsed = parseSearchQuery(query);
		if (pane === "sessions") return indicesWhere(this.o.getSessions(), (r) => matchSessionRow(r, parsed));
		return indicesWhere(this.o.treeView.rows, (r) => matchTreeRow(r, parsed));
	}

	/** Up-to-date matches of a pane's search (the content pane's follow the layout). */
	private matchesOf(pane: PaneId, search: PaneSearch): number[] {
		if (pane === "content") {
			search.matches = this.o.contentViewport.matches(search.query);
			search.current = search.matches.length ? clamp(search.current, 0, search.matches.length - 1) : -1;
		}
		return search.matches;
	}

	/** Move the pane to match `index`: the sessions cursor, a tree row (unfolding what hides it), or the content line scrolled to the top. */
	private jumpToMatch(pane: PaneId, index: number): void {
		switch (pane) {
			case "sessions":
				this.o.setSessionsCursor(index);
				return;
			case "tree": {
				const row = this.o.treeView.rows[index];
				if (!row) return;
				// 目标藏在折叠段里：展开它的祖先，右侧内容跟着高亮。
				this.o.treeView.reveal(row.entryId);
				this.o.placeTreeCursor(this.o.treeView.indexOf(row.entryId));
				return;
			}
			case "content":
				this.o.contentViewport.scrollTo(index);
				return;
		}
	}
}
