import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import type { FeatureIssue, FeatureProposal, GithubRequest } from "../../scripts/pi-adapt-features.mjs";
import {
	buildFeatureIssueBody,
	featureMarker,
	featureReviewComment,
	findFeatureIssue,
	githubClient,
	listFeatureIssues,
	parseFeatureProposals,
	publishFeatureIssues,
} from "../../scripts/pi-adapt-features.mjs";
import { assemblePrompt } from "../../scripts/pi-adapt-core.mjs";

const candidate: FeatureProposal = {
	key: "session-comparison",
	title: "评估会话比较功能",
	scope: "sessions",
	upstreamVersion: "1.11.0",
	upstreamCommand: "/compare",
	changelogEvidence: "Added session comparison API for inspecting two sessions.",
	relevance: "帮助用户在历史会话中比较不同方案，属于会话浏览。",
	currentGap: "已核对 src/ui/app.ts，当前只有单个会话的内容浏览，没有会话比较。",
	proposal: "提供只读比较弹窗，不加入模型或 MCP 管理。",
	risks: "需要维护者决定展示布局，当前不自动实现。",
};
const context = { fromVersion: "1.10.0", toVersion: "1.11.0", runUrl: "https://github.com/owner/repo/actions/runs/1", prUrl: "https://github.com/owner/repo/pull/2" };
const incrementalEntries = [{ version: "1.11.0", heading: "## [1.11.0]", content: `## [1.11.0]\n${candidate.changelogEvidence}` }];

function parse(proposals: unknown[]) {
	return parseFeatureProposals(JSON.stringify({ schemaVersion: 1, proposals }), { incrementalEntries });
}

function issue(overrides: Partial<FeatureIssue> = {}): FeatureIssue {
	return { number: 3, title: `[P2] ${candidate.title}`, body: featureMarker(candidate.key), state: "open", html_url: "https://github.com/owner/repo/issues/3", type: { name: "Feature" }, ...overrides };
}

function fakeGithub(initialIssues: FeatureIssue[] = [], options: { commentsFail?: boolean; typeIgnored?: boolean; enabled?: boolean } = {}) {
	const issues = [...initialIssues];
	const comments: Array<{ body: string }> = [];
	const writes: Array<{ path: string; method: string; body: Record<string, unknown> | undefined }> = [];
	const reads: string[] = [];
	const request: GithubRequest = async (path, method = "GET", body) => {
		if (method !== "GET") writes.push({ path, method, body: body as Record<string, unknown> | undefined });
		else reads.push(path);
		if (path === "issue-types") return options.enabled === false ? [] : [{ name: "Feature", is_enabled: true }];
		if (path.startsWith("issues?")) return issues;
		if (path.includes("/comments?") && method === "GET") return comments;
		if (path.endsWith("/comments") && method === "POST") {
			if (options.commentsFail) throw new Error("comment failed");
			comments.push(body as { body: string });
			return {};
		}
		if (path === "issues" && method === "POST") {
			const payload = body as { title: string; body: string; type: string };
			const created = issue({ ...payload, type: options.typeIgnored ? null : { name: payload.type } });
			issues.push(created);
			return created;
		}
		if (method === "PATCH") return issue({ type: options.typeIgnored ? null : { name: "Feature" } });
		throw new Error(`Unexpected request ${method} ${path}`);
	};
	return { request, issues, comments, writes, reads };
}

test("P2 schema: accepts scoped evidence-backed proposals and explicit empty output", () => {
	assert.deepEqual(parse([]), []);
	assert.deepEqual(parse([candidate]), [candidate]);
	assert.throws(() => parseFeatureProposals("bad json", { incrementalEntries }));
	assert.throws(() => parseFeatureProposals('{"proposals":[]}', { incrementalEntries }), /schemaVersion/);
	assert.throws(() => parse(Array.from({ length: 6 }, () => candidate)), /最多 5/);
	assert.throws(() => parse([candidate, candidate]), /唯一/);
});

test("P2 schema: rejects unrelated domains, excluded commands, missing evidence and invented versions", () => {
	for (const scope of ["mcp", "models", "providers", "tools"]) assert.throws(() => parse([{ ...candidate, scope }]), /超出插件领域/);
	for (const upstreamCommand of ["/mcp", "/mcp-server", "/login", "/logout", "/model", "/thinking", "/scoped-models", "/compare + /mcp"]) {
		assert.throws(() => parse([{ ...candidate, upstreamCommand }]), /不管理的命令/);
	}
	assert.throws(() => parse([{ ...candidate, currentGap: "" }]), /currentGap/);
	assert.throws(() => parse([{ ...candidate, key: "Bad key" }]), /稳定/);
	assert.throws(() => parse([{ ...candidate, upstreamVersion: "1.10.0" }]), /原文证据/);
	assert.throws(() => parse([{ ...candidate, changelogEvidence: "Invented comparison functionality" }]), /原文证据/);
	assert.throws(() => parse([{ ...candidate, changelogEvidence: "Added" }]), /原文证据/);
});

