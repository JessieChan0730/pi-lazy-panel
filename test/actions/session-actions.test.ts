/**
 * Enter actions against real session files in a temp directory:
 * `isEffectiveLeaf` (when Enter is a no-op), `resumeSession` (SESSIONS Enter)
 * and `restoreNode` (TREE Enter) with a recording stand-in for pi's command
 * context. Run with `npm test` (node --test via tsx).
 */

import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { SessionManager, CredentialSynchronizationError } from "@earendil-works/pi-coding-agent";
import type { CommandSpec } from "../../src/actions/external-command.ts";
import {
	cloneSession,
	type CompactContext,
	compactSession,
	CURRENT_SESSION_DELETE_ERROR,
	deleteSession,
	type ForkContext,
	forkSession,
	type NewSessionContext,
	newSession,
	renameSession,
	resumeSession,
} from "../../src/actions/session-actions.ts";
import {
	GH_NOT_INSTALLED,
	GH_NOT_LOGGED_IN,
	RADIUS_NOT_AUTHENTICATED,
	radiusAuthenticated,
	shareBearerToken,
	shareSession,
	shareViewerUrl,
} from "../../src/actions/share-actions.ts";
import {
	defaultExportName,
	exportSession,
	exportTarget,
	type ImportContext,
	importProblem,
	importSession,
} from "../../src/actions/transfer-actions.ts";
import { type RestoreContext, restoreNode } from "../../src/actions/tree-actions.ts";
import { checkRadiusApiKey, loginRadius, logoutRadius } from "../../src/actions/radius-auth.ts";
import { EXTENSION_ID, SPINNER_FRAMES } from "../../src/constants.ts";
import { loadForkPoints, loadLastReply, loadSessionInfo } from "../../src/data/content.ts";
import { isEffectiveLeaf } from "../../src/data/tree.ts";
import { initI18n } from "../../src/i18n/index.ts";
import { expandHome, resolveUserPath, stripQuotes } from "../../src/utils/paths.ts";
import { sessionInfoRows } from "../../src/ui/widgets/session-info-dialog.ts";

// 恢复 / 摘要进度这类会话操作会经 t() 输出文案，测试统一按英文界面断言。
initI18n("en");

type AnyMessage = Parameters<SessionManager["appendMessage"]>[0];

function userMessage(text: string, timestamp: number): AnyMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp } as unknown as AnyMessage;
}

function assistantMessage(text: string, timestamp: number): AnyMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "x",
		provider: "x",
		model: "x",
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		stopReason: "stop",
		timestamp,
	} as unknown as AnyMessage;
}

/** A persisted session: user u1 → assistant a1 → label on a1 (so the raw leaf is a bookkeeping entry). */
function makeSession(dir: string) {
	const manager = SessionManager.create(dir, dir);
	const u1 = manager.appendMessage(userMessage("hello", 1));
	const a1 = manager.appendMessage(assistantMessage("hi", 2));
	const labelId = manager.appendLabelChange(a1, "ckpt");
	const file = manager.getSessionFile();
	assert.ok(file);
	return { manager, file, u1, a1, labelId };
}

