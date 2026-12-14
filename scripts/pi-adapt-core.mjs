/**
 * Pure helpers behind the automated pi adaptation workflow (`scripts/pi-adapt.mjs`).
 *
 * 拆成纯函数模块是为了方便单测（`test/scripts/pi-adapt.test.ts`），
 * 不做任何网络请求、文件读写或子进程调用；类型声明在 `pi-adapt-core.d.mts`。
 */

export const ADAPT_BRANCH = "chore/adapt-pi";
export const ADAPT_LABEL = "pi-adapt";
export const PI_CODING_AGENT_PKG = "@earendil-works/pi-coding-agent";
export const PI_TUI_PKG = "@earendil-works/pi-tui";

const VERSION_RE = /^[v^~=]*(\d+)\.(\d+)\.(\d+)$/;
const CHANGELOG_HEADING_RE = /^##\s+\[?(\d+)\.(\d+)\.(\d+)\]?/;
const PR_TARGET_MARKER_RE = /<!--\s*pi-adapt-target:\s*(\d+\.\d+\.\d+)\s*-->/;
const CODE_FILE_RE = /\.(ts|mts|cts|js|mjs|cjs)$/;
const BASELINE_FILES = new Set(["package.json", "package-lock.json"]);

/**
 * 解析纯 `x.y.z` 版本号（容忍前导 `v` / `^` / `~` / `=` 与首尾空白）。
 * 预发布或非法格式返回 `undefined`。
 */
export function parseVersion(raw) {
	if (typeof raw !== "string") return undefined;
	const match = VERSION_RE.exec(raw.trim());
	if (!match) return undefined;
	const major = Number(match[1]);
	const minor = Number(match[2]);
	const patch = Number(match[3]);
	return { major, minor, patch, raw: `${major}.${minor}.${patch}` };
}

