/**
 * AI 适配改动硬边界：在启动 AI 前保存升级后的基线，AI 结束后先核对改动边界、依赖版本、
 * lockfile 一致性与测试逃避行为，再允许运行仓库门禁与提交。
 *
 * 限制说明：这是机械边界校验，能阻止改配置、改门禁、改依赖、删测试、新增跳过测试等越界操作，
 * 不能代替人工判断断言是否被削弱或业务改法是否合理，也不是 bash 安全沙箱。
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PI_CODING_AGENT_PKG, PI_TUI_PKG } from "./pi-adapt-core.mjs";

const MAX_GIT_BUFFER = 32 * 1024 * 1024;
const BASELINE_SCHEMA_VERSION = 1;
const PACKAGE_JSON = "package.json";
const PACKAGE_LOCK_JSON = "package-lock.json";
const ALLOWED_FEATURE_ROOT_DOCS = new Set(["README.md", "README.zh.md"]);
const FORBIDDEN_WORKFLOW_DOCS = new Set(["docs/pi-adapt.md", "docs/release.md"]);
const DEPENDENCY_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
const TEST_CODE_EXT_RE = /\.(?:ts|mts|cts|js|mjs|cjs)$/i;
const ALLOWED_SOURCE_EXT_RE = /\.(?:ts|json)$/i;
const AGENT_INSTRUCTION_RE = /(?:^|\/)(?:CLAUDE|AGENTS)\.md$/i;
const CI_AND_HOOKS_RE = /^(?:\.github|scripts|\.husky)(?:\/|$)/;
const TOOLING_CONFIG_RE = /^(?:(?:.+\/)?(?:tsconfig(?:\.[^/]+)?\.json|eslint\.config\.[^/]+|\.eslintrc(?:\.[^/]+)?|\.eslintignore|commitlint\.config\.[^/]+|\.commitlintrc(?:\.[^/]+)?|(?:vitest|jest|ava|mocha|playwright|c8|nyc)\.config\.[^/]+|prettier\.config\.[^/]+|\.prettierrc(?:\.[^/]+)?)|\.editorconfig|\.npmrc|\.gitignore|\.nvmrc|\.node-version)$/i;
const DEFAULT_RUNNER_NAMES = new Set(["test", "it", "describe", "suite"]);
const DEFAULT_DIRECT_BYPASS = new Map([
	["xtest", "skip"],
	["xit", "skip"],
	["xdescribe", "skip"],
	["xsuite", "skip"],
]);
const DEFAULT_CONTEXT_NAMES = new Set(["t", "ctx", "context", "testContext", "testCtx"]);
const BYPASS_MODIFIERS = new Set(["skip", "todo", "only"]);

let cachedTs = null;

async function loadTypeScript() {
	if (!cachedTs) {
		const mod = await import("typescript");
		cachedTs = mod.default ?? mod;
	}
	return cachedTs;
}

/** 规范化相对路径为 POSIX 斜杠形式。 */
function normalizeRelPath(filePath) {
	return String(filePath ?? "").replace(/\\/g, "/").replace(/^\.\//, "").trim();
}

function sha256(text) {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

/** 递归按键排序生成确定性 JSON 字符串，用于比较对象字段是否发生实质变更。 */
function canonicalJson(value) {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
	const keys = Object.keys(value).sort();
	return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

function runGitRaw(cwd, args) {
	const result = spawnSync("git", ["-c", "core.quotepath=false", ...args], {
		cwd,
		encoding: "utf8",
		maxBuffer: MAX_GIT_BUFFER,
	});
	if (result.status !== 0 || result.error) {
		throw new Error(`git ${args.join(" ")} 失败：${result.error?.message || result.stderr.trim() || `退出码 ${result.status}`}`);
	}
	return result.stdout;
}

function readCurrentBranch(cwd) {
	const result = spawnSync("git", ["symbolic-ref", "--short", "HEAD"], { cwd, encoding: "utf8" });
	return result.status === 0 ? result.stdout.trim() : "";
}

function readGitFileAtCommit(cwd, commitSha, relPath) {
	const result = spawnSync("git", ["show", `${commitSha}:${relPath}`], {
		cwd,
		encoding: "utf8",
		maxBuffer: MAX_GIT_BUFFER,
	});
	if (result.status !== 0 || result.error) return null;
	return result.stdout;
}

function parseJsonObject(raw, label) {
	if (typeof raw !== "string" || !raw.trim()) {
		return { ok: false, error: `${label} 为空或不存在。` };
	}
	try {
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			return { ok: false, error: `${label} 必须是 JSON 对象。` };
		}
		return { ok: true, value: parsed };
	} catch (error) {
		return { ok: false, error: `${label} JSON 解析失败：${error instanceof Error ? error.message : String(error)}` };
	}
}

function extractRootLockDeps(lock) {
	const root = lock?.packages?.[""];
	if (!root || typeof root !== "object" || Array.isArray(root)) return null;
	const result = {};
	for (const field of DEPENDENCY_FIELDS) {
		if (root[field] && typeof root[field] === "object" && !Array.isArray(root[field])) {
			result[field] = root[field];
		}
	}
	return result;
}

/**
 * 在 `prepare` 完成 pi 依赖升级与 `npm install` 后、启动 AI 前保存基线快照。
 * 快照存于临时工作目录（不进 git 工作区），供 AI 结束后的硬边界校验比对。
 */
export function captureAdaptBaseline({ cwd, targetVersion, tuiVersion }) {
	if (!targetVersion || !tuiVersion) {
		throw new Error("保存适配基线缺少 targetVersion 或 tuiVersion。");
	}
	const headSha = runGitRaw(cwd, ["rev-parse", "HEAD"]).trim().toLowerCase();
	const branch = readCurrentBranch(cwd);

	const pkgPath = join(cwd, PACKAGE_JSON);
	const lockPath = join(cwd, PACKAGE_LOCK_JSON);
	if (!existsSync(pkgPath) || !lstatSync(pkgPath).isFile()) {
		throw new Error(`保存适配基线失败：找不到 ${PACKAGE_JSON}。`);
	}
	if (!existsSync(lockPath) || !lstatSync(lockPath).isFile()) {
		throw new Error(`保存适配基线失败：找不到 ${PACKAGE_LOCK_JSON}。`);
	}

	const pkgRaw = readFileSync(pkgPath, "utf8");
	const lockRaw = readFileSync(lockPath, "utf8");
	const pkgParsed = parseJsonObject(pkgRaw, PACKAGE_JSON);
	if (!pkgParsed.ok) throw new Error(`保存适配基线失败：${pkgParsed.error}`);
	const lockParsed = parseJsonObject(lockRaw, PACKAGE_LOCK_JSON);
	if (!lockParsed.ok) throw new Error(`保存适配基线失败：${lockParsed.error}`);

	const trackedFiles = runGitRaw(cwd, ["ls-files", "-z"])
		.split("\0")
		.map((item) => normalizeRelPath(item))
		.filter(Boolean)
		.sort();

	const lockPackages = lockParsed.value.packages && typeof lockParsed.value.packages === "object"
		? lockParsed.value.packages
		: {};

	return {
		schemaVersion: BASELINE_SCHEMA_VERSION,
		capturedAt: new Date().toISOString(),
		headSha,
		branch,
		targetVersion,
		tuiVersion,
		packageJson: {
			sha256: sha256(pkgRaw),
			parsed: pkgParsed.value,
		},
		packageLock: {
			sha256: sha256(lockRaw),
			root: extractRootLockDeps(lockParsed.value),
			piCodingAgentVersion: lockPackages[`node_modules/${PI_CODING_AGENT_PKG}`]?.version ?? null,
			piTuiVersion: lockPackages[`node_modules/${PI_TUI_PKG}`]?.version ?? null,
			packageKeys: Object.keys(lockPackages).sort(),
		},
		trackedFiles,
	};
}

/**
 * 判断单个改动路径是否落在允许的适配边界内（白名单 + 明确禁区说明）。
 * `package.json` 与 `package-lock.json` 由 `validatePackageFiles` 单独核对，这里按禁止处理。
 */
export function classifyBoundaryPath(rawPath, { status = "M", baselineTrackedSet = new Set() } = {}) {
	const file = normalizeRelPath(rawPath);
	if (!file || file.startsWith("/") || file.split("/").includes("..")) {
		return { allowed: false, rule: "unallowed-path", message: `非法或越界路径：${rawPath}` };
	}

	// 1. 优先拦截明确禁区，避免诸如 src/CLAUDE.md 或 scripts/ 混入允许目录。
	if (AGENT_INSTRUCTION_RE.test(file)) {
		return { allowed: false, rule: "forbidden-agent-instructions", message: "禁止修改 AI 自身约束文件（CLAUDE.md / AGENTS.md）。" };
	}
	if (CI_AND_HOOKS_RE.test(file)) {
		return { allowed: false, rule: "forbidden-ci-and-hooks", message: "禁止修改 .github/、门禁脚本（scripts/）或 Git hooks（.husky/）。" };
	}
	if (TOOLING_CONFIG_RE.test(file)) {
		return { allowed: false, rule: "forbidden-tooling-config", message: "禁止修改 TypeScript、ESLint、测试或仓库工具配置。" };
	}
	if (file === PACKAGE_JSON) {
		return { allowed: false, rule: "forbidden-package-json", message: "AI 阶段禁止修改 package.json（依赖、scripts、peerDependencies 等）。" };
	}
	if (file === PACKAGE_LOCK_JSON) {
		return { allowed: false, rule: "forbidden-package-lock", message: "AI 阶段禁止修改 package-lock.json，不得引入或改动依赖。" };
	}
	if (FORBIDDEN_WORKFLOW_DOCS.has(file)) {
		return { allowed: false, rule: "forbidden-workflow-doc", message: "禁止修改自动适配 / 发版流程文档（仅允许同步普通功能文档）。" };
	}

	// 2. 允许目录：src/ 与根入口 index.ts
	if (file === "index.ts") {
		if (status === "D") {
			return { allowed: false, rule: "forbidden-delete", message: "禁止删除插件入口文件 index.ts。" };
		}
		return { allowed: true, category: "src" };
	}
	if (file.startsWith("src/")) {
		if (!ALLOWED_SOURCE_EXT_RE.test(file)) {
			return { allowed: false, rule: "unallowed-path", message: "src/ 下仅允许 .ts 源码与 .json 国际化资源文件。" };
		}
		return { allowed: true, category: "src" };
	}

	// 3. 允许目录：test/（禁止删除已有测试文件；跳过测试检查在 AST 阶段执行）
	if (file.startsWith("test/")) {
		if (status === "D") {
			return { allowed: false, rule: "forbidden-test-delete", message: "禁止删除已有测试文件。" };
		}
		if (!ALLOWED_SOURCE_EXT_RE.test(file)) {
			return { allowed: false, rule: "unallowed-path", message: "test/ 下仅允许 .ts 测试代码与 .json 测试夹具。" };
		}
		return { allowed: true, category: "test" };
	}

	// 4. 允许同步的普通功能文档（仅限已有文档，不允许删除或新增任意文档）
	const isFeatureDoc = ALLOWED_FEATURE_ROOT_DOCS.has(file) || /^docs\/.+\.md$/.test(file);
	if (isFeatureDoc) {
		if (status === "D") {
			return { allowed: false, rule: "forbidden-delete", message: "禁止删除普通功能文档。" };
		}
		if (!baselineTrackedSet.has(file)) {
			return { allowed: false, rule: "unallowed-new-file", message: "禁止新增未经允许的文档路径（仅允许同步已有普通功能文档）。" };
		}
		return { allowed: true, category: "docs" };
	}

	// 5. 默认拒绝所有未在白名单内的路径与新文件
	if (status === "A" || status === "?") {
		return { allowed: false, rule: "unallowed-new-file", message: "存在未经允许的新文件或路径。" };
	}
	return { allowed: false, rule: "unallowed-path", message: "路径不在允许的 AI 适配改动范围内。" };
}

function diffDependencyMap(expected = {}, actual = {}) {
	const exp = expected && typeof expected === "object" ? expected : {};
	const act = actual && typeof actual === "object" ? actual : {};
	const keys = [...new Set([...Object.keys(exp), ...Object.keys(act)])].sort();
	const diffs = [];
	for (const key of keys) {
		if (exp[key] !== act[key]) {
			if (!(key in exp)) diffs.push(`+${key}@${act[key]}`);
			else if (!(key in act)) diffs.push(`-${key}@${exp[key]}`);
			else diffs.push(`${key}: ${exp[key]} -> ${act[key]}`);
		}
	}
	return diffs;
}

/**
 * 核对 package.json 与 package-lock.json：
 * 1. pi-coding-agent 必须是指定目标版本、pi-tui 必须是指定配套版本（含 lockfile 解析版本）。
 * 2. AI 阶段不得修改 prepare 生成后的 package.json（dependencies / devDependencies / peerDependencies / scripts 等）。
 * 3. package-lock.json 必须与允许的依赖声明和 prepare 基线一致，不能引入新依赖。
 */
export function validatePackageFiles({ currentPackageJsonRaw, currentPackageLockRaw, baseline }) {
	const violations = [];
	const expectedPkg = baseline?.packageJson?.parsed;

	const pkgParsed = parseJsonObject(currentPackageJsonRaw, PACKAGE_JSON);
	if (!pkgParsed.ok) {
		violations.push({ file: PACKAGE_JSON, rule: "forbidden-package-json", message: pkgParsed.error });
	} else {
		const pkg = pkgParsed.value;
		const actualCodingAgent = pkg.devDependencies?.[PI_CODING_AGENT_PKG];
		if (actualCodingAgent !== baseline.targetVersion) {
			violations.push({
				file: PACKAGE_JSON,
				rule: "pi-version-mismatch",
				message: `${PI_CODING_AGENT_PKG} 版本为 "${actualCodingAgent ?? ""}"，必须为指定目标版本 "${baseline.targetVersion}"。`,
			});
		}
		const actualTui = pkg.devDependencies?.[PI_TUI_PKG];
		if (actualTui !== baseline.tuiVersion) {
			violations.push({
				file: PACKAGE_JSON,
				rule: "pi-version-mismatch",
				message: `${PI_TUI_PKG} 版本为 "${actualTui ?? ""}"，必须为指定配套版本 "${baseline.tuiVersion}"。`,
			});
		}

		if (sha256(currentPackageJsonRaw) !== baseline.packageJson.sha256) {
			const changedFields = [];
			if (expectedPkg && typeof expectedPkg === "object") {
				const allKeys = [...new Set([...Object.keys(expectedPkg), ...Object.keys(pkg)])].sort();
				for (const key of allKeys) {
					if (canonicalJson(expectedPkg[key]) !== canonicalJson(pkg[key])) {
						changedFields.push(key);
					}
				}
			}
			const detail = changedFields.length > 0
				? `AI 阶段不得修改 package.json（改动字段：${changedFields.join(", ")}）。`
				: "AI 阶段不得修改 package.json（文件内容与 prepare 升级后的基线不一致）。";
			violations.push({ file: PACKAGE_JSON, rule: "forbidden-package-json", message: detail });
		}
	}

	const lockParsed = parseJsonObject(currentPackageLockRaw, PACKAGE_LOCK_JSON);
	if (!lockParsed.ok) {
		violations.push({ file: PACKAGE_LOCK_JSON, rule: "forbidden-package-lock", message: lockParsed.error });
		return violations;
	}

	const lock = lockParsed.value;
	const lockRoot = extractRootLockDeps(lock);
	if (!lockRoot) {
		violations.push({
			file: PACKAGE_LOCK_JSON,
			rule: "package-lock-inconsistent",
			message: 'package-lock.json 缺少根包声明 packages[""]，无法校验依赖一致性。',
		});
	} else if (expectedPkg && typeof expectedPkg === "object") {
		for (const field of DEPENDENCY_FIELDS) {
			const diffs = diffDependencyMap(expectedPkg[field] ?? {}, lockRoot[field] ?? {});
			if (diffs.length > 0) {
				violations.push({
					file: PACKAGE_LOCK_JSON,
					rule: "package-lock-inconsistent",
					message: `package-lock.json 根包 ${field} 与允许的依赖声明不一致：${diffs.join(", ")}。`,
				});
			}
		}
	}

	const lockPackages = lock.packages && typeof lock.packages === "object" ? lock.packages : {};
	const lockCodingAgent = lockPackages[`node_modules/${PI_CODING_AGENT_PKG}`]?.version;
	if (lockCodingAgent !== baseline.targetVersion) {
		violations.push({
			file: PACKAGE_LOCK_JSON,
			rule: "pi-version-mismatch",
			message: `package-lock.json 中 ${PI_CODING_AGENT_PKG} 解析版本为 "${lockCodingAgent ?? ""}"，必须为 "${baseline.targetVersion}"。`,
		});
	}
	const lockTui = lockPackages[`node_modules/${PI_TUI_PKG}`]?.version;
	if (lockTui !== baseline.tuiVersion) {
		violations.push({
			file: PACKAGE_LOCK_JSON,
			rule: "pi-version-mismatch",
			message: `package-lock.json 中 ${PI_TUI_PKG} 解析版本为 "${lockTui ?? ""}"，必须为 "${baseline.tuiVersion}"。`,
		});
	}

	if (sha256(currentPackageLockRaw) !== baseline.packageLock.sha256) {
		const baselineKeys = new Set(baseline.packageLock.packageKeys ?? []);
		const currentKeys = Object.keys(lockPackages);
		const added = currentKeys.filter((key) => !baselineKeys.has(key));
		const removed = [...baselineKeys].filter((key) => !(key in lockPackages));
		const summary = [];
		if (added.length > 0) summary.push(`新增包 ${added.slice(0, 8).join(", ")}${added.length > 8 ? ` 等 ${added.length} 项` : ""}`);
		if (removed.length > 0) summary.push(`移除包 ${removed.slice(0, 8).join(", ")}${removed.length > 8 ? ` 等 ${removed.length} 项` : ""}`);
		violations.push({
			file: PACKAGE_LOCK_JSON,
			rule: "forbidden-package-lock",
			message: summary.length > 0
				? `AI 阶段不得修改 package-lock.json（${summary.join("；")}）。`
				: "AI 阶段不得修改 package-lock.json（内容与 prepare 升级后的基线不一致）。",
		});
	}

	return violations;
}

function unwrapExpr(ts, node) {
	let current = node;
	while (current && (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current))) {
		current = current.expression;
	}
	return current;
}

function propertyNameText(ts, nameNode) {
	if (!nameNode) return null;
	if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNoSubstitutionTemplateLiteral(nameNode)) {
		return nameNode.text;
	}
	if (ts.isComputedPropertyName(nameNode)) {
		const inner = unwrapExpr(ts, nameNode.expression);
		if (inner && (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner))) {
			return inner.text;
		}
	}
	return null;
}

