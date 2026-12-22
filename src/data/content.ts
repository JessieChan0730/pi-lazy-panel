/**
 * Content data adapter.
 *
 * Produces the `ContentBlock[]` shown in the right-hand pane for a session
 * (or a branch ending at a given tree node), distinguishing user vs assistant
 * messages so they can be rendered in separate boxes.
 */

import { type ExtensionCommandContext, SessionManager, type SessionEntry } from "@earendil-works/pi-coding-agent";
import type { ContentBlock, ForkPoint, SessionCostEntry, SessionInfo } from "../types.ts";
import { normalizeNewlines, singleLine } from "../utils/format.ts";

export type BranchSessionReader = Pick<ExtensionCommandContext["sessionManager"], "getBranch" | "getEntries" | "getLeafId"> & Partial<
	Pick<ExtensionCommandContext["sessionManager"], "getCwd">
>;

export interface LoadContentOptions {
	sessionFile: string;
	/** If set, show the branch that ends at this entry instead of the active leaf. */
	leafEntryId?: string;
	/** Already-opened session manager (live or cached), avoiding a redundant disk read. */
	manager?: BranchSessionReader;
}

export async function loadContent(options: LoadContentOptions): Promise<ContentBlock[]> {
	const manager = options.manager ?? SessionManager.open(options.sessionFile);
	const branch = manager.getBranch(options.leafEntryId ?? resolveContentLeaf(manager));
	const cwd = manager.getCwd?.();
	const blocks: ContentBlock[] = [];
	for (const entry of branch) {
		if (entry.type !== "message") continue;
		const m = entry.message;
		const timestamp = Date.parse(entry.timestamp);
		const where = cwd ? { cwd } : {};
		if (m.role === "user") {
			const markdown = partsToMarkdown(m.content);
			if (markdown) blocks.push({ entryId: entry.id, role: "user", timestamp, markdown, ...where });
		} else if (m.role === "assistant") {
			const markdown = assistantToMarkdown(m.content);
			if (markdown) blocks.push({ entryId: entry.id, role: "assistant", timestamp, markdown, ...where });
		}
	}
	return blocks;
}

/**
 * Entry id whose branch the panel shows by default.
 *
 * Normally the session's own leaf. Extensions may append bookkeeping entries
 * that move the leaf onto a side branch with no messages at all; in that case
 * fall back to the branch ending at the last message-bearing entry so the
 * user still sees the conversation.
 */
export function resolveContentLeaf(manager: Pick<SessionManager, "getBranch" | "getEntries" | "getLeafId">): string | undefined {
	const leafId = manager.getLeafId() ?? undefined;
	if (leafId && manager.getBranch(leafId).some(isConversation)) return leafId;
	const entries = manager.getEntries();
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i]!;
		if (isConversation(e)) return e.id;
	}
	return leafId;
}

/** User / assistant / tool traffic, as opposed to system prompts and bookkeeping entries. */
function isConversation(entry: SessionEntry): boolean {
	if (entry.type === "custom_message") return entry.display;
	if (entry.type !== "message") return false;
	const role = entry.message.role;
	return role === "user" || role === "assistant" || role === "toolResult";
}

/**
 * Every user message in the file, in order, as fork points for `/fork`'s selector.
 *
 * 照搬 pi 内置 /fork 的 `getUserMessagesForForking`：遍历所有条目（不限活动分支），
 * 只取有文字的 user 消息（只有图片的不列），文本压成一行给选择器显示（选择器再按宽度截断）。
 */
export async function loadForkPoints(
	sessionFile: string,
	reader?: Pick<ExtensionCommandContext["sessionManager"], "getEntries">,
): Promise<ForkPoint[]> {
	const manager = reader ?? SessionManager.open(sessionFile);
	const points: ForkPoint[] = [];
	for (const entry of manager.getEntries()) {
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const text = singleLine(textParts(entry.message.content, " "));
		if (text) points.push({ entryId: entry.id, text });
	}
	return points;
}

/**
 * Text of the last assistant message on the active branch (what `/copy` copies).
 * `undefined` when there is nothing to copy.
 *
 * 照搬 pi 1.6 的 `getLastAssistantText`（#12119）：没有正常结束（中止 / 出错 / 只调了工具）
 * 又没有文字的回复跳过，继续往前找上一条真正的回答；正常结束（stopReason 为 stop）的回复
 * 即使没有文字也算最后一条，不再往前找。取到的回复只拼 text 片段（不含思考过程和工具调用）。
 */