/** 比较两个已解析版本：a < b 返回负数，相等返回 0，a > b 返回正数。 */
export function compareVersions(a, b) {
	return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

/**
 * 按 pi 的切分规则（`## [x.y.z]` / `## x.y.z`）提取 `(fromVersion, toVersion]` 区间内的
 * 全部增量 CHANGELOG 条目，按版本号降序（最新在上）排列。
 */
export function extractIncrementalChangelog(markdown, fromVersion, toVersion) {
	const from = parseVersion(fromVersion);
	const to = parseVersion(toVersion);
	if (!markdown || !from || !to || compareVersions(to, from) <= 0) {
		return { entries: [], markdown: "" };
	}

	const byVersion = new Map();
	let current;

	function flush() {
		if (!current) return;
		const content = current.lines.join("\n").trim();
		if (content && !byVersion.has(current.version.raw)) {
			byVersion.set(current.version.raw, {
				version: current.version.raw,
				parsed: current.version,
				heading: current.heading,
				content,
			});
		}
		current = undefined;
	}

	for (const line of markdown.replace(/\r\n?/g, "\n").split("\n")) {
		if (line.startsWith("## ")) {
			flush();
			const match = CHANGELOG_HEADING_RE.exec(line);
			if (match) {
				const parsed = {
					major: Number(match[1]),
					minor: Number(match[2]),
					patch: Number(match[3]),
					raw: `${match[1]}.${match[2]}.${match[3]}`,
				};
				if (compareVersions(parsed, from) > 0 && compareVersions(parsed, to) <= 0) {
					current = { version: parsed, heading: line, lines: [line] };
				}
			}
		} else if (current) {
			current.lines.push(line);
		}
	}
	flush();

	const entries = [...byVersion.values()]
		.sort((a, b) => compareVersions(b.parsed, a.parsed))
		.map(({ version, heading, content }) => ({ version, heading, content }));

	return {
		entries,
		markdown: entries.map((entry) => entry.content).join("\n\n"),
	};
}

/** 生成嵌入 PR 正文的目标版本隐藏标记，用于防重检测。 */
export function formatPrTargetMarker(version) {
	return `<!-- pi-adapt-target: ${version} -->`;
}

/** 从 PR 正文中读取目标版本隐藏标记；找不到时返回 `undefined`。 */
export function extractPrTargetVersion(body) {
	if (typeof body !== "string") return undefined;
	const match = PR_TARGET_MARKER_RE.exec(body);
	return match ? match[1] : undefined;
}

/**
 * 从未合并 PR 列表中找出当前生效的自动适配 PR：
 * 优先匹配固定分支 `chore/adapt-pi`，其次匹配带 `pi-adapt` 标签的 PR。
 */
export function findAdaptPr(pulls, { branch = ADAPT_BRANCH, label = ADAPT_LABEL } = {}) {
	if (!Array.isArray(pulls) || pulls.length === 0) return undefined;
	const byBranch = pulls.find((pr) => pr?.head?.ref === branch);
	if (byBranch) return byBranch;
	return pulls.find((pr) => Array.isArray(pr?.labels) && pr.labels.some((item) => item?.name === label));
}

/**
 * 根据当前已适配版本、npm 最新版本、已有未合并 PR 与强制开关，决定是否继续运行 AI 适配。
 */
export function decideAdapt({ currentVersion, latestVersion, existingPr, force = false }) {
	const current = parseVersion(currentVersion);
	const latest = parseVersion(latestVersion);
	if (!current || !latest) {
		return {
			shouldRun: false,
			reason: "invalid-version",
			message: `无法解析版本号：current="${currentVersion ?? ""}", latest="${latestVersion ?? ""}"`,
		};
	}

	const prTargetRaw = extractPrTargetVersion(existingPr?.body);
	const prTarget = prTargetRaw ? parseVersion(prTargetRaw) : undefined;
	const base = {
		currentVersion: current.raw,
		targetVersion: latest.raw,
		...(existingPr ? { existingPrNumber: existingPr.number } : {}),
		...(prTarget ? { existingPrTarget: prTarget.raw } : {}),
	};

	if (force) {
		return {
			...base,
			shouldRun: true,
			reason: "forced",
			message: `已开启 force，强制执行适配（${current.raw} → ${latest.raw}）`,
		};
	}

	if (compareVersions(latest, current) <= 0) {
		return {
			...base,
			shouldRun: false,
			reason: "up-to-date",
			message: `当前已适配版本 ${current.raw} 已是最新（npm latest: ${latest.raw}），跳过。`,
		};
	}

	if (existingPr && prTarget && compareVersions(prTarget, latest) >= 0) {
		return {
			...base,
			shouldRun: false,
			reason: "pr-already-covers",
			message: `已有未合并 PR #${existingPr.number} 覆盖目标版本 ${prTarget.raw}（>= ${latest.raw}），跳过避免重复消耗。`,
		};
	}

	if (existingPr) {
		return {
			...base,
			shouldRun: true,
			reason: "update-pr",
			message: `检测到更新版本 ${latest.raw}（现有 PR #${existingPr.number} 目标为 ${prTarget?.raw ?? "未知"}），将更新原 PR。`,
		};
	}

	return {
		...base,
		shouldRun: true,
		reason: "new-version",
		message: `检测到 pi 新版本：${current.raw} → ${latest.raw}，启动自动适配。`,
	};
}

/**
 * 按配置与可用凭据选择 AI 引擎：
 *   - `auto`（默认）：优先 Claude Code，其次 Codex
 *   - `claude`：要求 ANTHROPIC_API_KEY 或 CLAUDE_CODE_OAUTH_TOKEN
 *   - `codex`：要求 CODEX_API_KEY 或 OPENAI_API_KEY
 */
export function selectAgent({ preference = "auto", env = {} } = {}) {
	const pref = (preference || "auto").trim().toLowerCase();
	const hasClaude = Boolean(env.ANTHROPIC_API_KEY?.trim() || env.CLAUDE_CODE_OAUTH_TOKEN?.trim());
	const hasCodex = Boolean(env.CODEX_API_KEY?.trim() || env.OPENAI_API_KEY?.trim());

	if (pref === "claude") {
		if (hasClaude) return { ok: true, agent: "claude" };
		return { ok: false, error: "已指定 claude 引擎，但未配置 ANTHROPIC_API_KEY 或 CLAUDE_CODE_OAUTH_TOKEN。" };
	}
	if (pref === "codex") {
		if (hasCodex) return { ok: true, agent: "codex" };
		return { ok: false, error: "已指定 codex 引擎，但未配置 CODEX_API_KEY 或 OPENAI_API_KEY。" };
	}
	if (pref === "auto") {
		if (hasClaude) return { ok: true, agent: "claude" };
		if (hasCodex) return { ok: true, agent: "codex" };
		return {
			ok: false,
			error: "未检测到任何可用的 AI 凭据：请至少配置 ANTHROPIC_API_KEY / CLAUDE_CODE_OAUTH_TOKEN 或 CODEX_API_KEY / OPENAI_API_KEY。",
		};
	}
	return { ok: false, error: `不支持的引擎选项 "${preference}"，可选值为 auto / claude / codex。` };
}

/** 新版 Codex 直接读取 CODEX_API_KEY；兼容现有 OPENAI_API_KEY Secret，不落盘、不打印凭据。 */
export function buildAgentEnv(agent, env = {}) {
	const result = { ...env };
	if (agent === "codex") {
		const key = env.CODEX_API_KEY?.trim() || env.OPENAI_API_KEY?.trim();
		if (key) result.CODEX_API_KEY = key;
	}
	return result;
}

/** 非交互式 agent 参数；Codex 显式保留工作区沙箱，不依赖已移除的 --full-auto。 */
export function buildAgentArgs(agent, model = "", env = {}) {
	const args = agent === "claude"
		? ["-p", "--dangerously-skip-permissions", "--output-format", "text"]
		: ["exec", "--sandbox", "workspace-write", "-c", 'approval_policy="never"'];
	const baseUrl = env.OPENAI_BASE_URL?.trim();
	if (agent === "codex" && baseUrl) {
		const url = new URL(baseUrl);
		if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
			throw new Error("OPENAI_BASE_URL 必须是无凭据、查询参数和片段的 HTTP(S) API 基础地址。");
		}
		// 模型名不会切换 provider；显式绑定端点与 Key，避免第三方凭据发往 OpenAI。
		args.push(
			"-c", 'model_provider="pi_adapt"',
			"-c", 'model_providers.pi_adapt.name="PI Adapt"',
			"-c", `model_providers.pi_adapt.base_url=${JSON.stringify(baseUrl.replace(/\/+$/, ""))}`,
			"-c", 'model_providers.pi_adapt.wire_api="responses"',
			"-c", 'model_providers.pi_adapt.env_key="CODEX_API_KEY"',
			"-c", "model_providers.pi_adapt.requires_openai_auth=false",
		);
	}
	if (model) args.push("--model", model);
	if (agent === "codex") args.push("-");
	return args;
}