test("P2 issue body: includes boundaries, current gap, evidence and review-only decision", () => {
	const body = buildFeatureIssueBody(candidate, context);
	for (const text of [featureMarker(candidate.key), candidate.changelogEvidence, candidate.relevance, candidate.currentGap, candidate.proposal, candidate.risks, context.runUrl, context.prUrl]) {
		assert.ok(body.includes(text));
	}
	assert.match(body, /不代表已批准/);
	assert.match(body, /确认前不自动实现/);
	assert.ok(!buildFeatureIssueBody({ ...candidate, relevance: "ask @someone" }, context).includes("@someone"));
	assert.match(featureReviewComment("JessieChan0730", candidate.key), /@JessieChan0730 请审查/);
	assert.throws(() => featureReviewComment("owner @someone", candidate.key), /单个 GitHub/);
});

test("P2 dedup: stable across versions, includes closed issues, ignores PRs and matches manual titles", () => {
	const marked = issue({ title: "Different wording", state: "closed" });
	assert.equal(findFeatureIssue([marked], candidate), marked);
	assert.equal(findFeatureIssue([issue({ pull_request: {} })], candidate), undefined);
	const manual = issue({ title: candidate.title, body: "Human-written requirement" });
	assert.equal(findFeatureIssue([manual], candidate), manual);
});

test("P2 publish: no proposals means no GitHub reads/writes", async () => {
	const github = fakeGithub();
	assert.deepEqual(await publishFeatureIssues({ proposals: [], request: github.request, reviewer: "owner", context }), []);
	assert.deepEqual(github.writes, []);
	assert.deepEqual(github.reads, []);
});

test("P2 publish: creates native Feature before mention comment and does not repeat on rerun", async () => {
	const github = fakeGithub();
	const input = { proposals: [candidate], request: github.request, reviewer: "JessieChan0730", context };
	const result = await publishFeatureIssues(input);
	assert.equal(result[0]?.action, "created");
	assert.deepEqual(github.writes.map(({ path, method }) => `${method} ${path}`), ["POST issues", "POST issues/3/comments"]);
	assert.equal(github.writes[0]?.body?.type, "Feature");
	assert.match(github.comments[0]?.body ?? "", /@JessieChan0730/);
	await publishFeatureIssues(input);
	assert.equal(github.writes.length, 2);
});

test("P2 publish: closed and manual matching issues are not reopened, overwritten or pinged", async () => {
	for (const existing of [issue({ state: "closed" }), issue({ body: "human requirement" })]) {
		const github = fakeGithub([existing]);
		const result = await publishFeatureIssues({ proposals: [candidate], request: github.request, reviewer: "owner", context });
		assert.equal(result[0]?.action, "skipped");
		assert.deepEqual(github.writes, []);
	}
});

test("P2 publish: retries failed mention on existing issue without another creation", async () => {
	const github = fakeGithub([], { commentsFail: true });
	await assert.rejects(publishFeatureIssues({ proposals: [candidate], request: github.request, reviewer: "owner", context }), /comment failed/);
	assert.equal(github.issues.length, 1);
	const retry = fakeGithub(github.issues);
	await publishFeatureIssues({ proposals: [candidate], request: retry.request, reviewer: "owner", context });
	assert.deepEqual(retry.writes.map(({ path }) => path), ["issues/3/comments"]);
});

test("P2 publish: refuses missing Feature type or invalid reviewer before any write", async () => {
	const github = fakeGithub([], { enabled: false });
	await assert.rejects(publishFeatureIssues({ proposals: [candidate], request: github.request, reviewer: "owner", context }), /未启用原生 Feature/);
	assert.deepEqual(github.writes, []);
	await assert.rejects(publishFeatureIssues({ proposals: [candidate], request: github.request, reviewer: "@owner", context }), /单个 GitHub/);
});

test("P2 publish: detects silently ignored native type and stops before comment", async () => {
	const github = fakeGithub([], { typeIgnored: true });
	await assert.rejects(publishFeatureIssues({ proposals: [candidate], request: github.request, reviewer: "owner", context }), /未能设置 Type=Feature/);
	assert.deepEqual(github.writes.map(({ method }) => method), ["POST", "PATCH"]);
	assert.deepEqual(github.comments, []);
});