function tempDir(t: { after: (fn: () => void) => void }): string {
	const dir = mkdtempSync(join(tmpdir(), "lazy-panel-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

interface FakeCtxOptions {
	/** Whether pi is idle; `abort()` flips it back to idle. */
	idle?: boolean;
	cancelSwitch?: boolean;
	cancelNavigate?: boolean;
	cancelFork?: boolean;
	cancelNew?: boolean;
	/** Make `navigateTree` of the replacement context throw with this message. */
	nextNavigateError?: string;
	/** Make `compact` of the old ctx fail (calls onError with this message). */
	compactError?: string;
	/** Make `compact` of the replacement ctx fail (calls onError with this message). */
	nextCompactError?: string;
}

/** Recording stand-in for pi's command context (and the replacement context handed to `withSession`). */
function fakeCtx(sessionManager: SessionManager, opts: FakeCtxOptions = {}) {
	let idle = opts.idle ?? true;
	const log: string[] = [];
	const switches: Array<{ file: string; withSession: boolean }> = [];
	const navigations: Array<{ entryId: string; options: unknown }> = [];
	const nextNavigations: Array<{ entryId: string; options: unknown }> = [];
	const notifies: Array<[string, string | undefined]> = [];
	/** fork calls on the old ctx / on the replacement ctx handed to withSession. */
	const forks: Array<{ entryId: string; position: string | undefined }> = [];
	const nextForks: Array<{ entryId: string; position: string | undefined }> = [];
	/** newSession calls: the names the setup callback would write ([] when no setup). */
	const newSessions: Array<{ hadSetup: boolean; appended: string[] }> = [];
	/** `compact` calls: the customInstructions on the old ctx / on the replacement ctx. */
	const compacts: Array<string | undefined> = [];
	const nextCompacts: Array<string | undefined> = [];
	/** `ui.setStatus` calls: `[key, text]` on the old ctx, `["next:" + key, text]` on the replacement ctx. */
	const statuses: Array<[string, string | undefined]> = [];
	// 切换后 pi 给 withSession 的是绑定到新会话的另一个 ctx；这里用单独的记录器区分它和旧 ctx。
	const next = {
		isIdle: () => true,
		abort: () => log.push("next.abort"),
		waitForIdle: async () => void log.push("next.wait"),
		navigateTree: async (entryId: string, options: unknown) => {
			nextNavigations.push({ entryId, options });
			if (opts.nextNavigateError) throw new Error(opts.nextNavigateError);
			return { cancelled: false };
		},
		fork: async (entryId: string, options?: { position?: string }) => {
			nextForks.push({ entryId, position: options?.position });
			return { cancelled: opts.cancelFork ?? false };
		},
		compact: (options?: { customInstructions?: string; onComplete?: (r: unknown) => void; onError?: (e: Error) => void }) => {
			nextCompacts.push(options?.customInstructions);
			if (opts.nextCompactError) options?.onError?.(new Error(opts.nextCompactError));
			else options?.onComplete?.({});
		},
		ui: {
			notify: (msg: string, level?: string) => void notifies.push([msg, level]),
			setStatus: (key: string, text: string | undefined) => void statuses.push([`next:${key}`, text]),
		},
	};
	const ctx = {
		sessionManager,
		isIdle: () => idle,
		abort: () => {
			log.push("abort");
			idle = true;
		},
		waitForIdle: async () => void log.push("wait"),
		navigateTree: async (entryId: string, options: unknown) => {
			log.push("navigate");
			navigations.push({ entryId, options });
			return { cancelled: opts.cancelNavigate ?? false };
		},
		fork: async (entryId: string, options?: { position?: string }) => {
			log.push("fork");
			forks.push({ entryId, position: options?.position });
			return { cancelled: opts.cancelFork ?? false };
		},
		newSession: async (options?: { setup?: (sm: unknown) => Promise<void> }) => {
			log.push("new");
			const appended: string[] = [];
			await options?.setup?.({ appendSessionInfo: (n: string) => void appended.push(n) } as never);
			newSessions.push({ hadSetup: options?.setup !== undefined, appended });
			return { cancelled: opts.cancelNew ?? false };
		},
		switchSession: async (file: string, options?: { withSession?: (c: unknown) => Promise<void> }) => {
			log.push("switch");
			switches.push({ file, withSession: options?.withSession !== undefined });
			if (opts.cancelSwitch) return { cancelled: true };
			await options?.withSession?.(next as never);
			return { cancelled: false };
		},
		compact: (options?: { customInstructions?: string; onComplete?: (r: unknown) => void; onError?: (e: Error) => void }) => {
			log.push("compact");
			compacts.push(options?.customInstructions);
			if (opts.compactError) options?.onError?.(new Error(opts.compactError));
			else options?.onComplete?.({});
		},
		ui: {
			notify: (msg: string, level?: string) => void notifies.push([`old:${msg}`, level]),
			setStatus: (key: string, text: string | undefined) => void statuses.push([key, text]),
		},
	} as unknown as RestoreContext & NewSessionContext & ForkContext & CompactContext;
	return { ctx, log, switches, navigations, nextNavigations, notifies, statuses, forks, nextForks, newSessions, compacts, nextCompacts };
}

test("isEffectiveLeaf: the leaf itself, or a non-user entry followed only by bookkeeping entries", (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	const m = SessionManager.open(s.file);
	assert.equal(m.getLeafId(), s.labelId);
	assert.equal(isEffectiveLeaf(m, s.labelId), true, "the raw leaf");
	assert.equal(isEffectiveLeaf(m, s.a1), true, "last message with only a label after it");
	assert.equal(isEffectiveLeaf(m, s.u1), false, "user messages restore into the editor, never a no-op");
	assert.equal(isEffectiveLeaf(m, "nope"), false);

	// model / thinking changes and session_info are bookkeeping too
	m.appendModelChange("p", "m2");
	m.appendThinkingLevelChange("high");
	m.appendSessionInfo("named");
	assert.equal(isEffectiveLeaf(m, s.a1), true);

	// a later message makes a1 an interior node
	const u2 = m.appendMessage(userMessage("more", 3));
	const a2 = m.appendMessage(assistantMessage("sure", 4));
	assert.equal(isEffectiveLeaf(m, s.a1), false);
	assert.equal(isEffectiveLeaf(m, a2), true);
	assert.equal(isEffectiveLeaf(m, u2), false);

	// a compaction after a2 changes what the model sees, so restoring to a2 is not a no-op
	m.appendCompaction("summary", u2, 10);
	assert.equal(isEffectiveLeaf(m, a2), false);

	// entries on another branch never count
	m.branch(s.u1);
	const a3 = m.appendMessage(assistantMessage("alt", 5));
	assert.equal(isEffectiveLeaf(m, a3), true);
	assert.equal(isEffectiveLeaf(m, a2), false);
});

/** Write a child session file whose header points at `parentFile` (what /fork / /clone persist). */
function writeChildSession(dir: string, parentFile: string): string {
	const iso = new Date().toISOString();
	const header = { type: "session", version: 3, id: "01a0-child", timestamp: iso, cwd: dir, parentSession: parentFile };
	const message = {
		type: "message",
		id: "cccc1111",
		parentId: null,
		timestamp: iso,
		message: { role: "user", content: [{ type: "text", text: "child hello" }], timestamp: 1 },
	};
	const file = join(dir, `child_${basename(parentFile)}`);
	writeFileSync(file, `${JSON.stringify(header)}\n${JSON.stringify(message)}\n`);
	return file;
}

test("loadSessionInfo: a forked child carries its source session, and the Source row shows the source's name", async (t) => {
	const dir = tempDir(t);
	const parent = makeSession(dir);
	parent.manager.appendSessionInfo("Parent chat");
	const childFile = writeChildSession(dir, parent.file);

	const info = await loadSessionInfo(childFile);
	assert.ok(info);
	assert.equal(info.parentPath, parent.file);
	assert.equal(info.parentName, "Parent chat");
	assert.deepEqual(
		sessionInfoRows(info).find(([label]) => label === "Source"),
		["Source", "Parent chat"],
	);
});

test("loadSessionInfo: falls back to the source's first message when it has no name", async (t) => {
	const dir = tempDir(t);
	const parent = makeSession(dir); // u1 = "hello", no /name set
	const info = await loadSessionInfo(writeChildSession(dir, parent.file));
	assert.ok(info);
	assert.equal(info.parentName, "hello");
});

test("loadSessionInfo: keeps the source path but drops the name when the source file is gone", async (t) => {
	const dir = tempDir(t);
	const parent = makeSession(dir);
	const childFile = writeChildSession(dir, parent.file);
	rmSync(parent.file); // source deleted after the fork

	const info = await loadSessionInfo(childFile);
	assert.ok(info);
	assert.equal(info.parentPath, parent.file);
	assert.equal(info.parentName, undefined);
});

test("loadSessionInfo: a session with no parent has no Source row", async (t) => {
	const dir = tempDir(t);
	const info = await loadSessionInfo(makeSession(dir).file);
	assert.ok(info);
	assert.equal(info.parentPath, undefined);
	assert.equal(
		sessionInfoRows(info).some(([label]) => label === "Source"),
		false,
	);
});

test("resumeSession: no-op for the current session, switchSession for others, errors before pi tears anything down", async (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	const other = makeSession(mkdtempSync(join(dir, "other-")));

	const current = fakeCtx(SessionManager.open(s.file));
	assert.equal(await resumeSession(current.ctx, s.file), "unchanged");
	assert.deepEqual(current.switches, []);

	assert.equal(await resumeSession(current.ctx, other.file), "switched");
	assert.deepEqual(current.switches, [{ file: other.file, withSession: false }]);

	await assert.rejects(resumeSession(current.ctx, join(dir, "missing.jsonl")), /session file not found/);
	assert.equal(current.switches.length, 1, "a missing file never reaches switchSession");

	const cancelling = fakeCtx(SessionManager.open(s.file), { cancelSwitch: true });
	await assert.rejects(resumeSession(cancelling.ctx, other.file), /cancelled/);
});

test("restoreNode in the current session: navigateTree without a summary, aborting a running response first", async (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);

	// cursor on the effective leaf (a1, label after it): nothing to do
	const idle = fakeCtx(SessionManager.open(s.file));
	assert.equal(await restoreNode(idle.ctx, s.file, s.a1), "unchanged");
	assert.deepEqual(idle.log, []);

	// earlier node: navigate in place, no switch, no abort while idle
	assert.equal(await restoreNode(idle.ctx, s.file, s.u1), "restored");
	assert.deepEqual(idle.log, ["navigate"]);
	assert.deepEqual(idle.navigations, [{ entryId: s.u1, options: { summarize: false } }]);
	assert.deepEqual(idle.switches, []);

	// pi still streaming: abort → wait for idle → navigate (like the built-in /tree)
	const busy = fakeCtx(SessionManager.open(s.file), { idle: false });
	assert.equal(await restoreNode(busy.ctx, s.file, s.u1), "restored");
	assert.deepEqual(busy.log, ["abort", "wait", "navigate"]);

	// unknown entry / cancelled navigation are reported, nothing else happens
	await assert.rejects(restoreNode(idle.ctx, s.file, "nope"), /not found/);
	const cancelled = fakeCtx(SessionManager.open(s.file), { cancelNavigate: true });
	await assert.rejects(restoreNode(cancelled.ctx, s.file, s.u1), /cancelled/);
});

test("restoreNode in another session: switch first, then navigate with the replacement context", async (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	const other = makeSession(mkdtempSync(join(dir, "other-")));
	const ctx = fakeCtx(SessionManager.open(s.file));

	// the other session's effective leaf: plain switch, no restore
	assert.equal(await restoreNode(ctx.ctx, other.file, other.a1), "switched");
	assert.deepEqual(ctx.switches, [{ file: other.file, withSession: false }]);
	assert.deepEqual(ctx.nextNavigations, []);

	// an earlier node: navigate inside withSession, on the new ctx only
	assert.equal(await restoreNode(ctx.ctx, other.file, other.u1), "restored");
	assert.deepEqual(ctx.switches.at(-1), { file: other.file, withSession: true });
	assert.deepEqual(ctx.nextNavigations, [{ entryId: other.u1, options: { summarize: false } }]);
	assert.deepEqual(ctx.navigations, [], "the stale pre-switch ctx must not be used");
	assert.deepEqual(ctx.notifies, []);

	// pre-flight failures never switch
	await assert.rejects(restoreNode(ctx.ctx, other.file, "nope"), /not found/);
	await assert.rejects(restoreNode(ctx.ctx, join(dir, "missing.jsonl"), other.u1), /not found/);
	assert.equal(ctx.switches.length, 2);

	// navigation failing after the switch: reported in the new session, outcome is the switch that did happen
	const failing = fakeCtx(SessionManager.open(s.file), { nextNavigateError: "boom" });
	assert.equal(await restoreNode(failing.ctx, other.file, other.u1), "switched");
	assert.deepEqual(failing.notifies, [["restore failed: boom", "error"]]);
});

test("restoreNode passes the summary choice through to navigateTree and shows progress in pi's footer meanwhile", async (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	const other = makeSession(mkdtempSync(join(dir, "other-")));
	const ctx = fakeCtx(SessionManager.open(s.file));

	// current session: Summarize / Summarize with custom prompt; customInstructions only when given
	assert.equal(await restoreNode(ctx.ctx, s.file, s.u1, { summarize: true }), "restored");
	assert.equal(await restoreNode(ctx.ctx, s.file, s.u1, { summarize: true, customInstructions: "focus on x" }), "restored");
	assert.equal(await restoreNode(ctx.ctx, s.file, s.u1, { summarize: false }), "restored");
	assert.deepEqual(
		ctx.navigations.map((n) => n.options),
		[{ summarize: true }, { summarize: true, customInstructions: "focus on x" }, { summarize: false }],
	);
	// the panel is hidden while pi writes the summary, so the progress goes to pi's own footer and is cleared afterwards
	assert.deepEqual(ctx.statuses, [
		["lazy-panel", "summarizing branch…"],
		["lazy-panel", undefined],
		["lazy-panel", "summarizing branch…"],
		["lazy-panel", undefined],
	]);

	// other session: the choice travels into withSession and the status goes to the replacement ctx
	assert.equal(await restoreNode(ctx.ctx, other.file, other.u1, { summarize: true, customInstructions: "short" }), "restored");
	assert.deepEqual(ctx.nextNavigations, [{ entryId: other.u1, options: { summarize: true, customInstructions: "short" } }]);
	assert.deepEqual(ctx.statuses.slice(4), [
		["next:lazy-panel", "summarizing branch…"],
		["next:lazy-panel", undefined],
	]);

	// the effective leaf never navigates, whatever the choice
	assert.equal(await restoreNode(ctx.ctx, s.file, s.a1, { summarize: true }), "unchanged");
	assert.equal(ctx.navigations.length, 3);

	// a cancelled summary (aborted, or vetoed by an extension) is reported and the status is still cleared
	const cancelled = fakeCtx(SessionManager.open(s.file), { cancelNavigate: true });
	await assert.rejects(restoreNode(cancelled.ctx, s.file, s.u1, { summarize: true }), /branch summary cancelled/);
	assert.deepEqual(cancelled.statuses.at(-1), ["lazy-panel", undefined]);
});

/** The first footer status a spinner writes: a rotating frame followed by the text. */
function isSpinnerStart(status: [string, string | undefined] | undefined, key: string, text: string): boolean {
	if (!status || status[0] !== key || status[1] === undefined) return false;
	return status[1].includes(text) && SPINNER_FRAMES.some((frame) => status[1]?.startsWith(frame));
}

test("compactSession: compacts the current session in place, showing a spinner in pi's footer", async (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	const ctx = fakeCtx(SessionManager.open(s.file));

	// no instructions: compact with pi's default, no switch, outcome "compacted"
	assert.equal(await compactSession(ctx.ctx, s.file), "compacted");
	assert.deepEqual(ctx.compacts, [undefined]);
	assert.deepEqual(ctx.switches, [], "the current session is compacted in place, never switched");
	// the panel is hidden meanwhile, so progress goes to pi's own footer and is cleared afterwards
	assert.ok(isSpinnerStart(ctx.statuses[0], EXTENSION_ID, "compacting conversation…"), "spinner starts on pi's footer");
	assert.deepEqual(ctx.statuses.at(-1), [EXTENSION_ID, undefined], "status is cleared when done");

	// custom instructions travel through to ctx.compact
	assert.equal(await compactSession(ctx.ctx, s.file, "focus on the API changes"), "compacted");
	assert.deepEqual(ctx.compacts, [undefined, "focus on the API changes"]);
});

test("compactSession: a failed compaction rejects and still clears the footer", async (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	const failing = fakeCtx(SessionManager.open(s.file), { compactError: "No model available for summarization" });

	await assert.rejects(compactSession(failing.ctx, s.file), /No model available/);
	assert.deepEqual(failing.statuses.at(-1), [EXTENSION_ID, undefined], "the spinner is cleared even on failure");
});

test("compactSession in another session: switch first, then compact with the replacement context", async (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	const other = makeSession(mkdtempSync(join(dir, "other-")));
	const ctx = fakeCtx(SessionManager.open(s.file));

	// switch into the other session (that is what "enter the conversation" means), then compact it there
	assert.equal(await compactSession(ctx.ctx, other.file, "keep it short"), "switched");
	assert.deepEqual(ctx.switches, [{ file: other.file, withSession: true }]);
	assert.deepEqual(ctx.nextCompacts, ["keep it short"], "compaction runs on the replacement ctx");
	assert.deepEqual(ctx.compacts, [], "the stale pre-switch ctx must not be used");
	// the panel is gone after the switch, so the spinner goes to the replacement ctx's footer
	assert.ok(isSpinnerStart(ctx.statuses[0], `next:${EXTENSION_ID}`, "compacting conversation…"));
	assert.deepEqual(ctx.statuses.at(-1), [`next:${EXTENSION_ID}`, undefined]);

	// a missing file is rejected before pi tears anything down
	await assert.rejects(compactSession(ctx.ctx, join(dir, "missing.jsonl")), /session file not found/);
	assert.equal(ctx.switches.length, 1);

	// compaction failing after the switch is reported in the new session, and the outcome is the switch that did happen
	const failing = fakeCtx(SessionManager.open(s.file), { nextCompactError: "boom" });
	assert.equal(await compactSession(failing.ctx, other.file), "switched");
	assert.deepEqual(failing.notifies, [["compact failed: boom", "error"]]);
	assert.deepEqual(failing.statuses.at(-1), [`next:${EXTENSION_ID}`, undefined]);
});

/** A `trash` command that certainly does not exist, so the tests never touch the real system trash. */
const NO_TRASH = { trash: { command: "lazy-panel-no-such-trash-command", args: [] } };

test("deleteSession: refuses the current session, falls back to unlink when trash is unavailable, reports missing files", async (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	const other = makeSession(mkdtempSync(join(dir, "other-")));
	const ctx = { sessionManager: SessionManager.open(s.file) };

	// the session pi has open is never deleted (pi's /resume wording)
	await assert.rejects(deleteSession(ctx, s.file, NO_TRASH), new RegExp(CURRENT_SESSION_DELETE_ERROR));
	assert.ok(existsSync(s.file));

	// trash cannot be spawned → unlink, and the caller learns which one did it
	assert.equal(await deleteSession(ctx, other.file, NO_TRASH), "unlink");
	assert.equal(existsSync(other.file), false);

	// gone already: reported, nothing thrown from unlink
	await assert.rejects(deleteSession(ctx, other.file, NO_TRASH), /session file not found/);
	await assert.rejects(deleteSession(ctx, join(dir, "missing.jsonl"), NO_TRASH), /session file not found/);
});

test("deleteSession: a trash command that removes the file counts as trash", async (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	const other = makeSession(mkdtempSync(join(dir, "other-")));
	const ctx = { sessionManager: SessionManager.open(s.file) };
	// `node fake-trash.cjs` stands in for the trash CLI: it deletes its argument like a real one would move it away.
	// 交给 actions 的是 CommandSpec（node + 脚本），Windows 上不需要 .cmd 包装（Node 不开 shell 起不了 .cmd）。
	const trash = fakeProgram(dir, "fake-trash", "require('node:fs').unlinkSync(process.argv[2]);\n");
	assert.equal(await deleteSession(ctx, other.file, { trash: { command: trash.command, args: trash.args.slice(0, 1) } }), "trash");
	assert.equal(existsSync(other.file), false);
});

test("renameSession: pi.setSessionName for the current session, a session_info entry in the file for others, empty clears", async (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	const other = makeSession(mkdtempSync(join(dir, "other-")));
	const names: string[] = [];
	const pi = { setSessionName: (name: string) => void names.push(name) };
	const ctx = { sessionManager: SessionManager.open(s.file) };

	// current session: pi keeps its in-memory manager in sync itself
	await renameSession(pi, ctx, s.file, "  Refactor auth  ");
	assert.deepEqual(names, ["Refactor auth"]);
	assert.equal(SessionManager.open(s.file).getSessionName(), undefined, "the file is pi's job for the current session");

	// other session: appended to its file, visible to the next open
	await renameSession(pi, ctx, other.file, "Notes");
	assert.equal(SessionManager.open(other.file).getSessionName(), "Notes");
	assert.deepEqual(names, ["Refactor auth"]);
	// empty clears the name (pi's getSessionName treats an empty session_info as none)
	await renameSession(pi, ctx, other.file, "   ");
	assert.equal(SessionManager.open(other.file).getSessionName(), undefined);
	await renameSession(pi, ctx, s.file, "");
	assert.deepEqual(names, ["Refactor auth", ""]);

	await assert.rejects(renameSession(pi, ctx, join(dir, "missing.jsonl"), "x"), /session file not found/);
});

test("loadForkPoints: every user message in the file, in order, collapsed to one line (what /fork's selector lists)", async (t) => {
	const dir = tempDir(t);
	const manager = SessionManager.create(dir, dir);
	const u1 = manager.appendMessage(userMessage("first  question\nsecond line", 1));
	manager.appendMessage(assistantMessage("an answer", 2));
	const u2 = manager.appendMessage(userMessage("follow up", 3));
	manager.appendMessage(assistantMessage("another answer", 4));
	const file = manager.getSessionFile();
	assert.ok(file);

	assert.deepEqual(await loadForkPoints(file), [
		{ entryId: u1, text: "first question second line" },
		{ entryId: u2, text: "follow up" },
	]);

	// a session with no user messages has nothing to fork from
	const empty = SessionManager.create(mkdtempSync(join(dir, "empty-")), dir);
	empty.appendMessage(assistantMessage("system talking to itself", 1));
	const emptyFile = empty.getSessionFile();
	assert.ok(emptyFile);
	assert.deepEqual(await loadForkPoints(emptyFile), []);
});

test("loadLastReply: text of the last assistant message on the active branch (undefined when there is none)", async (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	assert.equal(await loadLastReply(s.file), "hi");

	// no assistant message yet
	const bare = SessionManager.create(mkdtempSync(join(dir, "bare-")), dir);
	bare.appendMessage(userMessage("hello?", 1));
	const bareFile = bare.getSessionFile();
	assert.ok(bareFile);
	assert.equal(await loadLastReply(bareFile), undefined);

	// follows the active branch: after branching from u1, the alt reply is the last one
	const m = SessionManager.open(s.file);
	m.branch(s.u1);
	m.appendMessage(assistantMessage("alternative reply", 5));
	assert.equal(await loadLastReply(s.file), "alternative reply");
});

test("loadLastReply copies what pi's /copy copies: only the text parts, textless replies of unfinished turns skipped", async (t) => {
	const dir = tempDir(t);
	const manager = SessionManager.create(dir, dir);
	manager.appendMessage(userMessage("q", 1));
	manager.appendMessage(assistantMessage("earlier answer", 2));
	// an aborted reply with no content is skipped (pi's getLastAssistantText)
	manager.appendMessage({ ...(assistantMessage("", 3) as object), content: [], stopReason: "aborted" } as unknown as AnyMessage);
	const file = manager.getSessionFile();
	assert.ok(file);
	assert.equal(await loadLastReply(file), "earlier answer");

	// text parts are joined as-is (tool calls and thinking are not copied), then trimmed
	manager.appendMessage({
		...(assistantMessage("", 4) as object),
		content: [
			{ type: "thinking", thinking: "hmm" },
			{ type: "text", text: " Part one." },
			{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "ls" } },
			{ type: "text", text: " Part two. " },
		],
	} as unknown as AnyMessage);
	assert.equal(await loadLastReply(file), "Part one. Part two.");

	// pi 1.6 (#12119): a turn that did not end normally and left no text is skipped, so Esc during a
	// tool call or a provider error still copies the previous answer.
	manager.appendMessage({
		...(assistantMessage("", 5) as object),
		content: [{ type: "toolCall", id: "t2", name: "bash", arguments: { command: "pwd" } }],
		stopReason: "toolUse",
	} as unknown as AnyMessage);
	assert.equal(await loadLastReply(file), "Part one. Part two.");
	manager.appendMessage({ ...(assistantMessage("", 6) as object), content: [], stopReason: "error", errorMessage: "boom" } as unknown as AnyMessage);
	assert.equal(await loadLastReply(file), "Part one. Part two.");
	// whitespace is not text
	manager.appendMessage({ ...(assistantMessage("  \n", 7) as object), stopReason: "aborted" } as unknown as AnyMessage);
	assert.equal(await loadLastReply(file), "Part one. Part two.");

	// an aborted reply that already wrote some text is the last reply
	manager.appendMessage({ ...(assistantMessage("half an ans", 8) as object), stopReason: "aborted" } as unknown as AnyMessage);
	assert.equal(await loadLastReply(file), "half an ans");

	// a reply that ended normally stays the last reply even without text: nothing to copy, no fallback
	manager.appendMessage({ ...(assistantMessage("", 9) as object), content: [{ type: "thinking", thinking: "…" }] } as unknown as AnyMessage);
	assert.equal(await loadLastReply(file), undefined);
});

test("loadForkPoints lists only user messages that have text (pi's selector skips image-only ones)", async (t) => {
	const dir = tempDir(t);
	const manager = SessionManager.create(dir, dir);
	manager.appendMessage({ role: "user", content: [{ type: "image", data: "", mimeType: "image/png" }], timestamp: 1 } as unknown as AnyMessage);
	const u2 = manager.appendMessage({
		role: "user",
		content: [{ type: "image", data: "", mimeType: "image/png" }, { type: "text", text: "what is this?" }],
		timestamp: 2,
	} as unknown as AnyMessage);
	manager.appendMessage(assistantMessage("a cat", 3));
	const file = manager.getSessionFile();
	assert.ok(file);
	assert.deepEqual(await loadForkPoints(file), [{ entryId: u2, text: "what is this?" }]);
});

test("newSession: appends the trimmed name only when non-empty, otherwise no setup", async (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	const ctx = fakeCtx(SessionManager.open(s.file));

	assert.equal(await newSession(ctx.ctx, "  My chat  "), "switched");
	assert.equal(await newSession(ctx.ctx, "   "), "switched");
	assert.deepEqual(ctx.newSessions, [
		{ hadSetup: true, appended: ["My chat"] },
		{ hadSetup: false, appended: [] },
	]);

	const cancelling = fakeCtx(SessionManager.open(s.file), { cancelNew: true });
	await assert.rejects(newSession(cancelling.ctx, "x"), /cancelled/);
});

test("forkSession: current session forks before the entry in place; other sessions switch first and fork on the new ctx", async (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	const other = makeSession(mkdtempSync(join(dir, "other-")));

	// current session: fork in place (pi's own fork wrapper puts the prompt back into the editor)
	const current = fakeCtx(SessionManager.open(s.file));
	assert.equal(await forkSession(current.ctx, s.file, s.u1), "switched");
	assert.deepEqual(current.forks, [{ entryId: s.u1, position: "before" }]);
	assert.deepEqual(current.switches, []);

	// other session: switch first, then fork on the replacement ctx
	const cross = fakeCtx(SessionManager.open(s.file));
	assert.equal(await forkSession(cross.ctx, other.file, other.u1), "switched");
	assert.deepEqual(cross.switches, [{ file: other.file, withSession: true }]);
	assert.deepEqual(cross.nextForks, [{ entryId: other.u1, position: "before" }]);
	assert.deepEqual(cross.forks, [], "the stale pre-switch ctx must not fork");

	// pi / an extension cancelling the fork surfaces as an error (current session, panel still up)
	const cancelling = fakeCtx(SessionManager.open(s.file), { cancelFork: true });
	await assert.rejects(forkSession(cancelling.ctx, s.file, s.u1), /cancelled/);
});

test("forkSession / cloneSession refuse up front what pi's fork would throw on (pi exits the process on those)", async (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	const other = makeSession(mkdtempSync(join(dir, "other-")));
	const ctx = fakeCtx(SessionManager.open(s.file));

	// unknown entry, in the current session and in another one
	await assert.rejects(forkSession(ctx.ctx, s.file, "nope"), /not found/);
	await assert.rejects(forkSession(ctx.ctx, other.file, "nope"), /not found/);
	// "before" only works on a user message (pi: "Invalid entry ID for forking")
	await assert.rejects(forkSession(ctx.ctx, s.file, s.a1), /user message/);
	await assert.rejects(forkSession(ctx.ctx, other.file, other.a1), /user message/);
	// a file that is gone
	await assert.rejects(forkSession(ctx.ctx, join(dir, "missing.jsonl"), s.u1), /session file not found/);
	await assert.rejects(cloneSession(ctx.ctx, join(dir, "missing.jsonl")), /session file not found/);

	// a session whose working directory no longer exists (the fork would be re-created there)
	const gone = SessionManager.create(join(dir, "deleted-project"), mkdtempSync(join(dir, "gone-")));
	const gu1 = gone.appendMessage(userMessage("hello", 1));
	gone.appendMessage(assistantMessage("hi", 2));
	const goneFile = gone.getSessionFile();
	assert.ok(goneFile);
	await assert.rejects(forkSession(ctx.ctx, goneFile, gu1), /folder no longer exists/);
	await assert.rejects(cloneSession(ctx.ctx, goneFile), /folder no longer exists/);

	// none of the refusals reached pi
	assert.deepEqual(ctx.forks, []);
	assert.deepEqual(ctx.switches, []);
});

test("cloneSession: forks the active leaf with position 'at', switching first for other sessions", async (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	const other = makeSession(mkdtempSync(join(dir, "other-")));

	// current session: clone the active branch (leaf = the label entry)
	const current = fakeCtx(SessionManager.open(s.file));
	assert.equal(await cloneSession(current.ctx, s.file), "switched");
	assert.deepEqual(current.forks, [{ entryId: s.labelId, position: "at" }]);

	// other session: switch first, then clone on the replacement ctx
	const cross = fakeCtx(SessionManager.open(s.file));
	assert.equal(await cloneSession(cross.ctx, other.file), "switched");
	assert.deepEqual(cross.switches, [{ file: other.file, withSession: true }]);
	assert.deepEqual(cross.nextForks, [{ entryId: other.labelId, position: "at" }]);

	// a session with no entries yet has no leaf to clone
	const empty = SessionManager.create(mkdtempSync(join(dir, "empty-")), dir);
	const emptyFile = empty.getSessionFile();
	assert.ok(emptyFile);
	const bare = fakeCtx(empty); // its own manager, so isCurrentSession is true and we read its (null) leaf
	await assert.rejects(cloneSession(bare.ctx, emptyFile), /nothing to clone/);
});

/** Lines of a JSONL file, parsed. */
function readJsonl(file: string): Array<Record<string, unknown>> {
	return readFileSync(file, "utf-8")
		.split("\n")
		.filter((line) => line.trim())
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

/**
 * A stand-in program run as `node <script> <mode>`: the tests hand it to the
 * actions as a CommandSpec, so no shell / .cmd wrapper is needed on Windows.
 */
function fakeProgram(dir: string, name: string, source: string, mode = ""): CommandSpec {
	const script = join(dir, `${name}.cjs`);
	writeFileSync(script, source);
	return { command: process.execPath, args: mode ? [script, mode] : [script, "ok"] };
}

/** Fake `pi --export <file> <out>`: writes the arguments into <out>; mode "fail" exits like pi does on an error. */
const FAKE_PI = `const [mode, flag, file, out] = process.argv.slice(2);
if (mode === "fail") { console.error("Error: File not found: " + file); process.exit(1); }
require("node:fs").writeFileSync(out, "<html>" + JSON.stringify([flag, file]) + "</html>");
console.log("Exported to: " + out);
`;

/** Fake gh: mode "logged-out" fails auth, "gist-fail" fails creating the gist; otherwise prints a gist URL. */
const FAKE_GH = `const [mode, ...args] = process.argv.slice(2);
const fs = require("node:fs");
if (args[0] === "auth") process.exit(mode === "logged-out" ? 1 : 0);
if (args[0] === "gist") {
	if (mode === "gist-fail") { console.error("HTTP 401: Bad credentials"); process.exit(1); }
	const file = args[args.length - 1];
	fs.writeFileSync(process.env.LAZY_PANEL_GH_LOG, JSON.stringify({ args, html: fs.readFileSync(file, "utf-8") }));
	console.error("- Creating gist session.html");
	console.log("https://gist.github.com/someone/abc123def");
	process.exit(0);
}
process.exit(2);
`;

/** A `fetch` stand-in: records each request and answers with `body` at `status`. */
function fakeFetch(status: number, body: unknown) {
	const calls: Array<{ url: URL; init: RequestInit }> = [];
	const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
		calls.push({ url: new URL(input instanceof Request ? input.url : String(input)), init: init ?? {} });
		return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	}) as typeof fetch;
	return { fetcher, calls };
}

