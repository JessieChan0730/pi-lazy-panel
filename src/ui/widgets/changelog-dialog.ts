/**
 * Changelog dialog (`@`, global): pi's `/changelog` and pi-lazy-panel's own
 * changelog side by side behind a tab strip in a big scrollable box.
 *
 *   ┌─ What's New ──────────────────── 1-36/2140 · Esc/q close ─┐
 *   │  pi   pi-lazy-panel                                       │
 *   ├───────────────────────────────────────────────────────────┤
 *   │ 1.6.0 - 2026-11-20                                        │
 *   │ ...                                                       │
 *   └───────────────────────────────────────────────────────────┘
 *    CHANGELOG │ Tab/←→ switch  j/k scroll  d/u page  g/G top/bottom  Esc/q close
 *
 * The markdown is rendered with pi-tui's `Markdown` (CLAUDE.md rule 8) once per
 * (source, width) and cached; the box takes the whole terminal but a 2-column /
 * 1-row margin, like the tree dialog. `Tab` / `Shift+Tab` / `←` / `→` / `h` / `l`
 * (and clicking a tab) switch between `pi` and `pi-lazy-panel`; `j` `k` `↑` `↓`
 * scroll a line, `d` / `u` (also `ctrl+d` / `ctrl+u` / PageDown / PageUp) half a page, `g` / `G`
 * jump to the top / bottom, Esc / `q` close (the panel also closes it on its own
 * `@` key). Every other key is swallowed. Loading the files is the panel's job
 * (data/changelog.ts).
 *
 * changelog 弹窗：顶部标签栏切换 pi 与本插件的更新日志，各自缓存渲染结果和滚动位置；内容由面板通过 DataSource 加载。
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import { Markdown, visibleWidth } from "@earendil-works/pi-tui";
import { CHANGELOG_SOURCES, PLUGIN_RELEASES_URL, SPINNER_FRAMES } from "../../constants.ts";
import { matchesKeyId } from "../../config/keys.ts";
import { t } from "../../i18n/index.ts";
import type { ChangelogSource, KeyHint } from "../../types.ts";
import { boxCell, boxContains, centeredRect, frame, FRAME_DIVIDER, overlayCentered, type BoxRect } from "../frame.ts";
import { panelMarkdownTheme } from "../markdown-theme.ts";
import { DIALOG_CLOSE_KEYS, dialogHeader } from "./dialog-header.ts";

/** Title on the top border (pi's own heading for /changelog, localised). */
export function changelogTitle(): string {
	return t("dialog.changelogTitle");
}

/** Loading line while the (large) changelog markdown is being rendered (localised). */
export function changelogLoading(): string {
	return t("dialog.changelogLoading");
}

/** Tab label for one changelog source (localised via static keys so i18n:scan sees both). */
export function changelogTabLabel(source: ChangelogSource): string {
	return source === "pi" ? t("dialog.changelogTabPi") : t("dialog.changelogTabPlugin");
}

/** Footer hints while the dialog is showing content. */
export function changelogHints(): KeyHint[] {
	return [
		["Tab/←→", t("hint.switchTab")],
		["j/k", t("hint.scroll")],
		["d/u", t("hint.page")],
		["g/G", t("hint.topBottom")],
		[DIALOG_CLOSE_KEYS, t("hint.close")],
	];
}

/** Footer hints while the active tab is still loading (switching tabs and closing both work). */
function changelogLoadingHints(): KeyHint[] {
	return [
		["Tab/←→", t("hint.switchTab")],
		[DIALOG_CLOSE_KEYS, t("hint.close")],
	];
}

export interface ChangelogDialogOptions {
	theme: Theme;
	onClose: () => void;
	/** Called when the user switches to another changelog tab (keyboard or mouse click). */
	onSelectSource?: (source: ChangelogSource) => void;
	/** pi's `markdown.showLinkUrls`. */
	showLinkUrls?: boolean;
	/** Resolves markdown link hrefs against the session cwd. */
	resolveLink?: (href: string) => string | undefined;
}