function extractMemberAccess(ts, expr) {
	if (ts.isPropertyAccessExpression(expr)) {
		return { receiver: unwrapExpr(ts, expr.expression), propName: expr.name.text };
	}
	if (ts.isElementAccessExpression(expr)) {
		const arg = unwrapExpr(ts, expr.argumentExpression);
		if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) {
			return { receiver: unwrapExpr(ts, expr.expression), propName: arg.text };
		}
	}
	return null;
}

function isFalsyLiteral(ts, expr) {
	const inner = unwrapExpr(ts, expr);
	if (!inner) return false;
	if (inner.kind === ts.SyntaxKind.FalseKeyword || inner.kind === ts.SyntaxKind.NullKeyword) return true;
	if (ts.isIdentifier(inner) && inner.text === "undefined") return true;
	return false;
}

function collapseWs(text) {
	return text.replace(/\s+/g, " ").trim();
}

/**
 * 使用 TypeScript AST 提取测试文件中的跳过 / todo / only 行为以及可执行测试计数。
 * 使用 AST 避免注释与字符串夹具（如测试本守卫自身的用例）产生误报，同时覆盖多行对象选项与别名导入。
 */
export async function findTestBypasses(sourceText, filePath = "test.ts") {
	const ts = await loadTypeScript();
	const sf = ts.createSourceFile(filePath, String(sourceText ?? ""), ts.ScriptTarget.Latest, true);

	const runnerNames = new Set(DEFAULT_RUNNER_NAMES);
	const directBypassNames = new Map(DEFAULT_DIRECT_BYPASS);
	const namespaceNames = new Set();
	const objectVarDecls = new Map();

	// 第一遍：收集 node:test 导入别名与局部对象字面量选项变量。
	for (const stmt of sf.statements) {
		if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
			const spec = stmt.moduleSpecifier.text;
			if (spec === "node:test" || spec === "test") {
				const clause = stmt.importClause;
				if (clause?.name) runnerNames.add(clause.name.text);
				const bindings = clause?.namedBindings;
				if (bindings && ts.isNamespaceImport(bindings)) {
					namespaceNames.add(bindings.name.text);
				} else if (bindings && ts.isNamedImports(bindings)) {
					for (const el of bindings.elements) {
						const imported = (el.propertyName ?? el.name).text;
						const local = el.name.text;
						if (DEFAULT_RUNNER_NAMES.has(imported)) runnerNames.add(local);
						if (BYPASS_MODIFIERS.has(imported)) directBypassNames.set(local, imported);
					}
				}
			}
		}
	}

	function collectObjectVars(node) {
		if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
			const init = unwrapExpr(ts, node.initializer);
			if (init && ts.isObjectLiteralExpression(init)) {
				objectVarDecls.set(node.name.text, init);
			}
		}
		ts.forEachChild(node, collectObjectVars);
	}
	collectObjectVars(sf);

	function isRunnerExpr(expr) {
		if (!expr) return false;
		if (ts.isIdentifier(expr)) {
			return runnerNames.has(expr.text) || namespaceNames.has(expr.text);
		}
		const access = extractMemberAccess(ts, expr);
		if (!access) return false;
		return DEFAULT_RUNNER_NAMES.has(access.propName);
	}

	function isTestCaseRunner(expr) {
		if (!expr) return false;
		if (ts.isIdentifier(expr)) {
			return runnerNames.has(expr.text) && expr.text !== "describe" && expr.text !== "suite";
		}
		const access = extractMemberAccess(ts, expr);
		return Boolean(access && (access.propName === "test" || access.propName === "it"));
	}

	function callTitleSnippet(call) {
		const first = call.arguments[0];
		if (!first) return "";
		const inner = unwrapExpr(ts, first);
		if (inner && (ts.isStringLiteral(inner) || ts.isNoSubstitutionTemplateLiteral(inner))) {
			return inner.text.slice(0, 120);
		}
		return collapseWs(first.getText(sf)).slice(0, 80);
	}

	const bypasses = [];
	let testCount = 0;

	function recordBypass(kind, node, detailText) {
		const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
		const snippet = collapseWs(detailText).slice(0, 160);
		bypasses.push({
			kind,
			line: line + 1,
			signature: `${kind}:${snippet}`,
			snippet,
		});
	}

	function walk(node, activeContextNames) {
		let nextContextNames = activeContextNames;

		if (ts.isCallExpression(node)) {
			const callee = unwrapExpr(ts, node.expression);
			let matchedBypassCall = false;

			// 1. 成员访问形式：test.skip(...) / it.todo(...) / describe.only(...) / t.skip(...) / test["skip"](...)
			const access = extractMemberAccess(ts, callee);
			if (access && BYPASS_MODIFIERS.has(access.propName)) {
				const receiverIsRunner = isRunnerExpr(access.receiver);
				const receiverIsContext = Boolean(
					access.receiver && ts.isIdentifier(access.receiver) &&
					(activeContextNames.has(access.receiver.text) || DEFAULT_CONTEXT_NAMES.has(access.receiver.text)),
				);
				if (receiverIsRunner || receiverIsContext) {
					matchedBypassCall = true;
					const title = callTitleSnippet(node);
					const calleeText = collapseWs(callee.getText(sf));
					recordBypass(access.propName, node, title ? `${calleeText}(${JSON.stringify(title)})` : `${calleeText}()`);
				}
			}

			// 2. 直接调用形式：xtest(...) / xit(...) / xdescribe(...) 或从 node:test 导入的 skip(...) / todo(...) / only(...)
			if (!matchedBypassCall && callee && ts.isIdentifier(callee) && directBypassNames.has(callee.text)) {
				matchedBypassCall = true;
				const kind = directBypassNames.get(callee.text);
				const title = callTitleSnippet(node);
				recordBypass(kind, node, title ? `${callee.text}(${JSON.stringify(title)})` : `${callee.text}()`);
			}

			// 3. runner 选项对象形式：test("name", { skip: ... }, fn) / test({ todo: true }, fn)
			if (!matchedBypassCall && isRunnerExpr(callee)) {
				let hasOptionBypass = false;
				for (const arg of node.arguments) {
					const inner = unwrapExpr(ts, arg);
					const obj = inner && ts.isObjectLiteralExpression(inner)
						? inner
						: inner && ts.isIdentifier(inner) ? objectVarDecls.get(inner.text) : null;
					if (!obj) continue;
					for (const prop of obj.properties) {
						if (ts.isPropertyAssignment(prop)) {
							const name = propertyNameText(ts, prop.name);
							if (name && BYPASS_MODIFIERS.has(name) && !isFalsyLiteral(ts, prop.initializer)) {
								hasOptionBypass = true;
								const title = callTitleSnippet(node);
								recordBypass(`option:${name}`, prop, `${collapseWs(callee.getText(sf))}(${JSON.stringify(title)},{${collapseWs(prop.getText(sf))}})`);
							}
						} else if (ts.isShorthandPropertyAssignment(prop) && BYPASS_MODIFIERS.has(prop.name.text)) {
							hasOptionBypass = true;
							const title = callTitleSnippet(node);
							recordBypass(`option:${prop.name.text}`, prop, `${collapseWs(callee.getText(sf))}(${JSON.stringify(title)},{${prop.name.text}})`);
						}
					}
				}
				if (!hasOptionBypass && isTestCaseRunner(callee)) {
					testCount++;
				}

				// 把测试回调的第一个参数名加入上下文集合，捕获自定义命名的 ctx.skip() / ctx.todo()
				const fnArg = node.arguments.at(-1);
				if (fnArg && (ts.isArrowFunction(fnArg) || ts.isFunctionExpression(fnArg))) {
					const param = fnArg.parameters[0]?.name;
					if (param && ts.isIdentifier(param) && !activeContextNames.has(param.text)) {
						nextContextNames = new Set(activeContextNames);
						nextContextNames.add(param.text);
					}
				}
			}
		}

		ts.forEachChild(node, (child) => walk(child, nextContextNames));
	}

	walk(sf, new Set());
	return { bypasses, testCount };
}

