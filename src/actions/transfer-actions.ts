/**
 * Session export / import actions:
 *   export -> HTML (`pi --export <file> <out>`) or JSONL (header + active branch)
 *   import -> copy JSONL into the session dir + `ctx.switchSession`
 *
 * Also exposes `writeJsonlExport` and `exportHtmlFile` so `./share-actions.ts`
 * can reuse the exact same serialization / HTML rendering path.
 *
 * 会话导出与导入的副作用层（不含弹窗确认）；JSONL / HTML 写入同时供分享模块复用。
 */

import { accessSync, closeSync, constants, copyFileSync, existsSync, mkdirSync, openSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, parse } from "node:path";
import { CURRENT_SESSION_VERSION, type ExtensionCommandContext, type SessionManager } from "@earendil-works/pi-coding-agent";
import type { EnterOutcome, ExportFormat, ExportProblem, ExportTarget, ImportProblem } from "../types.ts";
import { resolveUserPath, stripQuotes } from "../utils/paths.ts";
import { sameSessionFile } from "../utils/session-file-key.ts";
import { type CommandSpec, type ExternalCommands, firstLine, runCommand, runningPi } from "./external-command.ts";
import { isCurrentSession, openSessionFile, resumeSession } from "./session-actions.ts";

/** `pi --export` renders a whole session to HTML; it normally takes about a second. */
const EXPORT_TIMEOUT_MS = 60_000;

/** Longest session header we expect on the first line (id, timestamp, cwd, parentSession). */
const HEADER_PROBE_BYTES = 64 * 1024;

/** Extra serialized entries appended after the branch (pi's `createTrailingEntries`). */
export type TrailingEntries = (parentId: string | null, timestamp: string) => object[];

/** The slice export needs: the current session's in-memory manager (its leaf may not be on disk yet). */
export type ExportContext = Pick<ExtensionCommandContext, "sessionManager">;

/** The slice import needs: where sessions live, the cwd relative paths are resolved against, and switchSession. */
export type ImportContext = Pick<ExtensionCommandContext, "sessionManager" | "switchSession" | "cwd">;

/** pi's default export file name: `pi-session-<file>.html`, or a timestamped `session-….jsonl` (both in the cwd). */
export function defaultExportName(sessionFile: string, format: ExportFormat, now = new Date()): string {
	if (format === "html") return `pi-session-${basename(sessionFile, ".jsonl")}.html`;
	return `session-${now.toISOString().replace(/[:.]/g, "-")}.jsonl`;
}

/**
 * Where `e` writes, from what the user typed: blank = pi's default name in the
 * cwd; a directory (existing, or typed with a trailing separator) gets the
 * default name inside it; anything else is the file itself. `~` and relative
 * paths work on every platform (see ../utils/paths.ts).
 */
export function exportTarget(cwd: string, sessionFile: string, format: ExportFormat, input: string): ExportTarget {
	const typed = stripQuotes(input.trim()).trim();
	let path = resolveUserPath(cwd, input);
	if (!path) path = join(cwd, defaultExportName(sessionFile, format));
	else if (/[\\/]$/.test(typed) || isDirectory(path)) path = join(path, defaultExportName(sessionFile, format));
	const problem = exportProblem(sessionFile, path);
	return { path, exists: existsSync(path), ...(problem ? { problem } : {}) };
}

/**
 * Why an export to `path` is bound to fail, checked without writing anything.
 *
 * 只查事先就能确定的三种情况，其余（磁盘满、pi --export 失败……）仍由导出本身报错：
 * 输出就是会话文件自己；路径上最近一个已存在的祖先不是目录（mkdir 一定失败）；那个目录不可写。
 * 目录不存在不算问题，导出时会建。Windows 上 W_OK 只看只读属性，不会误报。
 */
function exportProblem(sessionFile: string, path: string): ExportProblem | undefined {
	if (sameSessionFile(path, sessionFile)) return "session-file";
	let ancestor = dirname(path);
	while (!existsSync(ancestor)) {
		const parent = dirname(ancestor);
		if (parent === ancestor) return undefined; // 走到根都不存在（比如没有的盘符），交给导出去报
		ancestor = parent;
	}
	if (!isDirectory(ancestor)) return "not-directory";
	try {
		accessSync(ancestor, constants.W_OK);
	} catch {
		return "not-writable";
	}
	return undefined;
}

