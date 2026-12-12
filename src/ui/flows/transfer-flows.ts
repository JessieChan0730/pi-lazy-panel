/**
 * Export and import dialog flows of the SESSIONS pane:
 *   e -> format menu (HTML / JSONL) -> path prompt -> optional overwrite confirm -> export
 *   I -> JSONL path prompt -> confirmation -> import & switch
 *
 * 导出 / 导入弹窗流程：每一步 Esc / No 都回到上一步并保留用户输入。
 */

import { t } from "../../i18n/index.ts";
import type { ExportFormat, ExportProblem, ImportProblem } from "../../types.ts";
import { confirmDialogSpec, importSessionTitle, overwriteFileTitle } from "../widgets/confirm-dialog.ts";
import { sessionSubject } from "../widgets/dialog-subject.ts";
import {
	EXPORT_FORMAT_ORDER,
	exportFormatHints,
	exportFormats,
	exportFormatTitle,
	exportPathHints,
	exportPathSubject,
	exportPathTitle,
} from "../widgets/export-dialog.ts";
import { importDialogHints, importDialogSubject, importDialogTitle } from "../widgets/import-dialog.ts";
import type { FlowHost } from "./host.ts";
import { refuseMultiSelect } from "./session-flows.ts";

/** Session `e` exports: its file and title-bar subject. */
interface ExportJob {
	file: string;
	subject: string;
}

/** e: pick HTML / JSONL, then the output path, for the session under the cursor (/export). */
export function startExport(host: FlowHost): void {
	if (refuseMultiSelect(host, "export")) return;
	const row = host.currentSessionRow();
	if (!row) return;
	if (!host.actions?.exportSession || !host.actions.exportTarget) {
		host.setStatus(t("status.exportUnavailable"));
		return;
	}
	openExportMenu(host, { file: row.file, subject: sessionSubject(row) }, 0);
}

/** The format menu with the cursor on `index` (Esc from the path prompt comes back onto the chosen format). */
function openExportMenu(host: FlowHost, job: ExportJob, index: number): void {
	host.openMenu("export", {
		title: exportFormatTitle(),
		items: exportFormats().map((f) => f.label),
		initialIndex: index,
		subject: job.subject,
		hints: exportFormatHints(),
		onSelect: (i) => {
			const format = exportFormats()[i]?.format;
			if (format) openExportPath(host, job, format);
		},
		onCancel: () => host.closeDialogs(),
	});
}

/**
 * The output-path prompt, pre-filled with pi's default (or `value`, what the
 * user typed before backing out of the overwrite confirmation).
 */
function openExportPath(host: FlowHost, job: ExportJob, format: ExportFormat, value?: string): void {
	const resolveTarget = host.actions?.exportTarget;
	if (!resolveTarget) return;
	host.openPrompt("export", {
		title: exportPathTitle(),
		// 预填 pi 的默认路径（绝对路径），用户一眼能看到会写到哪里；改成目录就在里面用默认文件名。
		value: value ?? resolveTarget(job.file, format, "").path,
		// 右上角提示这个框要填什么（而不是会话名，格式菜单上已经显示过会话了）。
		subject: exportPathSubject(),
		hints: exportPathHints(),
		// 事先就知道写不进去的路径（会话文件自己 / 路径上有个文件 / 没权限）留在框里报，
		// 不用关框后看 footer、再重新按 e 选格式重输一遍。
		validate: (v) => exportProblemText(resolveTarget(job.file, format, v).problem),
		onSubmit: (v) => submitExportPath(host, job, format, v),
		// Esc：退回格式菜单，光标停在刚选的格式上。
		onCancel: () => openExportMenu(host, job, EXPORT_FORMAT_ORDER.indexOf(format)),
	});
}

