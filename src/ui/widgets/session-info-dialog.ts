/**
 * Session Info dialog (`i` in the sessions pane): what `/session` prints, in a
 * box centered over the panel.
 *
 *   ┌─ Session Info ─── FilmRecall · Esc close ─┐
 *   │ Name      FilmRecall                           │
 *   │ Model     claude-opus-4                        │
 *   │ Messages  128                                  │
 *   │ Tokens    84.2k                                │
 *   │ Cost      $1.42                                │
 *   │ Created   Sep 20 22:18                         │
 *   │ Updated   Sep 20 22:21                         │
 *   │ Path      ~/.pi/agent/sessions/--home-cheng-code--/  │
 *   │           2026-09-20T14-18-00-000Z_0199abcd.jsonl    │
 *   │ ID        0199…                                      │
 *   └──────────────────────────────────────────────────────┘
 *    INFO │ y copy   Esc close                            <- footer while open
 *
 * Read-only: `y` hands the whole text (one `Label  value` line per row, the
 * full path) to `onCopy`, Esc / q close. Every other key is swallowed. A value
 * wider than the box (the path) wraps onto continuation lines, never gets cut.
 * Like the other dialogs it only draws; the panel loads the data
 * (data/content.ts `loadSessionInfo`) and does the copying through the actions
 * layer.
 *
 * 会话信息弹窗：只管画和 y / Esc 两个键；过长的值（路径）换行显示、不截断；
 * 数据由面板通过 DataSource 加载，复制走 actions 层。
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, visibleWidth } from "@earendil-works/pi-tui";
import { matchesKeyId } from "../../config/keys.ts";
import { t } from "../../i18n/index.ts";
import type { KeyHint, SessionCostEntry, SessionInfo } from "../../types.ts";
import { formatCost, formatDateTime, formatTokens, shortenPath } from "../../utils/format.ts";
import { dialogWidth, frame, overlayCentered } from "../frame.ts";
import { DIALOG_CLOSE_KEYS, dialogHeader } from "./dialog-header.ts";

/** Title on the top border (localised). */
export function sessionInfoTitle(): string {
	return t("dialog.sessionInfoTitle");
}

/** Footer hints while the dialog is open. */
export function sessionInfoHints(): KeyHint[] {
	return [
		["y", t("hint.copy")],
		[DIALOG_CLOSE_KEYS, t("hint.close")],
	];
}

/** Width of the label column ("Session path" is the longest label, 12 columns). */
const LABEL_WIDTH = 12;

export interface SessionInfoDialogSpec {
	info: SessionInfo;
	/** `y`: receives the dialog's text (see `sessionInfoText`). */
	onCopy: (text: string) => void;
	onClose: () => void;
}

export interface SessionInfoDialogOptions {
	theme: Theme;
}

/** Format the Messages row value (adds user / assistant / tool split when counts are available). */
function formatMessagesValue(info: SessionInfo): string {
	const c = info.messageCounts;
	if (!c || (info.messages === 0 && c.toolCalls === 0 && c.toolResults === 0)) return String(info.messages);
	if (c.toolCalls > 0 || c.toolResults > 0) {
		if (c.toolCalls === c.toolResults) {
			return t("info.messagesDetailTools", { total: info.messages, user: c.user, assistant: c.assistant, tools: c.toolCalls });
		}
		return t("info.messagesDetailToolsSplit", {
			total: info.messages,
			user: c.user,
			assistant: c.assistant,
			calls: c.toolCalls,
			results: c.toolResults,
		});
	}
	return t("info.messagesDetail", { total: info.messages, user: c.user, assistant: c.assistant });
}

/** Format the Tokens row value: total plus full prompt input (including cache) and output. */
function formatTokensValue(info: SessionInfo): string {
	const totals = info.tokenTotals;
	if (!totals || info.tokens <= 0) return formatTokens(info.tokens);
	// 对齐 pi /session：Input 是完整 prompt 体量（含缓存读写），Cache 行再拆命中率。
	const promptTokens = totals.input + totals.cacheRead + totals.cacheWrite;
	return t("info.tokensDetail", {
		total: formatTokens(info.tokens),
		input: formatTokens(promptTokens),
		output: formatTokens(totals.output),
	});
}

