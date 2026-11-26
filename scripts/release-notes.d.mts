/** Types for the pure helpers behind the changelog build (see release-notes.mjs). */

/** The fields of a GitHub release (REST `GET /repos/{owner}/{repo}/releases`) the build reads. */
export interface Release {
	tag_name?: string | null;
	body?: string | null;
	draft?: boolean;
	prerelease?: boolean;
	published_at?: string | null;
}

export interface Version {
	major: number;
	minor: number;
	patch: number;
}

export type ChangelogResult =
	| { ok: true; versions: number; markdown: string }
	| { ok: false; problem: "bad-tag" | "missing" | "empty" };

export function parseVersionTag(tag: string): Version | undefined;
export function compareVersions(a: Version, b: Version): number;
export function demoteHeadings(markdown: string): string;
export function changelogReleases(releases: Release[], tag: string): { version: Version; release: Release }[];
export function buildChangelog(releases: Release[], tag: string, today: string): ChangelogResult;
