/**
 * Share & Radius authentication dialog flows of the SESSIONS pane:
 *   S -> destination menu (Auto / GitHub Gist / Radius)
 *        Radius signed in     -> account menu (share / sign out with confirmation)
 *        Radius not signed in -> `/login radius` flow (account or API key, browser / device code), then share
 *
 * 分享及 Radius 登录 / 退出弹窗流程。
 */

import { t } from "../../i18n/index.ts";
import type {
	RadiusLoginEvent,
	RadiusLoginInteraction,
	RadiusLoginMethod,
	RadiusLoginPrompt,
	SessionRow,
	SessionShareDestination,
	ShareResult,
} from "../../types.ts";
import { confirmDialogSpec, radiusSignOutTitle } from "../widgets/confirm-dialog.ts";
import { dialogCloseHint } from "../widgets/dialog-header.ts";
import { radiusAccountActions, radiusAccountHints, radiusAccountTitle } from "../widgets/radius-account-dialog.ts";
import {
	radiusApiKeyTitle,
	radiusDeviceCode,
	radiusDeviceTitle,
	radiusLoginHints,
	radiusLoginMethodLabel,
	radiusLoginMethods,
	radiusLoginMethodTitle,
	radiusLoginTitle,
	radiusManualCodeTitle,
	radiusNoticeHints,
	radiusPromptHints,
} from "../widgets/radius-login-dialog.ts";
import { shareDestinations, shareHints, shareInitialIndex, shareTitle } from "../widgets/share-dialog.ts";
import type { FlowHost } from "./host.ts";
import { refuseMultiSelect } from "./session-flows.ts";

/**
 * S: pick the destination (Auto / GitHub Gist / Radius) and upload (/share).
 *
 * 菜单本身就是外发确认：Esc 什么都不发。初始光标是 pi 的 `sessionShareDestination`
 * （没配置为 auto）；Gist 缺工具 / Auto 两边都不可用由动作层按 pi 的原文报在 footer。
 *
 * Radius 单独处理：没登录时走 pi 的 `/login radius` 流程（账号 / API Key，
 * 账号再用同一个菜单选浏览器 / 设备码），登录成功后自动继续这次分享；已登录时先弹
 * "分享 / 退出登录"，退出会清除本机凭据（相当于 pi 的 `/logout radius`）。
 */
export function confirmShareSession(host: FlowHost): void {
	if (refuseMultiSelect(host, "share")) return;
	const row = host.currentSessionRow();
	if (!row) return;
	if (!host.actions?.shareSession) {
		host.setStatus(t("status.shareUnavailable"));
		return;
	}
	const entries = shareDestinations();
	host.openMenu("share", {
		title: shareTitle(),
		items: entries.map((e) => e.label),
		initialIndex: shareInitialIndex(host.actions.shareDestination ?? "auto"),
		subject: dialogCloseHint(),
		closeOnQ: true,
		hints: shareHints(),
		onSelect: (i) => {
			const destination = entries[i]?.destination;
			if (destination) void startShare(host, row, destination);
		},
		onCancel: () => host.closeDialogs(),
	});
}

/**
 * "Sign out of Radius" in the account menu: ask first (it removes the stored
 * credential), then delete it.
 *
 * 退出 Radius 登录前先确认（CLAUDE.md 第 7 条：删除类操作）；确认后只删本机
 * auth.json 里的凭据，网页端已创建的会话不受影响。Esc / No 退回账号菜单。
 */
function confirmRadiusSignOut(host: FlowHost, row: SessionRow): void {
	if (!host.actions?.logoutRadius) {
		// 没接动作时把菜单收掉，只留 footer 提示，和别的"操作不可用"一致。
		host.closeDialogs();
		host.setStatus(t("status.radiusSignOutUnavailable"));
		return;
	}
	host.openMenu(
		"share",
		confirmDialogSpec({
			title: radiusSignOutTitle(),
			onConfirm: () => void runRadiusSignOut(host),
			onCancel: () => openRadiusAccount(host, row),
		}),
	);
}

