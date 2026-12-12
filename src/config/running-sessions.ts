/**
 * Cross-process running-session registry.
 *
 * Each pi process writes its own small JSON file inside
 * `<agentDir>/lazy-panel-running/` while its agent is busy, and deletes it on
 * `agent_settled` / `session_shutdown` / process exit. Because every instance
 * owns a unique filename (`run-<pid>-<instanceId>.json`), concurrent terminals
 * never contend on a lock.
 *
 * Readers filter out dead local PIDs (lazily removing their stale files) and
 * aged-out records from other hosts (shared home directories), then return the
 * deduplicated list of currently running session files.
 *
 * 跨终端运行态登记：每个 pi 实例只写/删自己的独立文件，无需文件锁；读取时对同主机
 * 记录检测 PID 存活并清理僵尸文件，跨主机共享目录按更新时间兜底。
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { sessionFileKey } from "../utils/session-file-key.ts";

const RUNNING_DIR_NAME = "lazy-panel-running";
const RECORD_FILE_PATTERN = /^run-\d+-[\da-f-]+\.json$/i;
const RECORD_VERSION = 1;

/**
 * Age threshold for records written on another host (where local `process.kill`
 * cannot verify liveness). Active runs refresh `mtime` on each `turn_start`.
 */
export const REMOTE_RUNNING_STALE_MS = 30 * 60_000;

interface RunningSessionRecord {
	version: 1;
	pid: number;
	host: string;
	sessionFile: string;
	startedAt: number;
}

export interface RunningTrackerOptions {
	/** Override process ID (tests only). */
	pid?: number;
	/** Override host name (tests only). */
	host?: string;
	/** Override instance ID (tests only). */
	instanceId?: string;
	/** Override clock (tests only). */
	now?: () => number;
	/** Register / unregister a best-effort exit cleanup hook (tests may inject a fake). */
	registerExit?: (listener: () => void) => () => void;
}

export interface RunningSessionTracker {
	readonly instanceId: string;
	/** Record that this pi instance is currently running `sessionFile`. */
	markRunning(agentDir: string, sessionFile: string | undefined): void;
	/** Refresh mtime while a run continues (keeps remote-host records fresh); writes if not yet marked. */
	touch(agentDir: string, sessionFile: string | undefined): void;
	/** Remove this instance's running record (idempotent). */
	clearRunning(): void;
}

export interface ListRunningOptions {
	/** Skip the caller's own tracker file (the caller reads local activity directly from `ctx.isIdle()`). */
	excludeInstanceId?: string;
	/** Override current host name (tests only). */
	host?: string;
	/** Override clock (tests only). */
	now?: () => number;
	/** Override local PID liveness probe (tests only). */
	isProcessGone?: (pid: number) => boolean;
}

/** Directory where per-instance running markers live. */
export function runningSessionsDir(agentDir: string): string {
	return join(resolve(agentDir), RUNNING_DIR_NAME);
}

/**
 * Create a per-extension-instance tracker. Does no I/O and registers no process
 * listeners until `markRunning` / `touch` is called.
 */
export function createRunningSessionTracker(options: RunningTrackerOptions = {}): RunningSessionTracker {
	const instanceId = options.instanceId ?? randomUUID();
	const pid = options.pid ?? process.pid;
	const host = options.host ?? hostname();
	const now = options.now ?? Date.now;
	const registerExit = options.registerExit ?? defaultRegisterExit;
	const fileName = `run-${pid}-${instanceId}.json`;

	let activePath: string | undefined;
	let activeSessionKey: string | undefined;
	let unregisterExit: (() => void) | undefined;

	function cleanupExit(): void {
		clearRunning();
	}

	function writeRecord(agentDir: string, sessionFile: string): void {
		const absoluteSession = resolve(sessionFile);
		const dir = runningSessionsDir(agentDir);
		const target = join(dir, fileName);
		// 如果运行目录变了（测试切换 agentDir 等），先把旧位置的文件清掉，避免残留。
		if (activePath && activePath !== target) safeUnlink(activePath);
		const record: RunningSessionRecord = {
			version: RECORD_VERSION,
			pid,
			host,
			sessionFile: absoluteSession,
			startedAt: now(),
		};
		try {
			fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
			writeAtomicSync(target, JSON.stringify(record));
			activePath = target;
			activeSessionKey = sessionFileKey(absoluteSession);
			if (!unregisterExit) unregisterExit = registerExit(cleanupExit);
		} catch {
			// 运行态登记属于增强展示，磁盘不可写等异常绝不能中断 pi 正常对话。
		}
	}

	function markRunning(agentDir: string, sessionFile: string | undefined): void {
		if (!sessionFile || !sessionFile.trim()) return;
		writeRecord(agentDir, sessionFile);
	}

	function touch(agentDir: string, sessionFile: string | undefined): void {
		if (!sessionFile || !sessionFile.trim()) return;
		const key = sessionFileKey(sessionFile);
		if (activePath && activeSessionKey === key) {
			try {
				const at = new Date(now());
				fs.utimesSync(activePath, at, at);
				return;
			} catch {
				// 文件被外部清掉或系统不支持更新时间戳时，重写一份即可。
			}
		}
		writeRecord(agentDir, sessionFile);
	}

	function clearRunning(): void {
		const target = activePath;
		activePath = undefined;
		activeSessionKey = undefined;
		const unregister = unregisterExit;
		unregisterExit = undefined;
		unregister?.();
		if (target) safeUnlink(target);
	}

	return { instanceId, markRunning, touch, clearRunning };
}