function isDirectory(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

/**
 * Export `sessionFile` to `outputPath` (what `/export` does), for any session, not only the open one.
 *
 * - `html`：交给 `pi --export`（整棵树都在里面，默认显示活动分支，用 pi 的默认主题；pi 1.5 起
 *   CLI 导出也带系统提示词和工具定义，更早的版本不带）。
 * - `jsonl`：照搬 pi 的 exportSessionToJsonl：新的 header + 活动分支上的条目，parentId 重新串成一条链。
 *   当前会话用 pi 内存里的 manager（跳转后还没落盘的叶子也算），其他会话读文件。
 *
 * 目标文件已存在时直接覆盖，调用方负责先问；拒绝把会话文件自己当成输出（JSONL 只留一条分支，会丢数据）。
 * Returns the path written.
 */
export async function exportSession(
	ctx: ExportContext,
	sessionFile: string,
	format: ExportFormat,
	outputPath: string,
	commands: ExternalCommands = {},
): Promise<string> {
	if (!existsSync(sessionFile)) throw new Error(`session file not found: ${sessionFile}`);
	if (sameSessionFile(outputPath, sessionFile)) throw new Error("refusing to overwrite the session file itself");
	if (isDirectory(outputPath)) throw new Error(`is a directory: ${outputPath}`);
	mkdirSync(dirname(outputPath), { recursive: true });
	if (format === "jsonl") {
		writeJsonlExport(isCurrentSession(ctx, sessionFile) ? ctx.sessionManager : openSessionFile(sessionFile), outputPath);
	} else {
		await exportHtmlFile(sessionFile, outputPath, commands.pi ?? runningPi());
	}
	return outputPath;
}

/** pi's exportSessionToJsonl, line for line: a fresh header, then the active branch re-chained. */
export function writeJsonlExport(
	manager: Pick<SessionManager, "getSessionId" | "getCwd" | "getBranch">,
	outputPath: string,
	createTrailingEntries?: TrailingEntries,
): void {
	const timestamp = new Date().toISOString();
	const header = {
		type: "session",
		version: CURRENT_SESSION_VERSION,
		id: manager.getSessionId(),
		timestamp,
		cwd: manager.getCwd(),
	};
	const lines = [JSON.stringify(header)];
	let parentId: string | null = null;
	for (const entry of manager.getBranch()) {
		lines.push(JSON.stringify({ ...entry, parentId }));
		parentId = entry.id;
	}
	for (const entry of createTrailingEntries?.(parentId, timestamp) ?? []) lines.push(JSON.stringify(entry));
	writeFileSync(outputPath, `${lines.join("\n")}\n`);
}

/** `pi --export <file> <out>`; throws with what pi printed when it fails. */
export async function exportHtmlFile(sessionFile: string, outputPath: string, pi: CommandSpec): Promise<void> {
	const result = await runCommand(pi, ["--export", sessionFile, outputPath], EXPORT_TIMEOUT_MS);
	if (result.error) throw new Error(`cannot run pi --export: ${result.error.message}`);
	if (result.code !== 0) {
		const reason = firstLine(result.stderr).replace(/^Error:\s*/, "");
		throw new Error(reason || `pi --export exited with code ${result.code}`);
	}
	if (!existsSync(outputPath)) throw new Error("pi --export did not write the file");
}

/**
 * Is the first line a pi session header? pi's own rule (`session-manager.js`):
 * a JSON object with `type: "session"` and a string `id`. Only the head of the
 * file is read, so a multi-megabyte session costs the same as a small one.
 */
function hasSessionHeader(path: string): boolean {
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const buffer = Buffer.alloc(HEADER_PROBE_BYTES);
		const read = readSync(fd, buffer, 0, buffer.length, 0);
		const line = buffer.toString("utf8", 0, read).split(/\r?\n/).find((l) => l.trim());
		const header = JSON.parse(line ?? "") as { type?: unknown; id?: unknown };
		return header.type === "session" && typeof header.id === "string";
	} catch {
		return false;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

/**
 * What is wrong with the file typed into the import prompt, checked before anything
 * is copied (`undefined` = worth trying). Same order as `importSession`'s own checks.
 *
 * 输入框里按 Enter 时先问这个：有问题就把原因留在框里、不关框，用户改完直接再按 Enter。
 */
export function importProblem(cwd: string, input: string): ImportProblem | undefined {
	const source = resolveUserPath(cwd, input);
	if (!source) return "empty";
	if (!existsSync(source)) return "not-found";
	const stat = statSync(source);
	if (!stat.isFile()) return "not-file";
	if (stat.size === 0) return "empty-file";
	return hasSessionHeader(source) ? undefined : "not-session";
}

/**
 * Import a session JSONL and switch to it (what `/import` does).
 *
 * 扩展 ctx 上没有 pi 的 `importFromJsonl`，但它做的事很简单，这里照搬：把文件复制进当前会话目录
 * （重名就加 -1、-2 后缀，文件本来就在会话目录里则不复制），再切过去。切换交给 `resumeSession`：
 * 先 `SessionManager.open` 校验（不是 pi 会话文件会抛错，必须在 `ctx.switchSession` 之前拦下，
 * 那里的异常会让 pi 直接退出），会话记的目录不存在时 pi 自己会问要不要在当前目录继续。
 * 校验失败或切换被取消时删掉刚复制的副本。
 */
export async function importSession(ctx: ImportContext, input: string): Promise<EnterOutcome> {
	const source = resolveUserPath(ctx.cwd, input);
	if (!source) throw new Error("no file given");
	if (!existsSync(source)) throw new Error(`file not found: ${source}`);
	const stat = statSync(source);
	if (!stat.isFile()) throw new Error(`not a file: ${source}`);
	// 空文件会被 SessionManager.open 当成新会话初始化，导入它没有意义。
	if (stat.size === 0) throw new Error(`not a pi session file (empty): ${source}`);
	const sessionDir = ctx.sessionManager.getSessionDir();
	mkdirSync(sessionDir, { recursive: true });
	let destination = join(sessionDir, basename(source));
	const alreadyStored = sameSessionFile(destination, source);
	if (!alreadyStored) {
		const { name, ext } = parse(destination);
		for (let suffix = 1; existsSync(destination); suffix++) destination = join(sessionDir, `${name}-${suffix}${ext}`);
		copyFileSync(source, destination, constants.COPYFILE_EXCL);
	}
	try {
		return await resumeSession(ctx, destination);
	} catch (err) {
		if (!alreadyStored) rmSync(destination, { force: true });
		throw err;
	}
}
