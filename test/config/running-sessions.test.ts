import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import {
	createRunningSessionTracker,
	listRunningSessions,
	REMOTE_RUNNING_STALE_MS,
	runningSessionsDir,
} from "../../src/config/running-sessions.ts";

test("missing running directory returns empty without creating it, and factory does no I/O", async (ctx) => {
	const dir = await mkdtemp(join(tmpdir(), "lazy-panel-run-"));
	ctx.after(async () => rm(dir, { recursive: true, force: true }));

	let exitRegistrations = 0;
	const tracker = createRunningSessionTracker({
		registerExit: () => {
			exitRegistrations++;
			return () => {};
		},
	});
	assert.equal(existsSync(runningSessionsDir(dir)), false);
	assert.deepEqual(listRunningSessions(dir), []);
	assert.equal(existsSync(runningSessionsDir(dir)), false);
	assert.equal(exitRegistrations, 0);

	// Empty / undefined session files (e.g. --no-session) are ignored without writing.
	tracker.markRunning(dir, undefined);
	tracker.markRunning(dir, "   ");
	assert.equal(existsSync(runningSessionsDir(dir)), false);
	assert.equal(exitRegistrations, 0);
});

test("multiple terminals write independent files, excludeInstanceId skips only self, and clearRunning unregisters exit hook", async (ctx) => {
	const dir = await mkdtemp(join(tmpdir(), "lazy-panel-run-"));
	ctx.after(async () => rm(dir, { recursive: true, force: true }));

	let exitListeners = 0;
	const registerExit = () => {
		exitListeners++;
		return () => {
			exitListeners--;
		};
	};
	const t1 = createRunningSessionTracker({ pid: 1001, host: "box-a", instanceId: "11111111-1111-1111-1111-111111111111", registerExit });
	const t2 = createRunningSessionTracker({ pid: 1002, host: "box-a", instanceId: "22222222-2222-2222-2222-222222222222", registerExit });
	const sessionA = join(dir, "a.jsonl");
	const sessionB = join(dir, "b.jsonl");

	t1.markRunning(dir, sessionA);
	t2.markRunning(dir, sessionB);
	assert.equal(exitListeners, 2);

	const alive = () => false;
	assert.deepEqual(
		new Set(listRunningSessions(dir, { host: "box-a", isProcessGone: alive })),
		new Set([resolve(sessionA), resolve(sessionB)]),
	);
	assert.deepEqual(
		listRunningSessions(dir, { host: "box-a", excludeInstanceId: t1.instanceId, isProcessGone: alive }),
		[resolve(sessionB)],
	);

	// Updating session file on the same tracker replaces its record cleanly.
	t1.markRunning(dir, sessionB);
	assert.deepEqual(
		listRunningSessions(dir, { host: "box-a", isProcessGone: alive }),
		[resolve(sessionB)],
	);
	assert.deepEqual(
		listRunningSessions(dir, { host: "box-a", excludeInstanceId: t1.instanceId, isProcessGone: alive }),
		[resolve(sessionB)],
		"excluding t1 still sees t2 running the same session file",
	);

	t1.clearRunning();
	t1.clearRunning(); // idempotent
	assert.equal(exitListeners, 1);
	t2.clearRunning();
	assert.equal(exitListeners, 0);
	assert.deepEqual(listRunningSessions(dir, { host: "box-a", isProcessGone: alive }), []);
	assert.deepEqual(readdirSync(runningSessionsDir(dir)), []);
});

test("dead local PID records are ignored and lazily cleaned up while live PIDs stay", async (ctx) => {
	const dir = await mkdtemp(join(tmpdir(), "lazy-panel-run-"));
	ctx.after(async () => rm(dir, { recursive: true, force: true }));

	const dead = createRunningSessionTracker({ pid: 4001, host: "box-a", instanceId: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa", registerExit: () => () => {} });
	const live = createRunningSessionTracker({ pid: 4002, host: "box-a", instanceId: "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb", registerExit: () => () => {} });
	const fileDead = join(dir, "dead.jsonl");
	const fileLive = join(dir, "live.jsonl");
	dead.markRunning(dir, fileDead);
	live.markRunning(dir, fileLive);

	const listed = listRunningSessions(dir, {
		host: "box-a",
		isProcessGone: (pid) => pid === 4001,
	});
	assert.deepEqual(listed, [resolve(fileLive)]);
	const remaining = readdirSync(runningSessionsDir(dir));
	assert.equal(remaining.length, 1);
	assert.ok(remaining[0]!.includes("4002"), remaining.join(", "));
});

test("remote-host records expire after REMOTE_RUNNING_STALE_MS and touch() refreshes them", async (ctx) => {
	const dir = await mkdtemp(join(tmpdir(), "lazy-panel-run-"));
	ctx.after(async () => rm(dir, { recursive: true, force: true }));

	let clock = 1_700_000_000_000;
	const remote = createRunningSessionTracker({
		pid: 5001,
		host: "other-host",
		instanceId: "cccccccc-cccc-cccc-cccc-cccccccccccc",
		now: () => clock,
		registerExit: () => () => {},
	});
	const session = join(dir, "remote.jsonl");
	remote.markRunning(dir, session);
	const recordFile = join(runningSessionsDir(dir), `run-5001-${remote.instanceId}.json`);
	utimesSync(recordFile, new Date(clock), new Date(clock));

	// Fresh remote record is returned on this host.
	assert.deepEqual(listRunningSessions(dir, { host: "local-host", now: () => clock + 60_000 }), [resolve(session)]);

	// Once past REMOTE_RUNNING_STALE_MS, it is treated as stale.
	assert.deepEqual(listRunningSessions(dir, { host: "local-host", now: () => clock + REMOTE_RUNNING_STALE_MS + 1 }), []);

	// touch() refreshes mtime so an active long-running conversation stays visible.
	clock += REMOTE_RUNNING_STALE_MS + 5_000;
	remote.touch(dir, session);
	assert.deepEqual(listRunningSessions(dir, { host: "local-host", now: () => clock + 1_000 }), [resolve(session)]);
});

test("ignores malformed JSON, temp files and unrelated files without crashing", async (ctx) => {
	const dir = await mkdtemp(join(tmpdir(), "lazy-panel-run-"));
	ctx.after(async () => rm(dir, { recursive: true, force: true }));

	const runDir = runningSessionsDir(dir);
	mkdirSync(runDir, { recursive: true });
	writeFileSync(join(runDir, "run-100-11111111-1111-1111-1111-111111111111.json"), "{not json");
	writeFileSync(join(runDir, "run-101-22222222-2222-2222-2222-222222222222.json"), JSON.stringify({ version: 2, pid: 101, host: "box-a", sessionFile: "/tmp/x.jsonl", startedAt: 1 }));
	writeFileSync(join(runDir, "run-102-33333333-3333-3333-3333-333333333333.json.tmp"), JSON.stringify({ version: 1, pid: 102, host: "box-a", sessionFile: "/tmp/y.jsonl", startedAt: 1 }));
	writeFileSync(join(runDir, "README.txt"), "keep me");

	assert.deepEqual(listRunningSessions(dir, { host: "box-a", isProcessGone: () => false }), []);
	assert.equal(existsSync(join(runDir, "README.txt")), true);
});
