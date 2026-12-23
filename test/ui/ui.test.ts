/**
 * Static-UI tests: pure formatters, tree filtering and frame geometry.
 * Run with `npm test` (node --test via tsx).
 */

import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { applyTreeFilter } from "../../src/data/tree.ts";
import {
	applyTreeFold,
	defaultFolded,
	filterTreeRows,
	foldableIds,
	foldedAncestors,
	foldTarget,
	nearestListedIndex,
} from "../../src/data/tree-fold.ts";
import type { ContentBlock, SearchView, SessionRow, TreeRow } from "../../src/types.ts";
import { boxCell, boxContains, centeredRect, fit, FRAME_DIVIDER, frame, metaBudget, overlayCentered, sideBySide } from "../../src/ui/frame.ts";
import { hitTest, listVisibleRows, panelGeometry } from "../../src/ui/mouse.ts";
import { renderSessionsPane, scrollOffset, sessionAtLine, sessionFirstLine, sessionLineCount, sessionsMeta } from "../../src/ui/panes/sessions-pane.ts";
import { renderTreePane, treeMeta } from "../../src/ui/panes/tree-pane.ts";
import { contentMeta, layoutContent, renderContentPane, scrollPercent } from "../../src/ui/panes/content-pane.ts";
import { panelMarkdownTheme } from "../../src/ui/markdown-theme.ts";
import { ContentViewport } from "../../src/ui/content-viewport.ts";
import { TreeView } from "../../src/ui/tree-view.ts";
import { createInitialState } from "../../src/ui/state.ts";
import { highlightLine, searchMeta } from "../../src/ui/search-highlight.ts";
import { treePrefixes } from "../../src/ui/tree-lines.ts";
import { ELLIPSIS, MARK_FOLDED, MARK_LEAF, MARK_OPEN, MAX_DEPTH, treeOutline } from "../../src/ui/tree-outline.ts";
import { treeSearchHints, TreeDialog } from "../../src/ui/widgets/tree-dialog.ts";
import { contextUsageText } from "../../src/ui/widgets/context-usage-dialog.ts";
import { nodeSubject, sessionSubject } from "../../src/ui/widgets/dialog-subject.ts";
import { formatCost, formatTokens, normalizeNewlines, shortenPath, singleLine } from "../../src/utils/format.ts";
import { initI18n, t } from "../../src/i18n/index.ts";

// 测试统一按英文界面断言。
initI18n("en");

/** Styling is irrelevant here: a theme that returns text unchanged. */
const plainTheme = {
	fg: (_c: string, s: string) => s,
	bg: (_c: string, s: string) => s,
	bold: (s: string) => s,
	italic: (s: string) => s,
	underline: (s: string) => s,
	inverse: (s: string) => s,
	strikethrough: (s: string) => s,
};

test("pane empty states share the first body row and inset, without sentence punctuation", () => {
	const width = 60;
	const height = 6;
	const base = { focused: false, theme: plainTheme as never };
	try {
		for (const locale of ["en", "zh"] as const) {
			initI18n(locale);
			const cases: Array<[string[], string]> = [
				[renderSessionsPane({ ...base, rows: [], cursor: 0, scope: "all", sort: "recent", selected: new Set() }, width, height), t("pane.sessionsEmpty")],
				[renderTreePane({ ...base, rows: [], cursor: 0 }, width, height), t("pane.treeEmpty")],
				[renderContentPane({ ...base, blocks: [], scroll: 0 }, width, height), t("pane.contentEmpty")],
			];
			// app.ts 传入的未选会话、加载中、没有内容也保持相同几何。
			for (const emptyMessage of [t("pane.selectSession"), t("pane.loading"), t("pane.nothingToShow")]) {
				cases.push(
					[renderTreePane({ ...base, rows: [], cursor: 0, emptyMessage }, width, height), emptyMessage],
					[renderContentPane({ ...base, blocks: [], scroll: 0, emptyMessage }, width, height), emptyMessage],
				);
			}
			for (const [rendered, message] of cases) {
				const lines = rendered.map(stripTerminalSequences);
				assert.equal(lines.length, height);
				assert.ok(lines.every((line) => visibleWidth(line) === width));
				assert.equal(lines[1]!.slice(1, -1).trimEnd(), ` ${message}`, "no top gap, one-column left inset");
				assert.doesNotMatch(message, /[.。]$/u);
				assert.ok(lines.slice(2, -1).every((line) => line.slice(1, -1).trim() === ""), "no extra empty-state hints");
			}
		}
	} finally {
		initI18n("en");
	}
});

test("formatTokens / formatCost", () => {
	assert.equal(formatTokens(84213), "84.2k");
	assert.equal(formatTokens(999), "999");
	assert.equal(formatTokens(1_500_000), "1.5M");
	assert.equal(formatCost(1.4211), "$1.42");
});

test("shortenPath replaces the home prefix and singleLine collapses whitespace", () => {
	// 用 os.homedir() + path.join，Windows 上没有 HOME 环境变量，路径分隔符也是 `\`。
	const home = homedir();
	assert.equal(shortenPath(home), "~");
	assert.equal(shortenPath(join(home, "x", "y")), `~${sep}x${sep}y`);
	// 同一台机器上也可能出现另一种分隔符（git bash / 手写路径），两种都要认。
	assert.equal(shortenPath(`${home}/x/y`), "~/x/y");
	// 只是前缀相同但不是子目录，不能缩写。
	assert.equal(shortenPath(`${home}xyz`), `${home}xyz`);
	// 不在 home 下的路径原样返回（Windows 的 tmpdir 在 home 里，所以不能拿它当反例）。
	const outside = process.platform === "win32" ? "D:\\work\\z" : "/opt/z";
	assert.equal(shortenPath(outside), outside);
	assert.equal(singleLine("  a\n\n b\tc "), "a b c");
	assert.equal(normalizeNewlines("a\r\nb\rc\n"), "a\nb\nc\n");
});

test("dialog subjects identify by structure, never by truncated free text", () => {
	const at = new Date(2026, 8, 20, 22, 18).getTime();
	const base: SessionRow = { file: "/tmp/a.jsonl", id: "a", cwd: "/a", preview: "a very long first message that would be cut", createdAt: at, updatedAt: at, messageCount: 12 };
	const named: SessionRow = { ...base, name: "FilmRecall", model: "claude-opus-4" };
	assert.equal(sessionSubject(named), "FilmRecall · 09-20 22:18", "the name wins over the model and the preview");
	const unnamed: SessionRow = { ...base, model: "claude-opus-4" };
	assert.equal(sessionSubject(unnamed), "claude-opus-4 · 09-20 22:18", "no name: the model, still no preview");
	assert.equal(sessionSubject(base), "09-20 22:18", "neither: just the date (no dangling separator)");
	assert.ok(!sessionSubject(unnamed).includes("very long"), "the preview never leaks into the title bar");

	const node: TreeRow = { entryId: "e1", role: "assistant", kind: "message", text: "a long message body", timestamp: at, onActiveBranch: true, isLeaf: true };
	assert.equal(nodeSubject(node), "assistant · 22:18");
	assert.ok(!nodeSubject(node).includes("long message"), "a node is its role + time, not its text");
});

