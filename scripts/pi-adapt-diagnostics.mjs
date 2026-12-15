/** 自动适配诊断：原始日志仅在临时目录，Artifact 只包含白名单脱敏副本。 */
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";

const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_OUTPUT_CHARS = 1024 * 1024;
const SNAPSHOT_FILES = ["prompt.md", "agent.log", "report.md", "feature-proposals.json", "install.log", "baseline-check.log", "baseline-test.log", "boundary-check.log", "boundary-report.json", "checks.log", "failure.log"];
const SECRET_NAMES = ["DEEPSEEK_API_KEY", "GH_TOKEN", "GITHUB_TOKEN", "PI_ADAPT_GH_TOKEN", "SMTP_PASSWORD", "SMTP_USERNAME", "NOTIFY_EMAIL"];

/** 已知凭据值 + 常见凭据格式兜底；不序列化环境变量或凭据文件。 */
export function redactDiagnostics(text, env = {}) {
	let result = String(text ?? "");
	const values = [...new Set(SECRET_NAMES.map((key) => env[key]?.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
	for (const value of values) {
		for (const encoded of new Set([value, encodeURIComponent(value), JSON.stringify(value).slice(1, -1)])) {
			result = result.split(encoded).join("[REDACTED]");
		}
	}
	return result
		.replace(/\b(?:gh[pousr]_[a-z\d_]+|github_pat_[a-z\d_]+|sk-[a-z\d_-]{8,})\b/gi, "[REDACTED]")
		.replace(/(\bBearer\s+)[^\s"'<>]+/gi, "$1[REDACTED]")
		.replace(/((?:api[_-]?key|access[_-]?token|password|authorization)["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, "$1[REDACTED]")
		.replace(/-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z ]+ )?PRIVATE KEY-----/g, "[REDACTED PRIVATE KEY]");
}

/** 持续落盘 stdout/stderr，即使后续进程失败也保留先前输出；内存只保留尾部。 */
export function runDiagnosticCommand(command, args, { cwd, input, stream = false, timeoutMs = 0, killGraceMs = 2000, shell = false, env = process.env, logPath } = {}) {
	return new Promise((resolve) => {
		if (logPath) writeFileSync(logPath, "", "utf8");
		const child = spawn(command, args, {
			cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true, shell,
			detached: process.platform !== "win32",
		});
		let output = "";
		let truncated = false;
		let timedOut = false;
		let timer;
		let killTimer;
		let spawnError;
		const stdoutDecoder = new StringDecoder("utf8");
		const stderrDecoder = new StringDecoder("utf8");
		function record(text, target) {
			if (!text) return;
			output += text;
			if (output.length > MAX_OUTPUT_CHARS) {
				output = output.slice(-MAX_OUTPUT_CHARS);
				truncated = true;
			}
			if (logPath) appendFileSync(logPath, text, "utf8");
			if (stream) target.write(text);
		}
		function stopChild(signal) {
			if (!child.pid) return;
			try {
				if (process.platform === "win32") {
					// Windows 没有 POSIX 进程组，终止进程树，避免工具子进程继续占用输出管道。
					const killed = spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: 5000 });
					if (killed.status !== 0) child.kill(signal);
				} else process.kill(-child.pid, signal);
			} catch (error) { if (error.code !== "ESRCH") child.kill(signal); }
		}
		if (timeoutMs > 0) {
			timer = setTimeout(() => {
				timedOut = true;
				stopChild("SIGTERM");
				// 不响应 SIGTERM 时升级终止，避免耗尽整个 job 的诊断上传时间。
				killTimer = setTimeout(() => stopChild("SIGKILL"), killGraceMs);
			}, timeoutMs);
		}
		child.stdout.on("data", (chunk) => record(stdoutDecoder.write(chunk), process.stdout));
		child.stderr.on("data", (chunk) => record(stderrDecoder.write(chunk), process.stderr));
		child.on("error", (error) => {
			spawnError = error.message;
			record(`${error.message}\n`, process.stderr);
		});
		child.on("close", (code, signal) => {
			clearTimeout(timer);
			clearTimeout(killTimer);
			record(stdoutDecoder.end(), process.stdout);
			record(stderrDecoder.end(), process.stderr);
			resolve({ ok: code === 0 && !timedOut && !spawnError, code: code ?? 1, signal, timedOut,
				output: `${truncated ? "[内存输出已截断；完整输出见临时日志]\n" : ""}${output}` });
		});
		// 进程先退出或启动失败时 stdin 可能 EPIPE，不应丢失已捕获的诊断。
		child.stdin.on("error", (error) => {
			if (error.code !== "EPIPE") record(`${error.message}\n`, process.stderr);
		});
		child.stdin.end(input ?? "");
	});
}

function readJson(path, notes) {
	try {
		if (!existsSync(path)) return {};
		if (!lstatSync(path).isFile() || lstatSync(path).size > MAX_FILE_BYTES) throw new Error("不是普通文件或文件过大");
		const parsed = JSON.parse(readFileSync(path, "utf8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
	} catch (error) {
		notes.push(`无法读取 ${path.split(/[\\/]/).at(-1)}：${error.message}`);
		return {};
	}
}

/** 诊断自己的状态独立于 AI 可写报告；失败记录不改变原始命令退出码。 */
export function recordDiagnosticStage(workdir, stage, outcome, details = {}) {
	const path = join(workdir, "run-status.json");
	const previous = readJson(path, []);
	const entry = { outcome, ...details, updatedAt: new Date().toISOString() };
	writeFileSync(path, `${JSON.stringify({ ...previous, stages: { ...previous.stages, [stage]: entry } }, null, 2)}\n`);
}

function safeChangePath(path) {
	return !/(?:^|[\\/])(?:\.env(?:\..*)?|auth\.json|models\.json|credentials?(?:\..*)?|id_rsa|id_ed25519|agent)(?:[\\/]|$)|\.(?:pem|key|p12|pfx)$/i.test(path);
}

function git(cwd, args) {
	const result = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: MAX_FILE_BYTES });
	if (result.status !== 0 || result.error) throw new Error(result.error?.message || result.stderr || `git 退出码 ${result.status}`);
	return result.stdout;
}

/** 从启动前 HEAD 到当前工作区的 diff，提交之后仍有内容；补上未跟踪的普通文本源码。 */
export function captureDiagnosticDiff(cwd, baseHead) {
	const base = /^[a-f\d]{40}$/i.test(baseHead ?? "") ? baseHead : "HEAD";
	const files = git(cwd, ["diff", "--name-only", "-z", base, "--"]).split("\0").filter(Boolean).filter(safeChangePath);
	let patch = files.length ? git(cwd, ["diff", "--no-ext-diff", "--no-textconv", "--no-color", base, "--", ...files]) : "";
	const untracked = git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]).split("\0").filter(Boolean);
	for (const file of untracked.filter(safeChangePath)) {
		const path = join(cwd, file);
		const stat = lstatSync(path);
		if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
		const buffer = readFileSync(path);
		if (buffer.includes(0)) continue;
		const text = buffer.toString("utf8");
		if (!text) continue;
		const lines = text.split("\n");
		const hasNewline = text.endsWith("\n");
		if (hasNewline) lines.pop();
		const a = JSON.stringify(`a/${file}`);
		const b = JSON.stringify(`b/${file}`);
		patch += `diff --git ${a} ${b}\nnew file mode 100644\n--- /dev/null\n+++ ${b}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}\n${hasNewline ? "" : "\\ No newline at end of file\n"}`;
	}
	return patch;
}

/** 只上传专用目录内的脱敏白名单，绝不上传整个 workdir 或 state.json。 */
export function collectDiagnostics({ workdir, outputDir, cwd, env = process.env }) {
	mkdirSync(outputDir, { recursive: true });
	// 每次生成独立空目录，上传只指向本次快照，不夹带旧文件或任意目录内容。
	outputDir = mkdtempSync(join(outputDir, "snapshot-"));
	const notes = [];
	const includedFiles = [];
	for (const file of SNAPSHOT_FILES) {
		const path = join(workdir, file);
		if (!existsSync(path)) continue;
		try {
			const stat = lstatSync(path);
			if (!stat.isFile() || stat.size > MAX_FILE_BYTES) {
				notes.push(`跳过 ${file}：不是普通文件或超过 10 MiB。`);
				continue;
			}
			writeFileSync(join(outputDir, file), redactDiagnostics(readFileSync(path, "utf8"), env), "utf8");
			includedFiles.push(file);
		} catch (error) { notes.push(`无法收集 ${file}：${error.message}`); }
	}
	const state = readJson(join(workdir, "state.json"), notes);
	const status = readJson(join(workdir, "run-status.json"), notes);
	const stages = Object.fromEntries(Object.entries(status.stages ?? {}).filter(([, value]) => value && typeof value === "object").map(([name, value]) => [name, {
		outcome: value.outcome, updatedAt: value.updatedAt, error: typeof value.error === "string" ? value.error.slice(0, 12000) : undefined,
	}]));
	let outcomes = {};
	try {
		const steps = JSON.parse(env.PI_ADAPT_STEP_OUTCOMES || "{}");
		outcomes = Object.fromEntries(Object.entries(steps).map(([name, step]) => [name, { outcome: step.outcome, conclusion: step.conclusion }]));
	} catch { notes.push("无法解析工作流步骤状态。"); }
	try {
		const patch = captureDiagnosticDiff(cwd, state.baseHead);
		if (Buffer.byteLength(patch) <= MAX_FILE_BYTES) {
			writeFileSync(join(outputDir, "changes.patch"), redactDiagnostics(patch, env), "utf8");
			includedFiles.push("changes.patch");
		} else notes.push("跳过 changes.patch：超过 10 MiB。");
	} catch (error) { notes.push(`无法收集 diff：${error.message}`); }
	const metadata = Object.fromEntries(["currentVersion", "targetVersion", "tuiVersion", "agent", "model", "shouldRun", "reason", "protectionReason", "agentExitCode", "agentTimedOut", "agentSignal", "boundaryPassed", "boundaryViolationCount", "checksPassed", "isDraft", "baselineCheckOk", "baselineTestOk"].filter((key) => ["string", "boolean", "number"].includes(typeof state[key])).map((key) => [key, state[key]]));
	const boundaryReport = readJson(join(workdir, "boundary-report.json"), notes);
	const boundaryViolations = Array.isArray(boundaryReport.violations)
		? boundaryReport.violations.filter((item) => item && typeof item === "object").slice(0, 20).map((item) => ({
				file: typeof item.file === "string" ? item.file : "",
				rule: typeof item.rule === "string" ? item.rule : "",
				line: typeof item.line === "number" ? item.line : undefined,
				message: typeof item.message === "string" ? item.message.slice(0, 400) : "",
			}))
		: [];
	const failedStages = [...new Set([
		...Object.entries(stages).filter(([, value]) => value.outcome === "failure").map(([name]) => name),
		...Object.entries(outcomes).filter(([, value]) => ["failure", "cancelled"].includes(value.outcome)).map(([name]) => name),
		...(state.boundaryPassed === false ? ["check-boundaries"] : []),
		...(state.checksPassed === false ? ["checks"] : []),
	])];
	const result = { collectedAt: new Date().toISOString(), ...metadata, stages, steps: outcomes, failedStages,
		boundaryViolations, prUrl: env.PI_ADAPT_PR_URL || null, includedFiles, notes };
	writeFileSync(join(outputDir, "result.json"), `${redactDiagnostics(JSON.stringify(result, null, 2), env)}\n`, "utf8");
	const boundaryLines = state.boundaryPassed === false
		? [
				`- 改动边界检查：越界（${state.boundaryViolationCount ?? boundaryViolations.length} 项违规；未自动回滚，已停止门禁、提交、推送与 P2 Issue 发布）`,
				...boundaryViolations.slice(0, 10).map((item) => `  - \`[${item.rule}]\` \`${item.line ? `${item.file}:${item.line}` : item.file}\`：${item.message}`),
				...(boundaryViolations.length > 10 ? ["  - 其余违规见附件 `boundary-check.log` / `boundary-report.json`"] : []),
			]
		: state.boundaryPassed === true
			? ["- 改动边界检查：通过"]
			: [];
	const summary = redactDiagnostics([
		"## Pi Auto Adapt 诊断", "",
		`- 版本：${state.currentVersion || "未知"} → ${state.targetVersion || "未知"}`,
		`- AI：${state.agent || "未启动"} / ${state.model || "未确定"}`,
		...(state.protectionReason ? [`- 分支保护：${state.reason || "protected"}（${state.protectionReason}）`] : []),
		...boundaryLines,
		`- 失败阶段：${failedStages.join(", ") || "无已记录失败"}`,
		`- AI 超时：${state.agentTimedOut === true ? "是" : "否 / 未运行"}`,
		...(env.PI_ADAPT_PR_URL ? [`- PR：${env.PI_ADAPT_PR_URL}`] : []),
		`- 附件：\`pi-adapt-diagnostics-${env.GITHUB_RUN_ID || "local"}-${env.GITHUB_RUN_ATTEMPT || "1"}\`（上传成功后，在本次运行的 Artifacts 下载，保留 14 天）。`,
		"- 附件是脱敏诊断副本，不是已批准成果；patch 脱敏后可能无法原样应用。AI 异常退出或改动越界均不会自动提交代码。",
		...notes.map((note) => `- ${note}`), "",
	].join("\n"), env);
	return { outputDir, result, summary };
}
