/**
 * Core dialog flows of the SESSIONS pane: Enter resumes, d deletes (the cursor
 * row or the multi-selection, never the session pi has open), r renames, n
 * starts a new session, c compacts, o forks, y clones, Y copies the last reply,
 * i shows the Session Info box, u shows Context usage.
 *
 * Export / import live in `./transfer-flows.ts`, sharing + Radius sign-in in
 * `./share-flows.ts`, and pin / archive flows in `./archive-flows.ts`.
 *
 * Destructive or outgoing steps confirm first (CLAUDE.md rule 7). Each exported
 * function is one key's flow; the target travels in the dialog callbacks and
 * everything the panel provides comes through `FlowHost` (see ./host.ts).
 *
 * SESSIONS 面板的核心弹窗流程：每个导出函数对应一个按键，目标由回调闭包带着，面板提供的能力都经 FlowHost。
 */

import { sessionTitle } from "../../data/sessions.ts";
import { t } from "../../i18n/index.ts";
import type { ContextUsageInfo, DeleteMethod, ForkPoint, SessionInfo, SessionRow } from "../../types.ts";
import { sameSessionFile } from "../../utils/session-file-key.ts";
import { alertDialogSpec, cannotDeleteActiveTitle } from "../widgets/alert-dialog.ts";
import { compactDialogHints, compactDialogTitle } from "../widgets/compact-dialog.ts";
import {
	cloneSessionTitle,
	confirmDialogSpec,
	deleteSessionsTitle,
	deleteSessionTitle,
	forkSessionTitle,
} from "../widgets/confirm-dialog.ts";
import { sessionSubject } from "../widgets/dialog-subject.ts";
import { forkDialogHints, forkDialogSubject, forkDialogTitle } from "../widgets/fork-dialog.ts";
import { newSessionDialogHints, newSessionDialogTitle } from "../widgets/new-session-dialog.ts";
import { renameDialogHints, renameDialogTitle } from "../widgets/rename-dialog.ts";
import { forgetDeletedSessions } from "./archive-flows.ts";
import type { FlowHost } from "./host.ts";
import { confirmSessionSwitch } from "./session-switch.ts";
import { confirmCurrentDeletion, isSessionRunning, refuseRunningDeletion } from "./session-deletion.ts";

/** Session `o` forks: its file, title-bar subject and the user messages to pick from. */
interface ForkTarget {
	file: string;
	subject: string;
	points: ForkPoint[];
}

/** Enter in SESSIONS: switch pi to the session under the cursor (/resume), then close. */
export async function resumeSession(host: FlowHost): Promise<void> {
	const row = host.currentSessionRow();
	if (!row) return;
	const actions = host.actions;
	if (!actions) {
		host.setStatus(t("status.resumeUnavailable"));
		return;
	}
	const enter = () => host.enter("resume", () => actions.resumeSession(row.file));
	if (confirmSessionSwitch(host, row.file, enter)) return;
	await enter();
}

/** d: refuse running targets; an idle current session needs explicit force confirmation. */
export function confirmDeleteSession(host: FlowHost): void {
	if (host.state.selectedSessionFiles.size > 0) {
		confirmDeleteSelected(host);
		return;
	}
	const row = host.currentSessionRow();
	if (!row) return;
	if (!host.actions?.deleteSession) {
		host.setStatus(t("status.deleteUnavailable"));
		return;
	}
	if (confirmCurrentDeletion(host, row)) return;
	host.openMenu(
		"confirm",
		confirmDialogSpec({
			title: deleteSessionTitle(),
			subject: sessionSubject(row),
			onConfirm: () => void deleteSession(host, row),
			onCancel: () => host.closeDialogs(),
		}),
	);
}

/**
 * d with multiple selected sessions: one confirmation, skipping current / running targets.
 * A single selected current session uses the same explicit force confirmation as plain d.
 *
 * 批量删除：列表顺序排好，跳过当前 / 运行中的会话，确认框标题带数量。
 */