/** Confirmed: remove the credential and report it in the footer. */
async function runRadiusSignOut(host: FlowHost): Promise<void> {
	const logout = host.actions?.logoutRadius;
	host.closeDialogs();
	if (!logout) return;
	host.setStatus(t("status.radiusSigningOut"));
	try {
		await logout();
		if (host.isDisposed()) return;
		host.setStatus(t("status.radiusSignedOut"), "success");
	} catch (err) {
		if (host.isDisposed()) return;
		host.setStatus(t("status.radiusSignOutFailed", { error: (err as Error).message }), "error");
	}
}

/**
 * Upload to the picked destination, taking over Radius sign-in first when an
 * explicit Radius share finds no credential; when one is stored, ask whether
 * to share or sign out instead of uploading right away.
 */
async function startShare(host: FlowHost, row: SessionRow, destination: SessionShareDestination): Promise<void> {
	const actions = host.actions;
	if (!actions?.shareSession) {
		host.closeDialogs();
		host.setStatus(t("status.shareUnavailable"));
		return;
	}
	host.closeDialogs();
	if (destination === "radius" && actions.radiusAuthenticated) {
		let ready: boolean;
		try {
			ready = await actions.radiusAuthenticated();
		} catch {
			// 取凭据失败（如 OAuth 刷新出错）按未登录处理，和 share 的判断一致。
			ready = false;
		}
		if (host.isDisposed()) return;
		if (ready) {
			openRadiusAccount(host, row);
			return;
		}
		// 没接登录动作时继续走分享，让动作层按 pi 的原文报"未登录"。
		if (actions.loginRadius) {
			openRadiusLogin(host, row);
			return;
		}
	}
	await runShare(host, row.file, destination);
}

/** Signed in: share right away, or clear the credential after a confirmation. */
function openRadiusAccount(host: FlowHost, row: SessionRow): void {
	const actions = radiusAccountActions();
	host.openMenu("share", {
		title: radiusAccountTitle(),
		items: actions.map((a) => a.label),
		subject: dialogCloseHint(),
		closeOnQ: true,
		hints: radiusAccountHints(),
		onSelect: (i) => {
			const action = actions[i]?.action;
			if (action === "share") void runShare(host, row.file, "radius");
			else if (action === "logout") confirmRadiusSignOut(host, row);
		},
		onCancel: () => host.closeDialogs(),
	});
}

/** The account / API-key menu, same two choices as pi's `/login radius`. */
function openRadiusLogin(host: FlowHost, row: SessionRow): void {
	if (!host.actions?.loginRadius) return;
	const methods = radiusLoginMethods();
	host.openMenu("share", {
		title: radiusLoginTitle(),
		items: methods.map((m) => m.label),
		subject: dialogCloseHint(),
		closeOnQ: true,
		hints: radiusLoginHints(),
		onSelect: (i) => {
			const method = methods[i]?.method;
			if (method) void runRadiusLogin(host, row, method);
		},
		onCancel: () => host.closeDialogs(),
	});
}

/**
 * Run pi's Radius sign-in with the panel as its UI (prompts become dialogs,
 * auth URLs / device codes become a notice), then share the session.
 */
async function runRadiusLogin(host: FlowHost, row: SessionRow, method: RadiusLoginMethod): Promise<void> {
	const login = host.actions?.loginRadius;
	if (!login) return;
	host.closeDialogs();
	host.setStatus(t("status.radiusSigningIn"));
	const controller = new AbortController();
	// 浏览器登录期间没有弹窗：Esc 取消这次登录，而不是把整个面板关掉（footer 里也提示了）。
	host.setPendingCancel(() => controller.abort());
	let failure: Error | undefined;
	try {
		await login(method, radiusLoginInteraction(host, controller));
	} catch (err) {
		failure = err instanceof Error ? err : new Error(String(err));
	} finally {
		host.setPendingCancel(undefined);
	}
	if (host.isDisposed()) return;
	if (controller.signal.aborted) {
		host.closeDialogs();
		host.setStatus(t("status.radiusLoginCancelled"));
		return;
	}
	host.closeDialogs();
	if (failure) {
		host.setStatus(t("status.radiusLoginFailed", { error: failure.message }), "error");
		return;
	}
	host.setStatus(t("status.radiusSignedIn"), "success");
	await runShare(host, row.file, "radius");
}

