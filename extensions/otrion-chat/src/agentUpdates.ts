/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { agents, type AgentId } from './agentCatalog';
import { antigravityVersion } from './antigravity';
import { grokVersion, latestGrokRelease } from './grok';

export interface AgentVersion { version: string }
export interface AgentArchive { url: string; digest: string }
export interface AgentRelease extends AgentVersion { archive?: AgentArchive }

export function bundledVersion(id: AgentId): AgentVersion {
	if (id === 'antigravity') { return { version: antigravityVersion }; }
	if (id === 'grok') { return { version: grokVersion }; }
	return { version: agents[id].npm!.version };
}

const stable = /^\d{1,8}\.\d{1,8}\.\d{1,8}$/;

export function parseInstalledVersion(id: AgentId, key: string): AgentVersion | undefined {
	if (!stable.test(key)) { return undefined; }
	// Grok Build 1.x was the npm CLI from before Cursor's agent merged into Grok Build.
	if (id === 'grok' && Number(key.split('.')[0]) < 2) { return undefined; }
	return { version: key };
}

export function compareVersions(a: AgentVersion, b: AgentVersion) {
	const left = a.version.split('.').map(Number), right = b.version.split('.').map(Number);
	for (let i = 0; i < Math.max(left.length, right.length); i++) {
		const diff = (left[i] ?? 0) - (right[i] ?? 0);
		if (diff) { return diff; }
	}
	return 0;
}

export function isNewer(next: AgentVersion, current: AgentVersion) {
	return compareVersions(next, current) > 0;
}

export async function latestRelease(id: AgentId, download: typeof fetch = fetch): Promise<AgentRelease> {
	async function request(url: string) {
		const response = await download(url, { signal: AbortSignal.timeout(8000) });
		if (!response.ok) { throw new Error('Release check failed (HTTP ' + response.status + ').'); }
		return response;
	}
	const invalid = () => new Error('The publisher did not return a supported release for this host.');
	const npm = agents[id].npm;
	if (npm) {
		const data = await (await request('https://registry.npmjs.org/' + encodeURIComponent(npm.package) + '/latest')).json();
		if (data?.name !== npm.package || typeof data.version !== 'string' || !stable.test(data.version)) { throw invalid(); }
		return { version: data.version };
	}
	if (id === 'grok') { return latestGrokRelease(download); }

	const os = process.platform === 'win32' ? 'windows' : process.platform;
	const arm = process.arch === 'arm64';
	if (!arm && process.arch !== 'x64') { throw invalid(); }
	const musl = os === 'linux' && !(process.report.getReport() as { header: { glibcVersionRuntime?: string } }).header.glibcVersionRuntime;
	const platform = os + '_' + (arm ? 'arm64' : 'amd64') + (musl ? '_musl' : '');
	const data = await (await request('https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/' + platform + '.json')).json();
	if (typeof data.version !== 'string' || !stable.test(data.version) || typeof data.url !== 'string'
		|| !data.url.startsWith('https://storage.googleapis.com/antigravity-public/antigravity-cli/' + data.version + '-')
		|| !/^[a-f0-9]{128}$/.test(data.sha512)) { throw invalid(); }
	return { version: data.version, archive: { url: data.url, digest: data.sha512 } };
}
