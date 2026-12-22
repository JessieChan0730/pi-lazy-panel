/**
 * The CONTENT pane's view of the loaded branch: its blocks, the layout cache
 * (per width, highlight and UI language), scrolling — including `zz`, which may scroll past
 * the last full page so a message near the end can sit in the middle — the
 * highlighted message and the `/` matches among the rendered lines.
 *
 * The scroll position and the highlight stay in `PanelState`
 * (`cursor.content` / `contentHighlight`), so all panel state remains in one
 * place; this class keeps the rest and the rules for moving them. Deciding
 * *which* message to highlight (following the tree cursor) is the panel's job.
 *
 * CONTENT 面板的视口：消息块、排版缓存、滚动（含 zz 越界居中）、高亮、正文搜索缓存。
 * 滚动位置和高亮仍然放在 PanelState 里；高亮哪条消息（跟着 TREE 光标）由面板决定。
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import { matchesTokens, parseSearchQuery, searchTokens } from "../data/search.ts";
import { currentLocale, type Locale } from "../i18n/index.ts";
import type { ContentBlock } from "../types.ts";
import { clamp, indicesWhere } from "../utils/indices.ts";
import { applyContentHighlight, type ContentLayout, type ContentLayoutOptions, layoutContent, maxScroll } from "./panes/content-pane.ts";
import type { PanelState } from "./state.ts";

export interface ContentViewportOptions {
	theme: Theme;
	/** Panel state: the viewport reads and writes `cursor.content` (first visible body line) and `contentHighlight`. */
	state: PanelState;
	/** The scroll position or the highlight changed; the panel re-renders. */
	onChange: () => void;
	/** Markdown link rendering options (pi's `markdown.showLinkUrls` and file-link resolution). */
	markdown?: ContentLayoutOptions;
}

export class ContentViewport {
	private _blocks: ContentBlock[] = [];
	/** Leaf entry the current branch ends at (undefined = the session's own leaf). */
	private _leaf: string | undefined;
	/**
	 * Base (unhighlighted) layout cache keyed by blocks identity / width / UI language.
	 * Highlight changes patch only the single header line on top of this cache so moving
	 * the TREE cursor never re-runs Markdown rendering for the whole conversation.
	 */
	private baseCache: { blocks: ContentBlock[]; inner: number; locale: Locale; layout: ContentLayout } | undefined;
	/** Highlighted view derived from `baseCache` for the current `contentHighlight`. */
	private viewCache: { base: ContentLayout; highlight: string | undefined; layout: ContentLayout } | undefined;
	/** Viewport size as of the last render, used to clamp scrolling. */
	private view = { inner: 60, visible: 10 };
	/**
	 * True right after `zz` centered the highlighted message: the pane may then
	 * scroll past the last full page (padding blanks below) so an end-of-file
	 * message can sit in the middle, like vim's `zz`. Any normal scroll clears
	 * it and the view snaps back to the last-full-page clamp.
	 */
	private centered = false;
	/** Matching body lines per base layout and query (independent of highlight; recomputed on width / block change). */
	private searchCache: { base: ContentLayout; query: string; matches: number[] } | undefined;

	constructor(private readonly o: ContentViewportOptions) {}

	/** Blocks of the branch on show. */
	get blocks(): ContentBlock[] {
		return this._blocks;
	}

	/** Leaf entry the blocks end at (undefined = the session's own leaf, i.e. the active branch). */
	get leaf(): string | undefined {
		return this._leaf;
	}

	/** Show another branch (or nothing); the scroll position and the highlight are the caller's to set. */
	setBlocks(blocks: ContentBlock[], leaf: string | undefined): void {
		this._blocks = blocks;
		this._leaf = leaf;
		this.baseCache = undefined;
		this.viewCache = undefined;
		this.searchCache = undefined;
	}

	/**
	 * Drop the caches that bake theme colors into their output (the layout and
	 * the line matches). Called by the panel on a pi theme change, where the
	 * width / highlight keys of the caches do not move but every color does.
	 */
	invalidate(): void {
		this.baseCache = undefined;
		this.viewCache = undefined;
		this.searchCache = undefined;
	}