/** Radius credential stand-in for `ShareAuthSource`. */
function radiusAuth(token: string | undefined): { getProviderAuth: () => Promise<{ auth: { apiKey: string } } | undefined> } {
	return { getProviderAuth: async () => (token ? { auth: { apiKey: token } } : undefined) };
}

function parseNdjson(body: RequestInit["body"]): Array<Record<string, unknown>> {
	return String(body)
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Record<string, unknown>);
}

test("paths: quotes stripped, ~ expanded on every platform, relative paths resolved against the cwd", () => {
	assert.equal(stripQuotes('"C:\\My Files\\a.jsonl"'), "C:\\My Files\\a.jsonl");
	assert.equal(stripQuotes("'a b'"), "a b");
	assert.equal(stripQuotes('"unbalanced'), '"unbalanced');
	assert.equal(expandHome("~"), homedir());
	assert.equal(expandHome("~/x/y.html"), join(homedir(), "x/y.html"));
	assert.equal(expandHome("~\\x"), join(homedir(), "x"));
	assert.equal(expandHome("a~/b"), "a~/b");
	const cwd = join(tmpdir(), "work");
	assert.equal(resolveUserPath(cwd, "  out/a.html "), join(cwd, "out", "a.html"));
	assert.equal(resolveUserPath(cwd, "~/a.jsonl"), join(homedir(), "a.jsonl"));
	assert.equal(resolveUserPath(cwd, "   "), "");
});