/** Column range of one rendered tab on row 0, kept in sync with `renderTabs()` for mouse hits. */
interface TabHit {
	from: number;
	to: number;
	source: ChangelogSource;
}

export class ChangelogDialog {
	private open = false;
	private source: ChangelogSource = "pi";
	/** Per-source loaded markdown (`null` = file absent, rendered with the localised missing hint). */
	private content: Partial<Record<ChangelogSource, string | null>> = {};
	/** True between `openLoading()` and `setContent()` for the currently visible tab. */
	private loading = false;
	/** Rotating-square frame index for the loading line, advanced by the panel. */
	private spinnerFrame = 0;
	/** Per-tab top scroll line so switching tabs preserves where the user was reading. */
	private scrolls: Record<ChangelogSource, number> = { pi: 0, plugin: 0 };
	/** 上一次绘制时这个大方框在屏幕上的位置（`overlay()` 里记）；滚轮和点击标签命中只认这一份。 */
	private boxRect: BoxRect | undefined;
	/** 上一次绘制时顶部标签栏各标签的列区间（第 0 行）：画哪儿就点哪儿。 */
	private tabHits: TabHit[] = [];
	/** Rendered lines cached by (source, width, markdown) so switching tabs or reopening is instant. */
	private cache: Partial<Record<ChangelogSource, { width: number; markdown: string; lines: readonly string[] }>> = {};
	/** Body rows visible at the last render, for paging and clamping. */
	private visible = 10;

	constructor(private readonly o: ChangelogDialogOptions) {}

	get isOpen(): boolean {
		return this.open;
	}

	/** True while waiting for the active tab's changelog to load / render. */
	get isLoading(): boolean {
		return this.open && this.loading;
	}

	/** Currently selected changelog tab. */
	get activeSource(): ChangelogSource {
		return this.source;
	}

	get hints(): KeyHint[] {
		if (!this.open) return [];
		return this.loading ? changelogLoadingHints() : changelogHints();
	}

	/** Current top line of the active tab (for tests). */
	get scrollTop(): number {
		return this.scrolls[this.source];
	}

	/** Show the loading box for `source` while its markdown is fetched / rendered. */
	openLoading(source: ChangelogSource = this.source): void {
		this.open = true;
		this.source = source;
		this.loading = true;
		this.spinnerFrame = 0;
	}

	/** Advance the loading spinner one frame (driven by the panel's timer). */
	advanceSpinner(): void {
		this.spinnerFrame++;
	}

	/** Show `source`'s changelog (`undefined` = file absent); rendered lines stay cached across switches/opens. */
	setContent(markdown: string | undefined, source: ChangelogSource = this.source): void {
		this.open = true;
		this.source = source;
		this.loading = false;
		this.content[source] = markdown ?? null;
		// 不主动清 cache：lines() 按 (source, width, markdown) 判断能否复用，同一份 changelog 再开就秒开。
	}

	close(): void {
		this.open = false;
		this.loading = false;
		// 关闭后重置各标签滚动位置（下次按 @ 从顶部开始看），但保留渲染缓存和上次选中的标签。
		this.scrolls = { pi: 0, plugin: 0 };
	}

	/** Drop the render cache: it holds pi's markdown colors, which a theme change replaces. */
	invalidate(): void {
		this.cache = {};
	}

