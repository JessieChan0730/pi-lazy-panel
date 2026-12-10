/**
 * Shared cross-process file lock (`src/config/file-lock.ts`): transient Windows
 * EPERM/EACCES races during lock release vs. persistent permission failures.
 */

import assert from "node:assert/strict";
import fsAsync from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { acquireFileLock } from "../../src/config/file-lock.ts";

async function tempDir(t: TestContext): Promise<string> {
	const dir = await fsAsync.mkdtemp(join(tmpdir(), "lazy-panel-lock-"));
	t.after(() => fsAsync.rm(dir, { recursive: true, force: true }));
	return dir;
}

function errnoError(code: string, message: string): NodeJS.ErrnoException {
	return Object.assign(new Error(message), { code });
}

test("transient EPERM on rename / stat when a lock vanishes mid-race retries and acquires", async (t) => {
	const dir = await tempDir(t);
	const lock = join(dir, "state.json.lock");
	let statFailures = 1;
	let renameFailures = 2;
	const held = await acquireFileLock(lock, {
		label: "test",
		io: {
			...fsAsync,
			stat: (async (...args: Parameters<typeof fsAsync.stat>) => {
				if (args[0] === lock && statFailures-- > 0) throw errnoError("EPERM", "DELETE_PENDING");
				return fsAsync.stat(...args);
			}) as typeof fsAsync.stat,
			rename: async (from, to) => {
				if (to === lock && renameFailures-- > 0) throw errnoError("EPERM", "released mid-race");
				return fsAsync.rename(from, to);
			},
		},
	});
	assert.equal(held.path, lock);
	await held.release();
	assert.deepEqual(await fsAsync.readdir(dir), []);
});

test("persistent EPERM on rename with no lock present fails fast instead of waiting for timeout", async (t) => {
	const dir = await tempDir(t);
	const lock = join(dir, "state.json.lock");
	const started = performance.now();
	await assert.rejects(
		acquireFileLock(lock, {
			label: "test",
			timeoutMs: 5000,
			io: {
				...fsAsync,
				rename: async () => {
					throw errnoError("EPERM", "permission denied");
				},
			},
		}),
		/Cannot acquire test lock/,
	);
	assert.ok(performance.now() - started < 2000, "persistent EPERM rejects well before timeout");
	assert.deepEqual(await fsAsync.readdir(dir), []);
});
