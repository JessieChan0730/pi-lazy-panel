#!/usr/bin/env node
/**
 * CLI 编排脚本：供 `.github/workflows/pi-adapt.yml` 分步调用，自动检测 pi 新版本、
 * 准备上下文、通过 pi CLI 调用 DeepSeek 官方平台并运行仓库门禁检查。
 *
 * 子命令：
 *   node scripts/pi-adapt.mjs check [--target X.Y.Z] [--force]
 *   node scripts/pi-adapt.mjs prepare [--no-git]
 *   node scripts/pi-adapt.mjs run-agent
 *   node scripts/pi-adapt.mjs check-boundaries
 *   node scripts/pi-adapt.mjs finalize
 *   node scripts/pi-adapt.mjs stamp-pr-body <commit-sha>
 *   node scripts/pi-adapt.mjs email <pr-url>
 *   node scripts/pi-adapt.mjs publish-features
 *   node scripts/pi-adapt.mjs diagnostics
 *
 * 状态与临时文件默认落在 `os.tmpdir()/pi-adapt`（可通过 `PI_ADAPT_WORKDIR` 覆盖），
 * 不污染 git 工作区。检测到 `GITHUB_OUTPUT` 时自动写入步骤输出。
 */

import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	ADAPT_BRANCH,
	PI_CODING_AGENT_PKG,
	PI_TUI_PKG,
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
	normalizeCommitSha,
	parseVersion,
	postProtectedPrNotice,
	resolveAdaptModel,
	selectAgent,
	stampPrBodyWithCommit,
} from "./pi-adapt-core.mjs";
import { githubClient, listFeatureIssues, parseFeatureProposals, publishFeatureIssues } from "./pi-adapt-features.mjs";
import { collectDiagnostics, recordDiagnosticStage, runDiagnosticCommand } from "./pi-adapt-diagnostics.mjs";
import { captureAdaptBaseline, checkAdaptBoundaries, formatBoundaryReport } from "./pi-adapt-guard.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGE_JSON_PATH = join(ROOT, "package.json");
const PROMPT_TEMPLATE_PATH = join(ROOT, ".github", "prompts", "pi-adapt.md");
const PI_CHANGELOG_PATH = join(ROOT, "node_modules", "@earendil-works", "pi-coding-agent", "CHANGELOG.md");
const DEFAULT_AGENT_TIMEOUT_MS = 20 * 60 * 1000;
const require = createRequire(import.meta.url);

/** 临时工作目录（跨平台默认系统 tmpdir，避免在 Windows 上硬编码 /tmp）。 */
function workdir() {
	const dir = process.env.PI_ADAPT_WORKDIR?.trim() || join(tmpdir(), "pi-adapt");
	mkdirSync(dir, { recursive: true });
	return dir;
}

function stateFilePath() {
	return join(workdir(), "state.json");
}

function loadState() {
	const file = stateFilePath();
	if (!existsSync(file)) {
		throw new Error(`找不到状态文件 ${file}，请先执行前面的步骤（check / prepare）。`);
	}
	return JSON.parse(readFileSync(file, "utf8"));
}

function saveState(state) {
	writeFileSync(stateFilePath(), `${JSON.stringify(state, null, "\t")}\n`, "utf8");
}

/** 写入 GitHub Actions 步骤输出（$GITHUB_OUTPUT），多行值自动使用 heredoc 分隔符。 */
function writeGithubOutputs(outputs) {
	const target = process.env.GITHUB_OUTPUT;
	if (!target) return;
	const lines = [];
	for (const [key, rawValue] of Object.entries(outputs)) {
		const value = rawValue == null ? "" : String(rawValue);
		if (value.includes("\n") || value.includes("\r")) {
			const delimiter = `PI_ADAPT_EOF_${Date.now()}_${Math.random().toString(16).slice(2)}`;
			lines.push(`${key}<<${delimiter}\n${value}\n${delimiter}\n`);
		} else {
			lines.push(`${key}=${value}\n`);
		}
	}
	appendFileSync(target, lines.join(""), "utf8");
}

/** 从 GITHUB_REPOSITORY 或 package.json 读取 `owner/repo`。 */
function repository() {
	if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
	const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, "utf8"));
	const url = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
	const match = /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?$/.exec(url ?? "");
	if (!match) throw new Error("无法识别 GitHub 仓库：请设置 GITHUB_REPOSITORY 或检查 package.json repository。");
	return match[1];
}

function readPackageJson() {
	return JSON.parse(readFileSync(PACKAGE_JSON_PATH, "utf8"));
}

/** 请求 npm registry 获取指定包及版本（默认 latest）的元数据。 */
async function fetchNpmVersionMeta(pkgName, version = "latest") {
	const encoded = encodeURIComponent(pkgName);
	const url = `https://registry.npmjs.org/${encoded}/${encodeURIComponent(version)}`;
	const response = await fetch(url, { headers: { Accept: "application/json" } });
	if (!response.ok) {
		throw new Error(`请求 npm registry 失败 (${response.status} ${response.statusText})：${url}`);
	}
	return response.json();
}