test("exportTarget: blank = pi's default name in the cwd, folders get the default name inside, existing files are flagged", (t) => {
	const dir = tempDir(t);
	const file = join(dir, "2026-09-23T10-00-00-000Z_abc.jsonl");
	const html = `pi-session-${basename(file, ".jsonl")}.html`;
	assert.equal(defaultExportName(file, "html"), html);
	assert.equal(defaultExportName(file, "jsonl", new Date("2026-09-23T10:20:30.456Z")), "session-2026-09-23T10-20-30-456Z.jsonl");

	assert.deepEqual(exportTarget(dir, file, "html", ""), { path: join(dir, html), exists: false });
	// an existing folder, and a not-yet-existing one typed with a trailing separator
	mkdirSync(join(dir, "out"));
	assert.equal(exportTarget(dir, file, "html", "out").path, join(dir, "out", html));
	assert.equal(exportTarget(dir, file, "html", "new-folder/").path, join(dir, "new-folder", html));
	// a plain file path is taken as is; an existing one is flagged so the panel asks before overwriting
	assert.deepEqual(exportTarget(dir, file, "jsonl", "copy.jsonl"), { path: join(dir, "copy.jsonl"), exists: false });
	writeFileSync(join(dir, "copy.jsonl"), "x");
	assert.equal(exportTarget(dir, file, "jsonl", '"copy.jsonl"').exists, true);
});

