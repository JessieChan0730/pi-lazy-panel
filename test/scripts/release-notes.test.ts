import assert from "node:assert/strict";
import { test } from "node:test";
import type { Release } from "../../scripts/release-notes.mjs";
import { buildChangelog, changelogReleases, demoteHeadings, parseVersionTag } from "../../scripts/release-notes.mjs";

const TODAY = "2026-11-26";

function release(tag: string, body: string | null, extra: Partial<Release> = {}): Release {
	return { tag_name: tag, body, draft: false, prerelease: false, published_at: "2026-11-11T09:27:37Z", ...extra };
}

/** pi 的切分规则（utils/changelog.js 的 parseChangelog）：`## ` 开头的行开新段，解析不出版本的段丢掉。 */
function piEntries(markdown: string): { version: string; content: string }[] {
	const entries: { version: string; content: string }[] = [];
	let version: string | undefined;
	let lines: string[] = [];
	function flush(): void {
		if (version && lines.length > 0) entries.push({ version, content: lines.join("\n").trim() });
	}
	for (const line of markdown.split("\n")) {
		if (line.startsWith("## ")) {
			flush();
			const match = /##\s+\[?(\d+)\.(\d+)\.(\d+)\]?/.exec(line);
			version = match ? `${match[1]}.${match[2]}.${match[3]}` : undefined;
			lines = match ? [line] : [];
		} else if (version) {
			lines.push(line);
		}
	}
	flush();
	return entries;
}

test("parseVersionTag: plain release tags only", () => {
	assert.deepEqual(parseVersionTag("v0.3.0"), { major: 0, minor: 3, patch: 0 });
	assert.deepEqual(parseVersionTag("1.20.3"), { major: 1, minor: 20, patch: 3 });
	assert.equal(parseVersionTag("v0.3.0-beta.1"), undefined);
	assert.equal(parseVersionTag("nightly"), undefined);
});

test("demoteHeadings: nothing is left at the level pi splits on", () => {
	const out = demoteHeadings("# Title\r\n## What's Changed\r\n### Features\r\n###### Deep\r\ntext ## not a heading");
	assert.deepEqual(out.split("\n"), ["### Title", "### What's Changed", "#### Features", "###### Deep", "text ## not a heading"]);
});

test("demoteHeadings: code fences are left alone", () => {
	const body = ["## Usage", "```sh", "# a shell comment", "```", "~~~", "```", "## still code", "~~~", "## After"].join("\n");
	assert.deepEqual(demoteHeadings(body).split("\n"), [
		"### Usage", "```sh", "# a shell comment", "```", "~~~", "```", "## still code", "~~~", "### After",
	]);
});

test("buildChangelog: one pi entry per version, newest first, bilingual notes kept whole", () => {
	const notes = "## What's Changed\n\n### Features\n\n- A\n\n---\n\n## 更新内容\n\n### 新功能\n\n- 甲\n";
	const result = buildChangelog([
		release("v0.2.2", "## What's Changed\n* fix by @someone", { published_at: "2026-10-21T03:40:47Z" }),
		release("v0.3.0", notes),
		release("v0.10.0", "## What's Changed\n- ten", { published_at: "2026-12-01T00:00:00Z" }),
	], "v0.10.0", TODAY);
	assert.ok(result.ok);
	assert.equal(result.versions, 3);
	const entries = piEntries(result.markdown);
	assert.deepEqual(entries.map((entry) => entry.version), ["0.10.0", "0.3.0", "0.2.2"]);
	const entry = entries[1];
	assert.ok(entry);
	assert.match(entry.content, /^## \[0\.3\.0\] - 2026-11-11\n\n### What's Changed/);
	assert.match(entry.content, /#### Features\n\n- A/);
	assert.match(entry.content, /### 更新内容\n\n#### 新功能\n\n- 甲$/);
});

test("buildChangelog: the draft of the tag being released is included, dated today", () => {
	const result = buildChangelog([
		release("v0.4.0", "## What's Changed\n- new", { draft: true, published_at: null }),
		release("v0.3.0", "- old"),
	], "v0.4.0", TODAY);
	assert.ok(result.ok);
	assert.deepEqual(piEntries(result.markdown).map((entry) => entry.content.split("\n")[0]), [
		"## [0.4.0] - 2026-11-26",
		"## [0.3.0] - 2026-11-11",
	]);
});

test("buildChangelog: refuses to build without notes for the tag", () => {
	const published = [release("v0.3.0", "- old")];
	assert.deepEqual(buildChangelog(published, "v0.4.0", TODAY), { ok: false, problem: "missing" });
	assert.deepEqual(buildChangelog([...published, release("v0.4.0", " \r\n", { draft: true })], "v0.4.0", TODAY), { ok: false, problem: "empty" });
	assert.deepEqual(buildChangelog([...published, release("v0.4.0", null, { draft: true })], "v0.4.0", TODAY), { ok: false, problem: "empty" });
	assert.deepEqual(buildChangelog(published, "main", TODAY), { ok: false, problem: "bad-tag" });
});

test("changelogReleases: other drafts, prereleases, newer versions and empty notes stay out", () => {
	const listed = changelogReleases([
		release("v0.5.0", "- next", { draft: true, published_at: null }),
		release("v0.4.1", "- newer than the tag"),
		release("v0.4.0", "- current"),
		release("v0.3.1", "- unpublished", { draft: true, published_at: null }),
		release("v0.3.0", "- pre", { prerelease: true }),
		release("v0.2.0-rc.1", "- rc"),
		release("v0.2.0", ""),
		release("v0.1.0", "- first"),
	], "v0.4.0");
	assert.deepEqual(listed.map(({ release: item }) => item.tag_name), ["v0.4.0", "v0.1.0"]);
});

test("changelogReleases: a published release wins over a draft of the same version", () => {
	const listed = changelogReleases([
		release("v0.4.0", "- draft", { draft: true, published_at: null }),
		release("v0.4.0", "- published"),
	], "v0.4.0");
	assert.deepEqual(listed.map(({ release: item }) => item.body), ["- published"]);
});
