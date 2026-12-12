/**
 * Tests for `createSessionCache`:
 * - live `ctx.sessionManager` reuse (including unsaved in-memory branch navigation)
 * - disk manager + raw tree caching across tree/content/filter/info reads
 * - automatic reload when `(mtimeMs, size)` changes, explicit `invalidate()`, and LRU eviction
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { loadContent, loadSessionInfo } from "../../src/data/content.ts";
import { createSessionCache } from "../../src/data/session-cache.ts";

function makeTempSession(dir: string, label: string): { manager: SessionManager; file: string; firstUserId: string; secondUserId: string } {
	const manager = SessionManager.create(dir, dir);
	const firstUserId = manager.appendMessage({ role: "user", content: `${label} first`, timestamp: 1 });
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: `${label} reply 1` }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test-model",
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: 2,
	});
	const secondUserId = manager.appendMessage({ role: "user", content: `${label} second`, timestamp: 3 });
	manager.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: `${label} reply 2` }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test-model",
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp: 4,
	});
	const file = manager.getSessionFile();
	assert.ok(file, "session has a backing file");
	return { manager, file, firstUserId, secondUserId };
}

test("SessionCache routes the current session to live ctx.sessionManager and reflects in-memory branch navigation", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "lazy-panel-cache-live-"));
	try {
		const { manager, file, firstUserId, secondUserId } = makeTempSession(dir, "live");
		let diskOpens = 0;
		const cache = createSessionCache({
			live: manager,
			open: (f) => {
				diskOpens++;
				return SessionManager.open(f);
			},
		});

		assert.equal(cache.get(file), manager);
		assert.equal(diskOpens, 0, "current session never re-opens from disk");

		// Navigate in memory without flushing a new entry to disk (summary-less /tree jump)
		manager.branch(firstUserId);
		const tree = await cache.getTree(file, "default");
		const firstRow = tree.find((r) => r.entryId === firstUserId);
		const secondRow = tree.find((r) => r.entryId === secondUserId);
		assert.equal(firstRow?.onActiveBranch, true);
		assert.equal(firstRow?.isLeaf, true, "live leaf reflects the in-memory branch");
		assert.equal(secondRow?.onActiveBranch, false, "old leaf is no longer marked active");

		const blocks = await loadContent({ sessionFile: file, manager: cache.get(file) });
		assert.deepEqual(blocks.map((b) => b.entryId), [firstUserId]);
		assert.equal(diskOpens, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("SessionCache degrades gracefully to disk when given a minimal live stub", () => {
	const dir = mkdtempSync(path.join(tmpdir(), "lazy-panel-cache-stub-"));
	try {
		const { file } = makeTempSession(dir, "stub");
		let diskOpens = 0;
		const cache = createSessionCache({
			live: { getSessionFile: () => file },
			open: (f) => {
				diskOpens++;
				return SessionManager.open(f);
			},
		});
		const m = cache.get(file);
		assert.equal(diskOpens, 1);
		assert.ok(m.getEntries().length > 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("SessionCache reuses disk SessionManager and raw tree across reads, reloads on file change / invalidate, and evicts LRU", async () => {
	const dir = mkdtempSync(path.join(tmpdir(), "lazy-panel-cache-disk-"));
	try {
		const s1 = makeTempSession(dir, "one");
		const s2 = makeTempSession(dir, "two");
		const s3 = makeTempSession(dir, "three");
		const opened: string[] = [];
		const cache = createSessionCache({
			maxEntries: 2,
			open: (f) => {
				opened.push(path.basename(f));
				return SessionManager.open(f);
			},
		});

		// TREE + filter switch + CONTENT + INFO on the same file open it only once
		const defaultTree = await cache.getTree(s1.file, "default");
		const userOnlyTree = await cache.getTree(s1.file, "user-only");
		const content = await loadContent({ sessionFile: s1.file, manager: cache.get(s1.file) });
		const info = await loadSessionInfo(s1.file, cache.get(s1.file));
		assert.equal(opened.length, 1, "one SessionManager.open serves tree, filters, content and info");
		assert.ok(defaultTree.length > userOnlyTree.length);
		assert.equal(content.length, 4);
		assert.equal(info?.messages, 4);

		// Appending a name on disk changes size/mtime → cache refreshes automatically
		SessionManager.open(s1.file).appendSessionInfo("Renamed");
		utimesSync(s1.file, new Date(Date.now() + 2000), new Date(Date.now() + 2000));
		const updatedInfo = await loadSessionInfo(s1.file, cache.get(s1.file));
		assert.equal(updatedInfo?.name, "Renamed");
		assert.equal(opened.length, 2, "file change triggers a fresh open");

		// Explicit invalidate forces a reload even if mtime/size did not change
		cache.invalidate(s1.file);
		cache.get(s1.file);
		assert.equal(opened.length, 3);

		// LRU eviction (maxEntries = 2): cache holds [s1]; load s2 → [s1, s2]; touch s1 → [s2, s1]; load s3 → evicts s2
		cache.get(s2.file); // opened: 4
		cache.get(s1.file); // hit → s1 becomes most recent
		cache.get(s3.file); // opened: 5 → evicts s2
		cache.get(s1.file); // still cached!
		assert.equal(opened.length, 5);
		cache.get(s2.file); // s2 was evicted → re-opens
		assert.equal(opened.length, 6);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