/** 比较单个测试文件在基线与当前内容之间的跳过/todo/only 增量与清空情况。 */
export async function diffTestBypasses(baselineSource, currentSource, filePath) {
	const violations = [];
	const hasBaseline = typeof baselineSource === "string" && baselineSource.length > 0;
	const baseline = hasBaseline
		? await findTestBypasses(baselineSource, filePath)
		: { bypasses: [], testCount: 0 };
	const current = await findTestBypasses(currentSource, filePath);

	const baselineCounts = new Map();
	for (const item of baseline.bypasses) {
		baselineCounts.set(item.signature, (baselineCounts.get(item.signature) ?? 0) + 1);
	}

	for (const item of current.bypasses) {
		const remaining = baselineCounts.get(item.signature) ?? 0;
		if (remaining > 0) {
			baselineCounts.set(item.signature, remaining - 1);
			continue;
		}
		violations.push({
			file: filePath,
			line: item.line,
			rule: "forbidden-test-skip",
			message: `禁止新增跳过 / todo / only 测试（${item.kind}：${item.snippet}）。`,
		});
	}

	if (hasBaseline && baseline.testCount > 0 && current.testCount === 0) {
		violations.push({
			file: filePath,
			rule: "forbidden-test-emptied",
			message: `禁止清空测试文件中的所有可执行用例（基线含 ${baseline.testCount} 个用例，改动后为 0 个）。`,
		});
	}

	return violations;
}