/** Format the optional Cache row (only shown when cache activity exists, matching pi /session). */
function formatCacheValue(info: SessionInfo): string | undefined {
	const totals = info.tokenTotals;
	if (!totals) return undefined;
	const promptTokens = totals.input + totals.cacheRead + totals.cacheWrite;
	if (promptTokens <= 0 || (totals.cacheRead <= 0 && totals.cacheWrite <= 0)) return undefined;
	const rate = ((totals.cacheRead / promptTokens) * 100).toFixed(1);
	if (totals.cacheWrite > 0) {
		return t("info.cacheHitWrite", { rate, read: formatTokens(totals.cacheRead), write: formatTokens(totals.cacheWrite) });
	}
	return t("info.cacheHit", { rate, read: formatTokens(totals.cacheRead) });
}

/**
 * Per-model cost breakdown lines worth displaying under Cost.
 *
 * 对齐 pi /session：单一模型且与当前选中模型一致时不重复展开；
 * 仅在多模型、包含工具/摘要费用、或实际响应模型不同于选中模型（如虚拟模型/OpenRouter auto）时列出明细。
 */
function visibleCostBreakdown(info: SessionInfo): SessionCostEntry[] {
	const breakdown = info.costBreakdown;
	if (!breakdown || breakdown.length === 0) return [];
	if (breakdown.length > 1) return breakdown;
	const only = breakdown[0]!;
	if (only.isToolsAndSummaries) return breakdown;
	if (info.provider && info.model) return only.key !== `${info.provider}/${info.model}` ? breakdown : [];
	if (info.model) return only.key !== info.model && !only.key.endsWith(`/${info.model}`) ? breakdown : [];
	return [];
}

/**
 * The rows of the dialog as `[label, value]` pairs, in display order. Missing
 * name / model show as "(none)" / "(unknown)"; the path is shown shortened
 * (`~/…`) and copied in full. A blank label marks a sub-row indented under the
 * preceding field (used for the per-model cost breakdown).
 */
export function sessionInfoRows(info: SessionInfo, fullPath = false): Array<[label: string, value: string]> {
	const rows: Array<[label: string, value: string]> = [
		[t("info.name"), info.name ?? t("info.none")],
		[t("info.model"), info.model ?? t("info.unknown")],
		[t("info.messages"), formatMessagesValue(info)],
		[t("info.tokens"), formatTokensValue(info)],
	];
	const cache = formatCacheValue(info);
	if (cache) rows.push([t("info.cache"), cache]);
	rows.push([t("info.cost"), formatCost(info.cost)]);
	for (const entry of visibleCostBreakdown(info)) {
		const model = entry.isToolsAndSummaries ? t("info.toolsAndSummaries") : entry.key;
		rows.push(["", t("info.costBreakdownItem", { model, cost: formatCost(entry.cost), tokens: formatTokens(entry.tokens) })]);
	}
	rows.push(
		[t("info.created"), formatDateTime(info.createdAt) || "-"],
		[t("info.updated"), formatDateTime(info.updatedAt) || "-"],
		[t("info.path"), fullPath ? info.path : shortenPath(info.path)],
	);
	// 工作目录（执行 pi 命令的目录）：和路径一样，展示时缩写（~/…）、复制时给全路径。
	if (info.cwd) rows.push([t("info.directory"), fullPath ? info.cwd : shortenPath(info.cwd)]);
	rows.push([t("info.id"), info.id]);
	// 来源会话（fork/clone 的原会话）：显示可读标题、复制时给全路径；标题取不到（文件已删）就退回缩写路径。
	if (info.parentPath) {
		const display = info.parentName ?? shortenPath(info.parentPath);
		rows.push([t("info.source"), fullPath ? info.parentPath : display]);
	}
	return rows;
}