function confirmDeleteSelected(host: FlowHost): void {
	if (!host.actions?.deleteSession) {
		host.setStatus(t("status.deleteUnavailable"));
		return;
	}
	const rows = host.sessionRows().filter((r) => host.state.selectedSessionFiles.has(r.file));
	if (rows.length === 1 && confirmCurrentDeletion(host, rows[0]!)) return;
	const targets = rows.filter((r) => !sameSessionFile(r.file, host.currentSessionFile) && !isSessionRunning(host, r.file));
	if (targets.length === 0) {
		// 所有目标都受保护：弹警告框，什么都不删。
		const active = rows.find((r) => sameSessionFile(r.file, host.currentSessionFile));
		const running = rows.find((r) => isSessionRunning(host, r.file));
		if (running) refuseRunningDeletion(host, running);
		else openCannotDeleteAlert(host, active);
		return;
	}
	const skipped = rows.length - targets.length;
	// 当前打开的会话被跳过：它不会被删，也不该继续留在选中里。
	for (const r of rows) if (!targets.includes(r)) host.state.selectedSessionFiles.delete(r.file);
	host.openMenu(
		"confirm",
		confirmDialogSpec({
			title: deleteSessionsTitle(targets.length),
			// 数量已经在标题里；只提示受保护的会话被跳过。拼接多个标题只会被截断。
			...(skipped ? { subject: t("confirm.deleteProtectedSkipped") } : {}),
			onConfirm: () => void deleteSelected(host, targets),
			onCancel: () => host.closeDialogs(),
		}),
	);
}

/**
 * Warn (in a box, not just the footer) that the session pi has open can't be
 * deleted. Reuses the select dialog + "confirm" mode so Enter / Esc / OK all
 * dismiss it through `closeDialogs`; nothing is ever deleted from here.
 */
function openCannotDeleteAlert(host: FlowHost, row: SessionRow | undefined): void {
	host.openMenu(
		"confirm",
		alertDialogSpec({
			title: cannotDeleteActiveTitle(),
			...(row ? { subject: sessionSubject(row) } : {}),
			onClose: () => host.closeDialogs(),
		}),
	);
}

/** Yes in the confirmation: remove the file, then re-list with the cursor clamped (TREE / CONTENT follow). */
async function deleteSession(host: FlowHost, row: SessionRow): Promise<void> {
	if (host.isDisposed() || refuseRunningDeletion(host, row)) return;
	host.closeDialogs();
	const remove = host.actions?.deleteSession;
	if (!remove) return;
	host.setStatus(t("status.deleting"));
	let method: DeleteMethod;
	try {
		method = await remove(row.file);
		if (host.isDisposed()) return;
	} catch (err) {
		host.setStatus(t("status.deleteFailed", { error: (err as Error).message }), "error");
		return;
	}
	host.state.selectedSessionFiles.delete(row.file);
	const warning = await forgetDeletedSessions(host, [row.file]);
	if (host.isDisposed()) return;
	// 删掉的行没了，光标夹回范围内；光标下换了会话就重新加载右边。
	if (await host.relist(undefined)) host.setStatus([method === "trash" ? t("status.movedToTrash") : t("status.deleted"), warning].filter(Boolean).join(" — "), warning ? "info" : "success");
	await host.followSessionsCursor();
}

/**
 * Yes on the batch confirmation: delete one by one; the ones that fail stay
 * listed and selected, the first error goes to the footer.
 */