test("exportTarget flags paths that cannot be written before anything is tried; a missing folder is fine", (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	// folders are created on export, so a path through folders that do not exist yet is no problem
	assert.equal(exportTarget(dir, s.file, "html", "new/deeper/out.html").problem, undefined);
	assert.equal(exportTarget(dir, s.file, "jsonl", "copy.jsonl").problem, undefined);
	// the session being exported (a JSONL export keeps one branch: it would lose data)
	assert.equal(exportTarget(dir, s.file, "jsonl", s.file).problem, "session-file");
	// a file where a folder is needed, also further up the path
	writeFileSync(join(dir, "plain.txt"), "x");
	assert.equal(exportTarget(dir, s.file, "html", "plain.txt/out.html").problem, "not-directory");
	assert.equal(exportTarget(dir, s.file, "html", "plain.txt/a/b/out.html").problem, "not-directory");
	// 只读目录：Windows 的 W_OK 只看只读属性、root 不受权限位限制，这两种情况下没法造出来。
	if (process.platform !== "win32" && process.getuid?.() !== 0) {
		const locked = join(dir, "locked");
		mkdirSync(locked);
		chmodSync(locked, 0o555);
		try {
			assert.equal(exportTarget(dir, s.file, "html", "locked/out.html").problem, "not-writable");
			assert.equal(exportTarget(dir, s.file, "html", "locked/sub/out.html").problem, "not-writable");
		} finally {
			// 马上放开：临时目录的清理先于这里登记的 after 钩子执行，留着只读会让清理失败。
			chmodSync(locked, 0o755);
		}
	}
});