/**
 * 优先取 `pi-coding-agent` 依赖声明里的配套 `pi-tui` 精确版本；
 * 若不是纯 x.y.z，再回退到 npm 上 `pi-tui/latest`。
 */
async function resolveTuiVersion(codingAgentMeta) {
	const declared = codingAgentMeta?.dependencies?.[PI_TUI_PKG];
	const parsed = parseVersion(declared);
	if (parsed) return parsed.raw;
	const tuiMeta = await fetchNpmVersionMeta(PI_TUI_PKG, "latest");
	const fallback = parseVersion(tuiMeta?.version);
	if (!fallback) throw new Error(`无法解析 ${PI_TUI_PKG} 的最新版本：${tuiMeta?.version}`);
	return fallback.raw;
}

/** 查询当前仓库所有未合并 PR，用于判断是否已有覆盖目标版本的自动适配 PR。 */
async function fetchOpenPulls(repo, token) {
	const headers = {
		Accept: "application/vnd.github+json",
		"X-GitHub-Api-Version": "2022-11-28",
	};
	if (token) headers.Authorization = `Bearer ${token}`;
	const response = await fetch(`https://api.github.com/repos/${repo}/pulls?state=open&per_page=100`, { headers });
	if (!response.ok) {
		throw new Error(`查询 GitHub PR 列表失败 (${response.status} ${response.statusText})：${repo}`);
	}
	return response.json();
}

/** 轻量 GitHub REST 请求器，供 PR 保护提示评论读写使用。 */
function createGithubRequest(repo, token) {
	if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !token?.trim()) {
		throw new Error("读写 PR 保护提示评论需要有效仓库与 GH_TOKEN / GITHUB_TOKEN。");
	}
	return async function request(path, method = "GET", body) {
		const response = await fetch(`https://api.github.com/repos/${repo}/${path}`, {
			method,
			headers: {
				Accept: "application/vnd.github+json",
				Authorization: `Bearer ${token}`,
				"X-GitHub-Api-Version": "2022-11-28",
				"Content-Type": "application/json",
			},
			...(body ? { body: JSON.stringify(body) } : {}),
		});
		if (!response.ok) {
			throw new Error(`GitHub API ${method} ${path} 失败 (${response.status})：${await response.text()}`);
		}
		return response.json();
	};
}

/** 读取远端适配分支当前 SHA；远端尚无该分支返回 null，查询失败则抛错（fail-closed）。 */
function fetchRemoteBranchSha(branch = ADAPT_BRANCH) {
	const lines = runGit(["ls-remote", "--heads", "origin", `refs/heads/${branch}`]);
	if (lines.length === 0) return null;
	const firstToken = lines[0].trim().split(/\s+/)[0];
	const sha = normalizeCommitSha(firstToken);
	if (!sha) {
		throw new Error(`无法解析远端分支 ${branch} 的 SHA：${lines[0]}`);
	}
	return sha;
}

/** 构造当前 GitHub Actions 运行日志链接（本地运行时返回 undefined）。 */
function currentWorkflowRunUrl() {
	if (process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID) {
		return `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`;
	}
	return undefined;
}

/** 临时日志持续落盘，附件阶段才生成脱敏副本；原始日志不进入工作区或 Artifact。 */
function runCommand(command, args, options = {}) {
	return runDiagnosticCommand(command, args, { ...options, cwd: ROOT });
}

function parseBool(value) {
	if (!value) return false;
	return ["1", "true", "yes", "on"].includes(String(value).trim().toLowerCase());
}

/** 解析简单命令行选项：`--flag` 或 `--key value` / `--key=value`。 */
function parseArgs(argv) {
	const flags = {};
	const positional = [];
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (!arg.startsWith("--")) {
			positional.push(arg);
			continue;
		}
		const eq = arg.indexOf("=");
		if (eq >= 0) {
			flags[arg.slice(2, eq)] = arg.slice(eq + 1);
		} else {
			const next = argv[i + 1];
			if (next !== undefined && !next.startsWith("--")) {
				flags[arg.slice(2)] = next;
				i++;
			} else {
				flags[arg.slice(2)] = true;
			}
		}
	}
	return { flags, positional };
}

/** 在仓库根目录同步执行 git，不依赖 node_modules（供 check/prepare 使用）。 */
function runGit(args) {
	const result = spawnSync("git", args, { cwd: ROOT, encoding: "utf8" });
	if (result.status !== 0) {
		throw new Error(`git ${args.join(" ")} 失败：${result.stderr.trim()}`);
	}
	return result.stdout.split(/\r?\n/).filter(Boolean);
}

