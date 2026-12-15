/** P2 提案校验与 GitHub Issue 发布；AI 只写候选文件，外发由工作流控制。 */
const FEATURE_SCOPES = new Set(["sessions", "tree", "content", "transfer", "context", "panel-settings"]);
const EXCLUDED_COMMANDS = new Set(["/mcp", "/login", "/logout", "/model", "/thinking", "/scoped-models"]);
const KEY_RE = /^[a-z0-9]+(?:[.-][a-z0-9]+)*$/;

export function featureMarker(key) {
	return `<!-- pi-adapt-feature: ${key} -->`;
}

/** Fail closed：字段、领域、版本与 Changelog 证据缺一不可，禁止从自由文本猜 Issue。 */
export function parseFeatureProposals(raw, { incrementalEntries }) {
	const parsed = JSON.parse(raw);
	if (parsed?.schemaVersion !== 1 || !Array.isArray(parsed.proposals) || parsed.proposals.length > 5) {
		throw new Error("P2 提案必须使用 schemaVersion=1、proposals 数组（最多 5 项）。");
	}
	const keys = new Set();
	return parsed.proposals.map((item) => {
		for (const field of ["key", "title", "scope", "upstreamVersion", "upstreamCommand", "changelogEvidence", "relevance", "currentGap", "proposal", "risks"]) {
			if (typeof item?.[field] !== "string" || !item[field].trim() || item[field].length > 4000) {
				throw new Error(`P2 提案缺少有效字段：${field}`);
			}
		}
		const candidate = Object.fromEntries(Object.entries(item).filter(([key]) => [
			"key", "title", "scope", "upstreamVersion", "upstreamCommand", "changelogEvidence", "relevance", "currentGap", "proposal", "risks",
		].includes(key)).map(([key, value]) => [key, value.trim()]));
		if (!KEY_RE.test(candidate.key) || candidate.key.length > 100 || keys.has(candidate.key)) {
			throw new Error("P2 提案 key 必须是唯一、跨版本稳定的功能标识（最多 100 字符）。");
		}
		keys.add(candidate.key);
		if (!FEATURE_SCOPES.has(candidate.scope) || candidate.title.length > 180 || /[\r\n@]/.test(candidate.title)) {
			throw new Error("P2 提案超出插件领域或标题过长。");
		}
		const commands = candidate.upstreamCommand.toLowerCase().match(/\/[a-z][a-z-]*/g) ?? [];
		if (commands.some((command) => EXCLUDED_COMMANDS.has(command) || command.startsWith("/mcp-"))) {
			throw new Error(`P2 提案包含插件不管理的命令：${candidate.upstreamCommand}`);
		}
		const entry = incrementalEntries.find((value) => value.version === candidate.upstreamVersion);
		if (candidate.changelogEvidence.length < 12 || !entry?.content.includes(candidate.changelogEvidence)) {
			throw new Error("P2 提案必须引用本次增量 CHANGELOG 对应版本中的原文证据。");
		}
		return candidate;
	});
}

/** 同功能跨版本防重；关闭表示已有人工结论，不重开、不覆盖人工正文。 */
export function findFeatureIssue(issues, candidate) {
	const title = `[P2] ${candidate.title}`.toLowerCase();
	return issues.find((issue) => !issue.pull_request && (
		issue.body?.includes(featureMarker(candidate.key)) || issue.title?.trim().toLowerCase() === title ||
		issue.title?.trim().toLowerCase() === candidate.title.toLowerCase()
	));
}

export function buildFeatureIssueBody(candidate, { fromVersion, toVersion, runUrl, prUrl }) {
	return [
		featureMarker(candidate.key), "",
		"> 这是自动适配发现的 P2 功能提案，不代表已批准；本次未自动实现，请维护者决定是否纳入插件。", "",
		`- pi 版本区间：\`${fromVersion}\` → \`${toVersion}\``,
		`- 功能来源版本：\`${candidate.upstreamVersion}\``,
		`- 上游命令 / API：\`${candidate.upstreamCommand}\``,
		`- 插件领域：\`${candidate.scope}\``,
		...(runUrl ? [`- Workflow：[执行日志](${runUrl})`] : []),
		...(prUrl ? [`- 适配 PR：${prUrl}`] : []), "",
		"## pi 新功能依据", "", candidate.changelogEvidence, "",
		"## 为什么属于本插件", "", candidate.relevance, "",
		"## 当前能力与缺口", "", candidate.currentGap, "",
		"## 建议与最小接入范围", "", candidate.proposal, "",
		"## 风险与待审查决策", "", candidate.risks, "",
		"- [ ] 维护者确认是否需要新增此功能；确认前不自动实现。", "",
	].join("\n").replaceAll("@", "@\u200b"); // AI 正文不触发额外 @ 通知；只有脚本评论通知审查者。
}

