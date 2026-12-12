/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { agents, type AgentId } from './agentCatalog';
import { antigravityVersion } from './antigravity';
import { grokVersion, latestGrokRelease } from './grok';

export interface AgentVersion { version: string }
export interface AgentArchive { url: string; digest: string; algorithm?: 'sha256' | 'sha512' }
export interface AgentRelease extends AgentVersion { archive?: AgentArchive }

export type AgentComponent = 'adapter' | 'cli';

export function primaryComponent(id: AgentId): AgentComponent {
	return agents[id].npm ? 'adapter' : 'cli';
}

export function components(id: AgentId): AgentComponent[] {
	return agents[id].npm ? ['cli', 'adapter'] : ['cli'];
}

export function bundledVersion(id: AgentId, part = primaryComponent(id)): AgentVersion {
	if (part === 'cli' && agents[id].cli) { return { version: agents[id].cli!.version }; }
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

export async function latestRelease(id: AgentId, download: typeof fetch = fetch, part = primaryComponent(id)): Promise<AgentRelease> {
	async function request(url: string) {
		const response = await download(url, { signal: AbortSignal.timeout(8000) });
		if (!response.ok) { throw new Error('Release check failed (HTTP ' + response.status + ').'); }
		return response;
	}
	const invalid = () => new Error('The publisher did not return a supported release for this host.');
	const npm = part === 'cli' ? agents[id].cli : agents[id].npm;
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

const agyReleases = 'https://api.github.com/repos/google-antigravity/antigravity-cli/releases';

function agyAssetName() {
	const os = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'mac' : 'linux';
	const musl = os === 'linux' && !(process.report.getReport() as { header: { glibcVersionRuntime?: string } }).header.glibcVersionRuntime;
	return 'agy_cli_' + os + '_' + process.arch + (musl ? '_musl' : '') + (os === 'windows' ? '.zip' : '.tar.gz');
}

/** Input is a version only. Native URLs and digests always come from a publisher-controlled source. */
export async function exactRelease(id: AgentId, part: AgentComponent, version: string, download: typeof fetch = fetch): Promise<AgentRelease> {
	if (!components(id).includes(part) || !parseInstalledVersion(id, version)) { throw new Error('Enter a supported stable version such as 1.2.3.'); }
	if (agents[id].npm || version === bundledVersion(id).version) { return { version }; }
	if (id === 'grok') {
		try { return await latestGrokRelease(download, version); }
		catch (error) { throw new Error('Could not verify Grok Build ' + version + ' for this host. Check the version and network connection.', { cause: error }); }
	}
	const response = await download(agyReleases + '/tags/' + version, { signal: AbortSignal.timeout(10000) });
	if (!response.ok) { throw new Error('Antigravity ' + version + ' release lookup failed (HTTP ' + response.status + ').'); }
	const release = await response.json();
	const name = agyAssetName();
	const asset = release.assets?.find((entry: { name: string }) => entry.name === name);
	const url = 'https://github.com/google-antigravity/antigravity-cli/releases/download/' + version + '/' + name;
	if (release.tag_name !== version || asset?.browser_download_url !== url || !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) {
		throw new Error('No verified build of Antigravity ' + version + ' is available for this host.');
	}
	return { version, archive: { url, algorithm: 'sha256', digest: asset.digest.slice(7) } };
}

export async function publishedVersions(id: AgentId, part: AgentComponent, download: typeof fetch = fetch): Promise<string[]> {
	const pkg = part === 'adapter' ? agents[id].npm : agents[id].cli;
	if (!pkg && id !== 'antigravity') { return []; }
	const response = await download(pkg ? 'https://registry.npmjs.org/' + encodeURIComponent(pkg.package) : agyReleases + '?per_page=100',
		{ signal: AbortSignal.timeout(12000), headers: pkg ? { Accept: 'application/vnd.npm.install-v1+json' } : {} });
	if (!response.ok) { throw new Error('Release list unavailable.'); }
	const data = await response.json();
	const versions: string[] = pkg ? Object.keys(data.versions) : data
		.filter((release: { assets: { name: string; digest?: string }[] }) => release.assets.some(asset => asset.name === agyAssetName() && asset.digest?.startsWith('sha256:')))
		.map((release: { tag_name: string }) => release.tag_name);
	return versions.filter(version => typeof version === 'string' && parseInstalledVersion(id, version))
		.sort((a, b) => compareVersions({ version: b }, { version: a }));
}