test("fit pads and truncates to the exact width, including wide chars", () => {
	assert.equal(visibleWidth(fit("abc", 6)), 6);
	assert.equal(visibleWidth(fit("abcdefghij", 6)), 6);
	assert.equal(visibleWidth(fit("中文字符测试", 7)), 7);
	assert.equal(visibleWidth(fit("\x1b[31mred\x1b[39m", 5)), 5);
});

test("frame produces height lines of exact width", () => {
	const id = (s: string) => s;
	for (const [w, h] of [
		[10, 3],
		[30, 8],
		[6, 2],
	] as const) {
		const lines = frame(["body line that is longer than the box", "x"], {
			width: w,
			height: h,
			title: "SESSIONS",
			meta: "1/2",
			border: id,
			titleStyle: id,
		});
		assert.equal(lines.length, h);
		for (const l of lines) assert.equal(visibleWidth(l), w, JSON.stringify(l));
	}
});

test("metaBudget matches frame: meta at the budget is kept, one column over is dropped", () => {
	const id = (s: string) => s;
	const title = "[1] SESSIONS";
	const width = 40;
	const budget = metaBudget(width, title);
	assert.ok(budget > 0);
	const top = (meta: string) => frame([], { width, height: 3, title, meta, border: id, titleStyle: id })[0]!;
	assert.ok(top("x".repeat(budget)).includes("x".repeat(budget)));
	assert.equal(top("x".repeat(budget + 1)).includes("x"), false);
});

test("sessionsMeta degrades in order but always keeps position and scope", () => {
	const wide = sessionsMeta(15, 0, "current-folder", "recent", 80);
	assert.equal(wide, "1/15 · Current · recent");
	assert.equal(sessionsMeta(15, 0, "all", "recent", 80), "1/15 · All · recent");
	// drop sort, then shorten the scope, then position only
	assert.equal(sessionsMeta(15, 0, "current-folder", "recent", visibleWidth(wide) - 1), "1/15 · Current");
	assert.equal(sessionsMeta(15, 0, "current-folder", "recent", 10), "1/15 · Cur");
	assert.equal(sessionsMeta(15, 0, "current-folder", "recent", 4), "1/15");
	// no rows: just the scope label
	assert.equal(sessionsMeta(0, 0, "current-folder", "recent", 80), "Current");
	assert.equal(sessionsMeta(0, 0, "all", "recent", 2), "All");
});

test("sideBySide joins columns to leftWidth + rightWidth", () => {
	const out = sideBySide(["a", "b", "c"], ["x"], 3, 4);
	assert.equal(out.length, 3);
	for (const l of out) assert.equal(visibleWidth(l), 7);
});

test("overlayCentered draws the box in the middle of the base lines and keeps every width", () => {
	const base = Array.from({ length: 10 }, () => "x".repeat(20));
	const box = ["┌──┐", "│ab│", "└──┘"];
	const out = overlayCentered(base, box, 4, 20);
	assert.equal(out.length, 10);
	for (const l of out) assert.equal(visibleWidth(l), 20);
	// rows 3..5, columns 8..11
	assert.equal(stripTerminalSequences(out[3]!), "xxxxxxxx┌──┐xxxxxxxx");
	assert.equal(stripTerminalSequences(out[4]!), "xxxxxxxx│ab│xxxxxxxx");
	assert.equal(stripTerminalSequences(out[5]!), "xxxxxxxx└──┘xxxxxxxx");
	assert.equal(out[2], base[2]);
	assert.equal(out[6], base[6]);
	// a box taller than the base is clipped, never extends the output
	assert.equal(overlayCentered(["yy"], box, 4, 2).length, 1);
});

test("centeredRect is exactly where overlayCentered composites the box (draw and hit-test share it)", () => {
	const base = Array.from({ length: 10 }, () => "x".repeat(20));
	const box = ["┌──┐", "│ab│", "└──┘"];
	const rect = centeredRect(20, base.length, 4, box.length);
	assert.deepEqual(rect, { top: 3, left: 8, width: 4, height: 3 });
	// 反漂移：rect 的左上角必须正好是画出来那个 ┌，否则点击和画面就分叉了。
	const out = overlayCentered(base, box, 4, 20);
	const at = (lines: string[]) => stripTerminalSequences(lines[rect.top]!).slice(rect.left, rect.left + 4);
	assert.equal(at(out), "┌──┐");
	assert.equal(at(overlayCentered(base, box, 4, 20, undefined, rect.top)), "┌──┐");
	// 比终端大的框：位置夹回 0，不会算出负数
	assert.deepEqual(centeredRect(20, 4, 60, 30), { top: 0, left: 0, width: 60, height: 30 });
	// fixedTop 照抄（动画时用它钉住已排版好的框）
	assert.equal(centeredRect(20, 10, 4, 3, 7).top, 7);
	// width / height 原样保留：这里不做夹取，夹取是调用方的事
	assert.equal(centeredRect(20, 10, 99, 99).width, 99);
});

test("boxCell maps a cell to a body row/col, and rejects the border and anything outside", () => {
	const rect = centeredRect(20, 10, 6, 4); // top 3, left 7
	assert.deepEqual(boxCell(rect, 7, 3), undefined, "top-left corner is the border");
	assert.deepEqual(boxCell(rect, 12, 3), undefined, "top border");
	assert.deepEqual(boxCell(rect, 7, 4), undefined, "left border");
	assert.deepEqual(boxCell(rect, 12, 4), undefined, "right border");
	assert.deepEqual(boxCell(rect, 12, 6), undefined, "bottom border");
	assert.deepEqual(boxCell(rect, 6, 4), undefined, "just outside on the left");
	assert.deepEqual(boxCell(rect, 13, 4), undefined, "just outside on the right");
	// 正文两行四列
	assert.deepEqual(boxCell(rect, 8, 4), { row: 0, col: 0 });
	assert.deepEqual(boxCell(rect, 11, 5), { row: 1, col: 3 });
	assert.deepEqual(boxCell(rect, 12, 5), undefined, "column past the body");
	// 被终端裁掉一部分的框：露出来的正文格照样能命中
	const clipped = centeredRect(20, 2, 6, 6); // top 0
	assert.deepEqual(boxCell(clipped, 8, 1), { row: 0, col: 0 });
});

test("boxContains includes the frame, which is what the wheel gate wants", () => {
	const rect = centeredRect(20, 10, 6, 4); // top 3, left 7
	assert.equal(boxContains(rect, 7, 3), true, "border cells count");
	assert.equal(boxContains(rect, 12, 6), true);
	assert.equal(boxContains(rect, 6, 3), false);
	assert.equal(boxContains(rect, 13, 3), false);
	assert.equal(boxContains(rect, 7, 2), false);
	assert.equal(boxContains(rect, 7, 7), false);
});