/** 从 `git status --porcelain=v1 -z -uall` 精确提取工作区所有改动与新增文件路径。 */
function listWorkingTreeChanges() {
	const result = spawnSync("git", ["status", "--porcelain=v1", "-z", "-uall"], { cwd: ROOT, encoding: "utf8" });
	if (result.status !== 0) {
		throw new Error(`git status 失败：${result.stderr.trim()}`);
	}
	const tokens = result.stdout.split("\0").filter(Boolean);
	const files = [];
	for (let i = 0; i < tokens.length; i++) {
		const entry = tokens[i];
		const status = entry.slice(0, 2);
		const filePath = entry.slice(3);
		if (filePath) files.push(filePath);
		// 重命名 / 复制在 -z 格式下紧跟一条原路径，跳过即可
		if (status.includes("R") || status.includes("C")) i++;
	}
	return files;
}

/** Step 1: 检查 npm 上是否有 pi 新版本以及是否已有覆盖该版本的未合并 PR。 */
async function cmdCheck(args) {
	const { flags } = parseArgs(args);
	const pkg = readPackageJson();
	const currentVersion = pkg.devDependencies?.[PI_CODING_AGENT_PKG];
	const requestedTarget = (typeof flags.target === "string" ? flags.target : process.env.PI_ADAPT_TARGET_VERSION)?.trim();
	const force = Boolean(flags.force) || parseBool(process.env.PI_ADAPT_FORCE);

	const meta = await fetchNpmVersionMeta(PI_CODING_AGENT_PKG, requestedTarget || "latest");
	const latestVersion = meta?.version;
	const tuiVersion = await resolveTuiVersion(meta);

	const repo = repository();
	const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
	let existingPr;
	try {
		const openPulls = await fetchOpenPulls(repo, token);
		existingPr = findAdaptPr(openPulls);
	} catch (error) {
		// 本地未配 token 且私有/限流时给出明确错误，避免误判防重
		throw new Error(
			`无法检查已有 PR（请确认 GH_TOKEN / GITHUB_TOKEN 可用）：${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}

	const parsedCurrent = parseVersion(currentVersion);
	const parsedLatest = parseVersion(latestVersion);
	const parsedPrTarget = parseVersion(extractPrTargetVersion(existingPr?.body));
	const skipBeforeRemoteCheck =
		!parsedCurrent ||
		!parsedLatest ||
		(!force && (
			compareVersions(parsedLatest, parsedCurrent) <= 0 ||
			Boolean(existingPr && parsedPrTarget && compareVersions(parsedPrTarget, parsedLatest) >= 0)
		));

	// 仅在需要继续适配或校验已有 PR 保护状态时查询远端分支 SHA，无更新时保持零额外开销。
	const remoteBranchSha = skipBeforeRemoteCheck ? null : fetchRemoteBranchSha(ADAPT_BRANCH);

	const decision = decideAdapt({ currentVersion, latestVersion, existingPr, remoteBranchSha, force });
	console.log(`[pi-adapt:check] ${decision.message}`);

	let agent = "";
	let model = "";
	if (decision.shouldRun) {
		model = resolveAdaptModel(process.env.PI_ADAPT_MODEL);
		const selection = selectAgent({ preference: process.env.PI_ADAPT_AGENT, env: process.env });
		if (!selection.ok) {
			if (flags["dry-run"]) {
				console.log(`[pi-adapt:check] dry-run 模式跳过 AI 凭据校验（${selection.error}）`);
			} else {
				throw new Error(selection.error);
			}
		} else {
			agent = selection.agent;
			console.log(`[pi-adapt:check] 将使用 AI 引擎：${agent}`);
		}
	}

	const state = {
		baseHead: runGit(["rev-parse", "HEAD"])[0],
		repo,
		shouldRun: decision.shouldRun,
		reason: decision.reason,
		protectionReason: decision.protectionReason ?? null,
		currentVersion: decision.currentVersion ?? currentVersion ?? "",
		targetVersion: decision.targetVersion ?? latestVersion ?? "",
		tuiVersion,
		existingPrNumber: decision.existingPrNumber ?? null,
		existingPrTarget: decision.existingPrTarget ?? null,
		lastPublishedSha: decision.lastPublishedSha ?? null,
		remoteBranchSha: decision.remoteBranchSha ?? null,
		expectedRemoteSha: decision.expectedRemoteSha ?? "",
		agent,
		model,
	};
	saveState(state);

	if (decision.shouldNotifyPr && decision.existingPrNumber) {
		if (flags["dry-run"]) {
			console.log(`[pi-adapt:check] dry-run 模式跳过在 PR #${decision.existingPrNumber} 上发布保护提示评论。`);
		} else {
			const notice = await postProtectedPrNotice({
				prNumber: decision.existingPrNumber,
				targetVersion: state.targetVersion,
				currentVersion: state.currentVersion,
				protectionReason: decision.protectionReason,
				publishedSha: decision.lastPublishedSha,
				remoteBranchSha: decision.remoteBranchSha,
				runUrl: currentWorkflowRunUrl(),
				request: createGithubRequest(repo, token),
			});
			if (notice.posted) {
				console.log(`[pi-adapt:check] 已在 PR #${decision.existingPrNumber} 留下人工修改保护提示（目标版本 ${state.targetVersion}）。`);
			} else {
				console.log(`[pi-adapt:check] PR #${decision.existingPrNumber} 已有目标版本 ${state.targetVersion} 的保护提示，跳过重复评论。`);
			}
		}
	}

	writeGithubOutputs({
		should_run: decision.shouldRun ? "true" : "false",
		reason: decision.reason,
		protection_reason: decision.protectionReason ?? "",
		current_version: state.currentVersion,
		target_version: state.targetVersion,
		tui_version: state.tuiVersion,
		existing_pr_number: state.existingPrNumber ?? "",
		expected_remote_sha: state.expectedRemoteSha,
		agent,
	});
}