	handleInput(data: string): void {
		if (!this.isOpen) return;
		// 关闭键始终生效（包括加载中）。
		if (matchesKeyId(data, "escape") || matchesKeyId(data, "q")) {
			this.o.onClose();
			return;
		}
		// 切标签：加载中也允许直接切到另一边看。
		if (matchesKeyId(data, "tab") || matchesKeyId(data, "shift+tab")) {
			const step = matchesKeyId(data, "shift+tab") ? -1 : 1;
			this.stepSource(step, true);
			return;
		}
		if (matchesKeyId(data, "left") || matchesKeyId(data, "h")) {
			this.stepSource(-1, false);
			return;
		}
		if (matchesKeyId(data, "right") || matchesKeyId(data, "l")) {
			this.stepSource(1, false);
			return;
		}
		if (this.loading) return;
		const half = Math.max(1, Math.floor(this.visible / 2));
		if (matchesKeyId(data, "j") || matchesKeyId(data, "down")) this.scrollBy(1);
		else if (matchesKeyId(data, "k") || matchesKeyId(data, "up")) this.scrollBy(-1);
		else if (matchesKeyId(data, "d") || matchesKeyId(data, "ctrl+d") || matchesKeyId(data, "pagedown")) this.scrollBy(half);
		else if (matchesKeyId(data, "u") || matchesKeyId(data, "ctrl+u") || matchesKeyId(data, "pageup")) this.scrollBy(-half);
		else if (matchesKeyId(data, "g")) this.scrolls[this.source] = 0;
		else if (matchesKeyId(data, "shift+g")) this.scrolls[this.source] = Number.MAX_SAFE_INTEGER;
		// 其他按键一律吞掉；越界的滚动位置在 render 时夹回来。
	}

	/** Move to the neighbouring tab (`wrap` = true for Tab/Shift+Tab, false for ←/→/h/l). */
	private stepSource(delta: number, wrap: boolean): void {
		const len = CHANGELOG_SOURCES.length;
		const cur = CHANGELOG_SOURCES.indexOf(this.source);
		const nextIdx = wrap ? (cur + delta + len) % len : Math.max(0, Math.min(len - 1, cur + delta));
		const next = CHANGELOG_SOURCES[nextIdx];
		if (!next || next === this.source) return;
		this.selectSource(next);
	}

	/** Switch tab, delegating loading to the panel when wired (or switching locally in standalone widget tests). */
	private selectSource(next: ChangelogSource): void {
		if (this.o.onSelectSource) {
			this.o.onSelectSource(next);
			return;
		}
		this.source = next;
	}

	/** j / k 和滚轮：滚动当前标签正文 `delta` 行（只往下限夹取，上限在 render 时按内容夹回来）。 */
	scrollBy(delta: number): void {
		this.scrolls[this.source] = Math.max(0, this.scrolls[this.source] + delta);
	}

	/** Wheel: scroll, but only while the pointer is over the box (like the panes). */
	wheel(x: number, y: number, delta: number): void {
		if (delta === 0 || this.loading) return;
		if (this.boxRect && boxContains(this.boxRect, x, y)) this.scrollBy(delta);
	}

	/** Click: clicking an inactive tab on row 0 switches to it; clicks in the body do nothing. */
	click(x: number, y: number): boolean {
		if (!this.boxRect) return false;
		const cell = boxCell(this.boxRect, x, y);
		if (!cell || cell.row !== 0) return false;
		const hit = this.tabHits.find((tab) => cell.col >= tab.from && cell.col < tab.to);
		if (!hit || hit.source === this.source) return false;
		this.selectSource(hit.source);
		return true;
	}

	private resolvedMarkdown(source: ChangelogSource): string {
		const stored = this.content[source];
		if (typeof stored === "string") return stored;
		if (stored === null && source === "plugin") {
			return t("dialog.changelogPluginMissing", { url: PLUGIN_RELEASES_URL });
		}
		return "";
	}

	private lines(width: number): readonly string[] {
		const source = this.source;
		const markdown = this.resolvedMarkdown(source);
		const cached = this.cache[source];
		if (cached?.width === width && cached.markdown === markdown) return cached.lines;
		const md = new Markdown(
			markdown,
			1,
			0,
			panelMarkdownTheme({
				...(this.o.showLinkUrls ? { showLinkUrls: true } : {}),
				...(this.o.resolveLink ? { resolveLink: this.o.resolveLink } : {}),
			}),
		);
		const lines = md.render(width);
		this.cache[source] = { width, markdown, lines };
		return lines;
	}

