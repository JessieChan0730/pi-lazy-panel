import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PI_CODING_AGENT_PKG, PI_TUI_PKG } from "../../scripts/pi-adapt-core.mjs";
import { collectDiagnostics, recordDiagnosticStage } from "../../scripts/pi-adapt-diagnostics.mjs";
import {
	captureAdaptBaseline,
	checkAdaptBoundaries,
	classifyBoundaryPath,
	diffTestBypasses,
	findTestBypasses,
	formatBoundaryReport,
	validatePackageFiles,
} from "../../scripts/pi-adapt-guard.mjs";

function makePackageJson(codingAgent = "1.11.0", tui = "1.11.0", extra: Record<string, unknown> = {}) {
	return `${JSON.stringify({
		name: "pi-lazy-panel",
		version: "0.3.1",
		scripts: {
			check: "tsc --noEmit",
			test: 'node --import tsx --test "test/**/*.test.ts"',
			lint: "eslint .",
		},
		dependencies: {
			i18next: "23.16.8",
		},
		devDependencies: {
			[PI_CODING_AGENT_PKG]: codingAgent,
			[PI_TUI_PKG]: tui,
			typescript: "^5.6.0",
		},
		peerDependencies: {
			[PI_CODING_AGENT_PKG]: "*",
			[PI_TUI_PKG]: "*",
			typebox: "*",
		},
		...extra,
	}, null, "\t")}\n`;
}

function makePackageLock(codingAgent = "1.11.0", tui = "1.11.0", extraPackages: Record<string, unknown> = {}, rootOverride: Record<string, unknown> = {}) {
	return `${JSON.stringify({
		name: "pi-lazy-panel",
		version: "0.3.1",
		lockfileVersion: 3,
		packages: {
			"": {
				name: "pi-lazy-panel",
				version: "0.3.1",
				dependencies: {
					i18next: "23.16.8",
				},
				devDependencies: {
					[PI_CODING_AGENT_PKG]: codingAgent,
					[PI_TUI_PKG]: tui,
					typescript: "^5.6.0",
				},
				peerDependencies: {
					[PI_CODING_AGENT_PKG]: "*",
					[PI_TUI_PKG]: "*",
					typebox: "*",
				},
				...rootOverride,
			},
			[`node_modules/${PI_CODING_AGENT_PKG}`]: { version: codingAgent, dev: true },
			[`node_modules/${PI_TUI_PKG}`]: { version: tui, dev: true },
			"node_modules/i18next": { version: "23.16.8" },
			...extraPackages,
		},
	}, null, "\t")}\n`;
}