/** Step 2: 切换/重置适配分支、升级 pi 依赖、提取增量 CHANGELOG、跑基线检查并生成 Prompt。 */
async function cmdPrepare(args) {
	const { flags } = parseArgs(args);
	const state = loadState();
	if (state.shouldRun === false) {
		throw new Error(`check 阶段已阻止执行（${state.reason ?? "unknown"}），拒绝重置分支 ${ADAPT_BRANCH}。`);
	}
	if (!state.targetVersion || !state.tuiVersion) {
		throw new Error("状态文件缺少 targetVersion / tuiVersion，请先执行 check。");
	}

	if (!flags["no-git"]) {
		console.log(`[pi-adapt:prepare] 基于当前 HEAD 重置分支 ${ADAPT_BRANCH}`);
		runGit(["checkout", "-B", ADAPT_BRANCH]);
	}

	// 更新 package.json 中的 pi 依赖版本，保持 tab 缩进与末尾换行
	const pkg = readPackageJson();
	pkg.devDependencies = pkg.devDependencies ?? {};
	pkg.devDependencies[PI_CODING_AGENT_PKG] = state.targetVersion;
	pkg.devDependencies[PI_TUI_PKG] = state.tuiVersion;
	writeFileSync(PACKAGE_JSON_PATH, `${JSON.stringify(pkg, null, "\t")}\n`, "utf8");
	console.log(`[pi-adapt:prepare] 已更新 package.json：${PI_CODING_AGENT_PKG}@${state.targetVersion}, ${PI_TUI_PKG}@${state.tuiVersion}`);

	// 安装新版本并刷新 package-lock.json
	console.log("[pi-adapt:prepare] 正在执行 npm install...");
	const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
	const installRes = await runCommand(npmCmd, ["install"], {
		stream: true,
		shell: process.platform === "win32",
		logPath: join(workdir(), "install.log"),
	});
	if (!installRes.ok) {
		throw new Error(`npm install 失败（退出码 ${installRes.code}）`);
	}

	// 在启动 AI 前保存升级后的基线快照（供 AI 结束后的硬边界检查比对）。
	const baselinePath = join(workdir(), "baseline.json");
	const baseline = captureAdaptBaseline({
		cwd: ROOT,
		targetVersion: state.targetVersion,
		tuiVersion: state.tuiVersion,
	});
	writeFileSync(baselinePath, `${JSON.stringify(baseline, null, "\t")}\n`, "utf8");
	console.log(`[pi-adapt:prepare] 已保存升级后基线快照：${baselinePath}（tracked ${baseline.trackedFiles.length} 个文件）。`);

	// 提取 (currentVersion, targetVersion] 增量 CHANGELOG
	const rawChangelog = existsSync(PI_CHANGELOG_PATH) ? readFileSync(PI_CHANGELOG_PATH, "utf8") : "";
	const incremental = extractIncrementalChangelog(rawChangelog, state.currentVersion, state.targetVersion);
	console.log(`[pi-adapt:prepare] 提取到 ${incremental.entries.length} 个增量 CHANGELOG 版本段。`);

	// 跑基线 tsc 与单元测试（失败属于预期信号，直接收集给 AI）
	console.log("[pi-adapt:prepare] 运行基线 tsc --noEmit...");
	const baselineCheck = await runCommand(process.execPath, [require.resolve("typescript/bin/tsc"), "--noEmit"], {
		logPath: join(workdir(), "baseline-check.log"),
	});
	console.log(`[pi-adapt:prepare] 基线 typecheck: ${baselineCheck.ok ? "通过" : "存在报错"}`);

	console.log("[pi-adapt:prepare] 运行基线 npm test...");
	const baselineTest = await runCommand(process.execPath, ["--import", "tsx", "--test", "--test-reporter=dot", "test/**/*.test.ts"], {
		logPath: join(workdir(), "baseline-test.log"),
	});
	console.log(`[pi-adapt:prepare] 基线 test: ${baselineTest.ok ? "通过" : "存在报错"}`);

	// 拼装 Prompt 并写入临时目录（不污染 git 工作区）
	if (!existsSync(PROMPT_TEMPLATE_PATH)) {
		throw new Error(`找不到 Prompt 模板文件：${PROMPT_TEMPLATE_PATH}`);
	}
	const template = readFileSync(PROMPT_TEMPLATE_PATH, "utf8");
	const promptPath = join(workdir(), "prompt.md");
	const reportPath = join(workdir(), "report.md");
	const featureProposalsPath = join(workdir(), "feature-proposals.json");
	for (const path of [reportPath, featureProposalsPath, join(workdir(), "boundary-check.log"), join(workdir(), "boundary-report.json")]) {
		if (existsSync(path)) rmSync(path, { force: true });
	}
	// 给 AI 已有提案快照，避免语义重复；发布时仍重新读取最新列表。
	const existingFeatureIssues = await listFeatureIssues(githubClient(state.repo, process.env.GH_TOKEN || process.env.GITHUB_TOKEN));

	const prompt = assemblePrompt({
		template,
		fromVersion: state.currentVersion,
		toVersion: state.targetVersion,
		tuiVersion: state.tuiVersion,
		incrementalChangelog: incremental.markdown,
		baselineCheck,
		baselineTest,
		reportPath,
		featureProposalsPath,
		existingFeatureIssues: existingFeatureIssues.map(({ number, title, state: issueState, body }) => ({
			number, title, state: issueState, body: body ? body.slice(0, 1200) : null,
		})),
	});
	writeFileSync(promptPath, prompt, "utf8");

	saveState({
		...state,
		baselinePath,
		promptPath,
		reportPath,
		featureProposalsPath,
		incrementalEntries: incremental.entries,
		incrementalVersions: incremental.entries.map((entry) => entry.version),
		baselineCheckOk: baselineCheck.ok,
		baselineTestOk: baselineTest.ok,
	});
	console.log(`[pi-adapt:prepare] 已生成临时 Prompt：${promptPath}`);
}

