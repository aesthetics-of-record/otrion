/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { referenceGeneratedDepsByArch, recommendedDeps } from '../../build/linux/debian/dep-lists.ts';

const [app, output, arch] = process.argv.slice(2);
assert.ok(arch === 'x64' || arch === 'arm64', 'Expected x64 or arm64');
const product = JSON.parse(readFileSync('product.json', 'utf8'));
const version = product.otrionVersion;
assert.match(version, /^\d+\.\d+\.\d+$/);
const debArch = arch === 'x64' ? 'amd64' : 'arm64';
const stage = mkdtempSync(join(tmpdir(), 'otrion-deb-'));
const destination = resolve(output, `Otrion-${version}-linux-${arch}.deb`);
const put = (path: string, content: string, mode = 0o644) => {
	const file = join(stage, path);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, content, { mode });
};
try {
	const payload = join(stage, 'usr/share/otrion');
	cpSync(resolve(app), payload, { recursive: true, verbatimSymlinks: true });
	const configPath = join(payload, 'resources/app/product.json');
	const config = JSON.parse(readFileSync(configPath, 'utf8'));
	assert.equal(config.otrionVersion, version);
	config.otrionLinuxPackage = 'deb';
	writeFileSync(configPath, JSON.stringify(config, null, '\t') + '\n');
	chmodSync(join(payload, 'chrome-sandbox'), 0o4755);
	mkdirSync(join(stage, 'usr/bin'), { recursive: true });
	symlinkSync('/usr/share/otrion/bin/otrion', join(stage, 'usr/bin/otrion'));
	const replacements: Record<string, string> = {
		NAME_LONG: product.nameLong, NAME_SHORT: product.nameShort, NAME: product.applicationName,
		DESKTOP_NAME: product.linuxDesktopName, EXEC: '/usr/share/otrion/otrion', ICON: product.linuxIconName,
		URLPROTOCOL: product.urlProtocol, LICENSE: product.licenseName, APPNAME: product.applicationName,
	};
	const template = (source: string, target: string, overrides = replacements) => {
		const text = readFileSync(source, 'utf8').replace(/@@(\w+)@@/g, (_match, key: string) => {
			assert.ok(key in overrides, `Unknown placeholder ${key}`);
			return overrides[key];
		});
		put(target, text);
	};
	template('resources/linux/code.desktop', `usr/share/applications/${product.linuxDesktopName}.desktop`);
	template('resources/linux/code-url-handler.desktop', `usr/share/applications/${product.linuxDesktopName}.UrlHandler.desktop`);
	template('resources/linux/code-workspace.xml', 'usr/share/mime/packages/otrion-workspace.xml');
	template('resources/linux/code.appdata.xml', `usr/share/metainfo/${product.linuxDesktopName}.appdata.xml`, { ...replacements, NAME: product.linuxDesktopName });
	template('resources/completions/bash/code', 'usr/share/bash-completion/completions/otrion');
	template('resources/completions/zsh/_code', 'usr/share/zsh/vendor-completions/_otrion');
	mkdirSync(join(stage, 'usr/share/pixmaps'), { recursive: true });
	cpSync('resources/linux/code.png', join(stage, 'usr/share/pixmaps/otrion.png'));
	put('usr/share/doc/otrion/copyright', readFileSync('LICENSE.txt', 'utf8'));
	const size = execFileSync('du', ['-sk', join(stage, 'usr')], { encoding: 'utf8' }).split(/\s/)[0];
	// Reuse the runtime dependency baseline maintained for the bundled Electron build.
	const dependencies = [...referenceGeneratedDepsByArch[debArch], 'libsecret-1-0', 'libstdc++6 (>= 9)'];
	put('DEBIAN/control', `Package: otrion\nVersion: ${version}\nArchitecture: ${debArch}\nMaintainer: Otrion contributors <aesthetics-of-record@users.noreply.github.com>\nSection: devel\nPriority: optional\nInstalled-Size: ${size}\nDepends: ${[...new Set(dependencies)].join(', ')}\nRecommends: ${recommendedDeps.join(', ')}\nHomepage: https://github.com/aesthetics-of-record/otrion\nDescription: Otrion code editor\n An extensible code editor based on Code - OSS.\n`);
	const refresh = `#!/bin/sh\nset -e\nif command -v update-desktop-database >/dev/null 2>&1; then update-desktop-database -q /usr/share/applications; fi\nif command -v update-mime-database >/dev/null 2>&1; then update-mime-database /usr/share/mime; fi\n`;
	put('DEBIAN/postinst', refresh, 0o755);
	put('DEBIAN/postrm', refresh, 0o755);
	mkdirSync(resolve(output), { recursive: true });
	execFileSync('dpkg-deb', ['--root-owner-group', '-Zxz', '--build', stage, destination], { stdio: 'inherit' });
} finally {
	rmSync(stage, { recursive: true, force: true });
}
