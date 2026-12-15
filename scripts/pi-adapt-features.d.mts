import type { ChangelogEntry } from "./pi-adapt-core.mjs";

export interface FeatureProposal {
	key: string;
	title: string;
	scope: string;
	upstreamVersion: string;
	upstreamCommand: string;
	changelogEvidence: string;
	relevance: string;
	currentGap: string;
	proposal: string;
	risks: string;
}
export interface FeatureIssue {
	number: number;
	title: string;
	body: string | null;
	state: string;
	html_url: string;
	pull_request?: unknown;
	type?: { name: string } | null;
}
export interface FeatureContext {
	fromVersion: string;
	toVersion: string;
	runUrl?: string | undefined;
	prUrl?: string | undefined;
}
export type GithubRequest = (path: string, method?: string, body?: unknown) => Promise<any>;
export function featureMarker(key: string): string;
export function parseFeatureProposals(raw: string, context: { incrementalEntries: ChangelogEntry[] }): FeatureProposal[];
export function findFeatureIssue(issues: FeatureIssue[], candidate: FeatureProposal): FeatureIssue | undefined;
export function buildFeatureIssueBody(candidate: FeatureProposal, context: FeatureContext): string;
export function featureReviewComment(reviewer: string, key: string): string;
export function githubClient(repo: string, token: string | undefined, fetchImpl?: typeof fetch): GithubRequest;
export function listFeatureIssues(request: GithubRequest): Promise<FeatureIssue[]>;
export function publishFeatureIssues(input: {
	proposals: FeatureProposal[];
	request: GithubRequest;
	reviewer: string;
	context: FeatureContext;
}): Promise<Array<{ key: string; url: string; action: string }>>;
