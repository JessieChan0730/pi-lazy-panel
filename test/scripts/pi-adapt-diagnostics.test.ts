import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { captureDiagnosticDiff, collectDiagnostics, recordDiagnosticStage, redactDiagnostics, runDiagnosticCommand } from "../../scripts/pi-adapt-diagnostics.mjs";

function fixture() {
	const dir = mkdtempSync(join(tmpdir(), "pi-adapt-diagnostics-test-"));
	const repo = join(dir, "repo");
	const workdir = join(dir, "work");
	const outputDir = join(dir, "diagnostics");
	mkdirSync(repo);
	mkdirSync(workdir);
	function git(args: string[]) {
		const result = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
		assert.equal(result.status, 0, result.stderr);
		return result.stdout.trim();
	}
	git(["init", "-q"]);
	git(["config", "user.name", "Diagnostics Test"]);
	git(["config", "user.email", "diagnostics@example.invalid"]);
	git(["config", "commit.gpgsign", "false"]);
	git(["config", "core.hooksPath", join(dir, "empty-hooks")]);
	writeFileSync(join(repo, "tracked.ts"), "export const value = 1;\n");
	writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
	git(["add", "."]);
	git(["commit", "-qm", "initial"]);
	const baseHead = git(["rev-parse", "HEAD"]);
	return { dir, repo, workdir, outputDir, baseHead, git, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("diagnostics redaction: exact, encoded, JSON escaped values and generic credentials", () => {
	const secret = "secret/value+with spaces";
	const jsonSecret = "line\nsecret";
	const text = `${secret} ${encodeURIComponent(secret)} ${JSON.stringify(jsonSecret)} Bearer abc123 sk-abcdefghijk ghp_abcdef github_pat_abcd password=abcdef api_key: "abcdef"`;
	const result = redactDiagnostics(text, { DEEPSEEK_API_KEY: secret, SMTP_PASSWORD: jsonSecret });
	for (const value of [secret, encodeURIComponent(secret), JSON.stringify(jsonSecret).slice(1, -1), "abc123", "sk-abcdefghijk", "ghp_abcdef", "github_pat_abcd", "abcdef"]) {
		assert.ok(!result.includes(value), value);
	}
	assert.match(result, /REDACTED/);
	assert.equal(redactDiagnostics("普通检查通过"), "普通检查通过");
	assert.doesNotMatch(redactDiagnostics("-----BEGIN PRIVATE KEY-----\nprivate\n-----END PRIVATE KEY-----"), /\nprivate\n/);
});

test("diagnostic command: persists stdout and stderr before nonzero exit", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-adapt-log-test-"));
	try {
		const logPath = join(dir, "agent.log");
		const result = await runDiagnosticCommand(process.execPath, ["-e", "process.stdout.write('partial output\\n'); process.stderr.write('failure details\\n'); process.exit(7)"], { logPath });
		assert.equal(result.ok, false);
		assert.equal(result.code, 7);
		assert.equal(result.timedOut, false);
		assert.match(readFileSync(logPath, "utf8"), /partial output/);
		assert.match(readFileSync(logPath, "utf8"), /failure details/);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("diagnostic command: handles spawn failure and EPIPE without losing error log", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-adapt-spawn-test-"));
	try {
		const logPath = join(dir, "agent.log");
		const result = await runDiagnosticCommand(join(dir, "missing-command"), [], { input: "prompt", logPath });
		assert.equal(result.ok, false);
		assert.match(readFileSync(logPath, "utf8"), /ENOENT/);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("diagnostic command: timeout retains earlier output and kills unresponsive process", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-adapt-timeout-test-"));
	try {
		const logPath = join(dir, "agent.log");
		const result = await runDiagnosticCommand(process.execPath, ["-e", "process.on('SIGTERM', () => {}); console.log('before timeout'); setInterval(() => {}, 1000)"], { logPath, timeoutMs: 1000, killGraceMs: 100 });
		assert.equal(result.ok, false);
		assert.equal(result.timedOut, true);
		assert.match(readFileSync(logPath, "utf8"), /before timeout/);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("diagnostic command: bounds memory but retains complete log and UTF-8 chunks", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-adapt-output-test-"));
	try {
		const logPath = join(dir, "agent.log");
		const result = await runDiagnosticCommand(process.execPath, ["-e", "const text = Buffer.from('中文'); process.stdout.write(text.subarray(0, 1)); setTimeout(() => { process.stdout.write(text.subarray(1)); process.stdout.write('a'.repeat(1100000)); }, 30)"], { logPath });
		assert.equal(result.ok, true);
		assert.match(result.output, /内存输出已截断/);
		assert.ok(result.output.length < 1050000);
		assert.match(readFileSync(logPath, "utf8"), /^中文/);
		assert.equal(readFileSync(logPath, "utf8").length, 1100002);
	} finally { rmSync(dir, { recursive: true, force: true }); }
});

test("diagnostic stages: records success/failure across independent commands", () => {
	const f = fixture();
	try {
		recordDiagnosticStage(f.workdir, "prepare", "success");
		recordDiagnosticStage(f.workdir, "run-agent", "failure", { error: "agent exited 7" });
		const status = JSON.parse(readFileSync(join(f.workdir, "run-status.json"), "utf8"));
		assert.equal(status.stages.prepare.outcome, "success");
		assert.equal(status.stages["run-agent"].error, "agent exited 7");
	} finally { f.cleanup(); }
});

test("diagnostic diff: retains committed/unstaged/new files and excludes credentials", () => {
	const f = fixture();
	try {
		writeFileSync(join(f.repo, "tracked.ts"), "export const value = 2;\n");
		f.git(["add", "tracked.ts"]);
		f.git(["commit", "-qm", "agent change"]);
		writeFileSync(join(f.repo, "tracked.ts"), "export const value = 3;\n");
		writeFileSync(join(f.repo, "new file.ts"), "export const added = true;\n");
		writeFileSync(join(f.repo, ".env"), "secret=should-not-copy");
		writeFileSync(join(f.repo, "auth.json"), "secret-auth");
		writeFileSync(join(f.repo, "private.key"), "private material");
		writeFileSync(join(f.repo, "image.bin"), Buffer.from([0, 1, 2]));
		const patch = captureDiagnosticDiff(f.repo, f.baseHead);
		assert.match(patch, /-export const value = 1/);
		assert.match(patch, /\+export const value = 3/);
		assert.match(patch, /\+export const added = true/);
		assert.doesNotMatch(patch, /should-not-copy|secret-auth|private material|image\.bin/);
		// 新文件的标准 diff 可实际应用；已有提交不影响差异基线。
		f.git(["reset", "--hard", f.baseHead]);
		rmSync(join(f.repo, "new file.ts"));
		const applied = spawnSync("git", ["apply", "--check", "-"], { cwd: f.repo, input: patch, encoding: "utf8" });
		assert.equal(applied.status, 0, applied.stderr);
	} finally { f.cleanup(); }
});

test("diagnostics collector: whitelists sanitized copies, does not upload raw state or agent directory", () => {
	const f = fixture();
	try {
		const env = { DEEPSEEK_API_KEY: "mock-secret-value", GH_TOKEN: "mock-github-value", GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "2", PI_ADAPT_PR_URL: "https://github.com/owner/repo/pull/1" };
		writeFileSync(join(f.workdir, "state.json"), JSON.stringify({ baseHead: f.baseHead, currentVersion: "1.10.0", targetVersion: "1.11.0", agent: "deepseek", model: "deepseek-flash", agentExitCode: 7, agentTimedOut: false, password: "never-upload-state" }));
		for (const file of ["prompt.md", "agent.log", "report.md", "checks.log", "feature-proposals.json"]) writeFileSync(join(f.workdir, file), `keep ${env.DEEPSEEK_API_KEY} ${env.GH_TOKEN}`);
		mkdirSync(join(f.workdir, "agent"));
		writeFileSync(join(f.workdir, "agent", "auth.json"), "never-upload-auth");
		writeFileSync(join(f.workdir, "unexpected.txt"), "never-upload-unexpected");
		writeFileSync(join(f.repo, "tracked.ts"), `export const value = '${env.DEEPSEEK_API_KEY}';\n`);
		recordDiagnosticStage(f.workdir, "run-agent", "failure", { error: `bad ${env.DEEPSEEK_API_KEY}` });
		const first = collectDiagnostics({ ...f, cwd: f.repo, env });
		assert.ok(first.result.failedStages.includes("run-agent"));
		assert.match(first.summary, /123-2/);
		assert.match(first.summary, /run-agent/);
		assert.match(first.summary, /pull\/1/);
		for (const file of readdirSync(first.outputDir)) {
			assert.doesNotMatch(readFileSync(join(first.outputDir, file), "utf8"), /mock-secret-value|mock-github-value|never-upload/);
		}
		assert.ok(!existsSync(join(first.outputDir, "state.json")));
		assert.ok(!existsSync(join(first.outputDir, "agent")));
		assert.match(readFileSync(join(f.workdir, "agent.log"), "utf8"), /mock-secret-value/);
		// 第二次是新快照，不上传上次遗留的任意文件。
		writeFileSync(join(first.outputDir, "unexpected-secret.txt"), "never-upload-old");
		const second = collectDiagnostics({ ...f, cwd: f.repo, env });
		assert.notEqual(second.outputDir, first.outputDir);
		assert.ok(!existsSync(join(second.outputDir, "unexpected-secret.txt")));
	} finally { f.cleanup(); }
});

test("diagnostics collector: successful run records a clean summary and available report", () => {
	const f = fixture();
	try {
		writeFileSync(join(f.workdir, "state.json"), JSON.stringify({ baseHead: f.baseHead, currentVersion: "1.10.0", targetVersion: "1.11.0", agent: "deepseek", model: "deepseek-flash", agentExitCode: 0, checksPassed: true }));
		writeFileSync(join(f.workdir, "report.md"), "All checks passed.");
		recordDiagnosticStage(f.workdir, "run-agent", "success");
		recordDiagnosticStage(f.workdir, "finalize", "success");
		const collected = collectDiagnostics({ ...f, cwd: f.repo });
		assert.deepEqual(collected.result.failedStages, []);
		assert.match(collected.summary, /无已记录失败/);
		assert.equal(readFileSync(join(collected.outputDir, "report.md"), "utf8"), "All checks passed.");
	} finally { f.cleanup(); }
});

test("diagnostics collector: early failure with missing/corrupt state still produces result and summary", () => {
	const f = fixture();
	try {
		writeFileSync(join(f.workdir, "state.json"), "invalid json");
		recordDiagnosticStage(f.workdir, "check", "failure", { error: "registry unavailable" });
		const collected = collectDiagnostics({ ...f, cwd: f.repo, env: { PI_ADAPT_STEP_OUTCOMES: '{"check":{"outcome":"failure","outputs":{"secret":"not copied"}}}' } });
		assert.ok(existsSync(join(collected.outputDir, "result.json")));
		assert.ok(collected.result.failedStages.includes("check"));
		assert.match(collected.summary, /未知/);
		assert.ok(collected.result.notes.some((note) => note.includes("state.json")));
		assert.doesNotMatch(readFileSync(join(collected.outputDir, "result.json"), "utf8"), /not copied/);
	} finally { f.cleanup(); }
});

test("diagnostics collector: missing report, oversized log and invalid steps are noted, not fatal", () => {
	const f = fixture();
	try {
		writeFileSync(join(f.workdir, "agent.log"), "a".repeat(10 * 1024 * 1024 + 1));
		mkdirSync(join(f.workdir, "report.md"));
		writeFileSync(join(f.workdir, "state.json"), JSON.stringify({ checksPassed: false }));
		const collected = collectDiagnostics({ ...f, cwd: f.repo, env: { PI_ADAPT_STEP_OUTCOMES: "bad json" } });
		assert.ok(collected.result.failedStages.includes("checks"));
		assert.ok(collected.result.notes.some((note) => note.includes("agent.log")));
		assert.ok(!existsSync(join(collected.outputDir, "agent.log")));
		assert.ok(!existsSync(join(collected.outputDir, "report.md")));
	} finally { f.cleanup(); }
});

test("diagnostics collector: cancelled workflow step remains visible without agent completion", () => {
	const f = fixture();
	try {
		recordDiagnosticStage(f.workdir, "run-agent", "in_progress");
		const collected = collectDiagnostics({ ...f, cwd: f.repo, env: { PI_ADAPT_STEP_OUTCOMES: '{"agent":{"outcome":"cancelled","conclusion":"cancelled"}}' } });
		assert.ok(collected.result.failedStages.includes("agent"));
		assert.match(collected.summary, /agent/);
	} finally { f.cleanup(); }
});

test("pi-adapt CLI: failed fake AI keeps partial log, report and diff; diagnostics does not commit", () => {
	const f = fixture();
	try {
		const scripts = join(f.repo, "scripts");
		mkdirSync(scripts);
		for (const name of ["pi-adapt.mjs", "pi-adapt-core.mjs", "pi-adapt-features.mjs", "pi-adapt-diagnostics.mjs", "pi-adapt-guard.mjs"]) {
			copyFileSync(fileURLToPath(new URL(`../../scripts/${name}`, import.meta.url)), join(scripts, name));
		}
		const piDir = join(f.repo, "node_modules", "@earendil-works", "pi-coding-agent");
		mkdirSync(piDir, { recursive: true });
		writeFileSync(join(piDir, "package.json"), JSON.stringify({ bin: { pi: "fake.mjs" } }));
		writeFileSync(join(piDir, "fake.mjs"), `import { writeFileSync } from 'node:fs'; import { dirname, join } from 'node:path'; console.log('partial ' + process.env.DEEPSEEK_API_KEY); writeFileSync(join(dirname(process.env.PI_CODING_AGENT_DIR), 'report.md'), 'partial report'); writeFileSync('tracked.ts', 'export const value = 9;\\n'); process.exit(9);`);
		f.git(["add", "scripts"]);
		f.git(["commit", "-qm", "fixture scripts"]);
		const head = f.git(["rev-parse", "HEAD"]);
		const promptPath = join(f.workdir, "prompt.md");
		writeFileSync(promptPath, "fake prompt");
		writeFileSync(join(f.workdir, "state.json"), JSON.stringify({ baseHead: head, promptPath, agent: "deepseek", model: "deepseek-flash", currentVersion: "1.10.0", targetVersion: "1.11.0" }));
		const env = { ...process.env, PI_ADAPT_WORKDIR: f.workdir, PI_ADAPT_DIAGNOSTICS_DIR: f.outputDir, DEEPSEEK_API_KEY: "mock-key-to-redact", PI_ADAPT_MODEL: "deepseek-flash", GITHUB_OUTPUT: join(f.dir, "outputs"), GITHUB_STEP_SUMMARY: join(f.dir, "summary") };
		const failed = spawnSync(process.execPath, [join(scripts, "pi-adapt.mjs"), "run-agent"], { cwd: f.repo, env, encoding: "utf8", timeout: 10000 });
		assert.equal(failed.status, 1, failed.stderr);
		assert.match(failed.stderr, /退出码 9/);
		const state = JSON.parse(readFileSync(join(f.workdir, "state.json"), "utf8"));
		assert.equal(state.agentExitCode, 9);
		assert.equal(state.agentTimedOut, false);
		assert.match(readFileSync(join(f.workdir, "agent.log"), "utf8"), /partial/);
		const diagnostics = spawnSync(process.execPath, [join(scripts, "pi-adapt.mjs"), "diagnostics"], { cwd: f.repo, env, encoding: "utf8", timeout: 10000 });
		assert.equal(diagnostics.status, 0, diagnostics.stderr);
		const output = readFileSync(env.GITHUB_OUTPUT, "utf8").match(/diagnostics_dir=(.+)/)?.[1];
		assert.ok(output);
		assert.match(readFileSync(join(output, "agent.log"), "utf8"), /partial \[REDACTED\]/);
		assert.equal(readFileSync(join(output, "report.md"), "utf8"), "partial report");
		assert.match(readFileSync(join(output, "changes.patch"), "utf8"), /\+export const value = 9/);
		assert.match(readFileSync(env.GITHUB_STEP_SUMMARY, "utf8"), /run-agent/);
		assert.equal(f.git(["rev-parse", "HEAD"]), head);
	} finally { f.cleanup(); }
});

test("diagnostics workflow: always collects/uploads isolated sanitized path with 14-day retention", () => {
	const workflow = readFileSync(new URL("../../.github/workflows/pi-adapt.yml", import.meta.url), "utf8");
	assert.match(workflow, /id: diagnostics\s+if: \$\{\{ always\(\) \}\}/);
	assert.match(workflow, /always\(\) && steps\.diagnostics\.outcome == 'success'/);
	assert.match(workflow, /uses: actions\/upload-artifact@v4/);
	assert.match(workflow, /retention-days: 14/);
	assert.match(workflow, /path: \$\{\{ steps\.diagnostics\.outputs\.diagnostics_dir \}\}/);
	assert.match(workflow, /PI_ADAPT_STEP_OUTCOMES: \$\{\{ toJSON\(steps\) \}\}/);
	assert.match(workflow, /id: agent\s+timeout-minutes: 22/);
	assert.ok(workflow.indexOf("id: diagnostics") > workflow.indexOf("Send SMTP notification email"));
	assert.doesNotMatch(workflow, /continue-on-error: true/);
});
