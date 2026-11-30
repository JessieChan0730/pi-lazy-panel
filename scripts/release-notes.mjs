/**
 * Pure helpers behind the changelog build (`scripts/build-changelog.mjs`).
 *
 * 拆出来是为了能单测：构建脚本本身要请求 GitHub、写文件，这里只做纯计算
 * （GitHub Releases 的列表 → pi 能读的 CHANGELOG.md 文本）。
 * 类型声明在 `release-notes.d.mts`，供测试里的 type-only import 使用。
 *
 * pi 的解析规则（pi-coding-agent 的 utils/changelog.js）：按行扫，任何以 `## ` 开头的行都
 * 开一个新段，标题里解析不出 x.y.z 的段整段丢掉。所以每个版本只能有一行 `## [x.y.z]`，
 * Release 正文里自己的 `## What's Changed` 之类必须降级，否则那一版的说明会被丢掉。
 */

/** A release tag: `v1.2.3` or `1.2.3`, nothing after the patch (prerelease tags are not listed). */
const VERSION_TAG_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;

/** An ATX heading, with the up to three spaces of indent Markdown allows. */
const HEADING_RE = /^( {0,3})(#{1,6})(?=\s|$)/;

/** A fenced code block delimiter (``` or ~~~). */
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})/;

/** `v1.2.3` → { major, minor, patch }, or undefined for anything that is not a plain release tag. */
export function parseVersionTag(tag) {
	const match = VERSION_TAG_RE.exec(tag.trim());
	if (!match) return undefined;
	return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

/** Negative when a < b, 0 when equal, positive when a > b. */
export function compareVersions(a, b) {
	return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

/**
 * Push every heading below the `## [x.y.z]` line of its entry: `#` and `##` become `###`,
 * deeper ones go one level down (capped at 6). Lines inside code fences are left alone.
 */
export function demoteHeadings(markdown) {
	let fence;
	const lines = markdown.replace(/\r\n?/g, "\n").split("\n").map((line) => {
		const marker = FENCE_RE.exec(line)?.[1];
		if (fence) {
			// 围栏只由同一种字符、且不短于开头的那一行关闭
			if (marker && marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
			return line;
		}
		if (marker) {
			fence = marker;
			return line;
		}
		return line.replace(HEADING_RE, (_match, indent, hashes) => indent + "#".repeat(Math.min(6, Math.max(3, hashes.length + 1))));
	});
	return lines.join("\n").trim();
}

/**
 * The releases that go into the changelog of `tag`, newest version first.
 *
 * 收进来的：已正式发布、tag 是 x.y.z、正文不为空、版本不高于 `tag` 的 Release，
 * 再加上 `tag` 自己的那一条（它可以还是草稿：发包时这一版的 Release 还没公开）。
 * 其他版本的草稿、预发布、比 `tag` 新的版本都不收。
 */
export function changelogReleases(releases, tag) {
	const current = parseVersionTag(tag);
	if (!current) return [];
	const byVersion = new Map();
	for (const release of releases) {
		const version = parseVersionTag(release.tag_name ?? "");
		if (!version || !release.body?.trim()) continue;
		const order = compareVersions(version, current);
		if (order > 0) continue;
		if (order < 0 && (release.draft || release.prerelease)) continue;
		const key = `${version.major}.${version.minor}.${version.patch}`;
		const known = byVersion.get(key);
		// 同一个版本既有草稿又有正式发布时，以正式发布的为准
		if (!known || (known.release.draft && !release.draft)) byVersion.set(key, { version, release });
	}
	return [...byVersion.values()].sort((a, b) => compareVersions(b.version, a.version));
}

/**
 * CHANGELOG.md for the package published from `tag`.
 *
 * `today`（YYYY-MM-DD）只用在草稿上：草稿还没有 published_at。
 * 返回 `{ ok: false, problem }` 时不应该发包：
 *   - "bad-tag"：tag 不是 vX.Y.Z
 *   - "missing"：这个 tag 没有 Release（连草稿都没有）
 *   - "empty"：有 Release，但正文是空的
 */
export function buildChangelog(releases, tag, today) {
	const current = parseVersionTag(tag);
	if (!current) return { ok: false, problem: "bad-tag" };
	const own = releases.filter((release) => {
		const version = parseVersionTag(release.tag_name ?? "");
		return version !== undefined && compareVersions(version, current) === 0;
	});
	if (own.length === 0) return { ok: false, problem: "missing" };
	if (!own.some((release) => release.body?.trim())) return { ok: false, problem: "empty" };

	const entries = changelogReleases(releases, tag).map(({ version, release }) => {
		const date = (release.published_at ?? today).slice(0, 10);
		return `## [${version.major}.${version.minor}.${version.patch}] - ${date}\n\n${demoteHeadings(release.body)}`;
	});
	const header = [
		"# Changelog",
		"",
		"Generated from the GitHub Releases of this repository when the package is published",
		"(`scripts/build-changelog.mjs`). Edit the release notes, not this file.",
	].join("\n");
	return { ok: true, versions: entries.length, markdown: `${[header, ...entries].join("\n\n")}\n` };
}
