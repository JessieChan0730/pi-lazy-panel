import assert from "node:assert/strict";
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
	extractPrTargetVersion,
	findAdaptPr,
	formatPrTargetMarker,
	parseVersion,
	selectAgent,
	truncateText,
} from "../../scripts/pi-adapt-core.mjs";

test("buildAgentEnv: maps existing OpenAI key to Codex without mutating parent environment", () => {
	const env = { OPENAI_API_KEY: " test-key ", OPENAI_BASE_URL: "https://example.test/v1", PATH: "test-path" };
	assert.deepEqual(buildAgentEnv("codex", env), { ...env, CODEX_API_KEY: "test-key" });
	assert.deepEqual(env, { OPENAI_API_KEY: " test-key ", OPENAI_BASE_URL: "https://example.test/v1", PATH: "test-path" });
	assert.deepEqual(buildAgentEnv("claude", env), env);
	assert.deepEqual(buildAgentEnv("codex"), {});
});

test("buildAgentEnv: prefers native Codex key and falls back when it is blank", () => {
	assert.equal(buildAgentEnv("codex", { CODEX_API_KEY: "native", OPENAI_API_KEY: "fallback" }).CODEX_API_KEY, "native");
	assert.equal(buildAgentEnv("codex", { CODEX_API_KEY: "  ", OPENAI_API_KEY: "fallback" }).CODEX_API_KEY, "fallback");
	assert.deepEqual(selectAgent({ preference: "codex", env: { CODEX_API_KEY: "native" } }), { ok: true, agent: "codex" });
	assert.equal(selectAgent({ preference: "codex", env: { CODEX_API_KEY: " " } }).ok, false);
});

test("buildAgentArgs: Codex uses explicit workspace sandbox and reads prompt from stdin", () => {
	const expected = ["exec", "--sandbox", "workspace-write", "-c", 'approval_policy="never"'];
	assert.deepEqual(buildAgentArgs("codex"), [...expected, "-"]);
	assert.deepEqual(buildAgentArgs("codex", "deepseek-v4.1-flash"), [
		...expected, "--model", "deepseek-v4.1-flash", "-",
	]);
	assert.ok(!buildAgentArgs("codex").includes("--full-auto"));
});

test("buildAgentArgs: custom Codex endpoint explicitly selects a provider without exposing credentials", () => {
	const env = { OPENAI_BASE_URL: " https://agentrouter.org/v1/ ", OPENAI_API_KEY: "private-key" };
	assert.deepEqual(buildAgentArgs("codex", "deepseek-v4.1-flash", env), [
		"exec", "--sandbox", "workspace-write", "-c", 'approval_policy="never"',
		"-c", 'model_provider="pi_adapt"',
		"-c", 'model_providers.pi_adapt.name="PI Adapt"',
		"-c", 'model_providers.pi_adapt.base_url="https://agentrouter.org/v1"',
		"-c", 'model_providers.pi_adapt.wire_api="responses"',
		"-c", 'model_providers.pi_adapt.env_key="CODEX_API_KEY"',
		"-c", "model_providers.pi_adapt.requires_openai_auth=false",
		"--model", "deepseek-v4.1-flash", "-",
	]);
	assert.deepEqual(env, { OPENAI_BASE_URL: " https://agentrouter.org/v1/ ", OPENAI_API_KEY: "private-key" });
	assert.ok(!buildAgentArgs("codex", "", env).join(" ").includes("private-key"));
});

test("buildAgentArgs: blank endpoints preserve defaults and local HTTP endpoints are supported", () => {
	assert.deepEqual(buildAgentArgs("codex", "", { OPENAI_BASE_URL: "  " }), buildAgentArgs("codex"));
	assert.ok(buildAgentArgs("codex", "", { OPENAI_BASE_URL: "http://127.0.0.1:3425/v1" })
		.includes('model_providers.pi_adapt.base_url="http://127.0.0.1:3425/v1"'));
	assert.deepEqual(buildAgentArgs("claude", "sonnet", { OPENAI_BASE_URL: "invalid" }), buildAgentArgs("claude", "sonnet"));
});

test("buildAgentArgs: rejects malformed endpoints and credentials embedded in URLs", () => {
	for (const url of ["invalid", "file:///tmp/api", "https://user:secret@example.test/v1", "https://example.test/v1?key=secret", "https://example.test/v1#fragment"]) {
		assert.throws(() => buildAgentArgs("codex", "", { OPENAI_BASE_URL: url }));
	}
});

test("buildAgentArgs: Claude preserves non-interactive text output and optional model", () => {
	const expected = ["-p", "--dangerously-skip-permissions", "--output-format", "text"];
	assert.deepEqual(buildAgentArgs("claude"), expected);
	assert.deepEqual(buildAgentArgs("claude", "sonnet"), [...expected, "--model", "sonnet"]);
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

test("decideAdapt: handles up-to-date, new version, PR dedup, stale PR update and force", () => {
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
		existingPr: pr(50, formatPrTargetMarker("1.7.0")),
	});
	assert.equal(stale.shouldRun, true);
	assert.equal(stale.reason, "update-pr");
	assert.equal(stale.existingPrNumber, 50);

	const forced = decideAdapt({
		currentVersion: "1.6.0",
		latestVersion: "1.6.0",
		existingPr: pr(50, formatPrTargetMarker("1.6.0")),
		force: true,
	});
	assert.equal(forced.shouldRun, true);
	assert.equal(forced.reason, "forced");

	const invalid = decideAdapt({ currentVersion: "1.6.0", latestVersion: "1.7.0-beta.1" });
	assert.equal(invalid.shouldRun, false);
	assert.equal(invalid.reason, "invalid-version");
});

test("selectAgent: auto prefers Claude, falls back to Codex, honors explicit overrides", () => {
	assert.deepEqual(
		selectAgent({ preference: "auto", env: { ANTHROPIC_API_KEY: "k1", OPENAI_API_KEY: "k2" } }),
		{ ok: true, agent: "claude" },
	);
	assert.deepEqual(
		selectAgent({ preference: "auto", env: { CLAUDE_CODE_OAUTH_TOKEN: "tok" } }),
		{ ok: true, agent: "claude" },
	);
	assert.deepEqual(
		selectAgent({ preference: "auto", env: { OPENAI_API_KEY: "k2" } }),
		{ ok: true, agent: "codex" },
	);
	assert.equal(selectAgent({ preference: "auto", env: {} }).ok, false);

	assert.deepEqual(
		selectAgent({ preference: "codex", env: { ANTHROPIC_API_KEY: "k1", OPENAI_API_KEY: "k2" } }),
		{ ok: true, agent: "codex" },
	);
	assert.equal(selectAgent({ preference: "claude", env: { OPENAI_API_KEY: "k2" } }).ok, false);
	assert.equal(selectAgent({ preference: "gemini", env: { ANTHROPIC_API_KEY: "k1" } }).ok, false);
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
		agent: "claude",
		model: "claude-sonnet-4-5",
		hasSourceChanges: true,
		changedFiles: ["package.json", "src/ui/app.ts"],
		checks,
		reportMarkdown: "## 结论\n\n存在 1 处类型错误需人工确认。",
		runUrl: "https://github.com/JessieChan0730/pi-lazy-panel/actions/runs/123",
	});

	assert.equal(extractPrTargetVersion(body), "1.7.0");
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