test("overlayCentered keeps the right border aligned when a wide char straddles the box edge", () => {
	const termW = 60;
	// 右侧内容是中文（宽字符），行尾是面板右边框 │；弹窗居中后右边界会落在某个中文字符中间。
	let content = "│ 板应该具有更好的视觉层级和交互反馈效果来提升整体";
	content = content + " ".repeat(termW - 1 - visibleWidth(content)) + "│";
	const base = [content];
	const boxW = 31; // 奇数宽度，保证右边界落在中文字符上
	const box = ["X".repeat(boxW)];
	const dim = (s: string) => s;
	const out = overlayCentered(base, box, boxW, termW, dim);
	assert.equal(visibleWidth(out[0]!), termW);
	// 修复前右边框会被挤到倒数第二列、末尾多出一个空格；修复后 │ 仍在最后一列。
	assert.equal(stripTerminalSequences(out[0]!).at(-1), "│");
});

test("scrollOffset keeps the cursor visible", () => {
	assert.equal(scrollOffset(0, 5, 10), 0);
	assert.equal(scrollOffset(9, 10, 4), 6);
	assert.equal(scrollOffset(5, 10, 4), 3);
});

test("session lines: no pins is 2 lines/row, pins add a 1-line PINNED / OTHERS rule and map back", () => {
	// no pins → 2 lines per row, no rules
	assert.equal(sessionLineCount(3, 0), 6);
	assert.equal(sessionFirstLine(2, 3, 0), 4);
	assert.equal(sessionAtLine(4, 3, 0), 2);
	assert.equal(sessionAtLine(5, 3, 0), 2); // the row's second line
	assert.equal(sessionAtLine(6, 3, 0), undefined); // past the end

	// 4 rows, 2 pinned → [PINNED(1) s0(2) s1(2) OTHERS(1) s2(2) s3(2)] = 10 lines
	assert.equal(sessionLineCount(4, 2), 10);
	// pinned rows start after the PINNED rule; the rest after the OTHERS rule too
	assert.deepEqual([0, 1, 2, 3].map((i) => sessionFirstLine(i, 4, 2)), [1, 3, 6, 8]);
	// the rule lines map to no session
	assert.equal(sessionAtLine(0, 4, 2), undefined); // PINNED rule
	assert.equal(sessionAtLine(1, 4, 2), 0); // first pinned row
	assert.equal(sessionAtLine(5, 4, 2), undefined); // OTHERS rule
	assert.equal(sessionAtLine(6, 4, 2), 2); // first unpinned row

	// all pinned → only a PINNED rule, no OTHERS
	assert.equal(sessionLineCount(2, 2), 5);
	assert.deepEqual([0, 1].map((i) => sessionFirstLine(i, 2, 2)), [1, 3]);
});

test("applyTreeFilter mirrors /tree filters: default hides bookkeeping only, no-tools also drops tool results", () => {
	const row = (over: Partial<TreeRow>): TreeRow => ({
		entryId: "e",
		role: "user",
		kind: "message",
		text: "",
		timestamp: 0,
		onActiveBranch: true,
		...over,
	});
	const rows = [
		row({ entryId: "s", role: "system", kind: "system" }),
		row({ entryId: "u", role: "user" }),
		row({ entryId: "a", role: "assistant", label: "L" }),
		row({ entryId: "t", role: "tool", kind: "tool" }),
		row({ entryId: "m", role: "system", kind: "meta" }),
	];
	const ids = (r: TreeRow[]) => r.map((x) => x.entryId);
	assert.deepEqual(ids(applyTreeFilter(rows, "default")), ["s", "u", "a", "t"]);
	assert.deepEqual(ids(applyTreeFilter(rows, "no-tools")), ["s", "u", "a"]);
	assert.deepEqual(ids(applyTreeFilter(rows, "user-only")), ["u"]);
	assert.deepEqual(ids(applyTreeFilter(rows, "labeled")), ["a"]);
	assert.deepEqual(ids(applyTreeFilter(rows, "all")), ["s", "u", "a", "t", "m"]);
});

test("applyTreeFilter re-parents rows whose parent was filtered out to the nearest kept ancestor", () => {
	const row = (entryId: string, over: Partial<TreeRow>): TreeRow => ({
		entryId,
		role: "user",
		kind: "message",
		text: "",
		timestamp: 0,
		onActiveBranch: true,
		...over,
	});
	// u1 → t1(tool) → a1 → t2(tool) → u2 ; the tools vanish under "no-tools"
	const rows = [
		row("u1", {}),
		row("t1", { parentId: "u1", role: "tool", kind: "tool" }),
		row("a1", { parentId: "t1", role: "assistant" }),
		row("t2", { parentId: "a1", role: "tool", kind: "tool" }),
		row("u2", { parentId: "t2" }),
	];
	const parents = (r: TreeRow[]) => r.map((x) => [x.entryId, x.parentId]);
	assert.deepEqual(parents(applyTreeFilter(rows, "no-tools")), [
		["u1", undefined],
		["a1", "u1"],
		["u2", "a1"],
	]);
	// a filtered-out root leaves its child as a new root (no parentId key at all)
	assert.deepEqual(parents(applyTreeFilter(rows, "user-only")), [
		["u1", undefined],
		["u2", "u1"],
	]);
	const [newRoot] = applyTreeFilter([row("t0", { role: "tool", kind: "tool" }), row("u3", { parentId: "t0" })], "no-tools");
	assert.equal(newRoot!.entryId, "u3");
	assert.equal("parentId" in newRoot!, false);
	// untouched rows are returned as-is
	assert.equal(applyTreeFilter(rows, "all"), rows);
	assert.equal(applyTreeFilter(rows, "default")[1], rows[1]);
});

/** A tree row for the geometry tests: text = id, on the active branch unless said otherwise. */
function node(entryId: string, parentId?: string, onActiveBranch = true): TreeRow {
	return { entryId, ...(parentId ? { parentId } : {}), role: "user", kind: "message", text: entryId, timestamp: 0, onActiveBranch };
}

/** Rows of a small forest: prefixes follow pi's /tree (branch → +1 level, first generation after → +1, chains flat). */
function forest(): TreeRow[] {
	//  root
	//  ├⊟ a        (root has 2 children)
	//  │     a1    (single child of a: +1 level for the first generation, no connector)
	//  └⊟ b
	//     ├⊟ b1
	//     │     b1x   (single child of b1: indented one more, gutter under b1 because b2 follows)
	//     └─ b2
	return [node("root"), node("a", "root"), node("a1", "a"), node("b", "root"), node("b1", "b"), node("b1x", "b1"), node("b2", "b")];
}

/** A chain of branch points: each level has a dead-end sibling, so the indent keeps growing (n5 sits 6 levels deep). */
function deepChain(): TreeRow[] {
	const rows = [node("r")];
	let parent = "r";
	for (let i = 0; i < 6; i++) {
		rows.push(node(`x${i}`, parent), node(`n${i}`, parent));
		parent = `n${i}`;
	}
	return rows;
}