	/** Draw the top tab strip and record each tab's column span for mouse hit-testing. */
	private renderTabs(): string {
		const { theme } = this.o;
		this.tabHits = [];
		const parts: string[] = [" "];
		let col = 1;
		for (let i = 0; i < CHANGELOG_SOURCES.length; i++) {
			const source = CHANGELOG_SOURCES[i]!;
			if (i > 0) {
				parts.push("  ");
				col += 2;
			}
			const raw = ` ${changelogTabLabel(source)} `;
			const w = visibleWidth(raw);
			this.tabHits.push({ from: col, to: col + w, source });
			parts.push(
				source === this.source
					? theme.bg("selectedBg", theme.bold(theme.fg("accent", raw)))
					: theme.fg("muted", raw),
			);
			col += w;
		}
		return parts.join("");
	}

	/** Box size for a `termW` × `termH` terminal (same margins as the tree dialog). */
	static size(termW: number, termH: number): { width: number; height: number } {
		return { width: Math.max(24, termW - 4), height: Math.max(5, termH - 2) };
	}

	/** Render the box itself, every line exactly `width` columns and `height` lines tall. */
	render(width: number, height: number): string[] {
		const { theme } = this.o;
		// 上下边框 2 行 + 顶部标签栏 1 行 + 分隔线 1 行。
		this.visible = Math.max(1, height - 4);
		const tabLine = this.renderTabs();
		if (this.loading) return this.renderLoading(width, height, tabLine);
		const all = this.lines(width - 2);
		const maxTop = Math.max(0, all.length - this.visible);
		const scroll = Math.min(this.scrolls[this.source], maxTop);
		this.scrolls[this.source] = scroll;
		const content = all.slice(scroll, scroll + this.visible);
		const body = [tabLine, FRAME_DIVIDER, ...content];
		const last = Math.min(all.length, scroll + this.visible);
		const meta = all.length > this.visible ? `${scroll + 1}-${last}/${all.length}` : "";
		return frame(body, {
			width,
			height,
			...dialogHeader(width, changelogTitle(), meta),
			border: (s) => theme.fg("borderAccent", s),
			titleStyle: (s) => theme.bold(theme.fg("accent", s)),
			metaStyle: (s) => theme.fg("dim", s),
		});
	}

	/** The loading box: tab strip on top, centered spinner + text in the body. */
	private renderLoading(width: number, height: number, tabLine: string): string[] {
		const { theme } = this.o;
		const inner = width - 2;
		const glyph = SPINNER_FRAMES[this.spinnerFrame % SPINNER_FRAMES.length] ?? SPINNER_FRAMES[0];
		const msg = `${glyph} ${changelogLoading()}`;
		const pad = Math.max(0, Math.floor((inner - visibleWidth(msg)) / 2));
		const content: string[] = Array.from({ length: this.visible }, () => "");
		// 垂直居中：放在正文区域的中间那一行。
		content[Math.floor((this.visible - 1) / 2)] = " ".repeat(pad) + theme.fg("dim", msg);
		const body = [tabLine, FRAME_DIVIDER, ...content];
		return frame(body, {
			width,
			height,
			...dialogHeader(width, changelogTitle()),
			border: (s) => theme.fg("borderAccent", s),
			titleStyle: (s) => theme.bold(theme.fg("accent", s)),
			metaStyle: (s) => theme.fg("dim", s),
		});
	}

	/** Composite the box centered over the already-rendered panel `lines`. */
	overlay(lines: string[], termW: number): string[] {
		const { width, height } = ChangelogDialog.size(termW, lines.length);
		const box = this.render(width, height);
		// 记下这次画出来的位置：滚轮和标签点击只在这个框里生效（画哪儿就点哪儿）。
		this.boxRect = centeredRect(termW, lines.length, width, box.length);
		return overlayCentered(lines, box, width, termW, (s) => this.o.theme.fg("dim", s), this.boxRect.top);
	}
}