	/**
	 * Cached unhighlighted layout of the blocks for the last rendered width.
	 *
	 * The active UI language is part of the key because the layout bakes in
	 * localized text (the YOU / ASSISTANT headers): switching the language has to
	 * re-lay out, and leaving it alone must not (a settings save rebuilds nothing).
	 * A theme switch moves no key at all, so it goes through `invalidate()`.
	 */
	private baseLayout(): ContentLayout {
		const { inner } = this.view;
		const locale = currentLocale();
		const c = this.baseCache;
		if (c && c.blocks === this._blocks && c.inner === inner && c.locale === locale) return c.layout;
		const layout = layoutContent(this._blocks, inner, this.o.theme, undefined, this.o.markdown);
		this.baseCache = { blocks: this._blocks, inner, locale, layout };
		this.viewCache = undefined;
		return layout;
	}

	/** Cached layout of the blocks with the current highlight painted on top. */
	layout(): ContentLayout {
		const base = this.baseLayout();
		const highlight = this.o.state.contentHighlight;
		const v = this.viewCache;
		if (v && v.base === base && v.highlight === highlight) return v.layout;
		const layout = applyContentHighlight(base, this._blocks, this.view.inner, this.o.theme, highlight);
		this.viewCache = { base, highlight, layout };
		return layout;
	}

	/** Remember the viewport for this render (so keys can clamp against it) and return the layout. */
	layoutFor(inner: number, visible: number): ContentLayout {
		this.view = { inner: Math.max(1, inner), visible: Math.max(1, visible) };
		const layout = this.layout();
		// 窗口变小后原来的滚动位置可能越界，这里顺手夹回来；`zz` 居中时允许滚过末尾（夹到末行）。
		const max = this.centered ? Math.max(0, layout.lines.length - 1) : maxScroll(layout.lines.length, this.view.visible);
		this.o.state.cursor.content = clamp(this.o.state.cursor.content, 0, max);
		return layout;
	}

	/** Scroll so body line `line` is at the top, clamped to the last full page. */
	scrollTo(line: number): void {
		// 普通滚动：回到常规夹取范围（清掉 zz 的越界居中标记），越界值会被夹回最后一整页。
		this.centered = false;
		const next = clamp(line, 0, this.maxScroll());
		if (next === this.o.state.cursor.content) return;
		this.o.state.cursor.content = next;
		this.o.onChange();
	}

	scrollBy(delta: number): void {
		this.scrollTo(this.o.state.cursor.content + delta);
	}

	/** J / K from the sessions pane scroll by half a viewport. */
	pageStep(): number {
		return Math.max(1, Math.floor(this.view.visible / 2));
	}

	/**
	 * Highlight `entryId` (or nothing) and scroll its first line to the top —
	 * a normal scroll, so a `zz` overscroll ends.
	 */
	highlight(entryId: string | undefined): void {
		this.o.state.contentHighlight = entryId;
		if (entryId) {
			const start = this.layout().starts.get(entryId) ?? 0;
			// 高亮切换是普通滚动（把消息滚到顶部）：清掉 zz 的越界居中标记。
			this.centered = false;
			this.o.state.cursor.content = Math.min(start, this.maxScroll());
		}
		this.o.onChange();
	}

	/**
	 * zz: scroll so the highlighted message sits in the middle of the viewport
	 * (vim's zz), past the last full page if that is what it takes. Returns
	 * false when no message is highlighted (nothing to center on).
	 */
	center(): boolean {
		const target = this.o.state.contentHighlight;
		if (!target || this._blocks.length === 0) return false;
		const layout = this.layout();
		const start = layout.starts.get(target);
		if (start === undefined) return true;
		// 让选中消息的头部行落在窗口正中：起始行减去半个可见窗口，允许滚过末尾以居中末尾消息。
		const half = Math.floor((this.view.visible - 1) / 2);
		this.centered = true;
		this.o.state.cursor.content = clamp(start - half, 0, Math.max(0, layout.lines.length - 1));
		this.o.onChange();
		return true;
	}

	/**
	 * Body lines of the current layout matching `query` (free text only: every
	 * token on the line, qualifiers mean nothing here). Cached per base layout
	 * (independent of highlight), so moving the TREE cursor keeps the search cache warm.
	 */
	matches(query: string): number[] {
		const base = this.baseLayout();
		const c = this.searchCache;
		if (c && c.base === base && c.query === query) return c.matches;
		const tokens = searchTokens(parseSearchQuery(query));
		const matches = tokens.length
			? indicesWhere(base.lines, (line, i) => base.searchable[i] === true && matchesTokens(stripTerminalSequences(line), tokens))
			: [];
		this.searchCache = { base, query, matches };
		return matches;
	}

	private maxScroll(): number {
		return maxScroll(this.baseLayout().lines.length, this.view.visible);
	}
}