test("treePrefixes draws pi-style guide lines; folded rows get ⊞", () => {
	const rows = forest();
	assert.deepEqual(treePrefixes(rows), [
		"", // root
		"├⊟ ", // a: connector, has a child
		"│     ", // a1: gutter from a's connector (b still to come) + blank level
		"└⊟ ", // b: last child of root
		"   ├⊟ ", // b1: no gutter (b was last), connector
		"   │     ", // b1x: gutter under b1 (b2 still to come), single child so no connector
		"   └─ ", // b2
	]);
	// rows whose parent is unknown are treated as roots; two roots hang off a virtual root without connectors
	const twoRoots = [rows[0]!, { ...rows[1]!, parentId: "missing" }];
	assert.deepEqual(treePrefixes(twoRoots), ["", ""]);
	// a folded row (its descendants already dropped by applyTreeFold) shows ⊞ on its connector
	const folded = new Set(["a"]);
	assert.deepEqual(treePrefixes(applyTreeFold(rows, folded), folded), ["", "├⊞ ", "└⊟ ", "   ├⊟ ", "   │     ", "   └─ "]);
	// a folded root among several has no connector, so the marker follows the (empty) prefix like in pi
	const roots = [rows[0]!, { ...rows[3]!, parentId: "missing" }, rows[4]!, rows[5]!, rows[6]!];
	assert.deepEqual(treePrefixes(roots), ["", "", "├⊟ ", "│     ", "└─ "]);
	const foldedRoot = new Set(["b"]);
	assert.deepEqual(treePrefixes(applyTreeFold(roots, foldedRoot), foldedRoot), ["", "⊞ "]);
});

test("tree-fold: segment starts with children fold, side branches start folded, z targets the enclosing head", () => {
	const active = new Set(["root", "b", "b2"]);
	const rows = forest().map((r) => ({ ...r, onActiveBranch: active.has(r.entryId) }));
	// a lone root never folds; a / b / b1 are children of a branch point and have children; b2 has none
	assert.deepEqual([...foldableIds(rows)].sort(), ["a", "b", "b1"]);
	assert.deepEqual([...defaultFolded(rows)].sort(), ["a", "b1"]);
	// folding hides every descendant; ids that are not foldable are ignored
	assert.deepEqual(applyTreeFold(rows, new Set(["a", "b1"])).map((r) => r.entryId), ["root", "a", "b", "b1", "b2"]);
	assert.deepEqual(applyTreeFold(rows, new Set(["root", "b2", "nope"])).map((r) => r.entryId), rows.map((r) => r.entryId));
	assert.equal(applyTreeFold(rows, new Set()), rows);
	// z: the row itself when foldable, else the head of its segment, nothing on the trunk
	assert.equal(foldTarget(rows, "a"), "a");
	assert.equal(foldTarget(rows, "a1"), "a");
	assert.equal(foldTarget(rows, "b1x"), "b1");
	assert.equal(foldTarget(rows, "b2"), "b");
	assert.equal(foldTarget(rows, "root"), undefined);
	// several roots are segment starts of a virtual root: each root with children folds
	const roots = [rows[0]!, rows[1]!, { ...rows[3]!, parentId: "missing" }, rows[4]!];
	assert.deepEqual([...foldableIds(roots)].sort(), ["b", "root"]);
	assert.equal(foldTarget(roots, "a"), "root");
});

test("tree-fold: nearestListedIndex walks up to a listed ancestor, foldedAncestors names what hides a row", () => {
	const rows = forest();
	const listed = applyTreeFold(rows, new Set(["a", "b1"]));
	assert.deepEqual(listed.map((r) => r.entryId), ["root", "a", "b", "b1", "b2"]);
	assert.equal(nearestListedIndex(listed, rows, "b2"), 4);
	assert.equal(nearestListedIndex(listed, rows, "b1x"), 3, "hidden row → its listed parent");
	assert.equal(nearestListedIndex(listed, rows, "a1"), 1);
	assert.equal(nearestListedIndex(listed, rows, "nope"), 4, "unknown → last row, like pi");
	assert.equal(nearestListedIndex(listed, rows, undefined), 4);
	assert.equal(nearestListedIndex([], rows, "a"), 0);
	// a search-narrowed list with re-parented rows still finds the ancestor through the full tree
	const narrowed = filterTreeRows(rows, (r) => r.entryId === "root" || r.entryId === "b2");
	assert.equal(nearestListedIndex(narrowed, rows, "b1x"), 0, "b1 and b are gone, root is listed");
	assert.deepEqual(foldedAncestors(rows, "b1x", new Set(["a", "b1", "b"])), ["b1", "b"]);
	assert.deepEqual(foldedAncestors(rows, "b1x", new Set(["a"])), []);
	assert.deepEqual(foldedAncestors(rows, "root", new Set(["root"])), []);
});

test("filterTreeRows re-parents survivors to the nearest kept ancestor and returns untouched rows as-is", () => {
	const rows = forest();
	const out = filterTreeRows(rows, (r) => r.entryId !== "b" && r.entryId !== "b1");
	assert.deepEqual(
		out.map((r) => [r.entryId, r.parentId]),
		[
			["root", undefined],
			["a", "root"],
			["a1", "a"],
			["b1x", "root"],
			["b2", "root"],
		],
	);
	assert.equal(out[1], rows[1], "rows whose parent survived are the same objects");
	assert.deepEqual(filterTreeRows(rows, () => true), rows);
	assert.deepEqual(filterTreeRows(rows, () => false), []);
});

test("treeMeta names a non-default filter next to the position and degrades to the position alone", () => {
	assert.equal(treeMeta(12, 1, "default", 40), "2/12");
	assert.equal(treeMeta(12, 1, "user-only", 40), "2/12 · user-only");
	assert.equal(treeMeta(12, 1, "user-only", 6), "2/12");
	assert.equal(treeMeta(0, 0, "labeled", 40), "labeled");
	assert.equal(treeMeta(0, 0, "default", 40), "");
});

test("treeOutline: triangles on segment starts, 2 columns per level below a head, … past MAX_DEPTH", () => {
	const rows = forest();
	const text = (outline: Map<string, { indent: string; marker: string }>, id: string) => `${outline.get(id)!.indent}${outline.get(id)!.marker}`;
	const open = treeOutline(rows, new Set());
	assert.deepEqual(
		rows.map((r) => text(open, r.entryId)),
		[
			"", // root: a lone root is not a segment start, nothing in front of it
			"▾ ", // a: child of a branch point with children; the triangle sits where the trunk's text starts
			"  ", // a1: one level below a, right under a's text
			"▾ ", // b
			"  ▾ ", // b1: inside b, itself a segment start
			"    ", // b1x: inside b1
			"  ─ ", // b2: segment start without children
		],
	);
	const folded = treeOutline(rows, new Set(["a"]));
	assert.equal(text(folded, "a"), MARK_FOLDED);
	assert.equal(text(folded, "b"), MARK_OPEN);
	// a linear conversation is flat: no indent, no marker
	const chain = [node("r"), node("s", "r"), node("t", "s")];
	assert.deepEqual([...treeOutline(chain, new Set()).values()], [{ indent: "", marker: "" }, { indent: "", marker: "" }, { indent: "", marker: "" }]);
	// depth is capped: rows past MAX_DEPTH keep the width of a MAX_DEPTH row with `… ` standing in for the outer levels
	const deep = treeOutline(deepChain(), new Set());
	assert.equal(text(deep, "n3"), `${"  ".repeat(MAX_DEPTH)}${MARK_OPEN}`);
	assert.equal(text(deep, "n4"), `${ELLIPSIS}${"  ".repeat(MAX_DEPTH - 1)}${MARK_OPEN}`);
	assert.equal(text(deep, "n5"), `${ELLIPSIS}${"  ".repeat(MAX_DEPTH - 1)}${MARK_LEAF}`);
});

