/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { selectGitHubReleaseUpdate } from '../../src/vs/platform/update/electron-main/githubReleaseUpdate.ts';

test('Linux updates preserve the installed package format and architecture', () => {
	const repository = 'aesthetics-of-record/otrion';
	const base = `https://github.com/${repository}/releases/download/v0.3.10/`;
	const assets = ['x64.deb', 'arm64.deb', 'x64.tar.gz', 'arm64.tar.gz'].map(suffix => {
		const name = `Otrion-0.3.10-linux-${suffix}`;
		return { name, state: 'uploaded', browser_download_url: base + name };
	});
	const release = { tag_name: 'v0.3.10', assets };
	for (const arch of ['x64', 'arm64']) {
		for (const format of ['deb', undefined] as const) {
			const update = selectGitHubReleaseUpdate(repository, '0.3.9', 'linux', arch, release, format);
			assert.equal(update?.url, `${base}Otrion-0.3.10-linux-${arch}.${format ?? 'tar.gz'}`);
		}
	}
	assert.equal(selectGitHubReleaseUpdate(repository, '0.3.9', 'linux', 'x64', { ...release, assets: assets.slice(2) }, 'deb'), null);
	assert.equal(selectGitHubReleaseUpdate(repository, '0.3.10', 'linux', 'x64', release, 'deb'), null);
});

test('release publication requires both Debian packages and exposes download links', () => {
	const run = (mode: string) => execFileSync(process.execPath, ['scripts/otrion/release-targets.mjs', mode, '0.3.10', 'aesthetics-of-record/otrion'], { encoding: 'utf8' });
	const assets = run('assets').trim().split('\n');
	assert.equal(new Set(assets).size, assets.length);
	for (const arch of ['x64', 'arm64']) {
		assert.ok(assets.includes(`Otrion-0.3.10-linux-${arch}.deb`));
		assert.ok(assets.includes(`Otrion-0.3.10-linux-${arch}.tar.gz`));
		assert.ok(run('notes').includes(`/Otrion-0.3.10-linux-${arch}.deb)`));
	}
});
