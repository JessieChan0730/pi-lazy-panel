/**
 * Sessions data adapter.
 *
 * Read-only bridge between pi's `SessionManager.list()` / `listAll()` and the
 * `SessionRow` shape used by the sessions pane. No UI code here.
 */

import { readFileSync, statSync } from "node:fs";
import { SessionManager, type SessionInfo } from "@earendil-works/pi-coding-agent";
import type { ListScope, SessionListFilter, SessionRow, SessionSortMode } from "../types.ts";
import { singleLine } from "../utils/format.ts";
import { sameSessionFile, sessionFileKey } from "../utils/session-file-key.ts";

export interface ListSessionsOptions {
	cwd: string;
	scope: ListScope;
}

/** Filter before sorting: a hidden parent must not leave its visible forks indented. */
export function filterSessions(rows: SessionRow[], filter: SessionListFilter): SessionRow[] {
	const archived = new Set([...filter.archived].map(sessionFileKey));
	return rows.filter((row) => !archived.has(sessionFileKey(row.file)));
}

/** Only the archived rows, for the archive dialog (all directories, independent of C/A). */
export function filterArchivedSessions(rows: SessionRow[], archived: ReadonlySet<string>): SessionRow[] {
	const files = new Set([...archived].map(sessionFileKey));
	return rows.filter((row) => files.has(sessionFileKey(row.file)));
}

/** List sessions for the given scope. */
export async function listSessions(options: ListSessionsOptions): Promise<SessionRow[]> {
	const infos =
		options.scope === "all" ? await SessionManager.listAll() : await SessionManager.list(options.cwd);

	return infos.map(toSessionRow);
}

/**
 * Archived rows from every directory, for the archive dialog. With nothing
 * archived there is nothing to scan; otherwise only the archived files get the
 * extra per-file model read (`readLastModel`), not every session in history.
 */
export async function listArchivedSessions(archived: ReadonlySet<string>): Promise<SessionRow[]> {
	if (archived.size === 0) return [];
	const files = new Set([...archived].map(sessionFileKey));
	const infos = await SessionManager.listAll();
	return infos.filter((info) => files.has(sessionFileKey(info.path))).map(toSessionRow);
}

function toSessionRow(info: SessionInfo): SessionRow {
	const row: SessionRow = {
		file: info.path,
		id: info.id,
		cwd: info.cwd,
		preview: singleLine(info.firstMessage),
		createdAt: info.created.getTime(),
		updatedAt: info.modified.getTime(),
		messageCount: info.messageCount,
	};
	if (info.name) row.name = info.name;
	if (info.parentSessionPath) row.parentFile = info.parentSessionPath;
	const model = readLastModel(info.path);
	if (model) row.model = model;
	return row;
}

/** Upper bound on cached `(mtimeMs, size) → lastModel` entries to keep memory bounded across long pi runs. */
const LAST_MODEL_CACHE_LIMIT = 512;

interface LastModelCacheEntry {
	mtimeMs: number;
	size: number;
	model: string | undefined;
}

const lastModelCache = new Map<string, LastModelCacheEntry>();

/**
 * Model id of the last `model_change` entry in the session file, if any.
 * `SessionInfo` does not carry it, so we scan lines from the end of the JSONL
 * and only `JSON.parse` candidate lines instead of instantiating `SessionManager`
 * for every session in history, caching the result by `(mtimeMs, size)`.
 *
 * 从 JSONL 末尾倒扫最后一个 `model_change` 记录，并按 `(mtimeMs, size)` 缓存：
 * 避免列表加载时对每个历史会话都跑一遍完整的 `SessionManager.open()`。
 */
export function readLastModel(file: string): string | undefined {
	try {
		const stat = statSync(file);
		const key = sessionFileKey(file);
		const cached = lastModelCache.get(key);
		if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.model;

		const model = scanLastModel(readFileSync(file, "utf8"));
		if (lastModelCache.size >= LAST_MODEL_CACHE_LIMIT) {
			const oldest = lastModelCache.keys().next().value;
			if (oldest !== undefined) lastModelCache.delete(oldest);
		}
		lastModelCache.set(key, { mtimeMs: stat.mtimeMs, size: stat.size, model });
		return model;
	} catch {
		return undefined;
	}
}

/** Drop the in-process `readLastModel` cache (primarily for tests). */
export function clearLastModelCache(): void {
	lastModelCache.clear();
}

/** Scan JSONL text backwards for the last `model_change` entry's `modelId`. */
function scanLastModel(text: string): string | undefined {
	let end = text.length;
	while (end > 0) {
		const nl = text.lastIndexOf("\n", end - 1);
		const start = nl + 1;
		const raw = text.slice(start, end).trim();
		end = nl;
		if (!raw || !raw.includes("model_change")) continue;
		try {
			const parsed = JSON.parse(raw) as { type?: unknown; modelId?: unknown };
			if (parsed && typeof parsed === "object" && parsed.type === "model_change" && typeof parsed.modelId === "string") {
				return parsed.modelId;
			}
		} catch {
			// Skip malformed JSONL lines, matching SessionManager's resilient loader.
		}
	}
	return undefined;
}

/**
 * Index of the row whose file matches `sessionFile` (via `sameSessionFile`),
 * or -1. Used to put the cursor on pi's current session when the panel opens.
 */
