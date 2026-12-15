/** Types for the pure helpers behind `scripts/pi-adapt.mjs` (see `pi-adapt-core.mjs`). */

export const ADAPT_BRANCH: string;
export const ADAPT_LABEL: string;
export const PI_CODING_AGENT_PKG: string;
export const PI_TUI_PKG: string;

export interface Semver {
	major: number;
	minor: number;
	patch: number;
	raw: string;
}

export interface ChangelogEntry {
	version: string;
	heading: string;
	content: string;
}

export interface IncrementalChangelog {
	entries: ChangelogEntry[];
	markdown: string;
}

export interface PullRequestSummary {
	number: number;
	body?: string | null;
	head?: { ref?: string | null } | null;
	labels?: Array<{ name?: string | null } | null> | null;
}

export type AdaptDecisionReason =
	| "invalid-version"
	| "up-to-date"
	| "pr-already-covers"
	| "update-pr"
	| "new-version"
	| "forced";

export interface AdaptDecision {
	shouldRun: boolean;
	reason: AdaptDecisionReason;
	message: string;
	currentVersion?: string;
	targetVersion?: string;
	existingPrNumber?: number;
	existingPrTarget?: string;
}

export type AgentName = "deepseek";
export const DEFAULT_ADAPT_MODEL: string;
export function resolveAdaptModel(model?: string): string;

export function buildAgentArgs(agent: AgentName, model?: string): string[];
export function buildAgentEnv(agent: AgentName, env?: Record<string, string | undefined>): Record<string, string | undefined>;

export type AgentSelection =
	| { ok: true; agent: AgentName }
	| { ok: false; error: string };

export interface CommandResult {
	ok: boolean;
	output: string;
}

export interface CheckItemResult {
	name: string;
	ok: boolean;
	output: string;
	note?: string;
	ms: number;
}

export interface ChangedFilesClassification {
	allFiles: string[];
	baselineFiles: string[];
	codeFiles: string[];
	otherFiles: string[];
	hasSourceChanges: boolean;
}

export function parseVersion(raw: string | null | undefined): Semver | undefined;
export function compareVersions(a: Semver, b: Semver): number;
export function extractIncrementalChangelog(markdown: string, fromVersion: string, toVersion: string): IncrementalChangelog;
export function formatPrTargetMarker(version: string): string;
export function extractPrTargetVersion(body: string | null | undefined): string | undefined;
export function findAdaptPr(pulls: PullRequestSummary[], options?: { branch?: string; label?: string }): PullRequestSummary | undefined;
export function decideAdapt(input: {
	currentVersion: string | null | undefined;
	latestVersion: string | null | undefined;
	existingPr?: PullRequestSummary | undefined;
	force?: boolean;
}): AdaptDecision;
export function selectAgent(input?: {
	preference?: string | undefined;
	env?: Record<string, string | undefined>;
}): AgentSelection;
export function truncateText(text: string | null | undefined, maxChars?: number): string;
export function assemblePrompt(input: {
	template: string;
	fromVersion: string;
	toVersion: string;
	tuiVersion: string;
	incrementalChangelog: string;
	baselineCheck: CommandResult;
	baselineTest: CommandResult;
	reportPath: string;
	featureProposalsPath?: string | undefined;
	existingFeatureIssues?: Array<{ number: number; title: string; state: string; body: string | null }>;
}): string;
export function classifyChangedFiles(files: string[]): ChangedFilesClassification;
export function buildPrTitle(input: {
	toVersion: string;
	hasSourceChanges: boolean;
	checksPassed: boolean;
}): string;
export function buildCommitMessage(input: {
	fromVersion: string;
	toVersion: string;
	hasSourceChanges: boolean;
	checksPassed: boolean;
}): string;
export function buildPrBody(input: {
	fromVersion: string;
	toVersion: string;
	tuiVersion: string;
	agent: string;
	model?: string | undefined;
	hasSourceChanges: boolean;
	changedFiles: string[];
	checks: CheckItemResult[];
	reportMarkdown?: string | undefined;
	runUrl?: string | undefined;
}): string;
export function buildEmailSummary(input: {
	fromVersion: string;
	toVersion: string;
	prUrl: string;
	isDraft: boolean;
	hasSourceChanges: boolean;
	checksPassed: boolean;
	reportMarkdown?: string | undefined;
}): { subject: string; body: string };
