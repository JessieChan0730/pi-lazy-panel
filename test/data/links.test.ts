/**
 * Markdown link resolution mirrors pi's `resolveLinkUrl`: web/mail/file URLs pass
 * through, existing relative/absolute paths become `file://` links (line suffixes
 * dropped), and nonexistent targets resolve to undefined.
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { resolveMarkdownLink } from "../../src/data/links.ts";

test("resolveMarkdownLink keeps web/mail/file URLs and resolves existing files against cwd", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "lazy-panel-links-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "note.ts"), "export const x = 1;\n");

	assert.equal(resolveMarkdownLink("https://example.com/a?b=1", dir), "https://example.com/a?b=1");
	assert.equal(resolveMarkdownLink("mailto:a@example.com", dir), "mailto:a@example.com");
	assert.equal(resolveMarkdownLink("file:///tmp/x.ts", dir), "file:///tmp/x.ts");
	assert.equal(resolveMarkdownLink("note.ts", dir), pathToFileURL(join(dir, "note.ts")).href);
	assert.equal(resolveMarkdownLink("note.ts:12", dir), pathToFileURL(join(dir, "note.ts")).href);
	assert.equal(resolveMarkdownLink("note.ts:12:3", dir), pathToFileURL(join(dir, "note.ts")).href);
	assert.equal(resolveMarkdownLink("note.ts#L12-L14", dir), pathToFileURL(join(dir, "note.ts")).href);
	assert.equal(resolveMarkdownLink(join(dir, "note.ts"), dir), pathToFileURL(join(dir, "note.ts")).href);
	assert.equal(resolveMarkdownLink("missing.ts", dir), undefined);
	assert.equal(resolveMarkdownLink(":12", dir), undefined);
});