/** Pad `text` with spaces until it is at least `width` visible columns (wide chars count as two). */
function padColumns(text: string, width: number): string {
	const extra = width - visibleWidth(text);
	return extra > 0 ? text + " ".repeat(extra) : text;
}

/** What `y` copies: one `Label     value` line per row, with the full path. */
export function sessionInfoText(info: SessionInfo): string {
	return sessionInfoRows(info, true)
		.map(([label, value]) => `${padColumns(label, LABEL_WIDTH)} ${value}`)
		.join("\n");
}

/**
 * Split `value` into pieces of at most `width` visible columns. Paths have no
 * spaces to break at, so this cuts by column (wide characters count as two).
 */
export function wrapValue(value: string, width: number): string[] {
	if (!value) return [""];
	const out: string[] = [];
	let rest = value;
	while (visibleWidth(rest) > width) {
		const head = sliceByColumn(rest, 0, width);
		out.push(head);
		rest = rest.slice(head.length);
	}
	out.push(rest);
	return out;
}

export class SessionInfoDialog {
	private spec: SessionInfoDialogSpec | undefined;

	constructor(private readonly o: SessionInfoDialogOptions) {}

	/** True between `open` and `close`. */
	get isOpen(): boolean {
		return this.spec !== undefined;
	}

	/** Footer hints while open (empty when closed). */
	get hints(): KeyHint[] {
		return this.spec ? sessionInfoHints() : [];
	}

	open(spec: SessionInfoDialogSpec): void {
		this.spec = spec;
	}

	/** Drop the dialog without firing a callback. */
	close(): void {
		this.spec = undefined;
	}

	handleInput(data: string): void {
		const spec = this.spec;
		if (!spec) return;
		if (matchesKeyId(data, "escape") || matchesKeyId(data, "q")) {
			spec.onClose();
			return;
		}
		if (matchesKeyId(data, "y")) spec.onCopy(sessionInfoText(spec.info));
		// 其他按键一律吞掉，不能漏到下面的面板去。
	}

	/**
	 * Render the box itself, every line exactly `width` columns. A value too long
	 * for the box (the path, usually) continues on the next lines under the
	 * value column instead of being cut short — the dialog exists to show it.
	 *
	 * 值放不下时换行续在值那一列下面，不截断：路径这类信息截了就没意义了。
	 */
	render(width: number): string[] {
		const { theme } = this.o;
		const info = this.spec?.info;
		const rows = info ? sessionInfoRows(info) : [];
		const inner = width - 2;
		const valueWidth = Math.max(1, inner - LABEL_WIDTH - 3);
		const body: string[] = [];
		for (const [label, value] of rows) {
			const parts = wrapValue(value, valueWidth);
			// 标签为空表示紧随上一字段的明细子行（如按模型拆分的费用），用次级色调突出主行。
			const valueTone = label ? "text" : "muted";
			parts.forEach((part, i) => {
				// 第一行带标签（muted、按可见列对齐），续行标签列留空。
				const head = i === 0 && label ? theme.fg("muted", padColumns(label, LABEL_WIDTH)) : " ".repeat(LABEL_WIDTH);
				body.push(` ${head} ${theme.fg(valueTone, part)}`);
			});
		}
		return frame(body, {
			width,
			height: body.length + 2,
			...dialogHeader(width, sessionInfoTitle(), info?.name),
			border: (s) => theme.fg("borderAccent", s),
			titleStyle: (s) => theme.bold(theme.fg("accent", s)),
			metaStyle: (s) => theme.fg("dim", s),
		});
	}

	/** Composite the box centered over the already-rendered panel `lines`. */
	overlay(lines: string[], termW: number): string[] {
		const width = dialogWidth(termW);
		return overlayCentered(lines, this.render(width), width, termW, (s) => this.o.theme.fg("dim", s));
	}
}