/** The callbacks pi's login uses; the signal cancels the browser wait / device poll. */
function radiusLoginInteraction(host: FlowHost, controller: AbortController): RadiusLoginInteraction {
	return {
		signal: controller.signal,
		prompt: (prompt) => promptRadiusLogin(host, prompt, controller),
		notify: (event) => notifyRadiusLogin(host, event, controller),
	};
}

/**
 * One pi sign-in prompt as a panel dialog: a menu for choices (browser / device
 * code), the shared input dialog for text / the API key. Esc aborts the login.
 */
function promptRadiusLogin(host: FlowHost, prompt: RadiusLoginPrompt, controller: AbortController): Promise<string> {
	return new Promise((resolve, reject) => {
		if (controller.signal.aborted || prompt.signal?.aborted) {
			reject(new Error("Login cancelled"));
			return;
		}
		let settled = false;
		const cleanup = (): void => {
			prompt.signal?.removeEventListener("abort", onPromptAbort);
			controller.signal.removeEventListener("abort", onLoginAbort);
		};
		/**
		 * `abortLogin` = 用户按 Esc / 取消：连同整次登录一起中止。
		 * pi 的 `manual_code` 提示和浏览器回调是竞速的：回调先到时它只会 abort 这条提示的
		 * `prompt.signal`，这时只关掉输入框、让登录继续走回调结果，绝不能中止 controller。
		 */
		const cancel = (abortLogin: boolean): void => {
			if (settled) return;
			settled = true;
			cleanup();
			host.closeDialogs();
			if (abortLogin) controller.abort();
			reject(new Error("Login cancelled"));
		};
		const onPromptAbort = (): void => cancel(false);
		const onLoginAbort = (): void => cancel(false);
		// 某些 pi 流程会用它自己的 signal 取消一个已被别的事件解决掉的提示。
		prompt.signal?.addEventListener("abort", onPromptAbort, { once: true });
		controller.signal.addEventListener("abort", onLoginAbort, { once: true });
		if (prompt.type === "select") {
			const options = prompt.options ?? [];
			// pi 的选项文案带括号说明（"(recommended)" 等），面板用自己的译文；不认识的 id 照旧用 pi 的。
			const labels = options.map((o) => radiusLoginMethodLabel(o.id));
			host.openMenu("share", {
				title: labels.some((label) => label !== undefined) ? radiusLoginMethodTitle() : prompt.message,
				items: options.map((o, i) => labels[i] ?? o.label),
				subject: dialogCloseHint(),
				closeOnQ: true,
				hints: radiusLoginHints(),
				onSelect: (i) => {
					if (settled) return;
					const option = options[i];
					if (!option) {
						cancel(true);
						return;
					}
					settled = true;
					cleanup();
					host.closeDialogs();
					resolve(option.id);
				},
				onCancel: () => cancel(true),
			});
			return;
		}
		const title =
			prompt.type === "secret"
				? radiusApiKeyTitle()
				: prompt.type === "manual_code"
					? radiusManualCodeTitle()
					: prompt.message;
		host.openPrompt("share", {
			// pi 的 API Key / 重定向地址提示是英文原文，面板用自己的译文。
			title,
			...(prompt.placeholder ? { placeholder: prompt.placeholder } : {}),
			hints: radiusPromptHints(),
			...(prompt.type === "secret" ? { validate: (value: string) => (value.trim() ? undefined : t("status.radiusApiKeyRequired")) } : {}),
			onSubmit: (value) => {
				if (settled) return;
				settled = true;
				cleanup();
				host.closeDialogs();
				resolve(value);
			},
			onCancel: () => cancel(true),
		});
	});
}

