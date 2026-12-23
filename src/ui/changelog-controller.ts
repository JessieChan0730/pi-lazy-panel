/**
 * Changelog dialog (`@`) coordinator: wraps `ChangelogDialog`, caches raw
 * markdown per source, deduplicates in-flight loads, drives the loading
 * spinner, and handles key / mouse / theme invalidation.
 *
 * Changelog 弹窗控制器：管理按来源缓存、并发请求去重、加载转圈以及标签切换与销毁清理。
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import type { TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { SPINNER_INTERVAL_MS } from "../constants.ts";
import { t } from "../i18n/index.ts";
import type { ChangelogSource, KeyHint, PanelMode, StatusTone } from "../types.ts";
import type { PanelState } from "./state.ts";
import { ChangelogDialog } from "./widgets/changelog-dialog.ts";

export interface ChangelogControllerOptions {
	theme: Theme;
	state: PanelState;
	loadChangelog?: (source: ChangelogSource) => Promise<string | undefined>;
	isDisposed: () => boolean;
	isCloseKey: (data: string) => boolean;
	baseMode: () => PanelMode;
	clearStatus: () => void;
	setStatus: (text: string | undefined, tone?: StatusTone) => void;
	requestRender: () => void;
	/** pi's `markdown.showLinkUrls`. */
	showLinkUrls?: boolean;
	/** Resolves markdown link hrefs against the session cwd. */
	resolveLink?: (href: string) => string | undefined;
}

export class ChangelogController {
	private readonly dialog: ChangelogDialog;
	/** Cached changelog markdown per source (`null` = absent) so switching tabs or reopening `@` is instant. */
	private readonly markdownCache = new Map<ChangelogSource, string | null>();
	/** In-flight changelog reads per source so rapid tab toggles share one read. */
	private readonly inFlight = new Map<ChangelogSource, Promise<string | undefined>>();
	/** Monotonic sequence for the active changelog load; stale completions still cache, but never hijack the view. */
	private loadSeq = 0;
	/** Ticker that rotates the changelog loading spinner while the markdown is fetched / rendered. */
	private spinner: ReturnType<typeof setInterval> | undefined;

	constructor(private readonly o: ChangelogControllerOptions) {
		this.dialog = new ChangelogDialog({
			theme: o.theme,
			onClose: () => this.close(),
			onSelectSource: (source) => {
				void this.loadSource(source);
			},
			...(o.showLinkUrls ? { showLinkUrls: true } : {}),
			...(o.resolveLink ? { resolveLink: o.resolveLink } : {}),
		});
	}

	get isOpen(): boolean {
		return this.dialog.isOpen;
	}

	get hints(): KeyHint[] {
		return this.dialog.hints;
	}

	/** @: show pi's and this plugin's changelogs in a tabbed scrollable box. */
	async open(): Promise<void> {
		if (!this.o.loadChangelog) {
			this.o.setStatus(t("status.changelogUnavailable"));
			return;
		}
		this.o.state.mode = "changelog";
		this.o.clearStatus();
		await this.loadSource(this.dialog.activeSource);
	}

	close(): void {
		this.loadSeq++;
		this.stopSpinner();
		this.dialog.close();
		this.o.state.mode = this.o.baseMode();
		this.o.requestRender();
	}

	/** Keys while the changelog box is open: it scrolls / closes itself, and the `@` key (whatever it is bound to) closes it too. */
	handleInput(data: string): void {
		if (this.o.isCloseKey(data)) this.close();
		else this.dialog.handleInput(data);
		this.o.requestRender();
	}

	/** changelog：滚轮滚内容；点顶部标签栏切来源，点正文只吞掉不做动作。 */
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel") {
			this.dialog.wheel(event.x, event.y, event.wheelDelta ?? 0);
		} else if (event.type === "click") {
			this.dialog.click(event.x, event.y);
		} else {
			return undefined;
		}
		this.o.requestRender();
		return { handled: true };
	}

	overlay(lines: string[], width: number): string[] {
		return this.dialog.overlay(lines, width);
	}

	/** Drop cached themed Markdown lines on theme change. */
	invalidate(): void {
		this.dialog.invalidate();
	}

	/** Stop the loading spinner on panel teardown. */
	dispose(): void {
		this.stopSpinner();
	}

	/**
	 * Load (or show from cache) one changelog tab. Rendering a large changelog is
	 * synchronous and slow, so the first uncached load opens with a loading spinner
	 * and yields a tick before handing the markdown to pi-tui's Markdown.
	 */
	private async loadSource(source: ChangelogSource): Promise<void> {
		const load = this.o.loadChangelog;
		if (!load) return;
		const seq = ++this.loadSeq;
		// 已经加载过：直接用缓存内容显示（渲染结果按来源 + 宽度缓存），秒开、不再显示加载中。
		if (this.markdownCache.has(source)) {
			this.stopSpinner();
			this.dialog.setContent(this.markdownCache.get(source) ?? undefined, source);
			this.o.requestRender();
			return;
		}
		// 首次加载该来源：Markdown 渲染整份 changelog（几千行）是同步的、比较慢。先画出"加载中"的弹窗
		// （转方块 + 文案），让反馈在那次卡顿渲染之前先出现。
		this.dialog.openLoading(source);
		this.startSpinner();
		this.o.requestRender();
		let pending = this.inFlight.get(source);
		if (!pending) {
			pending = load(source);
			this.inFlight.set(source, pending);
		}
		let markdown: string | undefined;
		try {
			markdown = await pending;
		} catch (err) {
			if (this.inFlight.get(source) === pending) this.inFlight.delete(source);
			if (this.o.isDisposed() || seq !== this.loadSeq) return;
			this.stopSpinner();
			this.dialog.close();
			this.o.state.mode = this.o.baseMode();
			this.o.setStatus(t("status.changelogFailed", { error: (err as Error).message }), "error");
			return;
		}
		if (this.inFlight.get(source) === pending) this.inFlight.delete(source);
		// 即使期间用户切走了标签或关掉了弹窗，已经读完的内容也落缓存，下次切回来直接秒开。
		this.markdownCache.set(source, markdown ?? null);
		// 先让"加载中"那一帧画出来，再做同步的重渲染（否则两次 requestRender 可能被合并，加载提示看不见）。
		await new Promise((resolve) => setTimeout(resolve, 0));
		// 加载期间用户可能已经切到另一个标签、关掉弹窗或退出了面板。
		if (this.o.isDisposed() || seq !== this.loadSeq || !this.dialog.isOpen) {
			if (seq === this.loadSeq) this.stopSpinner();
			return;
		}
		this.stopSpinner();
		this.dialog.setContent(markdown, source);
		this.o.requestRender();
	}

	/** Rotate the changelog loading spinner one frame every SPINNER_INTERVAL_MS. */
	private startSpinner(): void {
		this.stopSpinner();
		const timer = setInterval(() => {
			this.dialog.advanceSpinner();
			this.o.requestRender();
		}, SPINNER_INTERVAL_MS);
		// unref：加载很快时不让这个定时器拖住进程（尤其是测试）。
		timer.unref?.();
		this.spinner = timer;
	}

	private stopSpinner(): void {
		if (this.spinner) clearInterval(this.spinner);
		this.spinner = undefined;
	}
}
