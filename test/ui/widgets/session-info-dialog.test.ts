import assert from "node:assert/strict";
import { test } from "node:test";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { initI18n } from "../../../src/i18n/index.ts";
import type { SessionInfo } from "../../../src/types.ts";
import { SessionInfoDialog, sessionInfoRows, sessionInfoText } from "../../../src/ui/widgets/session-info-dialog.ts";

const theme = {
	fg: (_c: string, s: string) => s,
	bg: (_c: string, s: string) => s,
	bold: (s: string) => s,
} as unknown as Theme;

function baseInfo(overrides: Partial<SessionInfo> = {}): SessionInfo {
	return {
		name: "alpha",
		provider: "anthropic",
		model: "claude-opus-4",
		messages: 42,
		messageCounts: { user: 8, assistant: 17, toolCalls: 17, toolResults: 17 },
		tokens: 520_400,
		tokenTotals: { input: 20_000, output: 22_400, cacheRead: 460_000, cacheWrite: 18_000 },
		cost: 1.42,
		costBreakdown: [
			{ key: "anthropic/claude-opus-4", cost: 1.2, tokens: 450_000 },
			{ key: "Tools/summaries", cost: 0.22, tokens: 70_400, isToolsAndSummaries: true },
		],
		createdAt: new Date(2026, 8, 20, 22, 18).getTime(),
		updatedAt: new Date(2026, 8, 20, 22, 21).getTime(),
		path: "/tmp/s1.jsonl",
		id: "id-1",
		...overrides,
	};
}

test("SessionInfoDialog: renders message breakdown, cache hit rate, and multi-entry cost breakdown", () => {
	initI18n("en");
	const info = baseInfo();
	const rows = sessionInfoRows(info);
	assert.deepEqual(rows.find(([l]) => l === "Messages"), ["Messages", "42 (8 user · 17 assistant · 17 tools)"]);
	assert.deepEqual(rows.find(([l]) => l === "Tokens"), ["Tokens", "520.4k (in 498k · out 22.4k)"]);
	assert.deepEqual(rows.find(([l]) => l === "Cache"), ["Cache", "92.4% hit (460k read · 18k write)"]);
	const costIndex = rows.findIndex(([l]) => l === "Cost");
	assert.deepEqual(rows[costIndex], ["Cost", "$1.42"]);
	assert.deepEqual(rows[costIndex + 1], ["", "anthropic/claude-opus-4 $1.20 (450k)"]);
	assert.deepEqual(rows[costIndex + 2], ["", "Tools/summaries $0.22 (70.4k)"]);

	const dialog = new SessionInfoDialog({ theme });
	dialog.open({ info, onCopy: () => {}, onClose: () => {} });
	const lines = dialog.render(60);
	for (const line of lines) assert.equal(visibleWidth(line), 60);
	const plain = lines.map(stripTerminalSequences).join("\n");
	for (const expected of sessionInfoText(info).split("\n")) {
		assert.ok(plain.includes(expected), `missing line: ${expected}\n${plain}`);
	}
});

test("SessionInfoDialog: suppresses single-model breakdown when it matches the selected model, keeps it on mismatch", () => {
	initI18n("en");
	const sameModel = baseInfo({
		costBreakdown: [{ key: "anthropic/claude-opus-4", cost: 1.42, tokens: 520_400 }],
	});
	assert.equal(sessionInfoRows(sameModel).some(([l]) => l === ""), false);

	const routedModel = baseInfo({
		provider: "openrouter",
		model: "auto",
		costBreakdown: [{ key: "openrouter/anthropic/claude-opus-4", cost: 1.42, tokens: 520_400 }],
	});
	const subRows = sessionInfoRows(routedModel).filter(([l]) => l === "");
	assert.deepEqual(subRows, [["", "openrouter/anthropic/claude-opus-4 $1.42 (520.4k)"]]);
});

test("SessionInfoDialog: handles no-cache, read-only cache, mismatched tool calls/results, and zh locale", () => {
	initI18n("en");
	const noCache = baseInfo({
		messages: 10,
		messageCounts: { user: 5, assistant: 5, toolCalls: 0, toolResults: 0 },
		tokens: 12_000,
		tokenTotals: { input: 10_000, output: 2_000, cacheRead: 0, cacheWrite: 0 },
		costBreakdown: [{ key: "anthropic/claude-opus-4", cost: 0.1, tokens: 12_000 }],
	});
	assert.deepEqual(sessionInfoRows(noCache).find(([l]) => l === "Messages"), ["Messages", "10 (5 user · 5 assistant)"]);
	assert.equal(sessionInfoRows(noCache).some(([l]) => l === "Cache"), false);

	const splitTools = baseInfo({
		messages: 5,
		messageCounts: { user: 1, assistant: 2, toolCalls: 3, toolResults: 2 },
		tokenTotals: { input: 10_000, output: 2_000, cacheRead: 40_000, cacheWrite: 0 },
		tokens: 52_000,
	});
	assert.deepEqual(sessionInfoRows(splitTools).find(([l]) => l === "Messages"), ["Messages", "5 (1 user · 2 assistant · 3/2 tools)"]);
	assert.deepEqual(sessionInfoRows(splitTools).find(([l]) => l === "Cache"), ["Cache", "80.0% hit (40k read)"]);

	initI18n("zh");
	const zhInfo = baseInfo();
	const zhRows = sessionInfoRows(zhInfo);
	assert.deepEqual(zhRows.find(([l]) => l === "消息数"), ["消息数", "42（8 用户 · 17 助手 · 17 工具）"]);
	assert.deepEqual(zhRows.find(([l]) => l === "Token"), ["Token", "520.4k（输入 498k · 输出 22.4k）"]);
	assert.deepEqual(zhRows.find(([l]) => l === "缓存"), ["缓存", "命中 92.4%（读 460k · 写 18k）"]);
	assert.ok(zhRows.some(([l, v]) => l === "" && v === "工具/摘要 $0.22（70.4k）"));
	const dialog = new SessionInfoDialog({ theme });
	dialog.open({ info: zhInfo, onCopy: () => {}, onClose: () => {} });
	for (const line of dialog.render(60)) assert.equal(visibleWidth(line), 60);
	// 恢复默认英文，避免影响同进程里的其他用例。
	initI18n("en");
});