/** 超长日志按头尾保留截断，避免撑爆 Prompt 或 GitHub PR 65536 字符上限。 */
export function truncateText(text, maxChars = 12000) {
	const normalized = (text ?? "").trim();
	if (normalized.length <= maxChars) return normalized;
	const headChars = Math.floor(maxChars * 0.45);
	const tailChars = Math.floor(maxChars * 0.45);
	const omitted = normalized.length - headChars - tailChars;
	return `${normalized.slice(0, headChars)}\n\n... [已截断 ${omitted} 个字符] ...\n\n${normalized.slice(-tailChars)}`;
}

/** 格式化单次基线命令结果供 Prompt 嵌入。 */
function formatBaselineBlock(title, result) {
	const status = result.ok ? "通过（退出码 0）" : "失败（存在错误，请重点排查）";
	const output = truncateText(result.output || "(无输出)", 8000);
	return [
		`### ${title}：${status}`,
		"",
		"```text",
		output,
		"```",
	].join("\n");
}

/** 拼装静态边界模板与本次升级的动态上下文，产出喂给 AI Agent 的完整 Prompt。 */
export function assemblePrompt({
	template,
	fromVersion,
	toVersion,
	tuiVersion,
	incrementalChangelog,
	baselineCheck,
	baselineTest,
	reportPath,
}) {
	const changelogSection = incrementalChangelog?.trim()
		? truncateText(incrementalChangelog, 20000)
		: "（未在 node_modules/@earendil-works/pi-coding-agent/CHANGELOG.md 中提取到该区间的版本条目，请直接对比新版 docs/ 与 .d.ts 类型定义。）";

	const sections = [
		template.trim(),
		"",
		"---",
		"",
		"## 本次适配动态上下文",
		"",
		`- **当前已适配版本**：\`${fromVersion}\``,
		`- **目标 pi 版本**：\`${PI_CODING_AGENT_PKG}@${toVersion}\``,
		`- **配套 pi-tui 版本**：\`${PI_TUI_PKG}@${tuiVersion}\``,
		`- **报告输出路径**（请务必写入此文件）：\`${reportPath}\``,
		"",
		`### 增量 CHANGELOG（${fromVersion} → ${toVersion}）`,
		"",
		changelogSection,
		"",
		formatBaselineBlock("基线 `npm run check`（tsc --noEmit）", baselineCheck),
		"",
		formatBaselineBlock("基线 `npm test`", baselineTest),
	];
	return `${sections.join("\n")}\n`;
}

