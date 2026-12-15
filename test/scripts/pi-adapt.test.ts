import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { CheckItemResult, PullRequestSummary } from "../../scripts/pi-adapt-core.mjs";
import {
	ADAPT_BRANCH,
	ADAPT_LABEL,
	assemblePrompt,
	buildAgentArgs,
	buildAgentEnv,
	buildCommitMessage,
	buildEmailSummary,
	buildPrBody,
	buildPrTitle,
	classifyChangedFiles,
	compareVersions,
	decideAdapt,
	extractIncrementalChangelog,
	extractPrCommitSha,
	extractPrTargetVersion,
	findAdaptPr,
	formatPrCommitMarker,
	formatPrTargetMarker,
	parseVersion,
	resolveAdaptModel,
	selectAgent,
	truncateText,
} from "../../scripts/pi-adapt-core.mjs";

test("buildAgentEnv: passes DeepSeek key via environment without mutating parent", () => {
	const env = { DEEPSEEK_API_KEY: " test-key ", PATH: "test-path" };
	assert.deepEqual(buildAgentEnv("deepseek", env), { DEEPSEEK_API_KEY: "test-key", PATH: "test-path", PI_OFFLINE: "1" });
	assert.deepEqual(env, { DEEPSEEK_API_KEY: " test-key ", PATH: "test-path" });
	assert.equal(buildAgentEnv("deepseek").DEEPSEEK_API_KEY, undefined);
	assert.ok(!buildAgentArgs("deepseek").join(" ").includes("test-key"));
});

test("buildAgentArgs: uses isolated non-interactive pi tools with official DeepSeek model", () => {
	assert.deepEqual(buildAgentArgs("deepseek"), [
		"--print", "--mode", "text", "--provider", "deepseek", "--model", "deepseek-flash",
		"--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-approve",
		"--tools", "read,bash,edit,write",
	]);
	assert.ok(buildAgentArgs("deepseek", "deepseek-v4-pro").includes("deepseek-v4-pro"));
	// 防止 JS 调用方绕过类型声明后落回其他 CLI。
	// @ts-expect-error Unsupported legacy provider
	assert.throws(() => buildAgentArgs("codex"), /仅支持 deepseek/);
	// @ts-expect-error Unsupported legacy provider
	assert.throws(() => buildAgentEnv("claude"), /仅支持 deepseek/);
});

test("resolveAdaptModel: defaults to Flash and rejects stale IDs and fuzzy/provider patterns", () => {
	assert.equal(resolveAdaptModel(), "deepseek-flash");
	assert.equal(resolveAdaptModel("  "), "deepseek-flash");
	assert.equal(resolveAdaptModel(" deepseek-v4-pro "), "deepseek-v4-pro");
	for (const model of ["deepseek-v4.1-flash", "flash", "deepseek/deepseek-flash", "deepseek-flash:high", "gpt-5"]) {
		assert.throws(() => resolveAdaptModel(model), /PI_ADAPT_MODEL/);
	}
});

test("pi-adapt workflow: only wires DeepSeek credentials and reuses installed pi CLI", () => {
	const workflow = readFileSync(new URL("../../.github/workflows/pi-adapt.yml", import.meta.url), "utf8");
	assert.match(workflow, /DEEPSEEK_API_KEY: \$\{\{ secrets\.DEEPSEEK_API_KEY \}\}/);
	assert.doesNotMatch(workflow, /ANTHROPIC_|CLAUDE_CODE_|OPENAI_|CODEX_|npm install -g|inputs\.agent|vars\.PI_ADAPT_AGENT/);
	assert.match(workflow, /PI_ADAPT_AGENT: deepseek/);
});

test("pi-adapt workflow: checks twice daily at 13:17 and 01:17 in Asia/Shanghai", () => {
	const workflow = readFileSync(new URL("../../.github/workflows/pi-adapt.yml", import.meta.url), "utf8");
	const schedules = [...workflow.matchAll(/- cron: "([^"]+)"/g)].map((match) => match[1]);
	assert.deepEqual(schedules, ["17 5,17 * * *"]);
	const beijingTime = new Intl.DateTimeFormat("en-GB", {
		timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
	});
	assert.deepEqual([5, 17].map((hour) => beijingTime.format(new Date(Date.UTC(2026, 0, 1, hour, 17)))), ["13:17", "01:17"]);
});