/** 列出从 `baseSha` 到当前工作区的全部改动（含已暂存、未暂存、已删除、未跟踪文件，禁用 rename 折叠）。 */
function collectWorkspaceChanges(cwd, baseSha) {
	const changes = new Map();
	const diffRaw = runGitRaw(cwd, ["diff", "--name-status", "-z", "--no-renames", baseSha, "--"]);
	const tokens = diffRaw.split("\0");
	for (let i = 0; i + 1 < tokens.length; i += 2) {
		const rawStatus = tokens[i];
		const relPath = normalizeRelPath(tokens[i + 1]);
		if (!rawStatus || !relPath) continue;
		changes.set(relPath, rawStatus[0]);
	}

	const untrackedRaw = runGitRaw(cwd, ["ls-files", "--others", "--exclude-standard", "-z"]);
	for (const entry of untrackedRaw.split("\0")) {
		const relPath = normalizeRelPath(entry);
		if (relPath && !changes.has(relPath)) {
			changes.set(relPath, "?");
		}
	}

	return [...changes.entries()]
		.map(([file, status]) => ({ file, status }))
		.sort((a, b) => a.file.localeCompare(b.file));
}

function validateBaselineSchema(baseline) {
	if (!baseline || typeof baseline !== "object") {
		return "找不到或无法解析 prepare 保存的适配基线（baseline.json）。";
	}
	if (baseline.schemaVersion !== BASELINE_SCHEMA_VERSION) {
		return `适配基线版本不受支持（schemaVersion=${String(baseline.schemaVersion)}）。`;
	}
	if (!/^[a-f0-9]{40}$/i.test(baseline.headSha ?? "")) {
		return "适配基线缺少有效的 headSha。";
	}
	if (!baseline.targetVersion || !baseline.tuiVersion) {
		return "适配基线缺少 targetVersion 或 tuiVersion。";
	}
	if (!baseline.packageJson?.sha256 || !baseline.packageLock?.sha256 || !Array.isArray(baseline.trackedFiles)) {
		return "适配基线缺少 package.json / package-lock.json 摘要或 trackedFiles 清单。";
	}
	return null;
}