export function findSessionIndex(rows: SessionRow[], sessionFile: string | undefined): number {
	if (!sessionFile) return -1;
	return rows.findIndex((row) => sameSessionFile(row.file, sessionFile));
}

/**
 * Return a sorted copy of the rows.
 *
 *   recent    last update, newest first (the default)
 *   created   creation time, newest first
 *   title     by the title the pane shows (name, else first-message preview), A–Z
 *             case-insensitive; English (ASCII) before CJK, empty sessions last,
 *             ties by recency
 *   threaded  forks indented under their parent (pi's /resume), roots by recency
 *
 * `pinned` (display order, newest pin first) is honoured across every mode: the
 * pinned rows are pulled to the very top in that exact order — the sort mode
 * never reorders them — and the rest are sorted normally below. Pinned rows are
 * shown flat (no thread indent), so in "threaded" a pinned session's own forks
 * fall back into the unpinned section as ordinary rows.
 */
export function sortSessions(rows: SessionRow[], mode: SessionSortMode, pinned: readonly string[] = []): SessionRow[] {
	if (pinned.length === 0) return sortByMode(rows, mode);
	const order = new Map(pinned.map((file, i) => [sessionFileKey(file), i]));
	const top: SessionRow[] = [];
	const rest: SessionRow[] = [];
	for (const row of rows) (order.has(sessionFileKey(row.file)) ? top : rest).push(row);
	// 置顶区按 pinned 里的位置排（最后置顶的在最前），且不缩进（threaded 也拉平）。
	top.sort((a, b) => order.get(sessionFileKey(a.file))! - order.get(sessionFileKey(b.file))!);
	const flat = top.map(stripThreadDepth);
	return [...flat, ...sortByMode(rest, mode)];
}

/** Clear any stale `threadDepth` left over from an earlier `threaded` sort. */
function stripThreadDepth(row: SessionRow): SessionRow {
	if (row.threadDepth === undefined) return row;
	const { threadDepth: _drop, ...flat } = row;
	return flat;
}

/** Sort by the chosen mode only (no pinning); see `sortSessions`. */
function sortByMode(rows: SessionRow[], mode: SessionSortMode): SessionRow[] {
	const byRecent = (a: SessionRow, b: SessionRow) => b.updatedAt - a.updatedAt;
	switch (mode) {
		case "recent":
			return rows.map(stripThreadDepth).sort(byRecent);
		case "created":
			return rows.map(stripThreadDepth).sort((a, b) => b.createdAt - a.createdAt || byRecent(a, b));
		case "title":
			return rows.map(stripThreadDepth).sort((a, b) => compareTitles(a, b) || byRecent(a, b));
		case "threaded":
			return sortThreaded(rows, byRecent);
	}
}

/** The title the sessions pane prints for a row: its name, else the first-message preview. */
export function sessionTitle(row: SessionRow): string {
	return row.name?.trim() || row.preview.trim();
}

/**
 * 按面板上显示的标题比较（所见即所排）：没起名字的会话用首条消息预览参与排序，
 * 而不是一律排到后面；只有既没名字也没预览的空会话才落到最后。
 * 英文（ASCII）标题排在中文等非 ASCII 标题之前，组内再各自不分大小写 A–Z，
 * 避免在中文 locale 下 localeCompare 把中文排到英文前面。
 */
function compareTitles(a: SessionRow, b: SessionRow): number {
	const at = sessionTitle(a);
	const bt = sessionTitle(b);
	if (at && bt) return titleGroup(at) - titleGroup(bt) || at.localeCompare(bt, undefined, { sensitivity: "base" });
	if (at) return -1;
	if (bt) return 1;
	return 0;
}

/** 分组键：首字符是 ASCII（英文/数字/符号）为 0 排前，其余（中文等）为 1 排后。 */
function titleGroup(title: string): number {
	return (title.codePointAt(0) ?? 0) < 0x80 ? 0 : 1;
}

/**
 * Threaded: roots ordered by recency, each followed (depth-first) by the
 * sessions forked from it. Rows whose parent is unknown are treated as roots.
 */
function sortThreaded(rows: SessionRow[], cmp: (a: SessionRow, b: SessionRow) => number): SessionRow[] {
	const byKey = new Map(rows.map((r) => [sessionFileKey(r.file), r]));
	const children = new Map<string, SessionRow[]>();
	const roots: SessionRow[] = [];
	for (const row of rows) {
		const rowKey = sessionFileKey(row.file);
		const parentKey = row.parentFile ? sessionFileKey(row.parentFile) : undefined;
		if (parentKey && byKey.has(parentKey) && parentKey !== rowKey) {
			const list = children.get(parentKey) ?? [];
			list.push(row);
			children.set(parentKey, list);
		} else {
			roots.push(row);
		}
	}
	const out: SessionRow[] = [];
	const seen = new Set<string>();
	const visit = (row: SessionRow, depth: number) => {
		const rowKey = sessionFileKey(row.file);
		if (seen.has(rowKey)) return;
		seen.add(rowKey);
		out.push({ ...row, threadDepth: depth });
		for (const child of (children.get(rowKey) ?? []).sort(cmp)) visit(child, depth + 1);
	};
	for (const root of roots.sort(cmp)) visit(root, 0);
	// Defensive: rows in a parent cycle never became reachable from a root.
	for (const row of [...rows].sort(cmp)) visit(row, 0);
	return out;
}