const SAMPLE_CHANGELOG = [
	"# Changelog",
	"",
	"## [Unreleased]",
	"",
	"- pending item",
	"",
	"## [1.8.0] - 2026-12-10",
	"",
	"### Added",
	"- future entry beyond target",
	"",
	"## [1.7.0] - 2026-12-05",
	"",
	"### Breaking Changes",
	"- SessionManager signature updated",
	"",
	"## [1.6.1] - 2026-11-28",
	"",
	"### Fixed",
	"- Fixed tree filter edge case",
	"",
	"## [1.6.0] - 2026-11-20",
	"",
	"### Added",
	"- Already adapted version",
].join("\r\n");

function pr(number: number, body: string | null, branch = ADAPT_BRANCH, labels: string[] = [ADAPT_LABEL]): PullRequestSummary {
	return {
		number,
		body,
		head: { ref: branch },
		labels: labels.map((name) => ({ name })),
	};
}

test("parseVersion & compareVersions: parses plain versions and rejects prereleases", () => {
	assert.deepEqual(parseVersion("1.6.0"), { major: 1, minor: 6, patch: 0, raw: "1.6.0" });
	assert.deepEqual(parseVersion(" ^1.10.2 "), { major: 1, minor: 10, patch: 2, raw: "1.10.2" });
	assert.deepEqual(parseVersion("v2.0.1"), { major: 2, minor: 0, patch: 1, raw: "2.0.1" });
	assert.equal(parseVersion("1.7.0-rc.1"), undefined);
	assert.equal(parseVersion("latest"), undefined);
	assert.equal(parseVersion(undefined), undefined);

	const a = parseVersion("1.6.9");
	const b = parseVersion("1.10.0");
	assert.ok(a && b);
	assert.ok(compareVersions(a, b) < 0);
	assert.ok(compareVersions(b, a) > 0);
	assert.equal(compareVersions(a, { ...a }), 0);
});

