import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionEntry, SessionHeader } from "@earendil-works/pi-coding-agent";
import { type InfoSessionReader, loadSessionInfo } from "../../src/data/content.ts";

function fakeReader(entries: SessionEntry[], opts: { id?: string; name?: string; header?: Partial<SessionHeader> } = {}): InfoSessionReader {
	const header: SessionHeader = {
		type: "session",
		version: 3,
		id: opts.id ?? "sess-1",
		timestamp: "2026-12-10T10:00:00.000Z",
		cwd: "/work/demo",
		...opts.header,
	};
	return {
		getHeader: () => header,
		getEntries: () => entries,
		getSessionId: () => header.id,
		getSessionName: () => opts.name,
	};
}

function makeUsage(input: number, output: number, cacheRead: number, cacheWrite: number, costTotal: number) {
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: costTotal },
	};
}

test("loadSessionInfo: counts assistant, toolResult, usage, compaction and branch_summary usage like pi /session", async () => {
	const entries = [
		{
			type: "model_change",
			id: "e1",
			parentId: null,
			timestamp: "2026-12-10T10:00:01.000Z",
			provider: "anthropic",
			modelId: "claude-opus-4",
		},
		{
			type: "message",
			id: "e2",
			parentId: "e1",
			timestamp: "2026-12-10T10:00:02.000Z",
			message: { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 },
		},
		{
			type: "message",
			id: "e3",
			parentId: "e2",
			timestamp: "2026-12-10T10:00:03.000Z",
			message: {
				role: "assistant",
				provider: "anthropic",
				model: "claude-opus-4",
				content: [
					{ type: "text", text: "let me check" },
					{ type: "toolCall", id: "t1", name: "read", arguments: {} },
					{ type: "toolCall", id: "t2", name: "grep", arguments: {} },
				],
				usage: makeUsage(1000, 200, 8000, 500, 0.4),
				timestamp: 2,
			},
		},
		{
			type: "message",
			id: "e4",
			parentId: "e3",
			timestamp: "2026-12-10T10:00:04.000Z",
			message: {
				role: "toolResult",
				toolCallId: "t1",
				toolName: "read",
				content: [{ type: "text", text: "ok" }],
				usage: makeUsage(100, 50, 0, 0, 0.05),
				timestamp: 3,
			},
		},
		{
			type: "usage",
			id: "e5",
			parentId: "e4",
			timestamp: "2026-12-10T10:00:05.000Z",
			kind: "subagent",
			provider: "openai",
			model: "gpt-6",
			usage: makeUsage(2000, 300, 1000, 0, 0.6),
		},
		{
			type: "compaction",
			id: "e6",
			parentId: "e5",
			timestamp: "2026-12-10T10:00:06.000Z",
			summary: "compacted",
			firstKeptEntryId: "e4",
			tokensBefore: 10000,
			usage: makeUsage(400, 100, 0, 0, 0.08),
		},
		{
			type: "branch_summary",
			id: "e7",
			parentId: "e6",
			timestamp: "2026-12-10T10:00:07.000Z",
			fromId: "e2",
			summary: "branch summary",
			usage: makeUsage(300, 80, 0, 0, 0.07),
		},
	] as unknown as SessionEntry[];

	const info = await loadSessionInfo("/tmp/s1.jsonl", fakeReader(entries, { name: "Demo" }));
	assert.ok(info);
	assert.equal(info.provider, "anthropic");
	assert.equal(info.model, "claude-opus-4");
	assert.equal(info.messages, 3);
	assert.deepEqual(info.messageCounts, { user: 1, assistant: 1, toolCalls: 2, toolResults: 1 });
	assert.deepEqual(info.tokenTotals, {
		input: 1000 + 100 + 2000 + 400 + 300,
		output: 200 + 50 + 300 + 100 + 80,
		cacheRead: 8000 + 1000,
		cacheWrite: 500,
	});
	assert.equal(info.tokens, 3800 + 730 + 9000 + 500);
	assert.ok(Math.abs(info.cost - 1.2) < 1e-9, `expected 1.2, got ${info.cost}`);
	assert.deepEqual(info.costBreakdown, [
		{ key: "openai/gpt-6", cost: 0.6, tokens: 3300 },
		{ key: "anthropic/claude-opus-4", cost: 0.4, tokens: 9700 },
		{ key: "Tools/summaries", cost: 0.05 + 0.08 + 0.07, tokens: 150 + 500 + 380, isToolsAndSummaries: true },
	]);
});

test("loadSessionInfo: attributes virtual-model assistant usage to responseModel when present", async () => {
	const entries = [
		{
			type: "model_change",
			id: "e1",
			parentId: null,
			timestamp: "2026-12-10T10:00:01.000Z",
			provider: "openrouter",
			modelId: "auto",
		},
		{
			type: "message",
			id: "e2",
			parentId: "e1",
			timestamp: "2026-12-10T10:00:02.000Z",
			message: {
				role: "assistant",
				provider: "openrouter",
				model: "auto",
				responseModel: "anthropic/claude-opus-4",
				content: [{ type: "text", text: "done" }],
				usage: makeUsage(500, 100, 0, 0, 0.12),
				timestamp: 1,
			},
		},
	] as unknown as SessionEntry[];

	const info = await loadSessionInfo("/tmp/s2.jsonl", fakeReader(entries));
	assert.ok(info);
	assert.equal(info.provider, "openrouter");
	assert.equal(info.model, "auto");
	assert.deepEqual(info.costBreakdown, [
		{ key: "openrouter/anthropic/claude-opus-4", cost: 0.12, tokens: 600 },
	]);
});
