#!/usr/bin/env node
/**
 * Build CHANGELOG.md from the GitHub Releases of this repository (release.yml runs it before `npm publish`).
 *
 * pi 1.5+ 在插件更新后的首次启动，读包根的 CHANGELOG.md，显示比上次新的版本段。这个文件不进
 * git（.gitignore），发版时由这里用 GitHub Release 的正文现场生成，再随 npm 包发出去——
 * 更新说明只在 GitHub Release 一处维护。
 *
 * 时序把关：npm 包发出去就改不了，所以要发的这一版必须**已经**有写好正文的 Release
 * （草稿即可）。没有、或者正文为空时退出码 1，workflow 在发包之前就停下。
 *
 * 用法：node scripts/build-changelog.mjs [vX.Y.Z]
 *   tag 缺省取 GITHUB_REF_NAME；仓库取 GITHUB_REPOSITORY，缺省按 package.json 的 repository。
 *   GITHUB_TOKEN / GH_TOKEN：要有仓库写权限才看得到草稿；不带 token 只看得到已发布的。
 *   本地预览：GH_TOKEN=$(gh auth token) node scripts/build-changelog.mjs vX.Y.Z
 */

import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildChangelog } from "./release-notes.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const OUTPUT = join(ROOT, "CHANGELOG.md");
const PAGE_SIZE = 100;

/** `owner/name` from GITHUB_REPOSITORY, or from the repository URL in package.json. */
function repository() {
	if (process.env.GITHUB_REPOSITORY) return process.env.GITHUB_REPOSITORY;
	const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
	const url = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
	const match = /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?$/.exec(url ?? "");
	if (!match) throw new Error("cannot tell the GitHub repository: set GITHUB_REPOSITORY or package.json repository");
	return match[1];
}

/** Every release of the repository (drafts included when the token may see them). */
async function fetchReleases(repo, token) {
	const headers = { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
	if (token) headers.Authorization = `Bearer ${token}`;
	const releases = [];
	for (let page = 1; ; page++) {
		const response = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=${PAGE_SIZE}&page=${page}`, { headers });
		if (!response.ok) throw new Error(`GitHub answered ${response.status} ${response.statusText} for the releases of ${repo}`);
		const batch = await response.json();
		releases.push(...batch);
		if (batch.length < PAGE_SIZE) return releases;
	}
}

/** What to tell the person releasing when the notes of `tag` are not there. */
function problemMessage(problem, tag) {
	switch (problem) {
		case "bad-tag": return `"${tag}" 不是 vX.Y.Z 形式的 tag。`;
		case "missing": return `找不到 ${tag} 的 GitHub Release。先写好这一版的草稿 Release（tag 填 ${tag}，Save draft），再重新运行这个 workflow。`;
		default: return `${tag} 的 GitHub Release 正文是空的。先把更新说明写进去，再重新运行这个 workflow。`;
	}
}

async function main() {
	const tag = process.argv[2] ?? process.env.GITHUB_REF_NAME;
	if (!tag) throw new Error("no tag: pass vX.Y.Z or set GITHUB_REF_NAME");
	const repo = repository();
	const releases = await fetchReleases(repo, process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN);
	const result = buildChangelog(releases, tag, new Date().toISOString().slice(0, 10));
	if (!result.ok) {
		// ::error:: 让这句话出现在 GitHub Actions 的摘要里
		console.error(`::error::${problemMessage(result.problem, tag)}`);
		process.exitCode = 1;
		return;
	}
	writeFileSync(OUTPUT, result.markdown);
	console.log(`changelog: wrote CHANGELOG.md for ${tag} (${result.versions} version(s) from ${repo}).`);
}

try {
	await main();
} catch (error) {
	console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
	process.exitCode = 1;
}