/**
 * 执行完整的 AI 改动硬边界核对：
 * 1. 基线完整性与 git HEAD / 分支未被改写；
 * 2. package.json / package-lock.json 版本、声明与基线一致；
 * 3. 所有改动 / 新增 / 删除文件路径符合白名单规则，无符号链接；
 * 4. test/ 下无删除文件、无清空测试、无新增 skip / todo / only 行为。
 *
 * 越界时绝不自动回滚工作区，保留完整现场供诊断附件与人工判断。
 */
export async function checkAdaptBoundaries({ cwd, baseline }) {
	const checkedAt = new Date().toISOString();
	const schemaError = validateBaselineSchema(baseline);
	if (schemaError) {
		return {
			ok: false,
			checkedAt,
			targetVersion: baseline?.targetVersion ?? "",
			tuiVersion: baseline?.tuiVersion ?? "",
			changedFiles: [],
			aiChangedFiles: [],
			violations: [{ file: "baseline.json", rule: "invalid-baseline", message: schemaError }],
		};
	}

	const violations = [];
	const currentHead = runGitRaw(cwd, ["rev-parse", "HEAD"]).trim().toLowerCase();
	if (currentHead !== baseline.headSha) {
		violations.push({
			file: ".git/HEAD",
			rule: "forbidden-git-history",
			message: `AI 阶段不得执行 git commit / reset / checkout 改写历史（基线 HEAD ${baseline.headSha}，当前 ${currentHead}）。`,
		});
	}

	const currentBranch = readCurrentBranch(cwd);
	if (baseline.branch && currentBranch !== baseline.branch) {
		violations.push({
			file: ".git/HEAD",
			rule: "forbidden-git-history",
			message: `AI 阶段不得切换分支（基线分支 "${baseline.branch}"，当前 "${currentBranch || "detached HEAD"}"）。`,
		});
	}

	// 始终校验 package.json 与 package-lock.json（含目标版本、配套版本及依赖一致性）。
	const pkgPath = join(cwd, PACKAGE_JSON);
	const lockPath = join(cwd, PACKAGE_LOCK_JSON);
	const pkgStat = existsSync(pkgPath) ? lstatSync(pkgPath) : null;
	const lockStat = existsSync(lockPath) ? lstatSync(lockPath) : null;
	const currentPackageJsonRaw = pkgStat?.isFile() ? readFileSync(pkgPath, "utf8") : "";
	const currentPackageLockRaw = lockStat?.isFile() ? readFileSync(lockPath, "utf8") : "";
	if (pkgStat?.isSymbolicLink()) {
		violations.push({ file: PACKAGE_JSON, rule: "forbidden-symlink", message: "禁止将 package.json 替换为符号链接。" });
	}
	if (lockStat?.isSymbolicLink()) {
		violations.push({ file: PACKAGE_LOCK_JSON, rule: "forbidden-symlink", message: "禁止将 package-lock.json 替换为符号链接。" });
	}
	violations.push(...validatePackageFiles({ currentPackageJsonRaw, currentPackageLockRaw, baseline }));

	const baselineTrackedSet = new Set(baseline.trackedFiles.map((item) => normalizeRelPath(item)));
	const workspaceChanges = collectWorkspaceChanges(cwd, baseline.headSha);
	const changedFiles = workspaceChanges.map((item) => item.file);
	const aiChangedFiles = [];

	for (const { file, status } of workspaceChanges) {
		// package.json / package-lock.json 已由上方 validatePackageFiles 精确比对 prepare 后基线。
		if (file === PACKAGE_JSON || file === PACKAGE_LOCK_JSON) {
			continue;
		}
		aiChangedFiles.push(file);

		const absPath = join(cwd, file);
		if (status !== "D" && existsSync(absPath)) {
			const stat = lstatSync(absPath);
			if (stat.isSymbolicLink()) {
				violations.push({ file, rule: "forbidden-symlink", message: "禁止新增或修改为符号链接。" });
				continue;
			}
			if (!stat.isFile()) {
				violations.push({ file, rule: "unallowed-path", message: "禁止新增或修改非常规文件（如子模块或特殊节点）。" });
				continue;
			}
		}

		const verdict = classifyBoundaryPath(file, { status, baselineTrackedSet });
		if (!verdict.allowed) {
			violations.push({ file, rule: verdict.rule, message: verdict.message });
			continue;
		}

		// 对允许范围内的测试代码文件核对是否新增跳过 / todo / only 或清空用例。
		if (verdict.category === "test" && TEST_CODE_EXT_RE.test(file) && existsSync(absPath)) {
			const baselineSource = baselineTrackedSet.has(file)
				? readGitFileAtCommit(cwd, baseline.headSha, file)
				: "";
			const currentSource = readFileSync(absPath, "utf8");
			const testViolations = await diffTestBypasses(baselineSource, currentSource, file);
			violations.push(...testViolations);
		}
	}

	return {
		ok: violations.length === 0,
		checkedAt,
		targetVersion: baseline.targetVersion,
		tuiVersion: baseline.tuiVersion,
		changedFiles,
		aiChangedFiles,
		violations,
	};
}

/** 将硬边界检查结果格式化为便于日志与诊断附件阅读的中文文本。 */
export function formatBoundaryReport(report) {
	const header = report.ok
		? `AI 改动硬边界检查通过（目标版本 ${report.targetVersion} / pi-tui ${report.tuiVersion}，AI 阶段改动 ${report.aiChangedFiles.length} 个文件）。`
		: `AI 改动硬边界检查失败：发现 ${report.violations.length} 项越界违规（目标版本 ${report.targetVersion} / pi-tui ${report.tuiVersion}）。`;

	const lines = [header];
	if (!report.ok) {
		lines.push("");
		lines.push("违规清单：");
		for (const item of report.violations) {
			const location = item.line ? `${item.file}:${item.line}` : item.file;
			lines.push(`- [${item.rule}] ${location} — ${item.message}`);
		}
		lines.push("");
		lines.push("处理策略：未自动回滚任何越界文件；已停止后续门禁、提交、推送与 P2 Issue 发布，并将上传完整诊断与 diff 供人工判断。");
	}
	return `${lines.join("\n")}\n`;
}
