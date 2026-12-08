/**
 * Cross-process directory lock with owner metadata and safe stale-lock
 * reclamation. Shared by config persistence (`config-store.ts`) and session
 * pin/archive state (`archive.ts`).
 *
 * 跨进程目录锁：先在临时 pending 目录写完整属主记录再原子 rename 发布，避免空目录
 * 被其他回收者误删；支持按本机已退出 PID 或超龄未校验锁自动回收，未知内容绝不删。
 */

import { randomUUID } from "node:crypto";
import fsAsync from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** File-operation seam for deterministic failure tests. */
export type FileLockIo = Pick<
	typeof fsAsync,
	"readFile" | "writeFile" | "readdir" | "rename" | "stat" | "unlink" | "rmdir" | "mkdir"
>;

export interface FileLockOptions {
	/** Human-readable lock kind embedded in error messages (e.g. `"config"`, `"session state"`). */
	label: string;
	/** Max wait time in ms before timing out (default 5000). */
	timeoutMs?: number;
	/** Optional filesystem overrides for deterministic tests; defaults to `node:fs/promises`. */
	io?: FileLockIo;
}

export interface AcquiredFileLock {
	readonly path: string;
	/** Remove our unique owner file and then the lock directory. */
	release(): Promise<void>;
}

/** What a lock directory holds: who took it, and since when. */
interface LockOwner {
	pid: number;
	host: string;
	/** Epoch ms the lock was taken. */
	at: number;
}

interface LockState {
	owner: LockOwner | undefined;
	ownerFile: string | undefined;
	mtimeMs: number;
	reclaimable: boolean;
}

const DEFAULT_LOCK_TIMEOUT_MS = 5000;
const LOCK_RETRY_MS = 25;
/**
 * On Windows, a lock directory released mid-contention (or briefly in NTFS
 * DELETE_PENDING) makes concurrent `rename` / `stat` / `readdir` fail with
 * EPERM/EACCES even though the lock is gone a millisecond later. Allow a few
 * consecutive retries before treating EPERM/EACCES as a real permission error.
 */
const MAX_TRANSIENT_ACCESS_RETRIES = 5;

/**
 * How long a lock no process can vouch for may sit before we break it: one whose
 * record is missing or unreadable, or whose owner lives on another machine (a
 * shared home directory), where a PID says nothing about liveness.
 * A known live local process is never evicted based on age alone.
 */
const STALE_LOCK_MS = 30_000;

export async function acquireFileLock(lock: string, options: FileLockOptions): Promise<AcquiredFileLock> {
	const io: FileLockIo = options.io ?? fsAsync;
	const { label } = options;
	const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
	const id = randomUUID();
	const pending = `${lock}.${id}.pending`;
	const ownerFile = `owner-${id}.json`;
	const owner: LockOwner = { pid: process.pid, host: hostname(), at: Date.now() };
	try {
		await io.mkdir(pending, { mode: 0o700 });
	} catch (error) {
		throw new Error(`Cannot acquire ${label} lock ${lock}`, { cause: error });
	}
	try {
		// 先写完整 owner 再发布目录，避免新锁短暂为空，被另一个回收者的 rmdir 误删。
		await io.writeFile(join(pending, ownerFile), JSON.stringify(owner), { flag: "wx", mode: 0o600 });
		const deadline = performance.now() + timeoutMs;
		let inspectAccessErrors = 0;
		let renameAccessErrors = 0;
		while (true) {
			let state: LockState | undefined;
			try {
				state = await readLockState(io, lock, label);
				inspectAccessErrors = 0;
			} catch (error) {
				// Windows 上前任刚 rmdir 时，目录可能短暂处于 DELETE_PENDING，stat/readdir 报 EPERM/EACCES。
				if (isAccessError(error instanceof Error ? error.cause : undefined) && ++inspectAccessErrors < MAX_TRANSIENT_ACCESS_RETRIES) {
					if (performance.now() < deadline) {
						await delay(LOCK_RETRY_MS);
						continue;
					}
				}
				throw error;
			}
			if (!state || (isStaleLock(state) && await breakStaleLock(io, lock, state, label))) {
				try {
					await io.rename(pending, lock);
					return {
						path: lock,
						release: () => removeLock(io, lock, ownerFile),
					};
				} catch (error) {
					if (["EEXIST", "ENOTEMPTY"].some((code) => hasCode(error, code))) {
						renameAccessErrors = 0;
					} else if (isAccessError(error)) {
						// Windows 目标目录已存在或刚释放（DELETE_PENDING）时 rename 会报 EPERM/EACCES；
						// 若此刻已无锁存在，允许有限次重试区分“释放瞬间的竞态”和“真实目录无权限”。
						const occupied = await isLockOccupied(io, lock, label);
						if (occupied) {
							renameAccessErrors = 0;
						} else if (++renameAccessErrors >= MAX_TRANSIENT_ACCESS_RETRIES) {
							throw new Error(`Cannot acquire ${label} lock ${lock}`, { cause: error });
						}
					} else {
						throw new Error(`Cannot acquire ${label} lock ${lock}`, { cause: error });
					}
				}
			}
			if (performance.now() >= deadline) {
				const holder = await readLockState(io, lock, label).catch(() => undefined);
				throw new Error(`Timed out waiting for ${label} lock ${lock}${describeHolder(holder?.owner)}; close all pi processes before removing a stale lock directory`);
			}
			await delay(LOCK_RETRY_MS);
		}
	} catch (error) {
		try {
			await removeLock(io, pending, ownerFile);
		} catch (cleanupError) {
			throw new AggregateError([error, cleanupError], `Cannot acquire ${label} lock or remove pending directory ${pending}`, { cause: cleanupError });
		}
		throw error;
	}
}

