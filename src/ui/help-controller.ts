/**
 * Help overlay (`?`) coordinator: manages cursor / scroll clamping against the
 * rendered box geometry, executes the chosen binding on Enter or double-click,
 * and supplies its footer hints.
 *
 * 帮助弹窗控制器：管理光标与滚动夹取、鼠标命中区域、选中命令执行以及 footer 提示。
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import type { TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { labelsFor, matchesKeyId } from "../config/keys.ts";
import { t } from "../i18n/index.ts";
import type { ActionId, KeyHint, Keymap } from "../types.ts";
import { clamp } from "../utils/indices.ts";
import { boxCell, boxContains, centeredRect, type BoxRect } from "./frame.ts";
import type { PanelState } from "./state.ts";
import { buildHelpLines, compactKeys, helpBoxSize, helpEntryAtRow, helpViewport, overlayHelp, type HelpLine, type HelpOverlayProps } from "./widgets/help-overlay.ts";

export interface HelpControllerOptions {
	theme: Theme;
	state: PanelState;
	getKeymap: () => Keymap;
	getWidth: () => number;
	getHeight: () => number;
	isHelpKey: (data: string) => boolean;
	clearKeys: () => void;
	clearStatus: () => void;
	dispatch: (action: ActionId) => void;
	requestRender: () => void;
}

export class HelpController {
	/** 上一次绘制时帮助弹窗在屏幕上的位置（draw 里记）；鼠标命中只认这一份，没画过就点不到。 */
	private rect: BoxRect | undefined;

	constructor(private readonly o: HelpControllerOptions) {}

	get isOpen(): boolean {
		return this.o.state.helpOpen;
	}

	open(): void {
		this.o.clearKeys();
		this.o.clearStatus();
		this.o.state.helpOpen = true;
		this.o.state.helpCursor = 0;
		this.o.state.helpScroll = 0;
		this.o.requestRender();
	}

	close(): void {
		this.o.state.helpOpen = false;
		this.o.state.helpCursor = 0;
		this.o.state.helpScroll = 0;
		this.rect = undefined;
		this.o.clearKeys();
		this.o.requestRender();
	}

	handleInput(data: string): void {
		// 关闭：Esc、q，或用户绑定给 help 的那个键（默认 ?）。
		const closes = matchesKeyId(data, "escape") || matchesKeyId(data, "q") || this.o.isHelpKey(data);
		if (closes) {
			this.close();
			return;
		} else if (matchesKeyId(data, "j") || matchesKeyId(data, "down")) {
			this.o.state.helpCursor++;
		} else if (matchesKeyId(data, "k") || matchesKeyId(data, "up")) {
			this.o.state.helpCursor--;
		} else if (matchesKeyId(data, "return")) {
			this.activate();
			return;
		} else {
			return;
		}
		this.sync();
		this.o.requestRender();
	}

	/** 帮助：单击选中一条命令，双击执行（等价 Enter），滚轮按行数移动选中项。 */
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type === "wheel") {
			const rect = this.rect;
			if (rect && boxContains(rect, event.x, event.y)) {
				const count = this.entries().length;
				this.o.state.helpCursor = clamp(this.o.state.helpCursor + (event.wheelDelta ?? 0), 0, Math.max(0, count - 1));
				this.sync();
			}
		} else if (event.type === "click") {
			const rect = this.rect;
			const cell = rect ? boxCell(rect, event.x, event.y) : undefined;
			const entry = rect && cell ? helpEntryAtRow(this.props(), rect.width, rect.height, cell.row) : undefined;
			if (entry !== undefined) {
				this.o.state.helpCursor = entry;
				this.sync();
				if ((event.clickCount ?? 1) >= 2) this.activate(); // 双击 = Enter：关掉帮助再执行
			}
		} else {
			return undefined;
		}
		this.o.requestRender();
		return { handled: true };
	}

	draw(lines: string[], width: number): string[] {
		this.syncViewport(width, lines.length);
		// 记下这次画出来的位置（和 syncViewport 用同一份尺寸）：鼠标点按只认它。
		const size = helpBoxSize(width, lines.length);
		this.rect = centeredRect(width, lines.length, size.width, size.height);
		return overlayHelp(lines, this.props(), width);
	}

	hints(): KeyHint[] {
		return [
			["j/k/↑↓", t("hint.move")],
			["Enter", t("help.run")],
			[compactKeys([...new Set(["Esc", "q", ...labelsFor(this.o.getKeymap(), "global", "help")])]), t("hint.close")],
		];
	}

	/** 帮助弹窗的渲染 / 命中入参（光标和滚动位置都放在 PanelState 里）。 */
	private props(): HelpOverlayProps {
		return {
			keymap: this.o.getKeymap(),
			focus: this.o.state.focus,
			cursor: this.o.state.helpCursor,
			scroll: this.o.state.helpScroll,
			theme: this.o.theme,
		};
	}

	/** 帮助里可执行的命令，按下标选（分区标题、提示行和空白行都不参与）。 */
	private entries(): Extract<HelpLine, { kind: "binding" }>[] {
		return buildHelpLines(this.o.getKeymap(), this.o.state.focus).filter((line) => line.kind === "binding");
	}

	/** Enter（以及鼠标双击）：先关帮助再执行选中的命令。 */
	private activate(): void {
		this.sync();
		const entry = this.entries()[this.o.state.helpCursor];
		if (!entry) return;
		// 直接分发动作，不重放键位（搜索中的 n、自定义同键覆盖都不能改变所选命令）。
		// 先关帮助，确认框/输入框照常由原有 flow 打开；本次 Enter 不再交给新弹窗。
		this.close();
		this.o.dispatch(entry.action);
	}

	/** 按上一次渲染的尺寸夹取帮助的光标 / 滚动位置（按键和鼠标都从这里走）。 */
	private sync(): void {
		this.syncViewport(this.o.getWidth(), Math.max(8, this.o.getHeight()) - 1);
	}

	private syncViewport(width: number, height: number): void {
		const view = helpViewport(this.o.getKeymap(), this.o.state.focus, width, height, this.o.state.helpCursor, this.o.state.helpScroll);
		this.o.state.helpCursor = view.cursor;
		this.o.state.helpScroll = view.scroll;
	}
}
