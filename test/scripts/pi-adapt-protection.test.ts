import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { PullRequestSummary } from "../../scripts/pi-adapt-core.mjs";
import {
	ADAPT_BRANCH,
	ADAPT_LABEL,
	MANUAL_PAUSE_LABEL,
	buildForceWithLeaseArg,
	buildPrBody,
	buildProtectedNoticeComment,
	decideAdapt,
	extractPrCommitSha,
	extractPrTargetVersion,
	formatPrCommitMarker,
	formatPrTargetMarker,
	formatProtectedNoticeMarker,
	hasManualPauseLabel,
	hasProtectedNoticeForVersion,
	normalizeCommitSha,
	postProtectedPrNotice,
	stampPrBodyWithCommit,
} from "../../scripts/pi-adapt-core.mjs";
import { collectDiagnostics } from "../../scripts/pi-adapt-diagnostics.mjs";

const AI_SHA = "1111111111111111111111111111111111111111";
const AI_SHA_2 = "2222222222222222222222222222222222222222";
const HUMAN_SHA = "9999999999999999999999999999999999999999";

function makePr(overrides: {
	number?: number;
	body?: string | null;
	branch?: string;
	headSha?: string;
	labels?: string[];
} = {}): PullRequestSummary {
	return {
		number: overrides.number ?? 60,
		body: overrides.body ?? `${formatPrTargetMarker("1.10.0")}\n${formatPrCommitMarker(AI_SHA)}`,
		head: {
			ref: overrides.branch ?? ADAPT_BRANCH,
			...(overrides.headSha ? { sha: overrides.headSha } : {}),
		},
		labels: (overrides.labels ?? [ADAPT_LABEL]).map((name) => ({ name })),
	};
}

test("PR commit SHA markers: validate, normalize, round-trip and stamp without duplicating", () => {
	const upper = "ABCDEF0123456789ABCDEF0123456789ABCDEF01";
	assert.equal(normalizeCommitSha(` ${upper} `), upper.toLowerCase());
	assert.equal(normalizeCommitSha("short"), undefined);
	assert.equal(normalizeCommitSha("z".repeat(40)), undefined);
	assert.throws(() => formatPrCommitMarker("not-a-sha"), /40 位十六进制/);

	const marker = formatPrCommitMarker(upper);
	assert.equal(marker, `<!-- pi-adapt-commit: ${upper.toLowerCase()} -->`);
	assert.equal(extractPrCommitSha(`header\n${marker}\nfooter`), upper.toLowerCase());
	assert.equal(extractPrCommitSha("no commit marker"), undefined);

	const initialBody = buildPrBody({
		fromVersion: "1.9.0",
		toVersion: "1.10.0",
		tuiVersion: "1.10.0",
		agent: "deepseek",
		hasSourceChanges: false,
		changedFiles: ["package.json"],
		checks: [{ name: "test", ok: true, output: "", ms: 100 }],
	});
	assert.equal(extractPrCommitSha(initialBody), undefined);

	const stamped1 = stampPrBodyWithCommit(initialBody, AI_SHA);
	assert.equal(extractPrTargetVersion(stamped1), "1.10.0");
	assert.equal(extractPrCommitSha(stamped1), AI_SHA);
	assert.equal(stamped1.match(/pi-adapt-commit:/g)?.length, 1);

	const stamped2 = stampPrBodyWithCommit(stamped1, AI_SHA_2);
	assert.equal(extractPrTargetVersion(stamped2), "1.10.0");
	assert.equal(extractPrCommitSha(stamped2), AI_SHA_2);
	assert.equal(stamped2.match(/pi-adapt-commit:/g)?.length, 1);

	const withoutTarget = stampPrBodyWithCommit("plain body", AI_SHA);
	assert.equal(extractPrCommitSha(withoutTarget), AI_SHA);
	assert.match(withoutTarget, /plain body/);
});