test("importProblem: what is wrong with the typed file, in importSession's own order, without copying anything", (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	assert.equal(importProblem(dir, "   "), "empty");
	assert.equal(importProblem(dir, "gone.jsonl"), "not-found");
	mkdirSync(join(dir, "folder"));
	assert.equal(importProblem(dir, "folder"), "not-file");
	writeFileSync(join(dir, "empty.jsonl"), "");
	assert.equal(importProblem(dir, "empty.jsonl"), "empty-file");
	// not a session: plain text, JSON of another shape, a header without an id
	writeFileSync(join(dir, "notes.txt"), "hello\n");
	assert.equal(importProblem(dir, "notes.txt"), "not-session");
	writeFileSync(join(dir, "other.jsonl"), '{"type":"message","id":"m1"}\n');
	assert.equal(importProblem(dir, "other.jsonl"), "not-session");
	writeFileSync(join(dir, "no-id.jsonl"), '{"type":"session"}\n');
	assert.equal(importProblem(dir, "no-id.jsonl"), "not-session");
	// a real session passes, by relative path, quoted, and with leading blank lines
	assert.equal(importProblem(dir, basename(s.file)), undefined);
	assert.equal(importProblem(dir, `"${s.file}"`), undefined);
	writeFileSync(join(dir, "padded.jsonl"), `\n\n${readFileSync(s.file, "utf8")}`);
	assert.equal(importProblem(dir, "padded.jsonl"), undefined);
	assert.deepEqual(readdirSync(dir).filter((name) => /-\d+\.jsonl$/.test(name)), [], "nothing was copied");
});

test("exportSession jsonl: a fresh header plus the active branch re-chained; the open session uses pi's in-memory leaf", async (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	const other = makeSession(mkdtempSync(join(dir, "other-")));
	const ctx = { sessionManager: SessionManager.open(s.file) };

	// another session: read from its file (u1 → a1 → label)
	const out = join(dir, "exports", "other.jsonl");
	assert.equal(await exportSession(ctx, other.file, "jsonl", out), out);
	const lines = readJsonl(out);
	assert.equal(lines[0]?.type, "session");
	assert.equal(lines[0]?.id, SessionManager.open(other.file).getSessionId());
	assert.deepEqual(
		lines.slice(1).map((l) => [l.id, l.parentId]),
		[
			[other.u1, null],
			[other.a1, other.u1],
			[other.labelId, other.a1],
		],
	);

	// the open session: pi moved its leaf back to u1 in memory only; the export follows memory, not the file
	const live = SessionManager.open(s.file);
	live.branch(s.u1);
	const liveOut = join(dir, "live.jsonl");
	await exportSession({ sessionManager: live }, s.file, "jsonl", liveOut);
	assert.deepEqual(
		readJsonl(liveOut)
			.slice(1)
			.map((l) => l.id),
		[s.u1],
	);

	await assert.rejects(exportSession(ctx, other.file, "jsonl", other.file), /session file itself/);
	await assert.rejects(exportSession(ctx, join(dir, "missing.jsonl"), "jsonl", join(dir, "x.jsonl")), /session file not found/);
});

test("export actions reject case-variant session paths on Windows without changing the file", { skip: process.platform !== "win32" }, async (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	const variant = s.file.toUpperCase();
	assert.notEqual(variant, s.file);
	const before = readFileSync(s.file, "utf8");
	assert.equal(exportTarget(dir, s.file, "jsonl", variant).problem, "session-file");
	await assert.rejects(exportSession({ sessionManager: s.manager }, s.file, "jsonl", variant), /session file itself/);
	assert.equal(readFileSync(s.file, "utf8"), before);
});

test("exportSession html: runs `pi --export <file> <out>` (creating the folder) and reports pi's error", async (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	const ctx = { sessionManager: SessionManager.open(s.file) };
	const out = join(dir, "nested", "folder", "s.html");
	await exportSession(ctx, s.file, "html", out, { pi: fakeProgram(dir, "pi", FAKE_PI) });
	assert.equal(readFileSync(out, "utf-8"), `<html>${JSON.stringify(["--export", s.file])}</html>`);

	await assert.rejects(
		exportSession(ctx, s.file, "html", join(dir, "y.html"), { pi: fakeProgram(dir, "pi-fail", FAKE_PI, "fail") }),
		/^Error: File not found: /,
	);
	await assert.rejects(
		exportSession(ctx, s.file, "html", join(dir, "z.html"), { pi: { command: "lazy-panel-no-such-pi", args: [] } }),
		/cannot run pi --export/,
	);
});

test("importSession: copies into the session folder (renaming on clashes) and switches to the copy", async (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	const source = makeSession(mkdtempSync(join(dir, "elsewhere-")));
	// pi 1.8 起 SessionManager.open 不再从文件所在目录推断会话目录，必须显式传 sessionDir（这里是测试用的临时会话目录）。
	const fake = fakeCtx(SessionManager.open(s.file, dir));
	const ctx = { ...fake.ctx, cwd: dir } as unknown as ImportContext;

	const dest = join(dir, basename(source.file));
	assert.equal(await importSession(ctx, source.file), "switched");
	assert.deepEqual(fake.switches, [{ file: dest, withSession: false }]);
	assert.equal(readFileSync(dest, "utf-8"), readFileSync(source.file, "utf-8"));

	// importing the same file again: pi's "-1" suffix instead of overwriting the first copy
	await importSession(ctx, source.file);
	const renamed = join(dir, `${basename(source.file, ".jsonl")}-1.jsonl`);
	assert.equal(fake.switches[1]?.file, renamed);
	assert.ok(existsSync(renamed));

	// a file already in the session folder is switched to in place, not copied
	const before = readdirSync(dir).length;
	await importSession(ctx, dest);
	assert.equal(fake.switches[2]?.file, dest);
	assert.equal(readdirSync(dir).length, before);
});