test("P2 publish: repairs type on existing generated issue before notifying", async () => {
	const github = fakeGithub([issue({ type: null })]);
	await publishFeatureIssues({ proposals: [candidate], request: github.request, reviewer: "owner", context });
	assert.deepEqual(github.writes.map(({ method }) => method), ["PATCH", "POST"]);
});

test("P2 lists: paginates all-state issues, excludes pull requests", async () => {
	const paths: string[] = [];
	const request: GithubRequest = async (path) => {
		paths.push(path);
		return path.endsWith("page=1") ? Array.from({ length: 100 }, () => issue({ pull_request: {} })) : [issue({ state: "closed" })];
	};
	assert.equal((await listFeatureIssues(request)).length, 1);
	assert.deepEqual(paths, ["issues?state=all&per_page=100&page=1", "issues?state=all&per_page=100&page=2"]);
});

test("P2 GitHub client: sends native type JSON only to fixed API, surfaces errors", async () => {
	const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
	const mockFetch: typeof fetch = async (url, init) => {
		calls.push({ url: String(url), init });
		return new Response(JSON.stringify(issue()), { status: 201 });
	};
	await githubClient("owner/repo", "test-token", mockFetch)("issues", "POST", { type: "Feature" });
	assert.equal(calls[0]?.url, "https://api.github.com/repos/owner/repo/issues");
	assert.equal(calls[0]?.init?.body, '{"type":"Feature"}');
	assert.throws(() => githubClient("bad/path/else", "key"), /有效仓库/);
	assert.throws(() => githubClient("owner/repo", undefined), /GH_TOKEN/);
	await assert.rejects(githubClient("owner/repo", "key", async () => new Response("forbidden", { status: 403 }))("issues"), /403.*forbidden/);
});

test("P2 CLI: explicit empty file succeeds, missing/invalid candidates fail before network writes", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-adapt-features-test-"));
	try {
		const featureProposalsPath = join(dir, "features.json");
		writeFileSync(join(dir, "state.json"), JSON.stringify({ repo: "owner/repo", featureProposalsPath, incrementalEntries }));
		const run = () => spawnSync(process.execPath, [fileURLToPath(new URL("../../scripts/pi-adapt.mjs", import.meta.url)), "publish-features"], {
			env: { ...process.env, PI_ADAPT_WORKDIR: dir, GH_TOKEN: "offline-test-token" }, encoding: "utf8", timeout: 10000,
		});
		const missing = run();
		assert.equal(missing.status, 1);
		assert.match(missing.stderr, /未生成 P2 提案 JSON/);
		writeFileSync(featureProposalsPath, JSON.stringify({ schemaVersion: 1, proposals: [] }));
		const empty = run();
		assert.equal(empty.status, 0, empty.stderr);
		assert.match(empty.stdout, /不创建 Issue/);
		writeFileSync(featureProposalsPath, JSON.stringify({ schemaVersion: 1, proposals: [{ ...candidate, upstreamCommand: "/mcp" }] }));
		const unrelated = run();
		assert.equal(unrelated.status, 1);
		assert.match(unrelated.stderr, /不管理的命令/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("P2 workflow and prompt: isolated publisher, native permissions, explicit scope and empty proposals", () => {
	const workflow = readFileSync(new URL("../../.github/workflows/pi-adapt.yml", import.meta.url), "utf8");
	assert.match(workflow, /issues: write/);
	assert.match(workflow, /run: node scripts\/pi-adapt\.mjs publish-features/);
	assert.match(workflow, /!cancelled\(\).*steps\.agent\.outcome == 'success'.*steps\.finalize\.outcome == 'success'/);
	assert.ok(workflow.indexOf("publish-features") > workflow.indexOf("git push --force-with-lease"));
	const template = readFileSync(new URL("../../.github/prompts/pi-adapt.md", import.meta.url), "utf8");
	assert.match(template, /"schemaVersion": 1, "proposals": \[\]/);
	assert.match(template, /插件不管理这些功能/);
	assert.match(template, /已关闭.*不重新打开/);
	assert.match(template, /禁止自行调用 GitHub API/);
	const prompt = assemblePrompt({ template, fromVersion: "1.10.0", toVersion: "1.11.0", tuiVersion: "1.11.0", incrementalChangelog: "", baselineCheck: { ok: true, output: "" }, baselineTest: { ok: true, output: "" }, reportPath: "report.md", featureProposalsPath: "features.json", existingFeatureIssues: [issue()] });
	assert.match(prompt, /features\.json/);
	assert.match(prompt, /session-comparison/);
});