test("hasManualPauseLabel & buildForceWithLeaseArg: strict label and lease checks", () => {
	assert.equal(MANUAL_PAUSE_LABEL, "manual-in-progress");
	assert.equal(hasManualPauseLabel(makePr({ labels: [ADAPT_LABEL] })), false);
	assert.equal(hasManualPauseLabel(makePr({ labels: [ADAPT_LABEL, "manual-in-progress"] })), true);
	assert.equal(hasManualPauseLabel(makePr({ labels: ["Manual-In-Progress"] })), true);
	assert.equal(hasManualPauseLabel(undefined), false);

	assert.equal(buildForceWithLeaseArg(ADAPT_BRANCH, AI_SHA), `--force-with-lease=refs/heads/${ADAPT_BRANCH}:${AI_SHA}`);
	assert.equal(buildForceWithLeaseArg(ADAPT_BRANCH, ""), `--force-with-lease=refs/heads/${ADAPT_BRANCH}:`);
	assert.equal(buildForceWithLeaseArg(ADAPT_BRANCH, null), `--force-with-lease=refs/heads/${ADAPT_BRANCH}:`);
	assert.throws(() => buildForceWithLeaseArg(ADAPT_BRANCH, "1234"), /lease 预期 SHA/);
	assert.throws(() => buildForceWithLeaseArg("bad:branch", AI_SHA), /无效的分支名/);
});

test("decideAdapt protection: blocks overwrite on human commits, legacy PRs, pause label, and even with force", () => {
	// 1. 远端分支 SHA 与上次自动发布 SHA 不一致（人工追加提交 / amend / PAT 提交）
	for (const force of [false, true]) {
		const mismatch = decideAdapt({
			currentVersion: "1.9.0",
			latestVersion: "1.11.0",
			existingPr: makePr({ headSha: HUMAN_SHA }),
			remoteBranchSha: HUMAN_SHA,
			force,
		});
		assert.equal(mismatch.shouldRun, false);
		assert.equal(mismatch.shouldNotifyPr, true);
		assert.equal(mismatch.reason, "manual-changes-protected");
		assert.equal(mismatch.protectionReason, "sha-mismatch");
		assert.equal(mismatch.lastPublishedSha, AI_SHA);
		assert.equal(mismatch.remoteBranchSha, HUMAN_SHA);
	}

	// 2. GitHub PR head SHA 与远端/正文记录不一致时同样保守拦截
	const headMismatch = decideAdapt({
		currentVersion: "1.9.0",
		latestVersion: "1.11.0",
		existingPr: makePr({ headSha: HUMAN_SHA }),
		remoteBranchSha: AI_SHA,
	});
	assert.equal(headMismatch.shouldRun, false);
	assert.equal(headMismatch.protectionReason, "sha-mismatch");

	// 3. 旧 PR 缺少自动发布 commit SHA 标记（保守保护，force 也不能绕过）
	for (const force of [false, true]) {
		const legacy = decideAdapt({
			currentVersion: "1.9.0",
			latestVersion: "1.11.0",
			existingPr: makePr({ body: formatPrTargetMarker("1.10.0") }),
			remoteBranchSha: AI_SHA,
			force,
		});
		assert.equal(legacy.shouldRun, false);
		assert.equal(legacy.shouldNotifyPr, true);
		assert.equal(legacy.reason, "manual-changes-protected");
		assert.equal(legacy.protectionReason, "missing-commit-marker");
	}

	// 4. PR 带有 manual-in-progress 标签，即使 SHA 匹配且开启 force 也暂停更新
	for (const force of [false, true]) {
		const paused = decideAdapt({
			currentVersion: "1.9.0",
			latestVersion: "1.11.0",
			existingPr: makePr({ labels: [ADAPT_LABEL, MANUAL_PAUSE_LABEL], headSha: AI_SHA }),
			remoteBranchSha: AI_SHA,
			force,
		});
		assert.equal(paused.shouldRun, false);
		assert.equal(paused.shouldNotifyPr, true);
		assert.equal(paused.reason, "manual-paused");
		assert.equal(paused.protectionReason, "manual-pause-label");
	}

	// 5. 远端分支不存在或 PR 不在 chore/adapt-pi 上时保守拦截
	const missingRemote = decideAdapt({
		currentVersion: "1.9.0",
		latestVersion: "1.11.0",
		existingPr: makePr(),
		remoteBranchSha: null,
		force: true,
	});
	assert.equal(missingRemote.shouldRun, false);
	assert.equal(missingRemote.protectionReason, "remote-branch-missing");

	const otherBranch = decideAdapt({
		currentVersion: "1.9.0",
		latestVersion: "1.11.0",
		existingPr: makePr({ branch: "feat/manual-adapt" }),
		remoteBranchSha: AI_SHA,
		force: true,
	});
	assert.equal(otherBranch.shouldRun, false);
	assert.equal(otherBranch.protectionReason, "non-adapt-branch");

	// 6. 无新版本或已有 PR 覆盖目标版本（非 force）时静默跳过，不重复发保护评论
	const alreadyCovered = decideAdapt({
		currentVersion: "1.9.0",
		latestVersion: "1.10.0",
		existingPr: makePr({ headSha: HUMAN_SHA }),
		remoteBranchSha: HUMAN_SHA,
	});
	assert.equal(alreadyCovered.shouldRun, false);
	assert.equal(alreadyCovered.shouldNotifyPr, false);
	assert.equal(alreadyCovered.reason, "pr-already-covers");

	// 7. 远端 SHA 与上次自动发布 SHA 完全一致且无暂停标签时允许更新，并带回 lease SHA
	const allowed = decideAdapt({
		currentVersion: "1.9.0",
		latestVersion: "1.11.0",
		existingPr: makePr({ headSha: AI_SHA }),
		remoteBranchSha: AI_SHA,
	});
	assert.equal(allowed.shouldRun, true);
	assert.equal(allowed.reason, "update-pr");
	assert.equal(allowed.expectedRemoteSha, AI_SHA);

	// 8. 无已有 PR 时：新分支 lease 为空串，残留远端分支绑定该 SHA
	const brandNew = decideAdapt({ currentVersion: "1.9.0", latestVersion: "1.11.0", remoteBranchSha: null });
	assert.equal(brandNew.shouldRun, true);
	assert.equal(brandNew.expectedRemoteSha, "");

	const leftover = decideAdapt({ currentVersion: "1.9.0", latestVersion: "1.11.0", remoteBranchSha: AI_SHA });
	assert.equal(leftover.shouldRun, true);
	assert.equal(leftover.expectedRemoteSha, AI_SHA);
});