test("importSession recognizes a case-variant stored path on Windows without creating a duplicate", { skip: process.platform !== "win32" }, async (t) => {
	const dir = tempDir(t);
	const current = makeSession(dir);
	const target = makeSession(dir);
	const variant = target.file.toUpperCase();
	assert.notEqual(variant, target.file);
	const fake = fakeCtx(current.manager);
	const ctx = { ...fake.ctx, cwd: dir } as unknown as ImportContext;
	const filesBefore = readdirSync(dir).sort();
	const contentBefore = readFileSync(target.file, "utf8");
	assert.equal(await importSession(ctx, variant), "switched");
	assert.equal(fake.switches.length, 1);
	assert.equal(fake.switches[0]?.file.toLowerCase(), target.file.toLowerCase());
	assert.deepEqual(readdirSync(dir).sort(), filesBefore);
	assert.equal(readFileSync(target.file, "utf8"), contentBefore);
});

test("importSession: bad input is refused before pi is touched, and a copy is removed when the switch does not happen", async (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	const outside = mkdtempSync(join(dir, "outside-"));
	const fake = fakeCtx(SessionManager.open(s.file, dir));
	const ctx = { ...fake.ctx, cwd: outside } as unknown as ImportContext;
	const filesBefore = readdirSync(dir).sort();

	await assert.rejects(importSession(ctx, "  "), /no file given/);
	await assert.rejects(importSession(ctx, "missing.jsonl"), /file not found: .*missing\.jsonl/);
	await assert.rejects(importSession(ctx, outside), /not a file/);
	writeFileSync(join(outside, "empty.jsonl"), "");
	await assert.rejects(importSession(ctx, "empty.jsonl"), /empty/);
	// not a pi session: SessionManager.open refuses it, the copy is cleaned up, pi never switches
	writeFileSync(join(outside, "notes.jsonl"), "hello\nworld\n");
	await assert.rejects(importSession(ctx, "notes.jsonl"), /not a valid/);
	assert.deepEqual(fake.switches, []);
	assert.deepEqual(readdirSync(dir).sort(), filesBefore);

	// the switch is cancelled (an extension vetoed it): the copy goes away too
	const source = makeSession(mkdtempSync(join(outside, "src-")));
	const cancelling = fakeCtx(SessionManager.open(s.file, dir), { cancelSwitch: true });
	await assert.rejects(importSession({ ...cancelling.ctx, cwd: outside } as unknown as ImportContext, source.file), /cancelled/);
	assert.equal(existsSync(join(dir, basename(source.file))), false);
});

test("shareSession: gh auth check, HTML via pi --export, a secret gist, and pi's viewer link", async (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	const log = join(dir, "gh-log.json");
	process.env.LAZY_PANEL_GH_LOG = log;
	t.after(() => delete process.env.LAZY_PANEL_GH_LOG);
	const pi = fakeProgram(dir, "pi", FAKE_PI);

	const result = await shareSession(s.file, { pi, gh: fakeProgram(dir, "gh", FAKE_GH) });
	assert.deepEqual(result, { url: shareViewerUrl("abc123def"), gistUrl: "https://gist.github.com/someone/abc123def", destination: "gist" });
	assert.equal(result.url, `${process.env.PI_SHARE_VIEWER_URL || "https://pi.dev/session/"}#abc123def`);
	const call = JSON.parse(readFileSync(log, "utf-8")) as { args: string[]; html: string };
	assert.deepEqual(call.args.slice(0, 3), ["gist", "create", "--public=false"]);
	assert.equal(basename(call.args[3] ?? ""), "session.html");
	assert.match(call.html, /--export/);
	// the temporary HTML is gone afterwards
	assert.equal(existsSync(call.args[3] ?? ""), false);

	const message = (expected: string) => (err: Error) => err.message === expected;
	await assert.rejects(
		shareSession(s.file, { destination: "gist", pi, gh: fakeProgram(dir, "gh-out", FAKE_GH, "logged-out") }),
		message(GH_NOT_LOGGED_IN),
	);
	await assert.rejects(
		shareSession(s.file, { destination: "gist", pi, gh: { command: "lazy-panel-no-such-gh", args: [] } }),
		message(GH_NOT_INSTALLED),
	);
	await assert.rejects(
		shareSession(s.file, { destination: "gist", pi, gh: fakeProgram(dir, "gh-fail", FAKE_GH, "gist-fail") }),
		/Failed to create gist: HTTP 401: Bad credentials/,
	);
	await assert.rejects(shareSession(join(dir, "missing.jsonl"), { pi }), /session file not found/);
});

test("shareBearerToken: apiKey first, then an Authorization bearer header", () => {
	assert.equal(shareBearerToken(undefined), undefined);
	assert.equal(shareBearerToken({ auth: {} }), undefined);
	assert.equal(shareBearerToken({ auth: { apiKey: "k" } }), "k");
	assert.equal(shareBearerToken({ auth: { headers: { authorization: "Bearer t" } } }), "t");
	assert.equal(shareBearerToken({ auth: { headers: { Authorization: "Bearer t2" } } }), "t2");
	assert.equal(shareBearerToken({ auth: { headers: { authorization: "Basic x" } } }), undefined);
	assert.equal(shareBearerToken({ auth: { headers: { authorization: null } } }), undefined);
});

test("radiusAuthenticated: true only when Radius resolves a bearer token; refresh errors count as signed out", async () => {
	assert.equal(await radiusAuthenticated(undefined), false);
	assert.equal(await radiusAuthenticated(radiusAuth(undefined)), false);
	assert.equal(await radiusAuthenticated(radiusAuth("tok")), true);
	assert.equal(await radiusAuthenticated({ getProviderAuth: async () => ({ auth: { headers: { authorization: "Bearer header" } } }) }), true);
	assert.equal(
		await radiusAuthenticated({
			getProviderAuth: async () => {
				throw new Error("refresh failed");
			},
		}),
		false,
	);
});

test("loginRadius: drives pi's Radius login with the picked method; only a post-save sync error is swallowed", async () => {
	const calls: string[] = [];
	const interaction = { signal: new AbortController().signal, prompt: async () => "", notify: () => {} };
	const runtime = {
		login: async (providerId: string, method: string) => {
			calls.push(`${providerId}:${method}`);
		},
	};

	await loginRadius("oauth", interaction, { runtime });
	await loginRadius("api_key", interaction, { runtime });
	assert.deepEqual(calls, ["radius:oauth", "radius:api_key"]);

	// The credential was written; only the catalog sync failed, so the share can go on.
	await loginRadius("oauth", interaction, {
		runtime: {
			login: async () => {
				throw new CredentialSynchronizationError("radius", "login", undefined, { cause: new Error("catalog") });
			},
		},
	});

	// A real failure (and a sync error after the user cancelled) still rejects.
	await assert.rejects(
		loginRadius("oauth", interaction, {
			runtime: {
				login: async () => {
					throw new Error("authorization denied");
				},
			},
		}),
		/authorization denied/,
	);
	const aborted = new AbortController();
	aborted.abort();
	await assert.rejects(
		loginRadius("oauth", { ...interaction, signal: aborted.signal }, {
			runtime: {
				login: async () => {
					throw new CredentialSynchronizationError("radius", "login", undefined, { cause: new Error("catalog") });
				},
			},
		}),
		CredentialSynchronizationError,
	);
});

