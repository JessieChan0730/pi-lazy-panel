export interface DiagnosticCommandResult {
	ok: boolean;
	code: number;
	signal: string | null;
	timedOut: boolean;
	output: string;
}
export function redactDiagnostics(text: string, env?: Record<string, string | undefined>): string;
export function runDiagnosticCommand(command: string, args: string[], options?: {
	cwd?: string;
	input?: string;
	stream?: boolean;
	timeoutMs?: number;
	killGraceMs?: number;
	shell?: boolean;
	env?: NodeJS.ProcessEnv;
	logPath?: string;
}): Promise<DiagnosticCommandResult>;
export function recordDiagnosticStage(workdir: string, stage: string, outcome: string, details?: Record<string, unknown>): void;
export function captureDiagnosticDiff(cwd: string, baseHead?: string): string;
export interface DiagnosticResult {
	collectedAt: string;
	failedStages: string[];
	includedFiles: string[];
	notes: string[];
	[key: string]: unknown;
}
export function collectDiagnostics(input: {
	workdir: string;
	outputDir: string;
	cwd: string;
	env?: Record<string, string | undefined>;
}): { outputDir: string; result: DiagnosticResult; summary: string };