/**
 * Show what pi's sign-in reported: progress in the footer, the browser link on
 * the clipboard (the browser opens automatically, like /login does — no box
 * over the panel), the device code in a notice.
 * Closing the device-code notice cancels the login.
 */
function notifyRadiusLogin(host: FlowHost, event: RadiusLoginEvent, controller: AbortController): void {
	if (host.isDisposed() || controller.signal.aborted) return;
	if (event.type === "progress") {
		host.setStatus(event.message);
		return;
	}
	if (event.type === "auth_url") {
		// 浏览器登录不弹框：链接直接进剪贴板，footer 说明正在等浏览器（Esc 取消）。
		host.actions?.openUrl?.(event.url);
		void copyRadiusBrowserLink(host, event.url);
		return;
	}
	if (event.type === "device_code") {
		host.actions?.openUrl?.(event.verificationUri);
		const lines = [radiusDeviceCode(event.userCode), event.verificationUri];
		openRadiusNotice(host, controller, radiusDeviceTitle(), lines, `${event.userCode} ${event.verificationUri}`);
		return;
	}
	// info：pi 给一段说明和若干链接（Radius 目前不会走到这里，保持和 /login 一致）。
	const lines = [event.message, ...(event.links ?? []).map((link) => (link.label ? `${link.label}: ${link.url}` : link.url))];
	openRadiusNotice(host, controller, radiusLoginTitle(), lines, event.links?.[0]?.url);
}

/** The device-code / info notice: Esc cancels; `y` copies the code / link when there is one. */
function openRadiusNotice(host: FlowHost, controller: AbortController, title: string, lines: string[], copyText: string | undefined): void {
	host.openNotice("share", {
		title,
		lines,
		hints: radiusNoticeHints(copyText !== undefined),
		...(copyText !== undefined ? { onCopy: () => void copyRadiusNotice(host, copyText) } : {}),
		onClose: () => {
			host.closeDialogs();
			controller.abort();
		},
	});
}

/** `y` in the sign-in notice: the link / code goes to the clipboard, the notice stays open. */
async function copyRadiusNotice(host: FlowHost, text: string): Promise<void> {
	const copy = host.actions?.copyText;
	if (!copy) return;
	try {
		await copy(text);
		if (!host.isDisposed()) host.setStatus(t("status.copiedRadiusLink"), "success");
	} catch (err) {
		if (!host.isDisposed()) host.setStatus(t("status.copyFailed", { error: (err as Error).message }), "error");
	}
}

/**
 * Browser sign-in: the link goes to the clipboard (no box covers the panel),
 * the footer says what to do. A failing clipboard only changes the message —
 * the browser was already opened and may be all the user needs.
 */
async function copyRadiusBrowserLink(host: FlowHost, url: string): Promise<void> {
	const copy = host.actions?.copyText;
	let copied = false;
	if (copy) {
		try {
			await copy(url);
			copied = true;
		} catch {
			// 剪贴板不可用不挡住登录：footer 里给出完整链接。
		}
	}
	if (host.isDisposed()) return;
	host.setStatus(copied ? t("status.radiusBrowserLinkCopied") : t("status.radiusBrowserLink", { url }));
}

/** Upload, then put the viewer link on the clipboard (a long link may not fit the footer) and show it. */
async function runShare(host: FlowHost, file: string, destination: SessionShareDestination): Promise<void> {
	const share = host.actions?.shareSession;
	host.closeDialogs();
	if (!share) return;
	host.setStatus(t("status.sharing"));
	let result: ShareResult;
	try {
		result = await share(file, destination);
		if (host.isDisposed()) return;
	} catch (err) {
		if (host.isDisposed()) return;
		host.setStatus(t("status.shareFailed", { error: (err as Error).message }), "error");
		return;
	}
	const copy = host.actions?.copyText;
	try {
		if (!copy) throw new Error("no clipboard");
		await copy(result.url);
		if (host.isDisposed()) return;
		host.setStatus(t("status.shareUrlCopied", { url: result.url }), "success");
	} catch {
		if (host.isDisposed()) return;
		host.setStatus(t("status.shared", { url: result.url }), "success");
	}
}