/** The in-dialog message for an export path that cannot work (`undefined` = no problem). */
function exportProblemText(problem: ExportProblem | undefined): string | undefined {
	switch (problem) {
		case undefined: return undefined;
		case "session-file": return t("validate.exportSessionFile");
		case "not-directory": return t("validate.exportNotDirectory");
		case "not-writable": return t("validate.exportNotWritable");
	}
}

/** The in-dialog message for a file that cannot be imported (`undefined` = no problem). */
function importProblemText(problem: ImportProblem | undefined): string | undefined {
	switch (problem) {
		case undefined: return undefined;
		case "empty": return t("validate.importEmpty");
		case "not-found": return t("validate.importNotFound");
		case "not-file": return t("validate.importNotFile");
		case "empty-file": return t("validate.importEmptyFile");
		case "not-session": return t("validate.importNotSession");
	}
}

/** Enter in the path prompt: export right away, or ask first when a file is already there. */
function submitExportPath(host: FlowHost, job: ExportJob, format: ExportFormat, value: string): void {
	const resolveTarget = host.actions?.exportTarget;
	if (!resolveTarget) {
		host.closeDialogs();
		return;
	}
	const target = resolveTarget(job.file, format, value);
	if (!target.exists) {
		void runExport(host, job.file, format, target.path);
		return;
	}
	// 覆盖已有文件是破坏性操作，先确认（CLAUDE.md 第 7 条）；No / Esc 退回路径输入框，保留刚才输入的内容。
	host.openMenu(
		"export",
		confirmDialogSpec({
			title: overwriteFileTitle(),
			subject: target.path,
			onConfirm: () => void runExport(host, job.file, format, target.path),
			onCancel: () => openExportPath(host, job, format, value),
		}),
	);
}

/** Write the export; the panel stays open and the footer says where the file went. */
async function runExport(host: FlowHost, file: string, format: ExportFormat, path: string): Promise<void> {
	const write = host.actions?.exportSession;
	host.closeDialogs();
	if (!write) return;
	host.setStatus(t("status.exporting"));
	try {
		const written = await write(file, format, path);
		if (host.isDisposed()) return;
		host.setStatus(t("status.exportedTo", { path: written }), "success");
	} catch (err) {
		if (host.isDisposed()) return;
		host.setStatus(t("status.exportFailed", { error: (err as Error).message }), "error");
	}
}

/** I: ask for the JSONL to import (`value` = what was typed before backing out of the confirmation). */
export function openImportInput(host: FlowHost, value: string): void {
	if (!host.actions?.importSession) {
		host.setStatus(t("status.importUnavailable"));
		return;
	}
	host.openPrompt("import", {
		title: importDialogTitle(),
		value,
		subject: importDialogSubject(),
		hints: importDialogHints(),
		// 空路径 / 文件不存在 / 不是会话文件：原因留在框里，改完直接再按 Enter（以前是关框后才在 footer 报）。
		// 没注入 importProblem（测试桩）时只拦空路径，其余仍由导入本身报错。
		validate: (v) => importProblemText(host.actions?.importProblem ? host.actions.importProblem(v) : v.trim() ? undefined : "empty"),
		onSubmit: (v) => confirmImport(host, v),
		onCancel: () => host.closeDialogs(),
	});
}

/** Enter in the import prompt: confirm like pi's /import ("Replace current session with …?"). */
function confirmImport(host: FlowHost, value: string): void {
	const path = value.trim();
	host.openMenu(
		"import",
		confirmDialogSpec({
			title: importSessionTitle(),
			subject: path,
			onConfirm: () => void runImport(host, path),
			// Esc / No：退回输入框，保留刚才输入的路径。
			onCancel: () => openImportInput(host, value),
		}),
	);
}

/** Confirmed: copy the file into the session folder and switch to it, closing the panel via `enter()`. */
async function runImport(host: FlowHost, input: string): Promise<void> {
	const load = host.actions?.importSession;
	host.closeDialogs();
	if (!load) return;
	await host.enter("import", () => load(input));
}
