import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { deleteCurrentSession, type DeleteCurrentContext, type DeleteCurrentOptions } from "../../src/actions/session-actions.ts";
import { initI18n } from "../../src/i18n/index.ts";

initI18n("en");
const noTrash = { trash: { command: "lazy-panel-no-such-trash-command", args: [] } };

function fixture(t: { after(fn: () => void): void }) {
	const dir = mkdtempSync(join(tmpdir(), "lazy-delete-current-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const manager = SessionManager.create(dir, dir);
	manager.appendMessage({ role: "user", content: [{ type: "text", text: "old prompt" }], timestamp: 1 });
	manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "old reply" }], api: "openai-completions", provider: "test", model: "test", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop", timestamp: 2 });
	const file = manager.getSessionFile()!;
	let idle = true;
	let cancel = false;
	let stale = false;
	let replacements = 0;
	let beforeCallback: (() => void) | undefined;
	let replacement: SessionManager | undefined;
	const notices: Array<{ text: string; tone: string | undefined }> = [];
	const ctx: DeleteCurrentContext = {
		sessionManager: { getSessionFile: () => {
			assert.equal(stale, false, "outgoing ctx is never reused");
			return file;
		} } as DeleteCurrentContext["sessionManager"],
		isIdle: () => idle,
		newSession: async (options) => {
			replacements++;
			assert.ok(existsSync(file), "the outgoing file is intact until replacement succeeds");
			if (cancel) return { cancelled: true };
			replacement = SessionManager.create(dir, dir);
			stale = true;
			beforeCallback?.();
			await options?.withSession?.({ sessionManager: replacement, ui: { notify: (text: string, tone?: string) => notices.push({ text, tone }) } } as never);
			return { cancelled: false };
		},
	};
	return {
		ctx, file, notices,
		idle: (v: boolean) => { idle = v; },
		cancel: () => { cancel = true; },
		beforeCallback: (fn: () => void) => { beforeCallback = fn; },
		replacements: () => replacements,
		replacement: () => replacement,
	};
}

test("force deletion replaces first, deletes with the fresh ctx and cleans metadata", async (t) => {
	const h = fixture(t);
	let cleaned = false;
	assert.equal(await deleteCurrentSession(h.ctx, h.file, { ...noTrash, onDeleted: async () => {
		assert.equal(existsSync(h.file), false);
		cleaned = true;
		return undefined;
	} }), "switched");
	assert.equal(cleaned, true);
	assert.equal(existsSync(h.file), false);
	assert.deepEqual(h.replacement()?.getEntries(), [], "the replacement has no old conversation");
	assert.match(h.notices[0]!.text, /session deleted/);
});

test("running / wrong / missing targets are refused before replacing or deleting", async (t) => {
	for (const kind of ["local", "remote", "wrong", "missing"] as const) {
		const h = fixture(t);
		if (kind === "local") h.idle(false);
		if (kind === "missing") rmSync(h.file);
		await assert.rejects(deleteCurrentSession(h.ctx, kind === "wrong" ? `${h.file}.other` : h.file, { ...noTrash, isRunning: () => kind === "remote" }));
		assert.equal(h.replacements(), 0);
		assert.equal(existsSync(h.file), kind !== "missing");
	}
});

test("cancelled new session leaves the outgoing file and metadata untouched", async (t) => {
	const h = fixture(t);
	h.cancel();
	await assert.rejects(deleteCurrentSession(h.ctx, h.file, { ...noTrash, onDeleted: async () => assert.fail("must not clean metadata") }), /cancelled/);
	assert.ok(existsSync(h.file));
	assert.deepEqual(h.notices, []);
});

test("activity detected after replacement preserves the old file and notifies the new session", async (t) => {
	const h = fixture(t);
	let running = false;
	h.beforeCallback(() => {
		running = true;
	});
	await deleteCurrentSession(h.ctx, h.file, { ...noTrash, isRunning: () => running });
	assert.ok(existsSync(h.file));
	assert.equal(h.notices[0]!.tone, "error");
	assert.match(h.notices[0]!.text, /blank session was opened.*not deleted/);
});

test("removal failure is reported in the replacement without cleaning metadata", async (t) => {
	const h = fixture(t);
	// A successful replacement can coincide with a file disappearing in another process.
	h.beforeCallback(() => rmSync(h.file));
	await deleteCurrentSession(h.ctx, h.file, { ...noTrash, onDeleted: async () => assert.fail("must not clean metadata") });
	assert.match(h.notices[0]!.text, /not deleted.*session file not found/);
	assert.equal(h.notices[0]!.tone, "error");
});

test("metadata failure is a separate warning after successful deletion", async (t) => {
	for (const onDeleted of [async () => "metadata warning", async () => {
		throw new Error("metadata locked");
	}] satisfies NonNullable<DeleteCurrentOptions["onDeleted"]>[]) {
		const h = fixture(t);
		await deleteCurrentSession(h.ctx, h.file, { ...noTrash, onDeleted });
		assert.equal(existsSync(h.file), false);
		assert.equal(h.notices[0]!.tone, "warning");
		assert.match(h.notices[0]!.text, /session deleted.*metadata/);
	}
});