test("loginRadius: an API key is checked before it reaches pi; OAuth prompts are not checked", async () => {
	const checked: string[] = [];
	const interaction = { signal: new AbortController().signal, prompt: async () => "rds_typed", notify: () => {} };

	// A rejected key throws from the prompt, so pi never writes a credential.
	await assert.rejects(
		loginRadius("api_key", interaction, {
			runtime: {
				login: async (_providerId, _method, i) => {
					await i.prompt({ type: "secret", message: "Enter Radius API key" });
				},
			},
			checkApiKey: async (key) => {
				checked.push(key);
				throw new Error("invalid API key");
			},
		}),
		/invalid API key/,
	);
	assert.deepEqual(checked, ["rds_typed"]);

	// OAuth text prompts pass through: only the API-key secret prompt is verified.
	const oauthChecked: string[] = [];
	await loginRadius("oauth", interaction, {
		runtime: {
			login: async (_providerId, _method, i) => {
				await i.prompt({ type: "text", message: "Paste the authorization code" });
			},
		},
		checkApiKey: async (key) => void oauthChecked.push(key),
	});
	assert.deepEqual(oauthChecked, []);
});

test("checkRadiusApiKey: 401/403 is an invalid key; other gateway failures keep their reason", async () => {
	const urls: string[] = [];
	const headers: Array<Record<string, string>> = [];
	const respond = (status: number) => async (url: string | URL | Request, init?: RequestInit) => {
		urls.push(String(url));
		headers.push(init?.headers as Record<string, string>);
		return new Response("{}", { status });
	};

	await checkRadiusApiKey("rds_ok", new AbortController().signal, respond(200));
	await assert.rejects(checkRadiusApiKey("rds_bad", new AbortController().signal, respond(401)), /invalid API key/);
	await assert.rejects(checkRadiusApiKey("rds_bad", new AbortController().signal, respond(500)), /Could not verify Radius API key: 500/);
	assert.equal(urls[0], "https://radius.pi.dev/v1/config");
	assert.equal(headers[0]?.authorization, "Bearer rds_ok");
});

test("logoutRadius: deletes the Radius credential; only a post-delete sync error is swallowed", async () => {
	const calls: string[] = [];
	await logoutRadius({
		runtime: {
			logout: async (providerId: string) => {
				calls.push(providerId);
			},
		},
	});
	assert.deepEqual(calls, ["radius"]);

	// The credential is gone; failing to refresh the local catalog does not make it a failed sign-out.
	await logoutRadius({
		runtime: {
			logout: async () => {
				throw new CredentialSynchronizationError("radius", "logout", undefined, { cause: new Error("catalog") });
			},
		},
	});

	await assert.rejects(
		logoutRadius({
			runtime: {
				logout: async () => {
					throw new Error("credential store is read-only");
				},
			},
		}),
		/read-only/,
	);
});

test("shareSession: radius uploads the active branch as NDJSON and returns the canonical URL", async (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	const { fetcher, calls } = fakeFetch(200, { artifact: { canonical_url: "https://radius.example/a/123" } });

	const result = await shareSession(s.file, { destination: "radius", auth: radiusAuth("tok"), fetch: fetcher });
	assert.deepEqual(result, { url: "https://radius.example/a/123", destination: "radius" });
	assert.equal(calls.length, 1);
	const call = calls[0]!;
	assert.equal(call.url.origin + call.url.pathname, "https://radius.pi.dev/v1/artifacts");
	assert.equal(call.url.searchParams.get("visibility"), "organization");
	assert.equal(call.url.searchParams.get("title"), "Pi session");
	assert.equal(call.init.method, "POST");
	const headers = call.init.headers as Record<string, string>;
	assert.equal(headers.Authorization, "Bearer tok");
	assert.equal(headers["Content-Type"], "application/x-ndjson");
	const body = String(call.init.body);
	assert.equal(headers["Content-Length"], String(Buffer.byteLength(body)));
	const entries = parseNdjson(call.init.body);
	assert.equal(entries[0]?.type, "session");
	assert.equal(entries.at(-1)?.id, s.labelId);
	assert.equal(entries.at(-1)?.parentId, s.a1);
	// a history session has no live system prompt / tools, so no pi.share metadata
	assert.equal(entries.some((entry) => entry.customType === "pi.share"), false);
});

test("shareSession: the current session's Radius export carries pi.share (system prompt and tools)", async (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	const { fetcher, calls } = fakeFetch(200, { artifact: { canonical_url: "https://radius.example/live" } });
	const tools = [{ name: "bash", description: "run commands", parameters: { type: "object" } }];

	const result = await shareSession(s.file, {
		destination: "radius",
		auth: radiusAuth("tok"),
		fetch: fetcher,
		live: { manager: SessionManager.open(s.file), systemPrompt: "be nice", tools },
	});
	assert.equal(result.url, "https://radius.example/live");
	const trailing = parseNdjson(calls[0]!.init.body).at(-1)!;
	assert.equal(trailing.customType, "pi.share");
	assert.equal(trailing.parentId, s.labelId);
	assert.deepEqual(trailing.data, { systemPrompt: "be nice", tools });
});

test("shareSession: auto prefers a gist when gh is logged in (Radius credentials are not touched)", async (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	process.env.LAZY_PANEL_GH_LOG = join(dir, "gh-log.json");
	t.after(() => delete process.env.LAZY_PANEL_GH_LOG);
	const { fetcher, calls } = fakeFetch(200, { artifact: { canonical_url: "https://radius.example/nope" } });

	const result = await shareSession(s.file, {
		destination: "auto",
		auth: radiusAuth("tok"),
		fetch: fetcher,
		pi: fakeProgram(dir, "pi", FAKE_PI),
		gh: fakeProgram(dir, "gh", FAKE_GH),
	});
	assert.equal(result.destination, "gist");
	assert.equal(calls.length, 0);

	// an explicit gist choice never probes Radius either
	const forced = await shareSession(s.file, {
		destination: "gist",
		auth: radiusAuth("tok"),
		fetch: fetcher,
		pi: fakeProgram(dir, "pi2", FAKE_PI),
		gh: fakeProgram(dir, "gh2", FAKE_GH),
	});
	assert.equal(forced.destination, "gist");
	assert.equal(calls.length, 0);
});

test("shareSession: auto falls back to Radius when gh is missing or logged out", async (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	const { fetcher, calls } = fakeFetch(200, { artifact: { canonical_url: "https://radius.example/auto" } });

	for (const gh of [fakeProgram(dir, "gh-out", FAKE_GH, "logged-out"), { command: join(dir, "missing-gh"), args: [] }]) {
		const result = await shareSession(s.file, { destination: "auto", auth: radiusAuth("tok"), fetch: fetcher, gh });
		assert.equal(result.destination, "radius");
	}
	assert.equal(calls.length, 2);

	// neither destination is available: the error keeps both hints
	await assert.rejects(
		shareSession(s.file, { destination: "auto", auth: radiusAuth(undefined), gh: fakeProgram(dir, "gh-out2", FAKE_GH, "logged-out") }),
		(err: Error) => err.message.includes(GH_NOT_LOGGED_IN) && err.message.includes(RADIUS_NOT_AUTHENTICATED),
	);
});

test("shareSession: radius without credentials fails with pi's wording and never falls back to a gist", async (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	const gh = fakeProgram(dir, "gh-fail", FAKE_GH, "logged-out");
	const message = (err: Error) => err.message === RADIUS_NOT_AUTHENTICATED;

	await assert.rejects(shareSession(s.file, { destination: "radius", auth: radiusAuth(undefined), gh }), message);
	await assert.rejects(
		shareSession(s.file, {
			destination: "radius",
			auth: {
				getProviderAuth: async () => {
					throw new Error("refresh failed");
				},
			},
			gh,
		}),
		message,
	);
});

test("shareSession: a Radius upload failure is reported, not retried as a gist", async (t) => {
	const dir = tempDir(t);
	const s = makeSession(dir);
	const { fetcher, calls } = fakeFetch(500, { error: "nope" });
	await assert.rejects(
		shareSession(s.file, { destination: "radius", auth: radiusAuth("tok"), fetch: fetcher, gh: fakeProgram(dir, "gh", FAKE_GH, "logged-out") }),
		/Failed to upload Radius artifact: nope/,
	);
	assert.equal(calls.length, 1);
});
