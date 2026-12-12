/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { chmod, mkdir, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';

import type { AgentArchive, AgentRelease } from './agentUpdates';
import { downloadVerified } from './download';

export const grokVersion = '2.0.15';

// Grok also discovers Claude plugins and marketplaces under HOME, even with
// compatibility disabled. Keep its own account and installs in GROK_HOME.
export async function grokEnvironment(root: string): Promise<NodeJS.ProcessEnv> {
	const home = path.join(root, 'grok-home');
	await mkdir(home, { recursive: true, mode: 0o700 });
	return {
		HOME: home,
		...(process.platform === 'win32' ? { USERPROFILE: home } : {}),
		GROK_HOME: process.env.GROK_HOME || path.join(homedir(), '.grok'),
		GROK_CLAUDE_SKILLS_ENABLED: '0',
		GROK_CLAUDE_MCPS_ENABLED: '0',
		GROK_CLAUDE_HOOKS_ENABLED: '0',
		GROK_CURSOR_SKILLS_ENABLED: '0',
		GROK_CURSOR_MCPS_ENABLED: '0',
		GROK_CURSOR_HOOKS_ENABLED: '0',
	};
}

// Grok Build's unified release feed: the 2.x builds that include Cursor's agent. The storage bucket mirrors it.
const feeds = ['https://x.ai/cli/unified/', 'https://storage.googleapis.com/grok-build-public-artifacts/cli/unified/'];

// SHA-256 of each uncompressed 2.0.15 build, from the feed's .sha256 files.
const digests: Record<string, string> = {
	'macos-x86_64': 'c5e3571b598aa5d4c42b97beb158471f98884c2eb361dc7afc831cc2921e15ea',
	'macos-aarch64': '07f9aa0b4048c2887888f5419b808bd7cc81bb67237720f32080ca6ed56ef410',
	'linux-x86_64': '20ffe0ce67642d8e24092ec0e63d7ae0c3108c8aaf804f929066a63f583cf7cf',
	'linux-aarch64': '97ab22d444ff3a30ec7ac54dd51b52eb6af8bc86679122c4d670be498efd8eb7',
	'windows-x86_64': '7e3a8ac96523761f5ff05165f5dd274b6840a21a1822f165cd8725e20842ab91',
	'windows-aarch64': '5b889b3c9288ec75297e475315d1785cf20683494786b86b7ef45752dfa6c983',
};

/** The feed's name for this host, or undefined where Grok Build publishes no build. */
function platform() {
	const os = process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : process.platform === 'linux' ? 'linux' : undefined;
	const arch = process.arch === 'x64' ? 'x86_64' : process.arch === 'arm64' ? 'aarch64' : undefined;
	if (!os || !arch) { return undefined; }
	// Linux builds require glibc.
	if (os === 'linux' && !(process.report.getReport() as { header: { glibcVersionRuntime?: string } }).header.glibcVersionRuntime) { return undefined; }
	return os + '-' + arch;
}

function buildName(version: string, target: string) {
	return 'agent-host-' + version + '-' + target + (target.startsWith('windows-') ? '.exe' : '');
}

/** Reads the newest stable Grok Build release and its digest from the unified feed. */
export async function latestGrokRelease(download: typeof fetch = fetch, requested?: string): Promise<AgentRelease> {
	const target = platform();
	if (!target) { throw new Error('Grok Build is unavailable on this host.'); }
	const read = async (url: string) => {
		const response = await download(url, { signal: AbortSignal.timeout(8000) });
		if (!response.ok) { throw new Error('Release check failed (HTTP ' + response.status + ').'); }
		return (await response.text()).trim();
	};
	let failure: unknown;
	for (const feed of feeds) {
		try {
			// Windows releases move only after their builds are signed.
			const version = requested ?? (await read(feed + (target.startsWith('windows-') ? 'latest-windows' : 'latest'))).split(/\s+/)[0];
			if (!/^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(version) || Number(version.split('.')[0]) < 2) { throw new Error('The publisher did not return a supported release for this host.'); }
			const build = buildName(version, target);
			const digest = (await read(feed + build + '.sha256')).split(/\s+/)[0];
			if (!/^[a-f0-9]{64}$/.test(digest)) { throw new Error('The publisher did not return a supported release for this host.'); }
			return { version, archive: { url: feed + build + '.gz', digest } };
		} catch (error) { failure = error; }
	}
	throw failure;
}

export async function installGrok(staging: string, download: typeof fetch = fetch, update?: AgentArchive, onDownload?: (fraction: number) => void) {
	const target = platform();
	const digest = target && digests[target];
	if (!target || !digest) { throw new Error('Grok Build is unavailable on this host.'); }
	const url = update?.url ?? feeds[0] + buildName(grokVersion, target) + '.gz';
	// The build is about 300 MB uncompressed, so allow a slow connection more time than other agents.
	const file = await downloadVerified('Grok Build', staging, url, 'sha256', update?.digest ?? digest, { download, onDownload, gzip: true, timeout: 900_000 });
	const entry = path.join(staging, process.platform === 'win32' ? 'grok.exe' : 'grok');
	await rename(file, entry);
	await chmod(entry, 0o755);
}
