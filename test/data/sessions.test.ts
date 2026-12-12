/**
 * `findSessionIndex`: locating pi's current session in the listed rows. Paths
 * are compared after `path.resolve`, so a relative / differently-spelled path
 * still matches the row's absolute file.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { SessionManager, type SessionInfo } from "@earendil-works/pi-coding-agent";
import { clearLastModelCache, findSessionIndex, listArchivedSessions, readLastModel, sortSessions } from "../../src/data/sessions.ts";
import type { SessionRow } from "../../src/types.ts";
import { sameSessionFile } from "../../src/utils/session-file-key.ts";

function row(file: string): SessionRow {
	return { file, id: file, cwd: "/w", preview: "", createdAt: 0, updatedAt: 0, messageCount: 1 };
}

test("findSessionIndex compares resolved paths and returns -1 when absent", () => {
	const a = path.resolve("sessions", "a.jsonl");
	const b = path.resolve("sessions", "b.jsonl");
	const rows = [row(a), row(b)];
	assert.equal(findSessionIndex(rows, b), 1);
	assert.equal(findSessionIndex(rows, path.join("sessions", "..", "sessions", "a.jsonl")), 0);
	assert.equal(findSessionIndex(rows, path.resolve("sessions", "c.jsonl")), -1);
	assert.equal(findSessionIndex(rows, undefined), -1);
	assert.equal(findSessionIndex([], a), -1);
});

test("listArchivedSessions does not scan anything when the archive is empty", async (ctx) => {
	let scans = 0;
	ctx.mock.method(SessionManager, "listAll", async () => {
		scans++;
		return [];
	});
	assert.deepEqual(await listArchivedSessions(new Set()), []);
	assert.equal(scans, 0);
});

test("listArchivedSessions maps only the archived files listed across every directory", async (ctx) => {
	const a = path.resolve("fixtures", "a.jsonl");
	const b = path.resolve("fixtures", "b.jsonl");
	const c = path.resolve("fixtures", "c.jsonl");
	const info = (file: string, id: string): SessionInfo => ({
		path: file, id, cwd: `/w/${id}`, created: new Date(1), modified: new Date(2),
		messageCount: 1, firstMessage: `first ${id}`, allMessagesText: "",
	});
	ctx.mock.method(SessionManager, "listAll", async () => [info(a, "a"), info(b, "b"), info(c, "c")]);
	const rows = await listArchivedSessions(new Set([b]));
	assert.deepEqual(rows.map((r) => [r.id, r.cwd, r.preview]), [["b", "/w/b", "first b"]]);
});

test("sortSessions: recent / created by time, title sorts by shown title (name or preview) A–Z, threaded nests forks", async () => {
	const { sortSessions } = await import("../../src/data/sessions.ts");
	const r = (file: string, over: Partial<SessionRow>): SessionRow => ({ ...row(file), ...over });
	const rows = [
		r("a", { createdAt: 1, updatedAt: 40, name: "zeta" }),
		r("b", { createdAt: 4, updatedAt: 10, preview: "Hi" }),
		r("c", { createdAt: 2, updatedAt: 30, name: "Alpha" }),
		r("d", { createdAt: 3, updatedAt: 20, parentFile: "a", name: "beta" }),
		r("e", { createdAt: 5, updatedAt: 5 }),
		r("f", { createdAt: 6, updatedAt: 6, name: "会话" }),
	];
	const files = (out: SessionRow[]) => out.map((s) => s.file);
	assert.deepEqual(files(sortSessions(rows, "recent")), ["a", "c", "d", "b", "f", "e"]);
	assert.deepEqual(files(sortSessions(rows, "created")), ["f", "e", "b", "d", "c", "a"]);
	// sorted by the title the pane shows: the unnamed "Hi" row sorts by its preview,
	// not dumped after the named ones; English (ASCII) titles come before the Chinese
	// one ("会话"); only the truly empty session ("e") is last
	assert.deepEqual(files(sortSessions(rows, "title")), ["c", "d", "b", "a", "f", "e"]);
	// forks sit under their parent (indented), roots by recency
	const threaded = sortSessions(rows, "threaded");
	assert.deepEqual(files(threaded), ["a", "d", "c", "b", "f", "e"]);
	assert.deepEqual(threaded.map((s) => s.threadDepth), [0, 1, 0, 0, 0, 0]);
	// the input is never mutated
	assert.deepEqual(files(rows), ["a", "b", "c", "d", "e", "f"]);
});

test("sortSessions: pinned files sit on top in pin order (flat, no thread indent) across every mode", async () => {
	const { sortSessions } = await import("../../src/data/sessions.ts");
	const r = (file: string, over: Partial<SessionRow>): SessionRow => ({ ...row(file), ...over });
	const rows = [
		r("a", { createdAt: 1, updatedAt: 40, name: "zeta" }),
		r("b", { createdAt: 4, updatedAt: 10, preview: "Hi" }),
		r("c", { createdAt: 2, updatedAt: 30, name: "Alpha" }),
		r("d", { createdAt: 3, updatedAt: 20, parentFile: "a", name: "beta" }),
	];
	const files = (out: SessionRow[]) => out.map((s) => s.file);
	// pin order is display order (newest pin first): d then b → [d, b] on top, rest sorted by mode
	assert.deepEqual(files(sortSessions(rows, "recent", ["d", "b"])), ["d", "b", "a", "c"]);
	// created order of the rest {a,c}: a(created 1) vs c(created 2) → c before a
	assert.deepEqual(files(sortSessions(rows, "created", ["d", "b"])), ["d", "b", "c", "a"]);
	// threaded: a pinned session is flat at the top; the rest is threaded (d's parent a is pinned/removed → d is a root)
	const threaded = sortSessions(rows, "threaded", ["a"]);
	assert.deepEqual(files(threaded), ["a", "c", "d", "b"]);
	// the pinned row carries no thread indent even in threaded mode
	assert.equal(threaded[0]!.threadDepth, undefined);
	// an empty pin list behaves exactly like the mode alone
	assert.deepEqual(files(sortSessions(rows, "recent", [])), files(sortSessions(rows, "recent")));
	// pins referencing an absent file are ignored
	assert.deepEqual(files(sortSessions(rows, "recent", ["zzz", "b"])), ["b", "a", "c", "d"]);
	// input not mutated
	assert.deepEqual(files(rows), ["a", "b", "c", "d"]);
});

test("sortSessions strips stale threadDepth when re-sorting a threaded list into another mode", () => {
	const r = (file: string, over: Partial<SessionRow>): SessionRow => ({ ...row(file), ...over });
	const rows = [
		r("a", { createdAt: 1, updatedAt: 40, name: "parent" }),
		r("b", { createdAt: 2, updatedAt: 20, parentFile: "a", name: "child" }),
	];
	const threaded = sortSessions(rows, "threaded");
	assert.deepEqual(threaded.map((s) => s.threadDepth), [0, 1]);
	for (const mode of ["recent", "created", "title"] as const) {
		const flat = sortSessions(threaded, mode);
		assert.deepEqual(flat.map((s) => s.threadDepth), [undefined, undefined], `${mode} clears threadDepth`);
	}
});

test("sameSessionFile matches normalized paths and handles undefined", () => {
	const a = path.resolve("sessions", "a.jsonl");
	assert.equal(sameSessionFile(a, path.join("sessions", "..", "sessions", "a.jsonl")), true);
	assert.equal(sameSessionFile(a, undefined), false);
	assert.equal(sameSessionFile(undefined, undefined), false);
	if (process.platform === "win32") {
		assert.equal(sameSessionFile(a.toLowerCase(), a.toUpperCase()), true);
	}
});

test("readLastModel scans backwards, ignores message mentions and malformed lines, and refreshes on file change", () => {
	clearLastModelCache();
	const dir = mkdtempSync(path.join(tmpdir(), "lazy-panel-last-model-"));
	try {
		const file = path.join(dir, "session.jsonl");
		const header = JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-01-01T00:00:00.000Z", cwd: dir });
		const m1 = JSON.stringify({ type: "model_change", id: "e1", parentId: null, timestamp: "2026-01-01T00:00:01.000Z", provider: "a", modelId: "model-old" });
		const m2 = JSON.stringify({ type: "model_change", id: "e2", parentId: "e1", timestamp: "2026-01-01T00:00:02.000Z", provider: "a", modelId: "model-latest" });
		const decoy = JSON.stringify({
			type: "message",
			id: "e3",
			parentId: "e2",
			timestamp: "2026-01-01T00:00:03.000Z",
			message: { role: "user", content: 'talk about {"type":"model_change","modelId":"fake"}', timestamp: 1 },
		});
		writeFileSync(file, `${header}\n${m1}\n{malformed json\n${m2}\n${decoy}\n`);
		assert.equal(readLastModel(file), "model-latest");
		// Second call hits the cache without error
		assert.equal(readLastModel(file), "model-latest");

		// Appending a newer model_change invalidates the (mtimeMs, size) cache
		const m3 = JSON.stringify({ type: "model_change", id: "e4", parentId: "e3", timestamp: "2026-01-01T00:00:04.000Z", provider: "a", modelId: "model-next" });
		writeFileSync(file, `${header}\n${m1}\n${m2}\n${decoy}\n${m3}\n`);
		utimesSync(file, new Date(Date.now() + 2000), new Date(Date.now() + 2000));
		assert.equal(readLastModel(file), "model-next");

		// Session with no model_change returns undefined
		const empty = path.join(dir, "empty.jsonl");
		writeFileSync(empty, `${header}\n`);
		assert.equal(readLastModel(empty), undefined);
		assert.equal(readLastModel(path.join(dir, "missing.jsonl")), undefined);
	} finally {
		clearLastModelCache();
		rmSync(dir, { recursive: true, force: true });
	}
});
