/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const extension = path.resolve(process.env.OTRION_CHAT_TEST_EXTENSION ?? path.join(__dirname, '..'));
const { gitState, cachedGitState, gitEnvironment } = require(path.join(extension, 'out', 'gitState.js'));

async function folder(t) {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'otrion git state-')));
	t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
	return root;
}

function git(cwd, ...args) {
	return execFileSync('git', ['-c', 'core.hooksPath=', '-c', 'user.name=Test', '-c', 'user.email=test@otrion.invalid', '-c', 'commit.gpgSign=false', ...args],
		{ cwd, env: gitEnvironment(), encoding: 'utf8', windowsHide: true }).trim();
}

test('A nested session sees initialization, the first commit, a detached HEAD and repository removal', async t => {
	const root = await folder(t);
	const cwd = path.join(root, 'project');
	await fs.mkdir(cwd);
	assert.deepEqual(await gitState(cwd), { kind: 'none' });
	git(root, 'init', '--quiet', '--initial-branch=feature/test');
	await fs.writeFile(path.join(cwd, 'HEAD'), 'ordinary file');
	assert.deepEqual(await gitState(cwd, true), { kind: 'no-commit', root });
	git(root, 'commit', '--allow-empty', '-m', 'initial');
	assert.deepEqual(await gitState(cwd, true), { kind: 'repo', branch: 'feature/test', root });
	git(root, 'checkout', '--quiet', '--detach', 'HEAD');
	assert.deepEqual(await gitState(cwd, true), { kind: 'repo', detached: true, branch: git(root, 'rev-parse', 'HEAD').slice(0, 8), root });
	await fs.rename(path.join(root, '.git'), path.join(root, 'saved'));
	assert.deepEqual(await gitState(cwd, true), { kind: 'none' });
});

test('Bare repositories and Git metadata directories have no working tree', async t => {
	const cwd = await folder(t);
	git(cwd, 'init', '--bare', '--quiet', 'bare');
	git(cwd, 'init', '--quiet');
	git(cwd, 'config', 'core.worktree', '..');
	for (const directory of ['bare', '.git', '.git/objects']) {
		assert.deepEqual(await gitState(path.join(cwd, directory)), { kind: 'none' });
	}
});

test('Missing Git, refused access and timeouts produce short reasons', async t => {
	const cwd = await folder(t);
	for (const [error, pattern] of [
		[{ code: 'ENOENT' }, /not found/],
		[{ stderr: 'fatal: detected dubious ownership in repository\nmore detail' }, /dubious ownership/],
		[{ killed: true, signal: 'SIGTERM' }, /timed out/],
	]) {
		const state = await gitState(cwd, true, async () => { throw error; });
		assert.equal(state.kind, 'unavailable');
		assert.match(state.reason, pattern);
		assert.doesNotMatch(state.reason, /\n/);
	}
});

test('Concurrent probes share one process and cached observations expire after a short burst', async t => {
	const cwd = await folder(t);
	t.mock.timers.enable({ apis: ['Date'] });
	let calls = 0;
	const run = async (command, args, options) => {
		calls++;
		assert.equal(command, 'git');
		assert.equal(options.cwd, cwd);
		assert.equal(options.timeout, 3000);
		throw { stderr: 'fatal: not a git repository' };
	};
	const probe = () => gitState(cwd, false, run);
	assert.equal(cachedGitState(cwd), undefined);
	await Promise.all([probe(), probe()]);
	assert.deepEqual(cachedGitState(cwd), { kind: 'none' });
	t.mock.timers.tick(1000);
	await probe();
	assert.equal(calls, 1);
	t.mock.timers.tick(501);
	await probe();
	assert.equal(calls, 2);
});
