/**
 * Per-panel read-only cache of `SessionManager` instances and raw tree rows.
 *
 * Opening a session in the panel used to call `SessionManager.open(file)`
 * separately for TREE, CONTENT, every tree filter change, branch preview,
 * `i` / `u` / `o` / `y` / `Y` — re-reading and re-parsing the same JSONL file
 * over and over. This cache keeps a small LRU of opened managers validated
 * against `(mtimeMs, size)` and routes pi's currently open session straight to
 * its live `ctx.sessionManager` (which also reflects in-memory `/tree`
 * navigation before anything is flushed to disk).
 *
 * 单次面板会话内的只读 SessionManager 缓存：
 * - pi 当前打开的会话直接复用内存里的 `ctx.sessionManager`（反映未落盘的分支跳转与标签）；
 * - 其他历史会话按 `(mtimeMs, size)` 做小容量 LRU 缓存，同时缓存原始树行，切换树过滤模式时免重解析。
 */

import { statSync } from "node:fs";
import { type ExtensionCommandContext, SessionManager } from "@earendil-works/pi-coding-agent";
import type { TreeFilter, TreeRow } from "../types.ts";
import { sameSessionFile, sessionFileKey } from "../utils/session-file-key.ts";
import { applyTreeFilter, loadTree } from "./tree.ts";

/** Read-only view of pi's `SessionManager` (matches `ctx.sessionManager`). */
export type ReadonlySession = ExtensionCommandContext["sessionManager"];

/** Default LRU capacity (number of distinct disk session files kept open at once). */
const DEFAULT_MAX_ENTRIES = 8;

interface CachedDiskSession {
	mtimeMs: number;
	size: number;
	manager: ReadonlySession;
	rawTree?: TreeRow[];
}

export interface SessionCacheOptions {
	/**
	 * Live session manager from pi (`ctx.sessionManager`). Accepted as a partial
	 * shape so tests passing minimal command-context stubs degrade gracefully to
	 * reading from disk.
	 */
	live?: Partial<ReadonlySession>;
	/** Maximum number of disk sessions cached at once (default 8). */
	maxEntries?: number;
	/** Custom opener for disk files (defaults to `SessionManager.open`, injectable for tests). */
	open?: (file: string) => ReadonlySession;
}

export interface SessionCache {
	/** Return the live manager (for pi's current session) or a cached disk manager. */
	get(file: string): ReadonlySession;
	/** Load and filter tree rows for `file`, reusing the cached raw tree for disk sessions. */
	getTree(file: string, filter: TreeFilter): Promise<TreeRow[]>;
	/** Drop one cached file (after a write/delete) or clear the entire cache. */
	invalidate(file?: string): void;
}

/** Check that a live manager exposes the read-only methods data adapters call. */
function isReadableManager(candidate: Partial<ReadonlySession> | undefined): candidate is ReadonlySession {
	return (
		candidate !== undefined &&
		typeof candidate.getSessionFile === "function" &&
		typeof candidate.getTree === "function" &&
		typeof candidate.getBranch === "function" &&
		typeof candidate.getEntries === "function" &&
		typeof candidate.getLeafId === "function" &&
		typeof candidate.getEntry === "function" &&
		typeof candidate.getHeader === "function" &&
		typeof candidate.getSessionId === "function" &&
		typeof candidate.getSessionName === "function" &&
		typeof candidate.buildContextEntries === "function"
	);
}

/** Create a per-panel `SessionCache`. */
export function createSessionCache(options: SessionCacheOptions = {}): SessionCache {
	const live = isReadableManager(options.live) ? options.live : undefined;
	const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_MAX_ENTRIES);
	const open = options.open ?? ((file: string) => SessionManager.open(file));
	const disk = new Map<string, CachedDiskSession>();

	function isLiveFile(file: string): boolean {
		return live !== undefined && sameSessionFile(live.getSessionFile(), file);
	}

	function getDiskEntry(file: string): CachedDiskSession | undefined {
		let stat: { mtimeMs: number; size: number };
		try {
			stat = statSync(file);
		} catch {
			// File is missing or unreadable: do not cache, let the caller's opener handle it.
			return undefined;
		}
		const key = sessionFileKey(file);
		const existing = disk.get(key);
		if (existing && existing.mtimeMs === stat.mtimeMs && existing.size === stat.size) {
			// Refresh LRU position on hit.
			disk.delete(key);
			disk.set(key, existing);
			return existing;
		}
		const entry: CachedDiskSession = {
			mtimeMs: stat.mtimeMs,
			size: stat.size,
			manager: open(file),
		};
		disk.delete(key);
		if (disk.size >= maxEntries) {
			const oldest = disk.keys().next().value;
			if (oldest !== undefined) disk.delete(oldest);
		}
		disk.set(key, entry);
		return entry;
	}

	return {
		get(file: string): ReadonlySession {
			if (isLiveFile(file)) return live!;
			return getDiskEntry(file)?.manager ?? open(file);
		},
		async getTree(file: string, filter: TreeFilter): Promise<TreeRow[]> {
			// 当前会话始终从内存实时生成树：pi 里的打标签 / 分支切换 / 流式推进不会触发文件 mtime 变化。
			if (isLiveFile(file)) {
				return applyTreeFilter(await loadTree(file, live!), filter);
			}
			const entry = getDiskEntry(file);
			if (!entry) return applyTreeFilter(await loadTree(file, open(file)), filter);
			entry.rawTree ??= await loadTree(file, entry.manager);
			return applyTreeFilter(entry.rawTree, filter);
		},
		invalidate(file?: string): void {
			if (file === undefined) {
				disk.clear();
				return;
			}
			disk.delete(sessionFileKey(file));
		},
	};
}
