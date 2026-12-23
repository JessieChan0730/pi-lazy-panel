/**
 * Markdown theme for the panel's pi-tui `Markdown` components: pi's live theme
 * plus the two render options pi 1.11 applies to its own transcript/changelog
 * (`markdown.showLinkUrls` and file-link resolution).
 *
 * 面板的 Markdown 主题：在 pi 的活动主题上补上 pi 1.11 的链接显示设置
 * （`markdown.showLinkUrls`）和文件链接解析回调，和 pi 自己的正文渲染保持一致。
 */

import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import type { MarkdownTheme } from "@earendil-works/pi-tui";

export interface PanelMarkdownThemeOptions {
	/** pi's `markdown.showLinkUrls`: print targets next to clickable links. */
	showLinkUrls?: boolean;
	/** URL a terminal can open for an href (pi's `resolveLink` hook). */
	resolveLink?: (href: string) => string | undefined;
}

export function panelMarkdownTheme(options: PanelMarkdownThemeOptions = {}): MarkdownTheme {
	return {
		...getMarkdownTheme(),
		...(options.showLinkUrls ? { showLinkUrls: true } : {}),
		...(options.resolveLink ? { resolveLink: options.resolveLink } : {}),
	};
}