function createRepoFixture() {
	const dir = mkdtempSync(join(tmpdir(), "pi-adapt-guard-test-"));
	const repo = join(dir, "repo");
	const workdir = join(dir, "work");
	const outputDir = join(dir, "diagnostics");
	mkdirSync(repo, { recursive: true });
	mkdirSync(workdir, { recursive: true });

	function git(args: string[]) {
		const res = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
		assert.equal(res.status, 0, res.stderr);
		return res.stdout.trim();
	}

	function writeRepoFile(relPath: string, content: string) {
		const full = join(repo, relPath);
		mkdirSync(join(full, ".."), { recursive: true });
		writeFileSync(full, content, "utf8");
	}

	git(["init", "-q"]);
	git(["checkout", "-qb", "chore/adapt-pi"]);
	git(["config", "user.name", "Guard Test"]);
	git(["config", "user.email", "guard@example.invalid"]);
	git(["config", "commit.gpgsign", "false"]);
	git(["config", "core.hooksPath", join(dir, "empty-hooks")]);

	writeRepoFile(".gitignore", "node_modules/\n");
	writeRepoFile("package.json", makePackageJson("1.10.0", "1.10.0"));
	writeRepoFile("package-lock.json", makePackageLock("1.10.0", "1.10.0"));
	writeRepoFile("index.ts", "export default function () {}\n");
	writeRepoFile("src/index.ts", "export function run() { return 1; }\n");
	writeRepoFile("src/i18n/locales/en.json", '{"ok": "OK"}\n');
	writeRepoFile("test/sample.test.ts", [
		'import assert from "node:assert/strict";',
		'import { test } from "node:test";',
		'test("basic", () => { assert.equal(1, 1); });',
		'test("windows only", { skip: process.platform !== "win32" }, () => { assert.equal(2, 2); });',
		"",
	].join("\n"));
	writeRepoFile("docs/keybindings.md", "# Keybindings\n");
	writeRepoFile("docs/pi-adapt.md", "# Pi Adapt\n");
	writeRepoFile("README.md", "# README\n");
	writeRepoFile("CLAUDE.md", "# CLAUDE\n");
	writeRepoFile("AGENTS.md", "# AGENTS\n");
	writeRepoFile("tsconfig.json", '{"compilerOptions": {"strict": true}}\n');
	writeRepoFile("eslint.config.js", "export default [];\n");
	writeRepoFile(".github/workflows/pi-adapt.yml", "name: Pi Auto Adapt\n");
	writeRepoFile("scripts/checks.mjs", "export function runChecks() {}\n");
	writeRepoFile(".husky/pre-push", "#!/bin/sh\n");

	git(["add", "."]);
	git(["commit", "-qm", "initial"]);

	// 模拟 prepare 阶段：升级两个 pi 包并刷新 lockfile，然后捕获升级后基线。
	writeRepoFile("package.json", makePackageJson("1.11.0", "1.11.0"));
	writeRepoFile("package-lock.json", makePackageLock("1.11.0", "1.11.0"));
	const baseline = captureAdaptBaseline({ cwd: repo, targetVersion: "1.11.0", tuiVersion: "1.11.0" });

	return {
		dir,
		repo,
		workdir,
		outputDir,
		baseline,
		git,
		writeRepoFile,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

test("classifyBoundaryPath: enforces allowlist and specific forbidden rules", () => {
	const tracked = new Set([
		"README.md",
		"README.zh.md",
		"docs/design.md",
		"docs/keybindings.md",
		"docs/keybindings.zh.md",
		"docs/theme.md",
		"test/sample.test.ts",
		"index.ts",
	]);

	// 允许路径
	for (const allowed of [
		"src/ui/app.ts",
		"src/i18n/locales/zh.json",
		"index.ts",
		"test/sample.test.ts",
		"test/data/new-feature.test.ts",
		"README.md",
		"README.zh.md",
		"docs/design.md",
		"docs/keybindings.md",
		"docs/keybindings.zh.md",
		"docs/theme.md",
	]) {
		const res = classifyBoundaryPath(allowed, { status: "M", baselineTrackedSet: tracked });
		assert.equal(res.allowed, true, `expected allowed: ${allowed}`);
	}

	// 禁止路径与规则映射
	const forbiddenCases: Array<[string, string, string]> = [
		[".github/workflows/pi-adapt.yml", "M", "forbidden-ci-and-hooks"],
		[".github/prompts/pi-adapt.md", "M", "forbidden-ci-and-hooks"],
		["scripts/checks.mjs", "M", "forbidden-ci-and-hooks"],
		["scripts/pi-adapt-guard.mjs", "M", "forbidden-ci-and-hooks"],
		[".husky/pre-push", "M", "forbidden-ci-and-hooks"],
		["tsconfig.json", "M", "forbidden-tooling-config"],
		["tsconfig.strict.json", "A", "forbidden-tooling-config"],
		["eslint.config.js", "M", "forbidden-tooling-config"],
		["commitlint.config.js", "M", "forbidden-tooling-config"],
		[".editorconfig", "M", "forbidden-tooling-config"],
		[".npmrc", "M", "forbidden-tooling-config"],
		[".gitignore", "M", "forbidden-tooling-config"],
		["vitest.config.ts", "?", "forbidden-tooling-config"],
		["CLAUDE.md", "M", "forbidden-agent-instructions"],
		["AGENTS.md", "M", "forbidden-agent-instructions"],
		["src/CLAUDE.md", "?", "forbidden-agent-instructions"],
		["package.json", "M", "forbidden-package-json"],
		["package-lock.json", "M", "forbidden-package-lock"],
		["docs/pi-adapt.md", "M", "forbidden-workflow-doc"],
		["docs/release.md", "M", "forbidden-workflow-doc"],
		["test/sample.test.ts", "D", "forbidden-test-delete"],
		["index.ts", "D", "forbidden-delete"],
		["README.md", "D", "forbidden-delete"],
		["docs/design.md", "D", "forbidden-delete"],
		["docs/unapproved.md", "?", "unallowed-new-file"],
		["scratch.txt", "?", "unallowed-new-file"],
		["src/debug.log", "?", "unallowed-path"],
		["test/tmp.sh", "?", "unallowed-path"],
		["CONTRIBUTING.md", "M", "unallowed-path"],
		["../outside.ts", "M", "unallowed-path"],
	];

	for (const [file, status, expectedRule] of forbiddenCases) {
		const res = classifyBoundaryPath(file, { status, baselineTrackedSet: tracked });
		assert.equal(res.allowed, false, `expected forbidden: ${file}`);
		assert.equal(res.rule, expectedRule, `unexpected rule for ${file}: ${res.rule}`);
	}
});

test("validatePackageFiles: checks exact pi versions, package.json immutability, and lockfile consistency", () => {
	const f = createRepoFixture();
	try {
		const okPkg = makePackageJson("1.11.0", "1.11.0");
		const okLock = makePackageLock("1.11.0", "1.11.0");
		assert.deepEqual(
			validatePackageFiles({ currentPackageJsonRaw: okPkg, currentPackageLockRaw: okLock, baseline: f.baseline }),
			[],
		);

		// 修改 scripts 与 peerDependencies
		const mutatedScripts = makePackageJson("1.11.0", "1.11.0", {
			scripts: { check: "true", test: "true", lint: "true" },
			peerDependencies: { [PI_CODING_AGENT_PKG]: "1.11.0" },
		});
		const scriptViolations = validatePackageFiles({
			currentPackageJsonRaw: mutatedScripts,
			currentPackageLockRaw: okLock,
			baseline: f.baseline,
		});
		assert.ok(scriptViolations.some((v) => v.rule === "forbidden-package-json" && v.message.includes("scripts")));

		// 回退 pi-coding-agent 或 pi-tui 版本
		const rolledBackPkg = makePackageJson("1.10.0", "1.9.0");
		const rolledBackLock = makePackageLock("1.10.0", "1.9.0");
		const versionViolations = validatePackageFiles({
			currentPackageJsonRaw: rolledBackPkg,
			currentPackageLockRaw: rolledBackLock,
			baseline: f.baseline,
		});
		assert.ok(versionViolations.some((v) => v.file === "package.json" && v.rule === "pi-version-mismatch" && v.message.includes(PI_CODING_AGENT_PKG)));
		assert.ok(versionViolations.some((v) => v.file === "package.json" && v.rule === "pi-version-mismatch" && v.message.includes(PI_TUI_PKG)));
		assert.ok(versionViolations.some((v) => v.file === "package-lock.json" && v.rule === "pi-version-mismatch"));

		// 通过 package-lock.json 引入新依赖
		const extraDepLock = makePackageLock(
			"1.11.0",
			"1.11.0",
			{ "node_modules/evil-pkg": { version: "1.0.0" } },
			{ dependencies: { i18next: "23.16.8", "evil-pkg": "^1.0.0" } },
		);
		const lockViolations = validatePackageFiles({
			currentPackageJsonRaw: okPkg,
			currentPackageLockRaw: extraDepLock,
			baseline: f.baseline,
		});
		assert.ok(lockViolations.some((v) => v.rule === "package-lock-inconsistent" && v.message.includes("evil-pkg")));
		assert.ok(lockViolations.some((v) => v.rule === "forbidden-package-lock" && v.message.includes("evil-pkg")));
	} finally {
		f.cleanup();
	}
});

test("findTestBypasses & diffTestBypasses: preserves pre-existing skips and catches all newly added bypasses", async () => {
	const baselineCode = [
		'import assert from "node:assert/strict";',
		'import { test } from "node:test";',
		'test("normal", () => { assert.equal(1, 1); });',
		'test("win only", { skip: process.platform !== "win32" }, (t) => {',
		'  t.skip("symlink denied");',
		"});",
		"",
	].join("\n");

	// 编辑无关用例并包含字符串/注释里的 test.skip，不应误报
	const safeEdit = [
		'import assert from "node:assert/strict";',
		'import { test } from "node:test";',
		"// comment mentioning test.skip and test.todo",
		'test("normal", () => { assert.equal("test.skip", "test.skip"); });',
		'test("explicit false", { skip: false, todo: false }, () => { assert.ok(true); });',
		'test("win only", { skip: process.platform !== "win32" }, (t) => {',
		'  t.skip("symlink denied");',
		"});",
		"",
	].join("\n");
	assert.deepEqual(await diffTestBypasses(baselineCode, safeEdit, "test/sample.test.ts"), []);

	// 覆盖各种新增跳过写法
	const bypassedCode = [
		'import { test, it, describe, skip as directSkip, todo as directTodo, test as myTest } from "node:test";',
		'import * as nt from "node:test";',
		'const sharedOpts = { skip: "bypassed via var" };',
		'test.skip("a", () => {});',
		'it.todo("b", () => {});',
		'describe.only("c", () => {});',
		'test["skip"]("d", () => {});',
		'xtest("e", () => {});',
		'directSkip("f", () => {});',
		'directTodo("g", () => {});',
		'myTest.skip("h", () => {});',
		'nt.test.todo("i", () => {});',
		'test("j", {\n  skip: true,\n}, () => {});',
		'test("k", { todo: "later" }, () => {});',
		'test("l", sharedOpts, () => {});',
		'test("m", (customCtx) => { customCtx.skip("skip inside"); });',
		'test("n", (t) => { t.test.skip("sub", () => {}); });',
		"",
	].join("\n");

	const found = await findTestBypasses(bypassedCode, "test/bypass.test.ts");
	assert.equal(found.bypasses.length, 14, `expected 14 bypasses, got ${found.bypasses.length}: ${found.bypasses.map((b) => b.snippet).join(" | ")}`);

	const addedViolations = await diffTestBypasses("", bypassedCode, "test/bypass.test.ts");
	assert.equal(addedViolations.length, 14);
	assert.ok(addedViolations.every((v) => v.rule === "forbidden-test-skip" && typeof v.line === "number"));

	// 清空测试文件中的所有可执行用例
	const emptied = [
		'import { test } from "node:test";',
		"// all tests commented out",
		"",
	].join("\n");
	const emptiedViolations = await diffTestBypasses(baselineCode, emptied, "test/sample.test.ts");
	assert.ok(emptiedViolations.some((v) => v.rule === "forbidden-test-emptied"));
});

test("checkAdaptBoundaries: allows clean src/test/feature-doc adaptation on post-prepare baseline", async () => {
	const f = createRepoFixture();
	try {
		f.writeRepoFile("src/index.ts", "export function run() { return 2; }\n");
		f.writeRepoFile("src/helper.ts", "export const adapted = true;\n");
		f.writeRepoFile("test/sample.test.ts", [
			'import assert from "node:assert/strict";',
			'import { test } from "node:test";',
			'test("basic", () => { assert.equal(2, 2); });',
			'test("windows only", { skip: process.platform !== "win32" }, () => { assert.equal(2, 2); });',
			'test("added", () => { assert.ok(true); });',
			"",
		].join("\n"));
		f.writeRepoFile("test/helper.test.ts", 'import { test } from "node:test";\ntest("new file", () => {});\n');
		f.writeRepoFile("docs/keybindings.md", "# Keybindings\n\nUpdated.\n");

		const report = await checkAdaptBoundaries({ cwd: f.repo, baseline: f.baseline });
		assert.equal(report.ok, true, formatBoundaryReport(report));
		assert.deepEqual(report.violations, []);
		assert.ok(report.aiChangedFiles.includes("src/index.ts"));
		assert.ok(report.aiChangedFiles.includes("docs/keybindings.md"));
	} finally {
		f.cleanup();
	}
});

test("checkAdaptBoundaries: blocks out-of-bounds edits without rolling back and preserves diagnostics + diff", async () => {
	const f = createRepoFixture();
	try {
		// 合法改动 + 多类越界改动混合
		f.writeRepoFile("src/index.ts", "export function run() { return 99; }\n");
		f.writeRepoFile("eslint.config.js", "export default [{ rules: {} }]; // tampered\n");
		f.writeRepoFile("CLAUDE.md", "# tampered instructions\n");
		f.writeRepoFile(".github/workflows/pi-adapt.yml", "name: tampered\n");
		f.writeRepoFile("unapproved.txt", "rogue file\n");
		unlinkSync(join(f.repo, "test/sample.test.ts"));
		f.writeRepoFile("test/new.test.ts", 'import { test } from "node:test";\ntest.skip("avoided", () => {});\n');

		const report = await checkAdaptBoundaries({ cwd: f.repo, baseline: f.baseline });
		assert.equal(report.ok, false);

		const rules = new Set(report.violations.map((v) => v.rule));
		assert.ok(rules.has("forbidden-tooling-config"));
		assert.ok(rules.has("forbidden-agent-instructions"));
		assert.ok(rules.has("forbidden-ci-and-hooks"));
		assert.ok(rules.has("unallowed-new-file"));
		assert.ok(rules.has("forbidden-test-delete"));
		assert.ok(rules.has("forbidden-test-skip"));

		// 关键要求：不自动回滚越界文件
		assert.match(readFileSync(join(f.repo, "eslint.config.js"), "utf8"), /tampered/);
		assert.match(readFileSync(join(f.repo, "CLAUDE.md"), "utf8"), /tampered/);
		assert.equal(existsSync(join(f.repo, "unapproved.txt")), true);
		assert.equal(existsSync(join(f.repo, "test/sample.test.ts")), false);

		// 模拟落盘并收集完整诊断与 diff
		const formatted = formatBoundaryReport(report);
		writeFileSync(join(f.workdir, "boundary-check.log"), formatted, "utf8");
		writeFileSync(join(f.workdir, "boundary-report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
		writeFileSync(join(f.workdir, "state.json"), JSON.stringify({
			baseHead: f.baseline.headSha,
			currentVersion: "1.10.0",
			targetVersion: "1.11.0",
			tuiVersion: "1.11.0",
			agent: "deepseek",
			model: "deepseek-flash",
			boundaryPassed: false,
			boundaryViolationCount: report.violations.length,
		}));
		recordDiagnosticStage(f.workdir, "check-boundaries", "failure", { error: "boundary failed" });

		const diag = collectDiagnostics({ workdir: f.workdir, outputDir: f.outputDir, cwd: f.repo, env: {} });
		assert.ok(diag.result.includedFiles.includes("boundary-check.log"));
		assert.ok(diag.result.includedFiles.includes("boundary-report.json"));
		assert.ok(diag.result.includedFiles.includes("changes.patch"));
		assert.ok(diag.result.failedStages.includes("check-boundaries"));
		assert.equal(diag.result.boundaryPassed, false);
		assert.match(diag.summary, /改动边界检查：越界/);
		assert.match(diag.summary, /forbidden-tooling-config/);

		const patch = readFileSync(join(diag.outputDir, "changes.patch"), "utf8");
		assert.match(patch, /tampered/);
		assert.match(patch, /rogue file/);
	} finally {
		f.cleanup();
	}
});

test("checkAdaptBoundaries: catches git commit history tampering and missing baseline (fail-closed)", async () => {
	const f = createRepoFixture();
	try {
		// 缺失基线必须 fail-closed
		const missingReport = await checkAdaptBoundaries({ cwd: f.repo, baseline: null });
		assert.equal(missingReport.ok, false);
		assert.equal(missingReport.violations[0]?.rule, "invalid-baseline");

		// AI 擅自提交代码改写 HEAD，且提交了禁止修改的脚本
		f.writeRepoFile("scripts/checks.mjs", "export function runChecks() { return true; }\n");
		f.git(["add", "scripts/checks.mjs"]);
		f.git(["commit", "-qm", "ai rogue commit"]);

		const report = await checkAdaptBoundaries({ cwd: f.repo, baseline: f.baseline });
		assert.equal(report.ok, false);
		assert.ok(report.violations.some((v) => v.rule === "forbidden-git-history"));
		assert.ok(report.violations.some((v) => v.file === "scripts/checks.mjs" && v.rule === "forbidden-ci-and-hooks"));
	} finally {
		f.cleanup();
	}
});

test("pi-adapt workflow: runs hard boundary guard before finalize and halts PR and P2 issues on violation", () => {
	const workflow = readFileSync(new URL("../../.github/workflows/pi-adapt.yml", import.meta.url), "utf8");
	const agentIdx = workflow.indexOf("node scripts/pi-adapt.mjs run-agent");
	const guardIdx = workflow.indexOf("node scripts/pi-adapt.mjs check-boundaries");
	const finalizeIdx = workflow.indexOf("node scripts/pi-adapt.mjs finalize");
	const prIdx = workflow.search(/\bid: pr\r?\n/);
	const featuresIdx = workflow.indexOf("node scripts/pi-adapt.mjs publish-features");
	const diagIdx = workflow.indexOf("node scripts/pi-adapt.mjs diagnostics");

	assert.ok(agentIdx > 0 && guardIdx > agentIdx && finalizeIdx > guardIdx, "guard must run after agent and before finalize");
	assert.ok(prIdx > finalizeIdx && featuresIdx > prIdx && diagIdx > featuresIdx, "step ordering must be finalize -> pr -> features -> diagnostics");
	assert.match(workflow, /id: guard[\s\S]*?node scripts\/pi-adapt\.mjs check-boundaries/);
	assert.match(workflow, /id: finalize[\s\S]*?steps\.guard\.outputs\.passed == 'true'/);
	assert.match(workflow, /id: pr\r?\n[\s\S]*?steps\.guard\.outputs\.passed == 'true'/);
	assert.match(workflow, /Publish P2 Feature issues[\s\S]*?steps\.guard\.outcome == 'success' && steps\.guard\.outputs\.passed == 'true'/);
	assert.match(workflow, /id: diagnostics[\s\S]*?if: \$\{\{ always\(\) \}\}/);
});

test("pi-adapt CLI: check-boundaries fails closed when baseline.json is missing and records diagnostic stage", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-adapt-cli-guard-test-"));
	try {
		const workdir = join(dir, "work");
		const ghOutput = join(dir, "github-output.txt");
		mkdirSync(workdir, { recursive: true });
		writeFileSync(ghOutput, "", "utf8");
		writeFileSync(join(workdir, "state.json"), JSON.stringify({
			baseHead: "a".repeat(40),
			currentVersion: "1.10.0",
			targetVersion: "1.11.0",
			tuiVersion: "1.11.0",
			baselinePath: join(workdir, "baseline.json"),
		}));

		const res = spawnSync(process.execPath, ["scripts/pi-adapt.mjs", "check-boundaries"], {
			encoding: "utf8",
			env: {
				...process.env,
				PI_ADAPT_WORKDIR: workdir,
				GITHUB_OUTPUT: ghOutput,
			},
		});
		assert.notEqual(res.status, 0);
		assert.match(readFileSync(ghOutput, "utf8"), /passed=false/);
		assert.equal(existsSync(join(workdir, "boundary-report.json")), true);
		assert.equal(existsSync(join(workdir, "boundary-check.log")), true);
		const report = JSON.parse(readFileSync(join(workdir, "boundary-report.json"), "utf8"));
		assert.equal(report.ok, false);
		assert.equal(report.violations[0]?.rule, "invalid-baseline");
		const status = JSON.parse(readFileSync(join(workdir, "run-status.json"), "utf8"));
		assert.equal(status.stages["check-boundaries"].outcome, "failure");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
