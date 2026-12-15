export interface AdaptBaseline {
	schemaVersion: number;
	capturedAt: string;
	headSha: string;
	branch: string;
	targetVersion: string;
	tuiVersion: string;
	packageJson: {
		sha256: string;
		parsed: Record<string, unknown>;
	};
	packageLock: {
		sha256: string;
		root: Record<string, Record<string, string>> | null;
		piCodingAgentVersion: string | null;
		piTuiVersion: string | null;
		packageKeys: string[];
	};
	trackedFiles: string[];
}

export interface BoundaryViolation {
	file: string;
	rule: string;
	message: string;
	line?: number;
}

export interface BoundaryCheckReport {
	ok: boolean;
	checkedAt: string;
	targetVersion: string;
	tuiVersion: string;
	changedFiles: string[];
	aiChangedFiles: string[];
	violations: BoundaryViolation[];
}

export interface BoundaryPathVerdict {
	allowed: boolean;
	category?: "src" | "test" | "docs";
	rule?: string;
	message?: string;
}

export interface TestBypassOccurrence {
	kind: string;
	line: number;
	signature: string;
	snippet: string;
}

export function captureAdaptBaseline(input: {
	cwd: string;
	targetVersion: string;
	tuiVersion: string;
}): AdaptBaseline;

export function classifyBoundaryPath(
	rawPath: string,
	options?: {
		status?: string;
		baselineTrackedSet?: ReadonlySet<string>;
	},
): BoundaryPathVerdict;

export function validatePackageFiles(input: {
	currentPackageJsonRaw: string;
	currentPackageLockRaw: string;
	baseline: AdaptBaseline;
}): BoundaryViolation[];

export function findTestBypasses(
	sourceText: string,
	filePath?: string,
): Promise<{ bypasses: TestBypassOccurrence[]; testCount: number }>;

export function diffTestBypasses(
	baselineSource: string | null,
	currentSource: string,
	filePath: string,
): Promise<BoundaryViolation[]>;

export function checkAdaptBoundaries(input: {
	cwd: string;
	baseline: AdaptBaseline | null | undefined;
}): Promise<BoundaryCheckReport>;

export function formatBoundaryReport(report: BoundaryCheckReport): string;