test("renderTreePane draws the outline with at most MAX_DEPTH levels; the dialog draws full guide lines and ⊞ for folded rows", () => {
	const deep = deepChain();
	const pane = renderTreePane({ rows: deep, cursor: deep.length - 1, focused: true, theme: plainTheme as never }, 60, deep.length + 2).map((l) =>
		stripTerminalSequences(l),
	);
	// n3 is the deepest level drawn as such; n5 (6 levels deep) is capped to the same width with a leading …
	assert.ok(pane.some((l) => l.includes(`${"  ".repeat(MAX_DEPTH)}${MARK_OPEN}• `) && l.includes("user: n3")), pane.join("\n"));
	const last = pane.at(-2)!;
	assert.ok(last.includes(`› ${ELLIPSIS}${"  ".repeat(MAX_DEPTH - 1)}${MARK_LEAF}• `) && last.includes("user: n5"), last);
	for (const l of pane) assert.equal(visibleWidth(l), 60);

	const dlg = new TreeDialog({ theme: plainTheme as never, onChange: () => {} });
	dlg.open({ rows: deep, initialIndex: deep.length - 1, filter: "default" });
	let box = dlg.render(80, deep.length + 6).map((l) => stripTerminalSequences(l));
	assert.ok(!box.some((l) => l.includes(ELLIPSIS)), "dialog never caps the depth");
	assert.ok(box.some((l) => l.includes(`${" ".repeat(15)}└─ `) && l.includes("user: n5")), box.join("\n"));
	for (const l of box) assert.equal(visibleWidth(l), 80);
	// the dialog shares the pane's fold state: a folded row shows ⊞ and its descendants are gone
	const folded = new Set(["n2"]);
	dlg.open({ rows: applyTreeFold(deep, folded), folded, filter: "default" });
	box = dlg.render(80, deep.length + 6).map((l) => stripTerminalSequences(l));
	assert.ok(box.some((l) => l.includes("└⊞ ") && l.includes("user: n2")), box.join("\n"));
	assert.ok(!box.some((l) => l.includes("user: n3")));
});

test("layoutContent keeps the message box square for CJK headers (你 / AI助手 are wide)", () => {
	// 头部标签在中文界面是全角字符（占 2 列）：盒子上边框的填充必须按可见宽度算，
	// 否则 ┐ 会被推到右边、和下边框 ┘ 对不齐（宽度算漏时甚至溢出被截成 …）。
	const inner = 40;
	initI18n("zh");
	try {
		const blocks = [
			{ entryId: "u", role: "user" as const, timestamp: 0, markdown: "hi" },
			{ entryId: "a", role: "assistant" as const, timestamp: 0, markdown: "hello" },
		];
		const { lines } = layoutContent(blocks, inner, plainTheme as never);
		// 每个盒子的行（去掉块间空行）都应是同一个可见宽度 inner - 1，上下边框才对齐。
		for (const l of lines) {
			if (l === "") continue;
			assert.equal(visibleWidth(stripTerminalSequences(l)), inner - 1, JSON.stringify(stripTerminalSequences(l)));
		}
	} finally {
		initI18n("en");
	}
});

test("panelMarkdownTheme follows pi's showLinkUrls and resolveLink options", () => {
	const base = panelMarkdownTheme();
	assert.equal(base.showLinkUrls, undefined);
	assert.equal(base.resolveLink, undefined);
	const themed = panelMarkdownTheme({ showLinkUrls: true, resolveLink: (href) => `open:${href}` });
	assert.equal(themed.showLinkUrls, true);
	assert.equal(themed.resolveLink?.("note.ts"), "open:note.ts");
	assert.equal(typeof themed.heading, "function");
});

test("layoutContent resolves markdown links against the block's cwd (or the panel fallback)", () => {
	const seen: Array<[string, string]> = [];
	const blocks: ContentBlock[] = [
		{ entryId: "u", role: "user", timestamp: 0, markdown: "[note](note.ts)", cwd: "/session" },
		{ entryId: "a", role: "assistant", timestamp: 0, markdown: "[doc](doc.md)" },
	];
	layoutContent(blocks, 50, plainTheme as never, undefined, {
		showLinkUrls: true,
		fallbackCwd: "/panel",
		resolveLink: (href, cwd) => {
			seen.push([href, cwd]);
			return `file://${cwd}/${href}`;
		},
	});
	assert.deepEqual(seen, [["note.ts", "/session"], ["doc.md", "/panel"]]);
});

test("TreeDialog search row: idle hint, live query reports, Esc keeps the query and hands the keys back, Enter means nothing", () => {
	const queries: string[] = [];
	const dlg = new TreeDialog({ theme: plainTheme as never, onChange: () => {} });
	const rows = forest();
	dlg.open({ rows, filter: "default", hints: [["q", "close"]], searchKey: "/", onQueryChange: (q) => queries.push(q) });
	const box = () => dlg.render(60, 12).map((l) => stripTerminalSequences(l));
	assert.ok(box()[1]!.includes("Search: / to search"), box()[1]);
	assert.deepEqual(dlg.hints, [["q", "close"]]);
	assert.equal(dlg.searchFocused, false);

	dlg.focusSearch();
	assert.equal(dlg.searchFocused, true);
	assert.deepEqual(dlg.hints, treeSearchHints());
	dlg.handleSearchInput("b");
	dlg.handleSearchInput("1");
	assert.deepEqual(queries, ["b", "b1"]);
	assert.equal(dlg.searchQuery, "b1");
	// the panel answers with the narrowed rows; the title counts them and the cursor lands where it says
	dlg.setRows(rows.filter((r) => r.entryId.startsWith("b1")), new Set(), 1);
	assert.ok(box()[0]!.includes("2/2 · default"), box()[0]);
	assert.equal(dlg.selectedRow?.entryId, "b1x");
	// Enter is not a search key: nothing changes
	dlg.handleSearchInput("\r");
	assert.equal(dlg.searchFocused, true);
	assert.equal(dlg.searchQuery, "b1");
	assert.deepEqual(queries, ["b", "b1"]);

	// Esc: keys back to the list, query kept and shown as plain text, nothing reported
	dlg.handleSearchInput("\x1b");
	assert.equal(dlg.searchFocused, false);
	assert.equal(dlg.searchQuery, "b1");
	assert.deepEqual(queries, ["b", "b1"]);
	assert.ok(box()[1]!.includes("Search: b1") && !box()[1]!.includes("to search"), box()[1]);

	// / again continues the same query (cursor at its end); deleting everything reports the empty query
	dlg.focusSearch();
	dlg.handleSearchInput("x");
	assert.equal(dlg.searchQuery, "b1x");
	for (let i = 0; i < 3; i++) dlg.handleSearchInput("\x7f");
	assert.equal(dlg.searchQuery, "");
	assert.equal(queries.at(-1), "");
	dlg.handleSearchInput("\x1b");
	assert.equal(dlg.searchFocused, false);
	assert.ok(box()[1]!.includes("Search: / to search"), box()[1]);

	// no rows while a query is active reads "No matches."
	dlg.focusSearch();
	dlg.handleSearchInput("z");
	dlg.setRows([], new Set(), 0);
	assert.ok(box().some((l) => l.includes("No matches.")), box().join("\n"));
	assert.ok(box()[0]!.includes("0/0"), box()[0]);
	for (const l of dlg.render(60, 12)) assert.equal(visibleWidth(l), 60);
	dlg.close();
	assert.equal(dlg.isOpen, false);
	assert.deepEqual(dlg.hints, []);
});