export async function loadLastReply(sessionFile: string, reader?: BranchSessionReader): Promise<string | undefined> {
	const manager = reader ?? SessionManager.open(sessionFile);
	const branch = manager.getBranch(resolveContentLeaf(manager));
	for (let i = branch.length - 1; i >= 0; i--) {
		const entry = branch[i]!;
		if (entry.type !== "message") continue;
		const m = entry.message;
		if (m.role !== "assistant") continue;
		const text = textParts(m.content, "").trim();
		if (m.stopReason !== "stop" && !text) continue;
		return text || undefined;
	}
	return undefined;
}

/** The `text` parts of a message joined by `separator` (images, thinking and tool calls left out). */
function textParts(content: string | Part[], separator: string): string {
	if (typeof content === "string") return normalizeNewlines(content);
	return content
		.filter((p) => p.type === "text")
		.map((p) => normalizeNewlines(p.text ?? ""))
		.join(separator);
}

type Part = { type: string; text?: string; name?: string; arguments?: Record<string, unknown> };

function partsToMarkdown(content: string | Part[]): string {
	if (typeof content === "string") return normalizeNewlines(content).trim();
	return content
		.map((p) => (p.type === "text" ? normalizeNewlines(p.text ?? "") : p.type === "image" ? "*[image]*" : ""))
		.filter(Boolean)
		.join("\n\n")
		.trim();
}

function assistantToMarkdown(content: Part[]): string {
	const out: string[] = [];
	for (const p of content) {
		if (p.type === "text" && p.text?.trim()) out.push(normalizeNewlines(p.text).trim());
		else if (p.type === "toolCall") out.push(`*→ ${p.name ?? "tool"}${summarizeArgs(p.arguments)}*`);
	}
	return out.join("\n\n");
}

function summarizeArgs(args: Record<string, unknown> | undefined): string {
	if (!args) return "";
	const first = Object.values(args).find((v) => typeof v === "string") as string | undefined;
	if (!first) return "";
	const line = first.split(/\r?\n/)[0] ?? "";
	return ` ${line.length > 60 ? `${line.slice(0, 60)}…` : line}`;
}

export type InfoSessionReader = Pick<ExtensionCommandContext["sessionManager"], "getHeader" | "getEntries" | "getSessionId" | "getSessionName">;

/** Non-model-attributed usage bucket name (matches pi's `getUsageCostBreakdown`). */
const TOOLS_AND_SUMMARIES_KEY = "Tools/summaries";

interface UsageLike {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost?: { total?: number };
}

interface MutableUsageBucket {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	isToolsAndSummaries?: boolean;
}

function createUsageBucket(isToolsAndSummaries?: boolean): MutableUsageBucket {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		...(isToolsAndSummaries ? { isToolsAndSummaries: true } : {}),
	};
}

/** Accumulate one usage record into a mutable bucket (missing fields default to 0 for legacy files). */
function addUsage(bucket: MutableUsageBucket, usage: UsageLike): void {
	bucket.input += usage.input ?? 0;
	bucket.output += usage.output ?? 0;
	bucket.cacheRead += usage.cacheRead ?? 0;
	bucket.cacheWrite += usage.cacheWrite ?? 0;
	bucket.cost += usage.cost?.total ?? 0;
}

function recordUsage(
	totals: MutableUsageBucket,
	breakdown: Map<string, MutableUsageBucket>,
	key: string | undefined,
	usage: UsageLike | undefined,
	isToolsAndSummaries?: boolean,
): void {
	if (!usage) return;
	addUsage(totals, usage);
	if (!key) return;
	let bucket = breakdown.get(key);
	if (!bucket) {
		bucket = createUsageBucket(isToolsAndSummaries);
		breakdown.set(key, bucket);
	}
	addUsage(bucket, usage);
}