test("extractIncrementalChangelog: collects (from, to] across multi-version jumps, newest first", () => {
	const result = extractIncrementalChangelog(SAMPLE_CHANGELOG, "1.6.0", "1.7.0");
	assert.deepEqual(result.entries.map((entry) => entry.version), ["1.7.0", "1.6.1"]);
	assert.match(result.markdown, /^## \[1\.7\.0\] - 2026-12-05/);
	assert.match(result.markdown, /SessionManager signature updated/);
	assert.match(result.markdown, /## \[1\.6\.1\] - 2026-11-28/);
	assert.doesNotMatch(result.markdown, /1\.8\.0/);
	assert.doesNotMatch(result.markdown, /1\.6\.0/);
	assert.doesNotMatch(result.markdown, /Unreleased/);
});

test("extractIncrementalChangelog: returns empty when target is not newer than current", () => {
	assert.deepEqual(extractIncrementalChangelog(SAMPLE_CHANGELOG, "1.7.0", "1.7.0"), { entries: [], markdown: "" });
	assert.deepEqual(extractIncrementalChangelog(SAMPLE_CHANGELOG, "1.7.0", "1.6.0"), { entries: [], markdown: "" });
	assert.deepEqual(extractIncrementalChangelog("", "1.6.0", "1.7.0"), { entries: [], markdown: "" });
});

test("PR target marker round-trip and findAdaptPr priority", () => {
	const marker = formatPrTargetMarker("1.7.2");
	assert.equal(marker, "<!-- pi-adapt-target: 1.7.2 -->");
	assert.equal(extractPrTargetVersion(`intro\n${marker}\nbody`), "1.7.2");
	assert.equal(extractPrTargetVersion("no marker here"), undefined);

	const labeled = pr(12, marker, "feat/manual", [ADAPT_LABEL]);
	const branched = pr(15, marker, ADAPT_BRANCH, []);
	const unrelated = pr(18, "hello", "fix/something", ["bug"]);

	assert.equal(findAdaptPr([unrelated, labeled, branched])?.number, 15);
	assert.equal(findAdaptPr([unrelated, labeled])?.number, 12);
	assert.equal(findAdaptPr([unrelated]), undefined);
});

test("findAdaptPr: uses DeepSeek label, preserves legacy dedup and ignores unrelated provider PRs", () => {
	assert.equal(ADAPT_LABEL, "deepseek");
	const marker = formatPrTargetMarker("1.7.0");
	const legacy = pr(20, marker, "chore/legacy", ["pi-adapt"]);
	const current = pr(21, marker, "chore/current", [ADAPT_LABEL]);
	const unrelated = pr(22, "Update DeepSeek integration", "feat/deepseek", [ADAPT_LABEL]);
	assert.equal(findAdaptPr([legacy, unrelated, current])?.number, 21);
	assert.equal(findAdaptPr([unrelated, legacy])?.number, 20);
	assert.equal(findAdaptPr([unrelated]), undefined);
	assert.equal(findAdaptPr([pr(23, null, ADAPT_BRANCH, [])])?.number, 23);
	assert.equal(findAdaptPr([legacy], { label: "custom-adapt" }), undefined);
	assert.equal(decideAdapt({ currentVersion: "1.6.0", latestVersion: "1.7.0", existingPr: findAdaptPr([legacy]) }).shouldRun, false);

	const workflow = readFileSync(new URL("../../.github/workflows/pi-adapt.yml", import.meta.url), "utf8");
	assert.match(workflow, new RegExp(`gh label create ${ADAPT_LABEL} `));
	assert.match(workflow, new RegExp(`--add-label ${ADAPT_LABEL}`));
	assert.match(workflow, new RegExp(`--label ${ADAPT_LABEL}`));
	assert.match(workflow, /--remove-label pi-adapt/);
	assert.doesNotMatch(workflow, /--(?:add-)?label pi-adapt/);
});

test("decideAdapt: handles up-to-date, new version, PR dedup, stale PR update and force", () => {
	const autoSha = "a".repeat(40);
	const upToDate = decideAdapt({ currentVersion: "1.6.0", latestVersion: "1.6.0" });
	assert.equal(upToDate.shouldRun, false);
	assert.equal(upToDate.reason, "up-to-date");

	const fresh = decideAdapt({ currentVersion: "1.6.0", latestVersion: "1.7.0" });
	assert.equal(fresh.shouldRun, true);
	assert.equal(fresh.reason, "new-version");

	const covered = decideAdapt({
		currentVersion: "1.6.0",
		latestVersion: "1.7.0",
		existingPr: pr(50, formatPrTargetMarker("1.7.0")),
	});
	assert.equal(covered.shouldRun, false);
	assert.equal(covered.reason, "pr-already-covers");
	assert.equal(covered.existingPrNumber, 50);

	const stale = decideAdapt({
		currentVersion: "1.6.0",
		latestVersion: "1.7.1",
		existingPr: pr(50, `${formatPrTargetMarker("1.7.0")}\n${formatPrCommitMarker(autoSha)}`),
		remoteBranchSha: autoSha,
	});
	assert.equal(stale.shouldRun, true);
	assert.equal(stale.reason, "update-pr");
	assert.equal(stale.existingPrNumber, 50);
	assert.equal(stale.expectedRemoteSha, autoSha);

	const forced = decideAdapt({
		currentVersion: "1.6.0",
		latestVersion: "1.6.0",
		existingPr: pr(50, `${formatPrTargetMarker("1.6.0")}\n${formatPrCommitMarker(autoSha)}`),
		remoteBranchSha: autoSha,
		force: true,
	});
	assert.equal(forced.shouldRun, true);
	assert.equal(forced.reason, "forced");
	assert.equal(forced.expectedRemoteSha, autoSha);

	const invalid = decideAdapt({ currentVersion: "1.6.0", latestVersion: "1.7.0-beta.1" });
	assert.equal(invalid.shouldRun, false);
	assert.equal(invalid.reason, "invalid-version");
});

test("selectAgent: requires official DeepSeek key and never falls back to legacy providers", () => {
	assert.deepEqual(selectAgent({ env: { DEEPSEEK_API_KEY: "key" } }), { ok: true, agent: "deepseek" });
	assert.deepEqual(selectAgent({ preference: " DeepSeek ", env: { DEEPSEEK_API_KEY: "key" } }), { ok: true, agent: "deepseek" });
	assert.deepEqual(selectAgent({ preference: "", env: { DEEPSEEK_API_KEY: "key" } }), { ok: true, agent: "deepseek" });
	assert.equal(selectAgent().ok, false);
	assert.equal(selectAgent({ env: { DEEPSEEK_API_KEY: " " } }).ok, false);
	assert.equal(selectAgent({ env: { OPENAI_API_KEY: "old", ANTHROPIC_API_KEY: "old" } }).ok, false);
	for (const preference of ["auto", "codex", "claude", "gemini"]) {
		assert.equal(selectAgent({ preference, env: { DEEPSEEK_API_KEY: "key" } }).ok, false);
	}
});

test("truncateText & assemblePrompt: injects dynamic context and handles missing changelog", () => {
	assert.equal(truncateText("short text", 100), "short text");
	const clipped = truncateText("a".repeat(200), 80);
	assert.match(clipped, /已截断/);
	assert.ok(clipped.startsWith("aaaa"));
	assert.ok(clipped.endsWith("aaaa"));

	const prompt = assemblePrompt({
		template: "# Rules\nRead CLAUDE.md",
		fromVersion: "1.6.0",
		toVersion: "1.7.0",
		tuiVersion: "1.7.0",
		incrementalChangelog: "",
		baselineCheck: { ok: false, output: "TS2322: type mismatch" },
		baselineTest: { ok: true, output: "all passed" },
		reportPath: "/tmp/pi-adapt/report.md",
	});
	assert.match(prompt, /# Rules/);
	assert.match(prompt, /@earendil-works\/pi-coding-agent@1\.7\.0/);
	assert.match(prompt, /\/tmp\/pi-adapt\/report\.md/);
	assert.match(prompt, /未在 node_modules/);
	assert.match(prompt, /TS2322: type mismatch/);
	assert.match(prompt, /通过（退出码 0）/);
});

test("classifyChangedFiles: distinguishes baseline-only bumps from source changes", () => {
	const baselineOnly = classifyChangedFiles(["package-lock.json", "package.json"]);
	assert.equal(baselineOnly.hasSourceChanges, false);
	assert.deepEqual(baselineOnly.baselineFiles, ["package-lock.json", "package.json"]);
	assert.deepEqual(baselineOnly.codeFiles, []);

	const withSource = classifyChangedFiles([
		"package.json",
		"src\\ui\\app.ts",
		"src/i18n/locales/zh.json",
		"src/ui/app.ts",
	]);
	assert.equal(withSource.hasSourceChanges, true);
	assert.deepEqual(withSource.codeFiles, ["src/ui/app.ts"]);
	assert.deepEqual(withSource.otherFiles, ["src/i18n/locales/zh.json"]);
});

test("buildPrTitle & buildCommitMessage: follow Conventional Commits", () => {
	const conventionalRe = /^chore\(pi\): [a-z0-9 ._-]+$/;
	assert.equal(buildPrTitle({ toVersion: "1.7.0", hasSourceChanges: false, checksPassed: true }), "chore(pi): bump pi baseline to 1.7.0");
	assert.equal(buildPrTitle({ toVersion: "1.7.0", hasSourceChanges: true, checksPassed: true }), "chore(pi): adapt to pi 1.7.0");
	assert.equal(buildPrTitle({ toVersion: "1.7.0", hasSourceChanges: true, checksPassed: false }), "chore(pi): wip adapt to pi 1.7.0");

	const msg = buildCommitMessage({ fromVersion: "1.6.0", toVersion: "1.7.0", hasSourceChanges: true, checksPassed: true });
	const [subject] = msg.split("\n");
	assert.ok(subject && conventionalRe.test(subject));
	assert.match(msg, /1\.6\.0 to 1\.7\.0/);
});

test("buildPrBody & buildEmailSummary: embeds target marker, report, and collapsible failure details", () => {
	const checks: CheckItemResult[] = [
		{ name: "eslint", ok: true, output: "", ms: 1200 },
		{ name: "typecheck", ok: false, output: "src/ui/app.ts(10,5): error TS2345", note: "1 error", ms: 2500 },
	];
	const body = buildPrBody({
		fromVersion: "1.6.0",
		toVersion: "1.7.0",
		tuiVersion: "1.7.0",
		agent: "deepseek",
		model: "deepseek-flash",
		hasSourceChanges: true,
		changedFiles: ["package.json", "src/ui/app.ts"],
		checks,
		reportMarkdown: "## 结论\n\n存在 1 处类型错误需人工确认。",
		runUrl: "https://github.com/JessieChan0730/pi-lazy-panel/actions/runs/123",
		publishedSha: "0123456789abcdef0123456789abcdef01234567",
	});

	assert.equal(extractPrTargetVersion(body), "1.7.0");
	assert.equal(extractPrCommitSha(body), "0123456789abcdef0123456789abcdef01234567");
	assert.match(body, /Draft PR/);
	assert.match(body, /查看失败日志：typecheck/);
	assert.match(body, /error TS2345/);
	assert.match(body, /存在 1 处类型错误需人工确认/);

	const email = buildEmailSummary({
		fromVersion: "1.6.0",
		toVersion: "1.7.0",
		prUrl: "https://github.com/JessieChan0730/pi-lazy-panel/pull/99",
		isDraft: true,
		hasSourceChanges: true,
		checksPassed: false,
		reportMarkdown: "## 结论\n\n需要人工查看。",
	});
	assert.match(email.subject, /1\.6\.0 → 1\.7\.0/);
	assert.match(email.subject, /Draft/);
	assert.match(email.body, /pull\/99/);
	assert.match(email.body, /需要人工查看/);
});