async function deleteSelected(host: FlowHost, targets: SessionRow[]): Promise<void> {
	host.closeDialogs();
	const remove = host.actions?.deleteSession;
	if (!remove || targets.length === 0) return;
	host.setStatus(t("status.deletingN", { count: targets.length }));
	let deleted = 0;
	let firstError: string | undefined;
	const removed: string[] = [];
	for (const row of targets) {
		try {
			if (isSessionRunning(host, row.file)) throw new Error(t("alert.cannotDeleteRunning"));
			await remove(row.file);
			deleted++;
			host.state.selectedSessionFiles.delete(row.file);
			removed.push(row.file);
		} catch (err) {
			firstError ??= `${sessionTitle(row) || t("pane.emptySession")}: ${(err as Error).message}`;
		}
		if (host.isDisposed()) return;
	}
	const warning = await forgetDeletedSessions(host, removed);
	if (host.isDisposed()) return;
	const failed = targets.length - deleted;
	const summary = failed ? t("status.batchDeletedFailed", { deleted, failed, error: firstError }) : t("status.sessionsDeleted", { count: deleted });
	// 有失败 = error；删完但清理有警告 = 提示；全部成功 = success。
	if (await host.relist(undefined)) host.setStatus([summary, warning].filter(Boolean).join(" — "), failed ? "error" : warning ? "info" : "success");
	await host.followSessionsCursor();
}

/** r: open the Rename prompt pre-filled with the session's current name. */
export function openRenameInput(host: FlowHost): void {
	if (refuseMultiSelect(host, "rename")) return;
	const row = host.currentSessionRow();
	if (!row) return;
	if (!host.actions?.renameSession) {
		host.setStatus(t("status.renameUnavailable"));
		return;
	}
	// 弹窗标题右侧只标出会话身份（名字/模型 · 日期）：名字本身在输入框里，预览截断后没信息量。
	host.openPrompt("rename", {
		title: renameDialogTitle(),
		value: row.name ?? "",
		subject: sessionSubject(row),
		hints: renameDialogHints(),
		onSubmit: (v) => void submitRename(host, row, v),
		onCancel: () => host.closeDialogs(),
	});
}

/** Enter in the Rename prompt: persist, then re-list so the row shows the new name (cursor stays on it). */
async function submitRename(host: FlowHost, row: SessionRow, value: string): Promise<void> {
	host.closeDialogs();
	const rename = host.actions?.renameSession;
	if (!rename) return;
	const name = value.trim();
	try {
		await rename(row.file, name);
		if (host.isDisposed()) return;
	} catch (err) {
		host.setStatus(t("status.renameFailed", { error: (err as Error).message }), "error");
		return;
	}
	if (await host.relist(row.file)) host.setStatus(name ? t("status.renamed", { name }) : t("status.nameRemoved"), "success");
	// 改名会在会话文件里追加一条 session_info：TREE 在 all 过滤下要能看到它，光标留在原节点。
	await host.refreshSession(row.file);
}

/** n: prompt for an optional name, then start a fresh session (/new) and close the panel. */
export function openNewSessionInput(host: FlowHost): void {
	if (!host.actions?.newSession) {
		host.setStatus(t("status.newUnavailable"));
		return;
	}
	host.openPrompt("new", {
		title: newSessionDialogTitle(),
		value: "",
		hints: newSessionDialogHints(),
		onSubmit: (v) => void submitNewSession(host, v),
		onCancel: () => host.closeDialogs(),
	});
}

/** Enter in the New session prompt: create it (naming it when non-empty), then close via `enter()`. */
async function submitNewSession(host: FlowHost, value: string): Promise<void> {
	const create = host.actions?.newSession;
	host.closeDialogs();
	if (!create) return;
	const name = value.trim();
	await host.enter("new", () => create(name));
}

/** c: prompt for optional focus instructions, then compact the cursor session (/compact) and open it. */
export function openCompactInput(host: FlowHost): void {
	if (refuseMultiSelect(host, "compact")) return;
	const row = host.currentSessionRow();
	if (!row) return;
	if (!host.actions?.compactSession) {
		host.setStatus(t("status.compactUnavailable"));
		return;
	}
	// 标题右侧显示压缩的是哪个会话（名字/模型 · 日期）；输入框留空 = 用 pi 的默认压缩指令。
	host.openPrompt("compact", {
		title: compactDialogTitle(),
		value: "",
		subject: sessionSubject(row),
		hints: compactDialogHints(),
		onSubmit: (v) => void submitCompact(host, row, v),
		onCancel: () => host.closeDialogs(),
	});
}