/** Step 3: 使用已安装的 pi CLI 非交互式调用 DeepSeek 官方平台。 */
async function cmdRunAgent() {
	const state = loadState();
	if (!state.promptPath || !existsSync(state.promptPath)) {
		throw new Error("找不到临时 Prompt 文件，请先执行 prepare。");
	}
	const selection = selectAgent({
		preference: process.env.PI_ADAPT_AGENT || state.agent || "deepseek",
		env: process.env,
	});
	if (!selection.ok) {
		throw new Error(selection.error);
	}

	const agent = selection.agent;
	const model = resolveAdaptModel(process.env.PI_ADAPT_MODEL?.trim() || state.model || "");
	const prompt = readFileSync(state.promptPath, "utf8");
	const timeoutMs = Number(process.env.PI_ADAPT_AGENT_TIMEOUT_MS) || DEFAULT_AGENT_TIMEOUT_MS;

	// 直接用 Node 启动包声明的 CLI，Windows 无需 .cmd / shell，也无需全局安装。
	const piPackageDir = join(ROOT, "node_modules", "@earendil-works", "pi-coding-agent");
	const piPackage = JSON.parse(readFileSync(join(piPackageDir, "package.json"), "utf8"));
	const cliPath = join(piPackageDir, piPackage.bin.pi);
	const args = [cliPath, ...buildAgentArgs(agent, model)];

	// 不读取本机 auth.json / models.json / 插件配置，保证请求走内置 DeepSeek 官方端点。
	const agentDir = join(workdir(), "agent");
	rmSync(agentDir, { recursive: true, force: true });
	mkdirSync(agentDir, { recursive: true });

	saveState({ ...state, agent, model });
	console.log(`[pi-adapt:run-agent] 启动 ${agent}${model ? ` (model: ${model})` : ""}，超时 ${(timeoutMs / 60000).toFixed(0)} 分钟...`);
	const result = await runCommand(process.execPath, args, {
		input: prompt,
		env: { ...buildAgentEnv(agent, process.env), PI_CODING_AGENT_DIR: agentDir },
		stream: true,
		timeoutMs,
		logPath: join(workdir(), "agent.log"),
	});

	saveState({ ...state, agent, model, agentExitCode: result.code, agentTimedOut: result.timedOut, agentSignal: result.signal });
	writeGithubOutputs({ agent, model });

	if (result.timedOut) {
		throw new Error(`AI Agent (${agent}) 执行超时（超过 ${timeoutMs}ms）。`);
	}
	if (!result.ok) {
		throw new Error(`AI Agent (${agent}) 异常退出（退出码 ${result.code}）。`);
	}
	console.log(`[pi-adapt:run-agent] ${agent} 执行完成。`);
}