export function featureReviewComment(reviewer, key) {
	if (!/^[a-z\d](?:[a-z\d-]{0,38})$/i.test(reviewer)) throw new Error("P2 审查者必须是单个 GitHub 用户名。");
	return `<!-- pi-adapt-feature-review: ${key} -->\n@${reviewer} 请审查这项与插件相关的 P2 功能提案，决定是否需要为 pi-lazy-panel 新增功能。当前仅提案，尚未自动实现。`;
}

/** 仅向固定 GitHub API 发送 token；注入 fetch 供离线测试。 */
export function githubClient(repo, token, fetchImpl = fetch) {
	if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !token?.trim()) throw new Error("发布 P2 Issue 需要有效仓库与 GH_TOKEN。");
	return async function request(path, method = "GET", body) {
		const response = await fetchImpl(`https://api.github.com/repos/${repo}/${path}`, {
			method,
			headers: {
				Accept: "application/vnd.github+json",
				Authorization: `Bearer ${token}`,
				"X-GitHub-Api-Version": "2026-03-10",
				"Content-Type": "application/json",
			},
			...(body ? { body: JSON.stringify(body) } : {}),
		});
		if (!response.ok) throw new Error(`GitHub P2 ${method} ${path} 失败 (${response.status})：${await response.text()}`);
		return response.json();
	};
}

async function listPages(request, path) {
	const items = [];
	for (let page = 1; ; page++) {
		const result = await request(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`);
		if (!Array.isArray(result)) throw new Error("GitHub P2 列表响应不是数组。");
		items.push(...result);
		if (result.length < 100) return items;
	}
}

export async function listFeatureIssues(request) {
	return (await listPages(request, "issues?state=all")).filter((issue) => !issue.pull_request);
}

/** 创建时设置原生 Type=Feature；成功后另发 @ 评论。重跑补齐失败的类型/评论，不重复创建。 */
export async function publishFeatureIssues({ proposals, request, reviewer, context }) {
	if (proposals.length === 0) return [];
	// 在任何外发前校验审查者、Feature 类型与完整防重列表。
	featureReviewComment(reviewer, proposals[0].key);
	const types = await request("issue-types");
	if (!types.some((type) => type.name === "Feature" && type.is_enabled !== false)) {
		throw new Error("仓库未启用原生 Feature Issue Type，请启用后重跑（不会降级为标签）。");
	}
	const issues = await listFeatureIssues(request);
	const results = [];
	for (const candidate of proposals) {
		let issue = findFeatureIssue(issues, candidate);
		const existing = Boolean(issue);
		// 已关闭的任何同名/同标记提案，以及人工同名 Issue，只引用、不修改。
		if (issue && (issue.state === "closed" || !issue.body?.includes(featureMarker(candidate.key)))) {
			results.push({ key: candidate.key, url: issue.html_url, action: "skipped" });
			continue;
		}
		if (!issue) {
			issue = await request("issues", "POST", {
				title: `[P2] ${candidate.title}`,
				body: buildFeatureIssueBody(candidate, context),
				type: "Feature",
			});
			issues.push(issue);
		}
		if (issue.type?.name !== "Feature") {
			issue = await request(`issues/${issue.number}`, "PATCH", { type: "Feature" });
			if (issue.type?.name !== "Feature") throw new Error(`Issue #${issue.number} 未能设置 Type=Feature，请检查 token 权限。`);
		}
		const comment = featureReviewComment(reviewer, candidate.key);
		const comments = await listPages(request, `issues/${issue.number}/comments`);
		if (!comments.some((item) => item.body?.includes(`<!-- pi-adapt-feature-review: ${candidate.key} -->`))) {
			await request(`issues/${issue.number}/comments`, "POST", { body: comment });
		}
		results.push({ key: candidate.key, url: issue.html_url, action: existing ? "existing" : "created" });
	}
	return results;
}