/** Enter in the Compact prompt: compact the session (blank = pi's default instructions), then close via `enter()`. */
async function submitCompact(host: FlowHost, row: SessionRow, value: string): Promise<void> {
	const compact = host.actions?.compactSession;
	host.closeDialogs();
	if (!compact) return;
	const instructions = value.trim();
	await host.enter("compact", () => compact(row.file, instructions || undefined));
}

/** o: pick the user message to fork before (pi's /fork selector), then confirm and fork. */
export async function startFork(host: FlowHost): Promise<void> {
	if (refuseMultiSelect(host, "fork")) return;
	const row = host.currentSessionRow();
	if (!row) return;
	if (!host.actions?.forkSession || !host.data.loadForkPoints) {
		host.setStatus(t("status.forkUnavailable"));
		return;
	}
	let points: ForkPoint[];
	try {
		points = await host.data.loadForkPoints(row.file);
		if (host.isDisposed()) return;
	} catch (err) {
		host.setStatus(t("status.forkFailed", { error: (err as Error).message }), "error");
		return;
	}
	if (points.length === 0) {
		host.setStatus(t("status.noForkMessages"));
		return;
	}
	// 默认停在最后一条 user 消息（和 pi 内置 /fork 一致）。
	openForkSelector(host, { file: row.file, subject: sessionSubject(row), points }, points.length - 1);
}

/** The fork selector with the cursor on `index` (Esc / No on the confirmation comes back onto that message). */
function openForkSelector(host: FlowHost, target: ForkTarget, index: number): void {
	host.openMenu("fork", {
		title: forkDialogTitle(),
		items: target.points.map((p) => p.text),
		initialIndex: index,
		subject: target.subject,
		hints: forkDialogHints(),
		// 消息多了按窗口滚动，不撑破终端。
		maxRows: host.dialogMaxRows(),
		onSelect: (i) => confirmFork(host, target, i),
		onCancel: () => host.closeDialogs(),
	});
}

/** A picked message → the Yes / No confirmation (CLAUDE.md rule 7) before the fork happens. */
function confirmFork(host: FlowHost, target: ForkTarget, index: number): void {
	const point = target.points[index];
	if (!point) {
		host.closeDialogs();
		return;
	}
	host.openMenu(
		"fork",
		confirmDialogSpec({
			title: forkSessionTitle(),
			// 只回显“第几条”：正文在选择器里刚看过，塞进标题栏只会被截成省略号。
			subject: forkDialogSubject(index, target.points.length),
			onConfirm: () => void runFork(host, target.file, point.entryId),
			// Esc / No：退回选择器，光标停在刚选中的那条消息上。
			onCancel: () => openForkSelector(host, target, index),
		}),
	);
}

/** Confirmed: fork before the picked message (pi puts its text back into the fork's editor), then close. */
async function runFork(host: FlowHost, file: string, entryId: string): Promise<void> {
	const fork = host.actions?.forkSession;
	host.closeDialogs();
	if (!fork) return;
	await host.enter("fork", () => fork(file, entryId));
}

/** y: confirm, then clone the active branch of the session under the cursor to a new file (/clone). */
export function confirmCloneSession(host: FlowHost): void {
	if (refuseMultiSelect(host, "clone")) return;
	const row = host.currentSessionRow();
	if (!row) return;
	if (!host.actions?.cloneSession) {
		host.setStatus(t("status.cloneUnavailable"));
		return;
	}
	host.openMenu(
		"clone",
		confirmDialogSpec({
			title: cloneSessionTitle(),
			subject: sessionSubject(row),
			onConfirm: () => void runClone(host, row),
			onCancel: () => host.closeDialogs(),
		}),
	);
}

async function runClone(host: FlowHost, row: SessionRow): Promise<void> {
	const clone = host.actions?.cloneSession;
	host.closeDialogs();
	if (!clone) return;
	await host.enter("clone", () => clone(row.file));
}