test("frame draws FRAME_DIVIDER body lines as ├──┤", () => {
	const idFn = (s: string) => s;
	const out = frame(["a", FRAME_DIVIDER, "b"], { width: 6, height: 5, title: "T", border: idFn, titleStyle: idFn });
	assert.equal(out[2], "├────┤");
	assert.equal(out[1], "│a   │");
	for (const l of out) assert.equal(visibleWidth(l), 6);
});

test("highlightLine paints the terms by column, keeps the width and the styles around the hit (trailing resets included)", () => {
	const style = (s: string) => `\x1b[43m${s}\x1b[49m`;
	// plain text
	assert.equal(highlightLine("say hello world", ["hello"], style), "say \x1b[43mhello\x1b[49m world");
	// inside a coloured, background-filled cursor row the colours continue after the hit and the closing resets survive
	const row = "\x1b[44m\x1b[31mhello world\x1b[39m\x1b[49m";
	const out = highlightLine(row, ["wor"], style);
	assert.equal(stripTerminalSequences(out), "hello world");
	assert.ok(out.startsWith("\x1b[44m\x1b[31mhello "), out);
	assert.ok(out.includes("\x1b[43mwor\x1b[49m"), out);
	assert.ok(out.endsWith("\x1b[39m\x1b[49m"), out);
	assert.ok(out.slice(out.indexOf("wor\x1b[49m") + 8).startsWith("\x1b[44m\x1b[31mld"), `the part after the hit re-establishes the row's codes: ${out}`);
	// wide characters: columns are counted, not code units
	const cjk = highlightLine("中文 测试 end", ["测试"], style);
	assert.equal(cjk, "中文 \x1b[43m测试\x1b[49m end");
	assert.equal(visibleWidth(cjk), visibleWidth("中文 测试 end"));
	// a hit spanning existing escape codes keeps them and styles only the text runs
	const mixed = highlightLine("ab\x1b[1mcd\x1b[22mef", ["bcde"], style);
	assert.equal(stripTerminalSequences(mixed), "abcdef");
	assert.ok(mixed.includes("\x1b[43mb\x1b[49m\x1b[1m\x1b[43mcd\x1b[49m\x1b[22m\x1b[43me\x1b[49m"), mixed);
	// several terms, case-insensitive; nothing to paint returns the line as-is
	assert.equal(highlightLine("Foo bar", ["foo", "AR"], style), "\x1b[43mFoo\x1b[49m b\x1b[43mar\x1b[49m");
	assert.equal(highlightLine("abc", ["zzz"], style), "abc");
	assert.equal(highlightLine("abc", [], style), "abc");
});

test("searchMeta: position / count, count alone off the matches, no matches; shortened to the budget", () => {
	assert.equal(searchMeta(2, 7, 40), "2/7 matches");
	assert.equal(searchMeta(2, 7, 5), "2/7");
	assert.equal(searchMeta(0, 7, 40), "7 matches");
	assert.equal(searchMeta(0, 7, 3), "7");
	assert.equal(searchMeta(0, 0, 40), "no matches");
	assert.equal(searchMeta(0, 0, 4), "0/0");
});

// -------------------------------------------------------------------------
// Mouse hit-testing (src/ui/mouse.ts) — geometry must match render()
// -------------------------------------------------------------------------

test("panelGeometry splits the viewport the same way render() does", () => {
	// width 100 · height 20 · ratio 0.25: left column 25, sessions 9 / tree 10, footer 1.
	assert.deepEqual(panelGeometry(100, 20, 0.25), { leftW: 25, rightW: 75, bodyH: 19, sessionsH: 9, treeH: 10 });
	// leftW never drops below 24; a wide terminal grows it with the ratio.
	assert.equal(panelGeometry(60, 20, 0.25).leftW, 24);
	assert.equal(panelGeometry(200, 20, 0.25).leftW, 50);
});

test("listVisibleRows counts visible body lines per pane (both scroll by line)", () => {
	// height 20 → sessions pane 9 rows (7 body lines), tree pane 10 rows (8 body lines)
	assert.deepEqual(listVisibleRows(20), { sessions: 7, tree: 8 });
});

function hit(x: number, y: number, over: Partial<Parameters<typeof hitTest>[0]> = {}) {
	return hitTest({ width: 100, height: 20, ratio: 0.25, x, y, sessionsFirst: 0, sessionsTotal: 5, treeFirst: 0, treeTotal: 4, ...over });
}

test("hitTest maps sessions cells by line (the caller maps a line back to its session), borders / past the end to none", () => {
	assert.deepEqual(hit(2, 1), { pane: "sessions", row: 0 });
	assert.deepEqual(hit(2, 3), { pane: "sessions", row: 2 });
	assert.deepEqual(hit(2, 5), { pane: "sessions", row: 4 });
	assert.deepEqual(hit(2, 6), { pane: "sessions", row: undefined }, "past the last (5th) line");
	assert.deepEqual(hit(2, 0), { pane: "sessions", row: undefined }, "top border");
	assert.deepEqual(hit(2, 8), { pane: "sessions", row: undefined }, "bottom border");
});

test("hitTest offsets sessions lines by the pane's first visible line (scrolled window)", () => {
	// window starts at line 2 → visible lines are 2, 3, 4 (total 5, so line 5+ is past the end)
	assert.deepEqual(hit(2, 1, { sessionsFirst: 2 }), { pane: "sessions", row: 2 });
	assert.deepEqual(hit(2, 2, { sessionsFirst: 2 }), { pane: "sessions", row: 3 });
	assert.deepEqual(hit(2, 3, { sessionsFirst: 2 }), { pane: "sessions", row: 4 });
});

