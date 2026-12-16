/** Shared deletion guards for the sessions pane and archive dialog. */
import { t } from "../../i18n/index.ts";
import type { SessionRow } from "../../types.ts";
import { sameSessionFile } from "../../utils/session-file-key.ts";
import { alertDialogSpec, cannotDeleteActiveTitle } from "../widgets/alert-dialog.ts";
import { confirmDialogSpec } from "../widgets/confirm-dialog.ts";
import { sessionSubject } from "../widgets/dialog-subject.ts";
import type { FlowHost } from "./host.ts";

/** Read activity at the time of the operation, not the last rendered spinner frame. */
export function isSessionRunning(host: FlowHost, file: string): boolean {
	return (sameSessionFile(file, host.currentSessionFile) && host.data.isAgentIdle?.() === false) ||
		host.data.listRunningSessions?.().some((running) => sameSessionFile(running, file)) === true;
}

/** A running target can never be deleted, even if it belongs to another terminal. */
export function refuseRunningDeletion(host: FlowHost, row: SessionRow): boolean {
	if (!isSessionRunning(host, row.file)) return false;
	host.openMenu("confirm", alertDialogSpec({
		title: t("alert.cannotDeleteRunning"),
		subject: sessionSubject(row),
		onClose: () => host.closeDialogs(),
	}));
	return true;
}

/** Single-target current deletion requires its own explicit force confirmation. */
export function confirmCurrentDeletion(host: FlowHost, row: SessionRow): boolean {
	if (refuseRunningDeletion(host, row)) return true;
	if (!sameSessionFile(row.file, host.currentSessionFile)) return false;
	const remove = host.actions?.deleteCurrentSession;
	if (!remove) {
		host.openMenu("confirm", alertDialogSpec({
			title: cannotDeleteActiveTitle(), subject: sessionSubject(row), onClose: () => host.closeDialogs(),
		}));
		return true;
	}
	host.openMenu("confirm", confirmDialogSpec({
		title: t("confirm.deleteCurrent"),
		labels: { confirm: t("confirm.deleteCurrentForce"), cancel: t("confirm.deleteCurrentKeep") },
		subject: sessionSubject(row),
		onConfirm: () => {
			if (host.isDisposed()) return;
			// 用户停留在确认框期间可能启动了任务，确认时必须再次检查。
			if (refuseRunningDeletion(host, row)) return;
			host.closeDialogs();
			void host.enter("delete", () => remove(row.file), t("status.deleting"));
		},
		onCancel: () => host.closeDialogs(),
	}));
	return true;
}