/** Y: copy the last assistant reply of the session under the cursor to the clipboard (/copy). */
export async function copyLastReply(host: FlowHost): Promise<void> {
	const row = host.currentSessionRow();
	if (!row) return;
	const copy = host.actions?.copyLastReply;
	if (!copy) {
		host.setStatus(t("status.copyUnavailable"));
		return;
	}
	try {
		const copied = await copy(row.file);
		if (host.isDisposed()) return;
		host.setStatus(copied ? t("status.copiedLastReply") : t("status.noReplyToCopy"), copied ? "success" : "info");
	} catch (err) {
		host.setStatus(t("status.copyFailed", { error: (err as Error).message }), "error");
	}
}

/** i: load what /session shows for the session under the cursor and open the info box. */
export async function openSessionInfo(host: FlowHost): Promise<void> {
	const row = host.currentSessionRow();
	if (!row) return;
	const load = host.data.loadSessionInfo;
	if (!load) {
		host.setStatus(t("status.sessionInfoUnavailable"));
		return;
	}
	let info: SessionInfo | undefined;
	try {
		info = await load(row.file);
	} catch (err) {
		host.setStatus(t("status.sessionInfoFailed", { error: (err as Error).message }), "error");
		return;
	}
	if (host.isDisposed()) return;
	if (!info) {
		host.setStatus(t("status.sessionInfoCannotRead", { file: row.file }), "error");
		return;
	}
	host.openInfo(info, (text) => void copySessionInfo(host, text));
}

/** y in the info box: the whole text goes to the clipboard, the box stays open. */
async function copySessionInfo(host: FlowHost, text: string): Promise<void> {
	const copy = host.actions?.copyText;
	if (!copy) {
		host.setStatus(t("status.copyUnavailable"));
		return;
	}
	try {
		await copy(text);
		if (host.isDisposed()) return;
		host.setStatus(t("status.copiedSessionInfo"), "success");
	} catch (err) {
		host.setStatus(t("status.copyFailed", { error: (err as Error).message }), "error");
	}
}

/** u: load the context-window usage for the session under the cursor and open the usage box. */
export async function openContextUsage(host: FlowHost): Promise<void> {
	if (refuseMultiSelect(host, "usage")) return;
	const row = host.currentSessionRow();
	if (!row) return;
	const load = host.data.loadContextUsage;
	if (!load) {
		host.setStatus(t("status.usageUnavailable"));
		return;
	}
	let info: ContextUsageInfo | undefined;
	try {
		info = await load(row.file);
	} catch (err) {
		host.setStatus(t("status.usageFailed", { error: (err as Error).message }), "error");
		return;
	}
	if (host.isDisposed()) return;
	if (!info) {
		host.setStatus(t("status.usageCannotRead", { file: row.file }), "error");
		return;
	}
	host.openUsage(info, (text) => void copyContextUsage(host, text));
}

/** y in the usage box: the whole text goes to the clipboard, the box stays open. */
async function copyContextUsage(host: FlowHost, text: string): Promise<void> {
	const copy = host.actions?.copyText;
	if (!copy) {
		host.setStatus(t("status.copyUnavailable"));
		return;
	}
	try {
		await copy(text);
		if (host.isDisposed()) return;
		host.setStatus(t("status.copiedContextUsage"), "success");
	} catch (err) {
		host.setStatus(t("status.copyFailed", { error: (err as Error).message }), "error");
	}
}

/**
 * Actions that only make sense for one session (rename, compact, fork, clone,
 * export, share, usage) refuse while several sessions are selected. Returns
 * true when refused.
 */
export function refuseMultiSelect(host: FlowHost, label: string): boolean {
	if (host.state.selectedSessionFiles.size <= 1) return false;
	host.setStatus(t("status.multiSelectRefused", { action: t(`enter.${label}`) }));
	return true;
}