test("postProtectedPrNotice: posts once per target version across pagination and notifies again on newer version", async () => {
	const comments: Array<{ body: string }> = Array.from({ length: 100 }, (_, index) => ({ body: `old comment ${index}` }));
	const writes: Array<{ path: string; method: string; body: unknown }> = [];
	const request = async (path: string, method = "GET", body?: unknown) => {
		if (method === "GET") {
			const page = Number(new URLSearchParams(path.split("?")[1]).get("page") || "1");
			return comments.slice((page - 1) * 100, page * 100);
		}
		writes.push({ path, method, body });
		comments.push(body as { body: string });
		return { id: comments.length };
	};

	const first = await postProtectedPrNotice({
		prNumber: 60,
		targetVersion: "1.11.0",
		currentVersion: "1.9.0",
		protectionReason: "sha-mismatch",
		publishedSha: AI_SHA,
		remoteBranchSha: HUMAN_SHA,
		runUrl: "https://github.com/owner/repo/actions/runs/1",
		request,
	});
	assert.equal(first.posted, true);
	assert.equal(writes.length, 1);
	assert.equal(writes[0]?.path, "issues/60/comments");
	assert.ok(first.body?.includes(formatProtectedNoticeMarker("1.11.0")));
	assert.match(first.body ?? "", /1\.11\.0/);
	assert.match(first.body ?? "", new RegExp(AI_SHA));
	assert.match(first.body ?? "", new RegExp(HUMAN_SHA));

	// 第二次针对同一目标版本（落在第 2 页评论中）必须防重跳过
	const duplicate = await postProtectedPrNotice({
		prNumber: 60,
		targetVersion: "1.11.0",
		currentVersion: "1.9.0",
		protectionReason: "sha-mismatch",
		publishedSha: AI_SHA,
		remoteBranchSha: HUMAN_SHA,
		request,
	});
	assert.equal(duplicate.posted, false);
	assert.equal(duplicate.reason, "already-notified");
	assert.equal(writes.length, 1);

	// 检测到更新的目标版本 1.11.1 时再留一次新提示
	const newer = await postProtectedPrNotice({
		prNumber: 60,
		targetVersion: "1.11.1",
		currentVersion: "1.9.0",
		protectionReason: "manual-pause-label",
		request,
	});
	assert.equal(newer.posted, true);
	assert.equal(writes.length, 2);
	assert.match(newer.body ?? "", /manual-in-progress/);
	assert.equal(hasProtectedNoticeForVersion(comments, "1.11.1"), true);

	const missingMarkerComment = buildProtectedNoticeComment({
		targetVersion: "1.12.0",
		currentVersion: "1.9.0",
		protectionReason: "missing-commit-marker",
	});
	assert.match(missingMarkerComment, /缺少上次自动发布 commit SHA 标记/);
});