/**
 * Scan `<agentDir>/lazy-panel-running/` and return the live session files
 * currently running in pi processes. Missing / unreadable directories return
 * an empty list.
 */
export function listRunningSessions(agentDir: string, options: ListRunningOptions = {}): string[] {
	const dir = runningSessionsDir(agentDir);
	let entries: string[];
	try {
		entries = fs.readdirSync(dir);
	} catch {
		return [];
	}

	const currentHost = options.host ?? hostname();
	const now = options.now ?? Date.now;
	const checkGone = options.isProcessGone ?? isProcessGone;
	const excludeSuffix = options.excludeInstanceId ? `-${options.excludeInstanceId}.json`.toLowerCase() : undefined;

	const seen = new Set<string>();
	const files: string[] = [];

	for (const name of entries) {
		if (!RECORD_FILE_PATTERN.test(name)) continue;
		if (excludeSuffix && name.toLowerCase().endsWith(excludeSuffix)) continue;
		const fullPath = join(dir, name);
		const record = readRecord(fullPath);
		if (!record) continue;

		if (record.host === currentHost) {
			if (checkGone(record.pid)) {
				// 对应本机进程已退出（例如被 kill -9 强杀），顺手清理僵尸文件。
				safeUnlink(fullPath);
				continue;
			}
		} else {
			const mtimeMs = readMtimeMs(fullPath);
			if (mtimeMs === undefined || now() - mtimeMs >= REMOTE_RUNNING_STALE_MS) continue;
		}

		const absolute = resolve(record.sessionFile);
		const key = sessionFileKey(absolute);
		if (seen.has(key)) continue;
		seen.add(key);
		files.push(absolute);
	}

	return files;
}

function readRecord(file: string): RunningSessionRecord | undefined {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		if (!isPlainObject(parsed)) return undefined;
		if (parsed.version !== RECORD_VERSION) return undefined;
		if (typeof parsed.pid !== "number" || !Number.isSafeInteger(parsed.pid) || parsed.pid <= 0 || parsed.pid > 0x7fffffff) return undefined;
		if (typeof parsed.host !== "string" || parsed.host.length === 0) return undefined;
		if (typeof parsed.sessionFile !== "string" || parsed.sessionFile.trim().length === 0 || parsed.sessionFile.includes("\0")) return undefined;
		if (typeof parsed.startedAt !== "number" || !Number.isFinite(parsed.startedAt)) return undefined;
		return {
			version: RECORD_VERSION,
			pid: parsed.pid,
			host: parsed.host,
			sessionFile: parsed.sessionFile,
			startedAt: parsed.startedAt,
		};
	} catch {
		return undefined;
	}
}

function readMtimeMs(file: string): number | undefined {
	try {
		return fs.statSync(file).mtimeMs;
	} catch {
		return undefined;
	}
}

function writeAtomicSync(target: string, content: string): void {
	const temp = `${target}.${randomUUID()}.tmp`;
	try {
		fs.writeFileSync(temp, content, { encoding: "utf8", flag: "wx", mode: 0o600 });
		fs.renameSync(temp, target);
	} catch (error) {
		safeUnlink(temp);
		throw error;
	}
}

function safeUnlink(file: string): void {
	try {
		fs.unlinkSync(file);
	} catch {
		// 忽略 ENOENT 或竞态删除。
	}
}

function defaultRegisterExit(listener: () => void): () => void {
	process.on("exit", listener);
	return () => {
		process.off("exit", listener);
	};
}

/** Whether `pid` is known to be dead; anything we cannot tell (EPERM, another user's process) counts as alive. */
function isProcessGone(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return true;
	try {
		process.kill(pid, 0);
		return false;
	} catch (error) {
		return hasCode(error, "ESRCH");
	}
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasCode(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}