/**
 * 对工作区改动文件做规范化与分类，区分「仅升级版本基线」与「有源码/文档改动」。
 */
export function classifyChangedFiles(files) {
	const unique = [...new Set(files.map((file) => file.replace(/\\/g, "/").trim()).filter(Boolean))].sort();
	const baselineFiles = [];
	const codeFiles = [];
	const otherFiles = [];

	for (const file of unique) {
		if (BASELINE_FILES.has(file)) {
			baselineFiles.push(file);
		} else if (CODE_FILE_RE.test(file)) {
			codeFiles.push(file);
		} else {
			otherFiles.push(file);
		}
	}

	return {
		allFiles: unique,
		baselineFiles,
		codeFiles,
		otherFiles,
		hasSourceChanges: codeFiles.length > 0 || otherFiles.length > 0,
	};
}

/** 生成符合 Conventional Commits（commitlint）的提交标题（同时用作 PR 标题，保证 Squash Merge 合规）。 */
export function buildPrTitle({ toVersion, hasSourceChanges, checksPassed }) {
	if (!checksPassed) return `chore(pi): wip adapt to pi ${toVersion}`;
	if (hasSourceChanges) return `chore(pi): adapt to pi ${toVersion}`;
	return `chore(pi): bump pi baseline to ${toVersion}`;
}

/** 生成符合 Conventional Commits 规范的完整 Git 提交消息。 */
export function buildCommitMessage({ fromVersion, toVersion, hasSourceChanges, checksPassed }) {
	const subject = buildPrTitle({ toVersion, hasSourceChanges, checksPassed });
	const detail = hasSourceChanges
		? `Update pi devDependencies from ${fromVersion} to ${toVersion} and adapt plugin code.`
		: `Update pi devDependencies from ${fromVersion} to ${toVersion} (no source changes required).`;
	const gate = checksPassed
		? "All repository checks passed."
		: "Opened as a draft PR because one or more repository checks still fail.";
	return `${subject}\n\n${detail}\n${gate}\n`;
}

/** 渲染门禁检查汇总表与失败日志折叠块。 */
function formatChecksSection(checks) {
	const rows = checks.map((item) => {
		const icon = item.ok ? "✅" : "❌";
		const sec = `${(item.ms / 1000).toFixed(1)}s`;
		const note = item.note ? item.note : "-";
		return `| ${icon} ${item.name} | ${sec} | ${note} |`;
	});
	const table = [
		"### 门禁检查结果",
		"",
		"| 检查项 | 耗时 | 备注 |",
		"| :--- | ---: | :--- |",
		...rows,
	].join("\n");

	const failed = checks.filter((item) => !item.ok);
	if (failed.length === 0) return table;

	const details = failed.map((item) => {
		const body = truncateText(item.output || "(无输出)", 6000);
		return [
			"<details>",
			`<summary>查看失败日志：${item.name}</summary>`,
			"",
			"```text",
			body,
			"```",
			"</details>",
		].join("\n");
	});
	return `${table}\n\n${details.join("\n\n")}`;
}

