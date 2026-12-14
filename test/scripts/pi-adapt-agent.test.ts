import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { buildAgentEnv } from "../../scripts/pi-adapt-core.mjs";

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL("../../", import.meta.url));

/** 只读模型目录，不发送模型请求；验证包的真实 CLI 与内置 DeepSeek 元数据。 */
test("pi-adapt agent: installed pi CLI lists supported official DeepSeek models offline", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-adapt-cli-test-"));
	try {
		const piDir = join(root, "node_modules", "@earendil-works", "pi-coding-agent");
		const pkg = JSON.parse(readFileSync(join(piDir, "package.json"), "utf8"));
		const result = await execFileAsync(process.execPath, [
			join(piDir, pkg.bin.pi), "--list-models", "deepseek", "--no-extensions",
			"--no-skills", "--no-prompt-templates", "--no-approve",
		], {
			cwd: root,
			env: { ...buildAgentEnv("deepseek", process.env), PI_CODING_AGENT_DIR: dir, DEEPSEEK_API_KEY: "mock-key" },
			timeout: 30000,
		});
		assert.match(result.stdout, /deepseek-flash/);
		assert.match(result.stdout, /deepseek-v4-pro/);
		assert.doesNotMatch(result.stdout + result.stderr, /mock-key/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/** 错误配置必须在启动 AI 前被拦截，不能尝试旧供应商或消耗模型额度。 */
test("pi-adapt run-agent: rejects missing credentials and stale model before starting AI", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-adapt-agent-test-"));
	try {
		const promptPath = join(dir, "prompt.md");
		writeFileSync(promptPath, "Do not run: invalid configuration.", "utf8");
		writeFileSync(join(dir, "state.json"), JSON.stringify({
			agent: "deepseek", model: "deepseek-flash", promptPath,
		}), "utf8");
		for (const config of [
			{ DEEPSEEK_API_KEY: "", PI_ADAPT_MODEL: "", expected: /未配置 DEEPSEEK_API_KEY/ },
			{ DEEPSEEK_API_KEY: "mock-key", PI_ADAPT_MODEL: "deepseek-v4.1-flash", expected: /不支持的 DeepSeek 模型/ },
		]) {
			await assert.rejects(execFileAsync(process.execPath, [join(root, "scripts", "pi-adapt.mjs"), "run-agent"], {
				cwd: root,
				env: {
					...process.env, PI_ADAPT_WORKDIR: dir, PI_ADAPT_AGENT: "deepseek",
					DEEPSEEK_API_KEY: config.DEEPSEEK_API_KEY, PI_ADAPT_MODEL: config.PI_ADAPT_MODEL,
				},
				timeout: 30000,
			}), (error: unknown) => {
				assert.ok(error instanceof Error && "stderr" in error && "stdout" in error);
				assert.match(String(error.stderr), config.expected);
				assert.doesNotMatch(String(error.stdout), /启动|执行完成/);
				assert.doesNotMatch(String(error.stdout) + String(error.stderr), /mock-key/);
				return true;
			});
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
