/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { test, type TestContext } from 'node:test';

const extension = path.resolve(process.env.OTRION_CHAT_TEST_EXTENSION ?? path.join(import.meta.dirname, '..'));
const { sessionDiff, trackedChanges } =
	createRequire(import.meta.url)(path.join(extension, 'out', 'reviewDiff.js')) as typeof import('../src/reviewDiff');

function git(cwd: string, ...args: string[]) {
	return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=', '-c', 'user.name=Test', '-c', 'user.email=test@otrion.invalid', '-c', 'commit.gpgSign=false', ...args],
		{ cwd, encoding: 'utf8', windowsHide: true }).trim();
}

async function tempFolder(t: TestContext) {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'otrion review-')));
	t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
	return root;
}

async function fixture(t: TestContext) {
	const root = await tempFolder(t);
	git(root, 'init', '--quiet');
	git(root, 'config', 'core.autocrlf', 'false');
	await fs.mkdir(path.join(root, 'project'));
	await fs.writeFile(path.join(root, 'project', 'a.txt'), 'base\n');
	await fs.writeFile(path.join(root, 'project', 'b.txt'), 'original\n');
	await fs.writeFile(path.join(root, 'user.txt'), 'user\n');
	await fs.writeFile(path.join(root, '.gitignore'), '*.ignore\n');
	git(root, 'add', '.');
	git(root, 'commit', '-m', 'initial');
	return root;
}

test('Review previews use literal session paths, including untracked files', async t => {
	const root = await fixture(t);
	const project = path.join(root, 'project');
	await fs.writeFile(path.join(project, 'a.txt'), 'first\n');
	await fs.writeFile(path.join(project, 'b.txt'), 'second\n');
	await fs.writeFile(path.join(project, 'c.txt'), 'third\n');
	await fs.writeFile(path.join(root, 'user.txt'), 'outside\n');
	await fs.writeFile(path.join(project, '[a].txt'), 'literal\n');
	const state = git(root, 'status', '--porcelain');
	const literal = await sessionDiff(project, ['[a].txt', 'missing.txt']);
	assert.match(literal, /\+literal/);
	assert.doesNotMatch(literal, /\+first/);
	const scope = await sessionDiff(project, ['a.txt', 'c.txt']);
	assert.match(scope, /\+first/);
	assert.match(scope, /\+third/);
	assert.doesNotMatch(scope, /\+second|\+outside/);
	assert.equal(await sessionDiff(root, ['missing/**']), '');
	const tracked = await trackedChanges(project);
	assert.match(tracked, /a\.txt/);
	assert.match(tracked, /b\.txt/);
	assert.doesNotMatch(tracked, /first|second|c\.txt|user\.txt|outside/);
	await assert.rejects(sessionDiff(project, ['../user.txt']));
	await assert.rejects(sessionDiff(project, [':(top)*']));
	await assert.rejects(sessionDiff(project, []));
	assert.equal(git(root, 'status', '--porcelain'), state);
});