/** Only a single owner record (or an empty legacy lock) is safe to reclaim. */
async function readLockState(io: FileLockIo, lock: string, label: string): Promise<LockState | undefined> {
	let mtimeMs: number;
	let files: string[];
	try {
		mtimeMs = (await io.stat(lock)).mtimeMs;
		files = await io.readdir(lock);
	} catch (error) {
		if (hasCode(error, "ENOENT")) return undefined;
		throw new Error(`Cannot inspect ${label} lock ${lock}`, { cause: error });
	}
	const ownerFile = files.length === 1 && /^(?:owner|owner-[\da-f-]+)\.json$/.test(files[0]!) ? files[0] : undefined;
	// Unknown contents must not be deleted, even if their directory is old.
	const reclaimable = files.length === 0 || ownerFile !== undefined;
	return { owner: ownerFile ? await readLockOwner(io, join(lock, ownerFile)) : undefined, ownerFile, mtimeMs, reclaimable };
}

async function readLockOwner(io: FileLockIo, file: string): Promise<LockOwner | undefined> {
	try {
		const parsed: unknown = JSON.parse(await io.readFile(file, "utf8"));
		if (isPlainObject(parsed) && typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0 && parsed.pid <= 0x7fffffff && typeof parsed.host === "string" && parsed.host.length > 0) {
			const at = typeof parsed.at === "number" && Number.isFinite(parsed.at) && Math.abs(parsed.at) <= 8.64e15 ? parsed.at : 0;
			return { pid: parsed.pid, host: parsed.host, at };
		}
	} catch {
		// 没有记录（旧版本留下的锁、mkdir 之后立刻崩了）或读到一半被删：交给年龄判断。
	}
	return undefined;
}

function isStaleLock(state: LockState): boolean {
	if (!state.reclaimable) return false;
	if (state.owner?.host === hostname()) return isProcessGone(state.owner.pid);
	return Date.now() - state.mtimeMs >= STALE_LOCK_MS;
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

async function breakStaleLock(io: FileLockIo, lock: string, state: LockState, label: string): Promise<boolean> {
	try {
		// 只删观察到的那一任属主的唯一文件名；后来者的文件名不同，rmdir 会以 ENOTEMPTY 保护它。
		await removeLock(io, lock, state.ownerFile);
		return true;
	} catch (error) {
		// Windows 上两个回收者同时 rmdir 同一个目录时，输的那一方拿到的是 EPERM/EACCES 而不是
		// ENOTEMPTY；目录"待删除"时连 stat / readdir 都可能失败。所以删除失败不等于没回收成功：
		// 回头看状态，那一任属主已经不在了就当回收成功，交给外层重新读一次，别把一次输掉的竞争
		// 报成"保存失败"（用户除了重试什么也做不了）。
		if (await isReclaimed(io, lock, state, label)) return true;
		throw new Error(`Cannot reclaim stale ${label} lock ${lock}`, { cause: error });
	}
}

/**
 * Whether the stale lock we failed to remove is already gone or replaced by a new owner —
 * the two ways a reclaim loses to another writer. 读不出来时按"已经不是那一任了"处理：
 * 外层循环会重新读状态，最坏是等到超时给一句可读的超时提示。
 */
async function isReclaimed(io: FileLockIo, lock: string, state: LockState, label: string): Promise<boolean> {
	try {
		const now = await readLockState(io, lock, label);
		return now === undefined || now.ownerFile !== state.ownerFile;
	} catch {
		return true;
	}
}

async function removeLock(io: FileLockIo, lock: string, ownerFile: string | undefined): Promise<void> {
	if (ownerFile) {
		try {
			await io.unlink(join(lock, ownerFile));
		} catch (error) {
			if (!hasCode(error, "ENOENT")) throw error;
		}
	}
	try {
		await io.rmdir(lock);
	} catch (error) {
		// A successor may already have published its nonempty directory.
		if (!["ENOENT", "ENOTEMPTY", "EEXIST"].some((code) => hasCode(error, code))) throw error;
	}
}

/** The holder's description for the timeout message, or "" when there is no usable record. */
function describeHolder(owner: LockOwner | undefined): string {
	if (!owner) return "";
	const since = owner.at > 0 ? new Date(owner.at).toISOString() : "unknown";
	return ` (held by pid ${owner.pid} on ${owner.host} since ${since})`;
}

function isAccessError(error: unknown): boolean {
	return hasCode(error, "EPERM") || hasCode(error, "EACCES");
}

async function isLockOccupied(io: FileLockIo, lock: string, label: string): Promise<boolean> {
	try {
		return (await readLockState(io, lock, label)) !== undefined;
	} catch (error) {
		// 刚删除瞬间的 DELETE_PENDING 也可能让 stat/readdir 报 EPERM/EACCES：不当成已占用，交由瞬态重试计数收敛。
		if (isAccessError(error instanceof Error ? error.cause : undefined)) return false;
		throw error;
	}
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasCode(error: unknown, code: string): boolean {
	return error instanceof Error && "code" in error && error.code === code;
}