/** Gather the data shown by the Session Info dialog (mirrors pi's /session stats). */
export async function loadSessionInfo(sessionFile: string, reader?: InfoSessionReader): Promise<SessionInfo | undefined> {
	let manager: InfoSessionReader;
	try {
		manager = reader ?? SessionManager.open(sessionFile);
	} catch {
		return undefined;
	}
	const header = manager.getHeader();
	let provider: string | undefined;
	let model: string | undefined;
	let totalMessages = 0;
	let userMessages = 0;
	let assistantMessages = 0;
	let toolCalls = 0;
	let toolResults = 0;
	const totals = createUsageBucket();
	const breakdown = new Map<string, MutableUsageBucket>();
	let updatedAt = header ? Date.parse(header.timestamp) : 0;
	// 对齐 pi 1.10 /session（getSessionStats + getUsageCostBreakdown）：
	// 汇总全部持久化条目（含被压缩掉的历史）的五类用量：assistant、toolResult、usage、compaction、branch_summary。
	for (const entry of manager.getEntries()) {
		updatedAt = Math.max(updatedAt, Date.parse(entry.timestamp));
		if (entry.type === "model_change") {
			provider = entry.provider;
			model = entry.modelId;
			continue;
		}
		if (entry.type === "usage") {
			const key = entry.provider && entry.model ? `${entry.provider}/${entry.model}` : entry.model;
			recordUsage(totals, breakdown, key, entry.usage as UsageLike | undefined);
			continue;
		}
		if ((entry.type === "branch_summary" || entry.type === "compaction") && entry.usage) {
			recordUsage(totals, breakdown, TOOLS_AND_SUMMARIES_KEY, entry.usage as UsageLike, true);
			continue;
		}
		if (entry.type !== "message") continue;
		totalMessages++;
		const m = entry.message as {
			role: string;
			content?: unknown;
			provider?: string;
			model?: string;
			responseModel?: string;
			usage?: UsageLike;
		};
		if (m.role === "user") {
			userMessages++;
		} else if (m.role === "toolResult") {
			toolResults++;
			if (m.usage) recordUsage(totals, breakdown, TOOLS_AND_SUMMARIES_KEY, m.usage, true);
		} else if (m.role === "assistant") {
			assistantMessages++;
			if (Array.isArray(m.content)) {
				toolCalls += m.content.filter((c) => typeof c === "object" && c !== null && (c as { type?: unknown }).type === "toolCall").length;
			}
			const actualModel = m.responseModel ?? m.model;
			const key = m.provider && actualModel ? `${m.provider}/${actualModel}` : actualModel;
			recordUsage(totals, breakdown, key, m.usage);
		}
	}
	const costBreakdown: SessionCostEntry[] = Array.from(breakdown, ([key, b]) => ({
		key,
		cost: b.cost,
		tokens: b.input + b.output + b.cacheRead + b.cacheWrite,
		...(b.isToolsAndSummaries ? { isToolsAndSummaries: true } : {}),
	}))
		.filter((entry) => entry.cost > 0 || entry.tokens > 0)
		.sort((a, b) => b.cost - a.cost || b.tokens - a.tokens);
	const totalTokens = totals.input + totals.output + totals.cacheRead + totals.cacheWrite;
	const info: SessionInfo = {
		messages: totalMessages,
		messageCounts: {
			user: userMessages,
			assistant: assistantMessages,
			toolCalls,
			toolResults,
		},
		tokens: totalTokens,
		tokenTotals: {
			input: totals.input,
			output: totals.output,
			cacheRead: totals.cacheRead,
			cacheWrite: totals.cacheWrite,
		},
		cost: totals.cost,
		...(costBreakdown.length > 0 ? { costBreakdown } : {}),
		createdAt: header ? Date.parse(header.timestamp) : 0,
		updatedAt,
		path: sessionFile,
		id: manager.getSessionId(),
	};
	const name = manager.getSessionName();
	if (name) info.name = name;
	if (provider) info.provider = provider;
	if (model) info.model = model;
	// 工作目录（会话文件头里的 cwd）：执行 pi 命令的那个目录，会话列表里通常省略了它。
	if (header?.cwd) info.cwd = header.cwd;
	// 来源会话（fork/clone 写在文件头的 parentSession）：存全路径，再尽量取它的可读标题。
	const parentPath = header?.parentSession;
	if (parentPath) {
		info.parentPath = parentPath;
		const parentName = loadSessionTitle(parentPath);
		if (parentName) info.parentName = parentName;
	}
	return info;
}

/**
 * Readable title of a session file for the Session Info "Source" row: its
 * `/name` if set, else the first user message squashed to one line. Returns
 * undefined when the file cannot be opened (e.g. the source was deleted), so
 * the dialog falls back to showing just the path.
 */
function loadSessionTitle(sessionFile: string): string | undefined {
	let manager: SessionManager;
	try {
		manager = SessionManager.open(sessionFile);
	} catch {
		return undefined;
	}
	const name = manager.getSessionName();
	if (name) return name;
	for (const entry of manager.getEntries()) {
		if (entry.type !== "message" || entry.message.role !== "user") continue;
		const line = singleLine(textParts(entry.message.content, " "));
		if (line) return line;
	}
	return undefined;
}