test("git --force-with-lease: rejects overwriting human commits pushed during AI run", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-adapt-lease-test-"));
	try {
		const remote = join(dir, "origin.git");
		const aiRepo = join(dir, "ai-work");
		const humanRepo = join(dir, "human-work");
		mkdirSync(remote);

		function runGit(cwd: string, args: string[], expectSuccess = true) {
			const res = spawnSync("git", args, { cwd, encoding: "utf8" });
			if (expectSuccess) assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
			return res;
		}

		runGit(remote, ["init", "--bare", "-q"]);
		runGit(dir, ["clone", "-q", remote, aiRepo]);
		for (const [k, v] of [["user.name", "Bot"], ["user.email", "bot@example.invalid"], ["commit.gpgsign", "false"]] as const) {
			runGit(aiRepo, ["config", k, v]);
		}
		writeFileSync(join(aiRepo, "file.txt"), "main v1\n");
		runGit(aiRepo, ["checkout", "-qb", "main"]);
		runGit(aiRepo, ["add", "."]);
		runGit(aiRepo, ["commit", "-qm", "initial main"]);
		runGit(aiRepo, ["push", "-qu", "origin", "main"]);
		const mainHead = runGit(aiRepo, ["rev-parse", "HEAD"]).stdout.trim();

		// 场景 A：远端尚无 chore/adapt-pi，AI 以空 lease 首次推送成功
		runGit(aiRepo, ["checkout", "-qB", ADAPT_BRANCH, mainHead]);
		writeFileSync(join(aiRepo, "file.txt"), "ai adapt v1\n");
		runGit(aiRepo, ["commit", "-qam", "ai adapt v1"]);
		const aiSha1 = runGit(aiRepo, ["rev-parse", "HEAD"]).stdout.trim();
		runGit(aiRepo, ["push", "-q", buildForceWithLeaseArg(ADAPT_BRANCH, ""), "origin", ADAPT_BRANCH]);

		// 场景 B：分支未被人工修改，AI 下次以 aiSha1 为 lease 重置并推送成功
		runGit(aiRepo, ["checkout", "-qB", ADAPT_BRANCH, mainHead]);
		writeFileSync(join(aiRepo, "file.txt"), "ai adapt v2\n");
		runGit(aiRepo, ["commit", "-qam", "ai adapt v2"]);
		const aiSha2 = runGit(aiRepo, ["rev-parse", "HEAD"]).stdout.trim();
		runGit(aiRepo, ["push", "-q", buildForceWithLeaseArg(ADAPT_BRANCH, aiSha1), "origin", ADAPT_BRANCH]);

		// 场景 C：AI 检查到远端为 aiSha2 后开始跑，期间人工向同一分支推送修复提交
		runGit(dir, ["clone", "-q", "-b", ADAPT_BRANCH, remote, humanRepo]);
		for (const [k, v] of [["user.name", "Human"], ["user.email", "human@example.invalid"], ["commit.gpgsign", "false"]] as const) {
			runGit(humanRepo, ["config", k, v]);
		}
		writeFileSync(join(humanRepo, "file.txt"), "human fix on adapt branch\n");
		runGit(humanRepo, ["commit", "-qam", "human fix"]);
		const humanSha = runGit(humanRepo, ["rev-parse", "HEAD"]).stdout.trim();
		runGit(humanRepo, ["push", "-q", "origin", ADAPT_BRANCH]);

		// AI 结束运行尝试用旧 lease aiSha2 强推 -> 必须被拒绝，且远端保留 humanSha
		runGit(aiRepo, ["checkout", "-qB", ADAPT_BRANCH, mainHead]);
		writeFileSync(join(aiRepo, "file.txt"), "ai overwrite attempt\n");
		runGit(aiRepo, ["commit", "-qam", "ai adapt v3"]);
		const rejected = runGit(aiRepo, ["push", buildForceWithLeaseArg(ADAPT_BRANCH, aiSha2), "origin", ADAPT_BRANCH], false);
		assert.notEqual(rejected.status, 0);

		const remoteHead = runGit(aiRepo, ["ls-remote", "--heads", "origin", `refs/heads/${ADAPT_BRANCH}`]).stdout.trim().split(/\s+/)[0];
		assert.equal(remoteHead, humanSha);

		// 场景 D：空 lease（预期远端无分支）在远端已存在人工分支时同样被拒绝
		const rejectedEmptyLease = runGit(aiRepo, ["push", buildForceWithLeaseArg(ADAPT_BRANCH, ""), "origin", ADAPT_BRANCH], false);
		assert.notEqual(rejectedEmptyLease.status, 0);
		const remoteHeadAfter = runGit(aiRepo, ["ls-remote", "--heads", "origin", `refs/heads/${ADAPT_BRANCH}`]).stdout.trim().split(/\s+/)[0];
		assert.equal(remoteHeadAfter, humanSha);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("pi-adapt CLI: stamp-pr-body, prepare guard and diagnostics protection metadata", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-adapt-protect-cli-"));
	try {
		const workdir = join(dir, "work");
		const diagDir = join(dir, "diag");
		mkdirSync(workdir);
		const prBodyFile = join(workdir, "pr-body.md");
		writeFileSync(prBodyFile, `${formatPrTargetMarker("1.11.0")}\n\nbody\n`, "utf8");
		writeFileSync(join(workdir, "state.json"), JSON.stringify({
			shouldRun: false,
			reason: "manual-changes-protected",
			protectionReason: "sha-mismatch",
			currentVersion: "1.10.0",
			targetVersion: "1.11.0",
			tuiVersion: "1.11.0",
			prBodyFile,
		}));

		const scriptPath = fileURLToPath(new URL("../../scripts/pi-adapt.mjs", import.meta.url));
		const env = { ...process.env, PI_ADAPT_WORKDIR: workdir };

		// 1. shouldRun=false 时 prepare 拒绝重置分支
		const blockedPrepare = spawnSync(process.execPath, [scriptPath, "prepare", "--no-git"], { env, encoding: "utf8", timeout: 10000 });
		assert.equal(blockedPrepare.status, 1);
		assert.match(blockedPrepare.stderr, /check 阶段已阻止执行/);

		// 2. stamp-pr-body 拒绝非法 SHA，接受有效 40 位 SHA 并写回 PR 正文和 state
		const badStamp = spawnSync(process.execPath, [scriptPath, "stamp-pr-body", "not-a-sha"], { env, encoding: "utf8", timeout: 10000 });
		assert.equal(badStamp.status, 1);
		assert.match(badStamp.stderr, /无效的 commit SHA/);

		const okStamp = spawnSync(process.execPath, [scriptPath, "stamp-pr-body", AI_SHA], { env, encoding: "utf8", timeout: 10000 });
		assert.equal(okStamp.status, 0, okStamp.stderr);
		assert.equal(extractPrCommitSha(readFileSync(prBodyFile, "utf8")), AI_SHA);
		assert.equal(JSON.parse(readFileSync(join(workdir, "state.json"), "utf8")).publishedSha, AI_SHA);

		// 3. 诊断结果保留 protectionReason
		const collected = collectDiagnostics({ workdir, outputDir: diagDir, cwd: fileURLToPath(new URL("../../", import.meta.url)) });
		assert.equal(collected.result.protectionReason, "sha-mismatch");
		assert.match(collected.summary, /分支保护：manual-changes-protected（sha-mismatch）/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("pi-adapt workflow: enforces explicit remote SHA lease, pause label recheck and post-push SHA stamping", () => {
	const workflow = readFileSync(new URL("../../.github/workflows/pi-adapt.yml", import.meta.url), "utf8");
	assert.match(workflow, /EXPECTED_REMOTE_SHA: \$\{\{ steps\.check\.outputs\.expected_remote_sha \}\}/);
	assert.match(workflow, /git push --force-with-lease="refs\/heads\/chore\/adapt-pi:\$\{EXPECTED_REMOTE_SHA\}" origin chore\/adapt-pi/);
	assert.doesNotMatch(workflow, /git push --force-with-lease origin/);
	assert.match(workflow, /PR_LABELS="\$\(gh pr view "\$EXISTING_PR" --json labels -q '\.labels\[\]\.name'\)"/);
	assert.match(workflow, /grep -Fixq manual-in-progress/);
	assert.match(workflow, /node scripts\/pi-adapt\.mjs stamp-pr-body "\$COMMIT_SHA"/);
	assert.ok(workflow.indexOf("stamp-pr-body") > workflow.indexOf("git push --force-with-lease"));
	assert.ok(workflow.indexOf("gh pr edit \"$EXISTING_PR\"") > workflow.indexOf("stamp-pr-body"));
	assert.ok(workflow.indexOf("gh pr create") > workflow.indexOf("stamp-pr-body"));
});
