/**
 * External CLI invocation helpers shared by session actions (`trash`, `pi --export`, `gh`).
 *
 * 子进程统一禁用 shell / 关闭 stdin（防止抢占终端按键），并自带显式超时清理。
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

/** How to run an external program: the executable plus the arguments that go before ours. */
export interface CommandSpec {
	command: string;
	args: string[];
}

/** Overrides for the programs export / share spawn (tests pass `node fake.js`). */
export interface ExternalCommands {
	/** pi itself, for `pi --export` (default: the running pi, see `runningPi`). */
	pi?: CommandSpec;
	/** The GitHub CLI (default `gh`). */
	gh?: CommandSpec;
}

export interface RunResult {
	code: number | null;
	stdout: string;
	stderr: string;
	/** Could not be started (e.g. ENOENT), or was killed after the timeout. */
	error?: Error;
}

/**
 * The pi that is running this extension, as a command.
 *
 * 扩展 API 只有 AgentSession 上的 exportToHtml（只能导出当前会话），包的 exports 也只开放了
 * 入口，所以 HTML 走 pi 自己公开的 CLI：`pi --export <file> <out>`（和 pi 对任意会话文件导出
 * 用的是同一个 exportFromFile）。不用 PATH 上的 `pi`：Windows 上那是 pi.cmd，不开 shell 起不来，
 * 版本也可能和正在运行的不同。npm 安装时 argv[1] 是 cli.js，用同一个 node 跑它；Bun 编译的单文件里
 * 可执行文件本身就是 pi，argv[1] 是磁盘上不存在的虚拟路径。
 */
export function runningPi(): CommandSpec {
	const script = process.argv[1];
	if (script && existsSync(script)) {
		// tsx 这类加载器参数要带上；--inspect 会和父进程抢调试端口，去掉。
		const execArgs = process.execArgv.filter((arg) => !arg.startsWith("--inspect"));
		return { command: process.execPath, args: [...execArgs, script] };
	}
	return { command: process.execPath, args: [] };
}

/** Run a program to completion without a shell or a terminal (stdin closed, output captured). */
export function runCommand(spec: CommandSpec, args: string[], timeoutMs: number): Promise<RunResult> {
	return new Promise((done) => {
		let stdout = "";
		let stderr = "";
		let settled = false;
		const finish = (result: RunResult): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			done(result);
		};
		// stdin 必须关掉：子进程继承 pi 的终端会抢走按键。
		const child = spawn(spec.command, [...spec.args, ...args], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
		// 超时自己计时、结束时清掉：spawn 的 timeout 选项只在 exit 时清定时器，命令不存在（ENOENT）时
		// 没有 exit，定时器会白白挂满整个超时（gh 没装时进程多挂 60 秒，测试也因此多等一分钟）。
		const timer = setTimeout(() => child.kill(), timeoutMs);
		child.stdout.on("data", (chunk) => (stdout += String(chunk)));
		child.stderr.on("data", (chunk) => (stderr += String(chunk)));
		child.on("error", (error) => finish({ code: null, stdout, stderr, error }));
		child.on("close", (code, signal) => {
			const error = code === null ? new Error(`timed out or killed (${signal ?? "no exit code"})`) : undefined;
			finish(error ? { code, stdout, stderr, error } : { code, stdout, stderr });
		});
	});
}

/** First non-empty line of a program's complaint, without colors. */
export function firstLine(text: string): string {
	// 去掉 chalk 的颜色码（子进程不是终端时一般不会有，保险起见）。
	const plain = text.replace(/\x1b\[[0-9;]*m/g, "");
	return plain.split(/\r?\n/).find((line) => line.trim())?.trim() ?? "";
}
