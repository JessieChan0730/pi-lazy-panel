/**
 * Markdown link targets, mirroring pi's own `resolveLinkUrl` (`dist/utils/paths.js`,
 * not exported by the package): web, mail and file URLs pass through; relative and
 * absolute file paths resolve against the session cwd when the file exists (agents
 * often append a `:12` / `:12:3` / `#L12` line suffix that terminals cannot open).
 * Missing targets return undefined so pi-tui renders them as plain text instead of
 * promising a click that leads nowhere.
 *
 * 面板里的 Markdown 链接解析：和 pi 的 `resolveLinkUrl` 同规则，相对路径按会话 cwd
 * 解析，文件存在才变成 `file://` 链接；不存在的目标返回 undefined（pi-tui 画成纯文本）。
 */

import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { expandHome } from "../utils/paths.ts";

/** URL a terminal can open for a Markdown link href, or undefined when it points nowhere. */
export function resolveMarkdownLink(href: string, cwd: string): string | undefined {
	if (/^(https?|mailto|file):/i.test(href)) return href;
	// 行号后缀（a.ts:12 / a.ts:12:3 / a.ts#L12）终端打不开，先去掉。
	const filePath = href.replace(/(:\d+(:\d+)?|#L\d+(-L?\d+)?)$/, "");
	if (!filePath) return undefined;
	const expanded = expandHome(filePath);
	const absolute = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(cwd, expanded);
	return existsSync(absolute) ? pathToFileURL(absolute).href : undefined;
}