/** 读取 prepare 保存的基线并执行硬边界核对；越界时不回滚，保留完整现场并抛错中止后续步骤。 */
async function verifyAdaptBoundaries(state) {
	const baselinePath = state.baselinePath || join(workdir(), "baseline.json");
	let baseline = null;
	if (existsSync(baselinePath)) {
		try {
			baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
		} catch {
			baseline = null;
		}
	}

	const report = await checkAdaptBoundaries({ cwd: ROOT, baseline });
	// 交叉校验 state 与 baseline，防止基线文件被替换成错误目标版本或错误基线提交。
	if (baseline && typeof baseline === "object") {
		if (state.targetVersion && baseline.targetVersion !== state.targetVersion) {
			report.violations.push({
				file: "baseline.json",
				rule: "invalid-baseline",
				message: `基线 targetVersion ("${baseline.targetVersion}") 与 state ("${state.targetVersion}") 不一致。`,
			});
		}
		if (state.tuiVersion && baseline.tuiVersion !== state.tuiVersion) {
			report.violations.push({
				file: "baseline.json",
				rule: "invalid-baseline",
				message: `基线 tuiVersion ("${baseline.tuiVersion}") 与 state ("${state.tuiVersion}") 不一致。`,
			});
		}
		if (state.baseHead && baseline.headSha && baseline.headSha !== state.baseHead.toLowerCase()) {
			report.violations.push({
				file: "baseline.json",
				rule: "invalid-baseline",
				message: `基线 headSha ("${baseline.headSha}") 与 state baseHead ("${state.baseHead}") 不一致。`,
			});
		}
		report.ok = report.violations.length === 0;
	}

	const formatted = formatBoundaryReport(report);
	writeFileSync(join(workdir(), "boundary-report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
	writeFileSync(join(workdir(), "boundary-check.log"), formatted, "utf8");
	saveState({
		...state,
		boundaryPassed: report.ok,
		boundaryViolationCount: report.violations.length,
	});
	recordDiagnosticStage(workdir(), "check-boundaries", report.ok ? "success" : "failure", {
		...(report.ok ? {} : { error: formatted.trim().slice(0, 12000) }),
	});
	console.log(`[pi-adapt:guard] ${formatted.trim()}`);

	if (!report.ok) {
		throw new Error(`AI 改动超出硬边界（共 ${report.violations.length} 项违规），已停止后续门禁、提交、推送与 P2 Issue 发布；未自动回滚工作区，请查看诊断附件与 diff。`);
	}
	return report;
}

/** Step 4: 在门禁之前执行 AI 改动硬边界校验，防止 AI 通过修改规则/门禁/依赖配置绕过检查。 */
async function cmdCheckBoundaries() {
	const state = loadState();
	try {
		const report = await verifyAdaptBoundaries(state);
		writeGithubOutputs({
			passed: "true",
			violation_count: String(report.violations.length),
		});
	} catch (error) {
		const updated = loadState();
		writeGithubOutputs({
			passed: "false",
			violation_count: String(updated.boundaryViolationCount ?? 1),
		});
		throw error;
	}
}

/** Step 5: 先复核改动边界，再复用 scripts/checks.mjs 跑全套门禁，产出 Commit 消息、PR 标题与正文。 */
async function cmdFinalize() {
	const state = loadState();

	// 纵深防御：即使单独调用 finalize，也在加载任何仓库门禁脚本前先验证硬边界与目标版本号。
	await verifyAdaptBoundaries(state);

	const rawChanged = listWorkingTreeChanges();
	const classified = classifyChangedFiles(rawChanged);
	console.log(
		`[pi-adapt:finalize] 检测到 ${classified.allFiles.length} 个改动文件` +
		`（源码/文档改动：${classified.hasSourceChanges ? "是" : "仅版本基线"}）。`,
	);

	// 延迟导入 checks.mjs（它依赖 eslint，只有在 prepare 执行完 npm install 后才存在），
	// 保证 check 阶段在未装依赖的干净 runner 上也能秒退。
	const { executeChecks } = await import("./checks.mjs");
	// 复用 checks.mjs 的五项代码门禁（提交消息由本脚本按 Conventional Commits 统一生成）
	const { ok: checksPassed, results, durationMs } = await executeChecks({
		commits: [],
		files: classified.codeFiles,
		skip: ["commit messages"],
	});

	writeFileSync(join(workdir(), "checks.log"), results.map((item) =>
		`── ${item.name}: ${item.ok ? "passed" : "failed"} (${item.ms}ms) ──\n${item.output}\n`,
	).join("\n"), "utf8");
	recordDiagnosticStage(workdir(), "checks", checksPassed ? "success" : "failure");

	for (const r of results.filter((item) => !item.ok)) {
		console.log(`\n── ${r.name} ${"─".repeat(Math.max(0, 60 - r.name.length))}\n${r.output.trim()}`);
	}
	console.log("");
	for (const r of results) {
		const note = r.note ? `  (${r.note})` : "";
		console.log(`  ${r.ok ? "✓" : "✗"} ${r.name.padEnd(16)} ${(r.ms / 1000).toFixed(1).padStart(5)}s${note}`);
	}
	console.log(
		`\n${checksPassed ? "✓" : "✗"} checks ${checksPassed ? "passed" : "failed"} in ${(durationMs / 1000).toFixed(1)}s.`,
	);

	const reportMarkdown = state.reportPath && existsSync(state.reportPath)
		? readFileSync(state.reportPath, "utf8")
		: "";
	const runUrl = process.env.GITHUB_SERVER_URL && process.env.GITHUB_REPOSITORY && process.env.GITHUB_RUN_ID
		? `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`
		: "";

	const commitMessage = buildCommitMessage({
		fromVersion: state.currentVersion,
		toVersion: state.targetVersion,
		hasSourceChanges: classified.hasSourceChanges,
		checksPassed,
	});
	const prTitle = buildPrTitle({
		toVersion: state.targetVersion,
		hasSourceChanges: classified.hasSourceChanges,
		checksPassed,
	});
	const prBody = buildPrBody({
		fromVersion: state.currentVersion,
		toVersion: state.targetVersion,
		tuiVersion: state.tuiVersion,
		agent: state.agent || "unknown",
		model: state.model || undefined,
		hasSourceChanges: classified.hasSourceChanges,
		changedFiles: classified.allFiles,
		checks: results,
		reportMarkdown,
		runUrl: runUrl || undefined,
	});

	const commitMsgFile = join(workdir(), "commit-msg.txt");
	const prTitleFile = join(workdir(), "pr-title.txt");
	const prBodyFile = join(workdir(), "pr-body.md");
	writeFileSync(commitMsgFile, commitMessage, "utf8");
	writeFileSync(prTitleFile, `${prTitle}\n`, "utf8");
	writeFileSync(prBodyFile, prBody, "utf8");

	const smtpConfigured = Boolean(
		process.env.SMTP_HOST?.trim() &&
		process.env.SMTP_USERNAME?.trim() &&
		process.env.SMTP_PASSWORD?.trim() &&
		process.env.NOTIFY_EMAIL?.trim(),
	);

	saveState({
		...state,
		checksPassed,
		isDraft: !checksPassed,
		hasSourceChanges: classified.hasSourceChanges,
		changedFiles: classified.allFiles,
		commitMsgFile,
		prTitleFile,
		prBodyFile,
	});

	writeGithubOutputs({
		checks_passed: checksPassed ? "true" : "false",
		is_draft: checksPassed ? "false" : "true",
		has_source_changes: classified.hasSourceChanges ? "true" : "false",
		changed_count: String(classified.allFiles.length),
		commit_msg_file: commitMsgFile,
		pr_title_file: prTitleFile,
		pr_body_file: prBodyFile,
		pr_title: prTitle,
		smtp_configured: smtpConfigured ? "true" : "false",
	});
}

/** Step 5 辅助：在 git push 成功后将本次自动发布的 commit SHA 写入 PR 正文标记。 */
function cmdStampPrBody(args) {
	const { positional } = parseArgs(args);
	const rawSha = positional[0] || process.env.COMMIT_SHA || "";
	const sha = normalizeCommitSha(rawSha);
	if (!sha) {
		throw new Error(`无效的 commit SHA："${rawSha}"，用法：node scripts/pi-adapt.mjs stamp-pr-body <40-char-sha>`);
	}
	const state = loadState();
	const prBodyFile = process.env.PR_BODY_FILE || state.prBodyFile;
	if (!prBodyFile || !existsSync(prBodyFile)) {
		throw new Error(`找不到 PR 正文文件：${prBodyFile ?? ""}`);
	}
	const stamped = stampPrBodyWithCommit(readFileSync(prBodyFile, "utf8"), sha);
	writeFileSync(prBodyFile, stamped, "utf8");
	saveState({ ...state, publishedSha: sha });
	console.log(`[pi-adapt:stamp-pr-body] 已写入自动发布 commit SHA 标记：${sha}`);
}

/** Step 6 辅助：在 PR 创建/更新拿到链接后，生成可选 SMTP 邮件的主题与正文文件。 */
async function cmdEmail(args) {
	const { positional } = parseArgs(args);
	const prUrl = positional[0] || process.env.PR_URL || "";
	if (!prUrl) throw new Error("缺少 PR 链接参数：用法 `node scripts/pi-adapt.mjs email <pr-url>`");

	const state = loadState();
	const reportMarkdown = state.reportPath && existsSync(state.reportPath)
		? readFileSync(state.reportPath, "utf8")
		: "";

	const { subject, body } = buildEmailSummary({
		fromVersion: state.currentVersion,
		toVersion: state.targetVersion,
		prUrl,
		isDraft: Boolean(state.isDraft),
		hasSourceChanges: Boolean(state.hasSourceChanges),
		checksPassed: Boolean(state.checksPassed),
		reportMarkdown,
	});

	const emailBodyFile = join(workdir(), "email-body.md");
	writeFileSync(emailBodyFile, body, "utf8");

	writeGithubOutputs({
		email_subject: subject,
		email_body_file: emailBodyFile,
	});
	console.log(`[pi-adapt:email] 已生成邮件摘要：${emailBodyFile}`);
}

/** P2 独立发布，不依赖 PR 有无代码改动；不实现功能、不批准提案。 */
async function cmdPublishFeatures() {
	const state = loadState();
	if (!state.featureProposalsPath || !existsSync(state.featureProposalsPath)) {
		throw new Error("AI 未生成 P2 提案 JSON（无提案也必须写空数组），拒绝猜测或发布 Issue。");
	}
	const proposals = parseFeatureProposals(readFileSync(state.featureProposalsPath, "utf8"), {
		incrementalEntries: state.incrementalEntries ?? [],
	});
	const results = await publishFeatureIssues({
		proposals,
		request: githubClient(state.repo, process.env.GH_TOKEN || process.env.GITHUB_TOKEN),
		reviewer: process.env.PI_ADAPT_REVIEWER?.trim() || state.repo.split("/")[0],
		context: {
			fromVersion: state.currentVersion,
			toVersion: state.targetVersion,
			prUrl: process.env.PR_URL || undefined,
			runUrl: process.env.GITHUB_RUN_ID ? `https://github.com/${state.repo}/actions/runs/${process.env.GITHUB_RUN_ID}` : undefined,
		},
	});
	for (const result of results) console.log(`[pi-adapt:features] ${result.action}: ${result.url}`);
	if (results.length === 0) console.log("[pi-adapt:features] 无相关 P2 提案，不创建 Issue。");
	if (process.env.GITHUB_STEP_SUMMARY) {
		appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n## P2 功能提案\n${results.map((item) => `- ${item.action}: ${item.url}`).join("\n") || "无相关提案。"}\n`);
	}
}

/** 收尾仅生成脱敏附件，不执行 AI、门禁、提交或 GitHub 写入。 */
function cmdDiagnostics() {
	const collected = collectDiagnostics({
		workdir: workdir(),
		outputDir: process.env.PI_ADAPT_DIAGNOSTICS_DIR || join(tmpdir(), "pi-adapt-diagnostics"),
		cwd: ROOT,
	});
	writeGithubOutputs({ diagnostics_dir: collected.outputDir });
	if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, collected.summary, "utf8");
	console.log(`[pi-adapt:diagnostics] 已生成脱敏附件：${collected.outputDir}`);
}

async function main() {
	const [command, ...rest] = process.argv.slice(2);
	switch (command) {
		case "check":
			await cmdCheck(rest);
			return;
		case "prepare":
			await cmdPrepare(rest);
			return;
		case "run-agent":
			await cmdRunAgent(rest);
			return;
		case "check-boundaries":
			await cmdCheckBoundaries();
			return;
		case "finalize":
			await cmdFinalize(rest);
			return;
		case "stamp-pr-body":
			cmdStampPrBody(rest);
			return;
		case "email":
			await cmdEmail(rest);
			return;
		case "publish-features":
			await cmdPublishFeatures();
			return;
		case "diagnostics":
			cmdDiagnostics();
			return;
		default:
			throw new Error(`未知子命令 "${command ?? ""}"。可用子命令：check | prepare | run-agent | check-boundaries | finalize | stamp-pr-body | email | publish-features | diagnostics`);
	}
}

const stage = process.argv[2] || "unknown";
try {
	if (stage === "check") {
		// 新一轮检查清理固定临时资料，避免无更新或早期失败时误上传旧轮次结果。
		for (const file of ["state.json", "baseline.json", "run-status.json", "prompt.md", "agent.log", "report.md", "feature-proposals.json", "install.log", "baseline-check.log", "baseline-test.log", "boundary-check.log", "boundary-report.json", "checks.log", "failure.log", "commit-msg.txt", "pr-title.txt", "pr-body.md", "email-body.md"]) {
			rmSync(join(workdir(), file), { force: true });
		}
	}
	if (stage !== "diagnostics") recordDiagnosticStage(workdir(), stage, "in_progress");
	await main();
	if (stage !== "diagnostics") recordDiagnosticStage(workdir(), stage, "success");
} catch (error) {
	const message = error instanceof Error ? error.message : String(error);
	try {
		if (stage !== "diagnostics") {
			recordDiagnosticStage(workdir(), stage, "failure", { error: message });
			appendFileSync(join(workdir(), "failure.log"), `[${stage}] ${message}\n`, "utf8");
		}
	} catch { /* 诊断落盘失败不能掩盖原始异常。 */ }
	console.error(`::error::${message}`);
	process.exitCode = 1;
}
