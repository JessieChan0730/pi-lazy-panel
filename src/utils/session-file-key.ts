/** Stable comparison key; do not resolve symlinks or require the session to exist. */
import { resolve } from "node:path";

export function sessionFileKey(file: string): string {
	const absolute = resolve(file);
	return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

/**
 * Whether two session file paths point to the same session file.
 *
 * 统一走 sessionFileKey（先 resolve，Windows 上忽略大小写），避免盘符或目录
 * 大小写不同导致误判当前会话 / 光标定位失败。
 */
export function sameSessionFile(a: string | undefined, b: string | undefined): boolean {
	return a !== undefined && b !== undefined && sessionFileKey(a) === sessionFileKey(b);
}