/** 渲染改动文件列表（文件较多时自动折叠）。 */
function formatChangedFilesSection(changedFiles) {
	if (changedFiles.length === 0) return "### 改动文件\n\n（无）";
	const list = changedFiles.map((file) => `- \`${file}\``).join("\n");
	if (changedFiles.length <= 15) {
		return `### 改动文件（${changedFiles.length}）\n\n${list}`;
	}
	return [
		"<details>",
		`<summary>改动文件（共 ${changedFiles.length} 个）</summary>`,
		"",
		list,
		"</details>",
	].join("\n");
}

/** 生成 PR 正文：包含防重版本标记、概览表、门禁检查、改动清单与 AI 中文分析报告。 */
export function buildPrBody({
	fromVersion,
	toVersion,
	tuiVersion,
	agent,
	model,
	hasSourceChanges,
	changedFiles,
	checks,
	reportMarkdown,
	runUrl,
}) {
	const checksPassed = checks.every((item) => item.ok);
	const changeKind = hasSourceChanges ? "包含源码 / 文档适配修改" : "仅升级版本基线（无需修改源码）";
	const gateStatus = checksPassed
		? "✅ 全部检查通过（正式 PR）"
		: "⚠️ 存在未通过的检查（Draft PR，需人工介入）";
	const agentLabel = model ? `${agent} (\`${model}\`)` : agent;

	const metaRows = [
		`| 版本区间 | \`${fromVersion}\` → \`${toVersion}\` |`,
		`| \`pi-tui\` 版本 | \`${tuiVersion}\` |`,
		`| 改动性质 | ${changeKind} |`,
		`| AI 引擎 | ${agentLabel} |`,
		`| 门禁状态 | ${gateStatus} |`,
	];
	if (runUrl) metaRows.push(`| Workflow Run | [查看执行日志](${runUrl}) |`);

	const reportSection = reportMarkdown?.trim()
		? truncateText(reportMarkdown.trim(), 28000)
		: "（AI Agent 未生成分析报告文件，请结合上方的改动文件与检查日志进行 Review。）";

	const parts = [
		formatPrTargetMarker(toVersion),
		"",
		"> 本 PR 由 `.github/workflows/pi-adapt.yml` 自动生成。合并到 `main` 后即自动记录已适配版本，下次定时任务将跳过该版本。",
		"",
		"| 项目 | 说明 |",
		"| :--- | :--- |",
		...metaRows,
		"",
		formatChecksSection(checks),
		"",
		formatChangedFilesSection(changedFiles),
		"",
		"---",
		"",
		reportSection,
	];
	return `${parts.join("\n")}\n`;
}

/** 生成可选 SMTP 邮件通知的主题与正文。 */
export function buildEmailSummary({
	fromVersion,
	toVersion,
	prUrl,
	isDraft,
	hasSourceChanges,
	checksPassed,
	reportMarkdown,
}) {
	const statusTag = isDraft ? "[Draft / 需人工排查]" : hasSourceChanges ? "[待 Review / 有代码适配]" : "[待合并 / 仅基线升级]";
	const subject = `[pi-lazy-panel] pi ${fromVersion} → ${toVersion} 自动适配 ${statusTag}`;
	const summaryLines = [
		`pi-lazy-panel 自动检测到 pi 新版本并已完成处理：`,
		"",
		`- 版本区间：${fromVersion} → ${toVersion}`,
		`- PR 链接：${prUrl}`,
		`- PR 状态：${isDraft ? "Draft PR（存在失败检查，请人工查看）" : "正式 PR（全部检查通过）"}`,
		`- 改动性质：${hasSourceChanges ? "包含源码/文档适配修改" : "仅升级版本基线，无需改代码"}`,
		`- 门禁结果：${checksPassed ? "全部通过" : "部分失败"}`,
		"",
		"---",
		"",
		reportMarkdown?.trim()
			? truncateText(reportMarkdown.trim(), 6000)
			: "（未生成中文报告，请直接打开 PR 页面查看详情。）",
	];
	return { subject, body: `${summaryLines.join("\n")}\n` };
}