test("hitTest maps tree cells (1 line/row) and stops past the last row", () => {
	assert.deepEqual(hit(2, 10), { pane: "tree", row: 0 });
	assert.deepEqual(hit(2, 11), { pane: "tree", row: 1 });
	assert.deepEqual(hit(2, 13), { pane: "tree", row: 3 });
	assert.deepEqual(hit(2, 14), { pane: "tree", row: undefined }, "past the 4th (last) row");
	assert.deepEqual(hit(2, 9), { pane: "tree", row: undefined }, "top border");
	assert.deepEqual(hit(2, 18), { pane: "tree", row: undefined }, "bottom border");
});

test("hitTest maps the right column to content, and the footer / outside to nothing", () => {
	assert.deepEqual(hit(50, 5), { pane: "content", row: undefined });
	assert.deepEqual(hit(25, 10), { pane: "content", row: undefined }, "first column of the right pane");
	assert.equal(hit(50, 19), undefined, "footer row");
	assert.equal(hit(100, 5), undefined, "past the right edge");
	assert.equal(hit(-1, 5), undefined, "before the left edge");
});

test("ContentViewport: scroll clamps to the last full page, zz may overscroll until the next scroll, matches follow the width", () => {
	const state = createInitialState();
	let changes = 0;
	const view = new ContentViewport({ theme: plainTheme as never, state, onChange: () => changes++ });
	// 6 one-line messages → 4 layout lines each (top border, body, bottom border, gap): 24 lines in a 9-line viewport
	view.setBlocks(
		Array.from({ length: 6 }, (_, i) => ({ entryId: `e${i}`, role: "user" as const, timestamp: 0, markdown: `alpha ${i}` })),
		undefined,
	);
	const layout = view.layoutFor(40, 9);
	const total = layout.lines.length;
	assert.equal(total, 24);
	// scrolling is clamped to the last full page and only reports real moves
	view.scrollTo(Number.MAX_SAFE_INTEGER);
	assert.equal(state.cursor.content, total - 9);
	assert.equal(changes, 1);
	view.scrollTo(total);
	assert.equal(changes, 1, "already at the bottom: no change");
	assert.equal(view.pageStep(), 4, "half of the 9-line viewport");
	// highlight scrolls the message to the top (as far as the clamp allows)
	view.highlight("e1");
	assert.equal(state.contentHighlight, "e1");
	assert.equal(state.cursor.content, layout.starts.get("e1"));
	// zz on the last message: its first line lands mid-viewport, past the last full page
	view.highlight("e5");
	assert.equal(view.center(), true);
	const start = view.layout().starts.get("e5")!;
	assert.equal(state.cursor.content, start - 4);
	assert.ok(state.cursor.content > total - 9, "overscrolled past the last full page");
	view.layoutFor(40, 9);
	assert.equal(state.cursor.content, start - 4, "a render keeps the overscroll");
	view.scrollBy(0);
	assert.equal(state.cursor.content, total - 9, "the next scroll snaps back to the last full page");
	// nothing highlighted → zz has nothing to center on
	view.highlight(undefined);
	assert.equal(view.center(), false);
	// / matches are body lines; a narrower width re-wraps the layout and the matches follow it
	const wide = view.matches("alpha");
	assert.equal(wide.length, 6);
	assert.equal(view.matches("alpha"), wide, "cached for the same layout and query");
	view.layoutFor(20, 9);
	assert.notEqual(view.matches("alpha"), wide, "recomputed for the new layout");
	assert.deepEqual(view.matches(""), []);
});

test("scrollPercent: 0 at the top, 100 at the bottom, nothing when the pane fits", () => {
	// 24 lines in a 9-line viewport → maxScroll 15
	assert.equal(scrollPercent(0, 24, 9), 0);
	assert.equal(scrollPercent(15, 24, 9), 100);
	assert.equal(scrollPercent(8, 24, 9), 53);
	assert.equal(scrollPercent(1, 24, 9), 7);
	assert.equal(scrollPercent(999, 24, 9), 100, "zz overscroll clamps to the bottom");
	assert.equal(scrollPercent(-3, 24, 9), 0);
	// 只有真的到顶 / 到底才显示 0% / 100%，中间四舍五入不会提前到极值
	assert.equal(scrollPercent(1, 1005, 5), 1);
	assert.equal(scrollPercent(999, 1005, 5), 99);
	// 一屏装得下（含正好相等）：没有位置可报
	assert.equal(scrollPercent(0, 9, 9), undefined);
	assert.equal(scrollPercent(0, 8, 9), undefined);
});

test("contentMeta pairs the message count with the scroll position and degrades by budget", () => {
	assert.equal(contentMeta(12, undefined, 34, 40), "12 messages · 34%");
	assert.equal(contentMeta(12, undefined, 34, 10), "34%", "no room for both: the position wins");
	assert.equal(contentMeta(12, undefined, undefined, 40), "12 messages");
	assert.equal(contentMeta(0, undefined, undefined, 40), "");
	const search: SearchView = { terms: ["alpha"], matches: new Set([1]), current: 1, position: 2, total: 7 };
	assert.equal(contentMeta(12, search, 34, 40), "2/7 matches · 34%");
	assert.equal(contentMeta(12, search, 34, 14), "2/7 · 34%", "the count shortens to keep the position");
	assert.equal(contentMeta(12, search, undefined, 40), "2/7 matches");
	assert.equal(contentMeta(12, search, 34, 8), "2/7", "both together never fit: the search count wins");
});

test("renderContentPane titles show the scroll position, and nothing while the content fits", () => {
	// 6 blocks → 24 layout lines in a 9-line viewport (visible 7) → maxScroll 17
	const blocks: ContentBlock[] = Array.from({ length: 6 }, (_, i) => ({ entryId: `e${i}`, role: "user", timestamp: 0, markdown: `alpha ${i}` }));
	const top = renderContentPane({ blocks, scroll: 0, focused: false, theme: plainTheme as never }, 60, 9).map(stripTerminalSequences);
	assert.ok(top[0]!.includes("6 messages · 0%"), top[0]);
	const bottom = renderContentPane({ blocks, scroll: 17, focused: false, theme: plainTheme as never }, 60, 9).map(stripTerminalSequences);
	assert.ok(bottom[0]!.includes("6 messages · 100%"), bottom[0]);
	// zz 越界滚过最后一整页，百分比也不会超过 100%
	const overscrolled = renderContentPane({ blocks, scroll: 23, focused: false, theme: plainTheme as never }, 60, 9).map(stripTerminalSequences);
	assert.ok(overscrolled[0]!.includes("100%"), overscrolled[0]);
	// 一屏装得下：只有消息数，没有百分比
	const fits = renderContentPane({ blocks: blocks.slice(0, 1), scroll: 0, focused: false, theme: plainTheme as never }, 60, 9).map(stripTerminalSequences);
	assert.ok(fits[0]!.includes(t("pane.messages", { count: 1 })) && !fits[0]!.includes("%"), fits[0]);
	// 窄面板：放不下两样时保留位置，丢掉消息数
	const narrow = renderContentPane({ blocks, scroll: 8, focused: false, theme: plainTheme as never }, 22, 9).map(stripTerminalSequences);
	assert.ok(narrow[0]!.includes("47%") && !narrow[0]!.includes("messages"), narrow[0]);
});

test("ContentViewport: the layout cache follows the UI language (and a save no longer has to clear it)", () => {
	const state = createInitialState();
	const view = new ContentViewport({ theme: plainTheme as never, state, onChange: () => {} });
	view.setBlocks([{ entryId: "e0", role: "user", timestamp: 0, markdown: "hi" }], undefined);
	const layout = view.layoutFor(40, 9);
	assert.match(layout.lines.join("\n"), /YOU/, "English header");
	assert.equal(view.layoutFor(40, 9), layout, "same blocks / width / highlight / language: the cached layout is reused");
	// 排版里嵌了 "YOU / 你" 这类本地化标题：语言算进缓存的键，换语言就得重排。
	initI18n("zh");
	const zh = view.layoutFor(40, 9);
	assert.notEqual(zh, layout, "a language switch re-lays out");
	assert.match(zh.lines.join("\n"), /你/);
	initI18n("en");
	assert.notEqual(view.layoutFor(40, 9), zh, "switching back re-lays out too");
});

test("ContentViewport: switching highlight patches only the target header and keeps body lines and search cache warm", () => {
	const state = createInitialState();
	const view = new ContentViewport({ theme: plainTheme as never, state, onChange: () => {} });
	view.setBlocks(
		[
			{ entryId: "e0", role: "user", timestamp: 0, markdown: "alpha line" },
			{ entryId: "e1", role: "assistant", timestamp: 0, markdown: "beta line" },
		],
		undefined,
	);
	const none = view.layoutFor(40, 9);
	const hits = view.matches("line");
	assert.equal(hits.length, 2);

	view.highlight("e0");
	const hl0 = view.layout();
	assert.equal(hl0.starts, none.starts, "incremental highlight reuses the base starts map");
	assert.equal(hl0.searchable, none.searchable, "incremental highlight reuses the base searchable flags");
	assert.ok(stripTerminalSequences(hl0.lines[none.starts.get("e0")!]!).startsWith("›"));
	assert.ok(!stripTerminalSequences(hl0.lines[none.starts.get("e1")!]!).startsWith("›"));
	assert.equal(view.matches("line"), hits, "search cache stays warm across highlight switches");

	view.highlight("e1");
	const hl1 = view.layout();
	assert.equal(hl1.starts, none.starts, "switching to another block still reuses base layout");
	assert.ok(!stripTerminalSequences(hl1.lines[none.starts.get("e0")!]!).startsWith("›"));
	assert.ok(stripTerminalSequences(hl1.lines[none.starts.get("e1")!]!).startsWith("›"));
	assert.equal(view.matches("line"), hits, "search cache still warm");

	// invalidate() (e.g. theme change) drops base, view and search caches
	view.invalidate();
	const rebuilt = view.layout();
	assert.notEqual(rebuilt.starts, none.starts, "invalidate rebuilds the base layout");
	assert.notEqual(view.matches("line"), hits, "invalidate also drops the search cache");
});

test("TreeView: folds hide descendants; reveal, keepCursorOn and toggleFold; the dialog search suspends the folds", () => {
	const state = createInitialState();
	const view = new TreeView(state);
	const active = new Set(["root", "b", "b2"]);
	const rows = forest().map((r) => ({ ...r, onActiveBranch: active.has(r.entryId) }));
	const ids = () => view.visible.map((r) => r.entryId);
	// side branches start folded (a, b1): their descendants are not listed, the outline covers the listed rows
	view.set(rows, defaultFolded(rows));
	assert.deepEqual(ids(), ["root", "a", "b", "b1", "b2"]);
	assert.ok(view.outline.has("b1"));
	// the cursor indexes the visible rows; search matches count rows of the whole tree
	state.cursor.tree = 3;
	assert.equal(view.cursorRow()?.entryId, "b1");
	assert.equal(view.cursorTreeIndex(), 4);
	// reveal unfolds what hides a row
	view.reveal("b1x");
	assert.deepEqual(ids(), ["root", "a", "b", "b1", "b1x", "b2"]);
	assert.deepEqual([...state.treeFolded], ["a"]);
	// keepCursorOn: onto a listed row, else the old position clamped
	view.keepCursorOn("b2");
	assert.equal(state.cursor.tree, 5);
	view.keepCursorOn("a1");
	assert.equal(state.cursor.tree, 5, "a1 is folded away: the cursor stays");
	// z: inside a segment folds it (head returned), on a folded head unfolds, the trunk has nothing to fold
	assert.equal(view.toggleFold(view.rows, "b1x"), "b1");
	assert.equal(state.treeFolded.has("b1"), true);
	assert.equal(view.toggleFold(view.rows, "b1"), "b1");
	assert.equal(state.treeFolded.has("b1"), false);
	assert.equal(view.toggleFold(view.rows, "root"), undefined);
	// the dialog's search clears the folds, remembering the first state; resume brings it back, drop forgets it
	view.suspendFolds();
	view.suspendFolds();
	assert.equal(state.treeFolded.size, 0);
	view.resumeFolds();
	assert.deepEqual([...state.treeFolded], ["a"]);
	view.suspendFolds();
	view.dropSuspendedFolds();
	view.resumeFolds();
	assert.equal(state.treeFolded.size, 0, "dropped: nothing to bring back");
});

// ---------------------------------------------------------------------------
// Context usage: dialog copy text
// ---------------------------------------------------------------------------

test("contextUsageText: window line, one row per category, summary", () => {
	const info = {
		model: "claude-opus-4",
		messages: 4,
		cost: 1.5,
		used: 84_213,
		contextWindow: 200_000,
		percent: 84_213 / 200_000,
		compactThreshold: 0.918,
		compactRemaining: 100_000,
		categories: [
			{ key: "systemPrompt", tokens: 1700, color: "accent" as const },
			{ key: "toolResults", tokens: 40_000, color: "mdLink" as const },
			{ key: "context", tokens: 42_513, color: "warning" as const },
			{ key: "other", tokens: 0, color: "customMessageLabel" as const },
			{ key: "freeSpace", tokens: 115_787, color: "dim" as const },
		],
	};
	const text = contextUsageText(info);
	assert.ok(text.includes("84.2k") && text.includes("200k"), text);
	assert.ok(text.includes("System prompt"), text);
	assert.ok(text.includes("Tool results"), text);
	assert.ok(text.includes("Free space"), text);
	assert.ok(text.includes("Model") && text.includes("claude-opus-4"), text);
	assert.ok(text.includes("Messages"), text);

	// no window: the line says the window is unknown, still lists the categories
	const noWindow = contextUsageText({ messages: 0, used: 500, categories: [{ key: "context", tokens: 500, color: "warning" }] });
	assert.ok(noWindow.includes("unknown"), noWindow);
	assert.ok(noWindow.includes("Context"), noWindow);
});
