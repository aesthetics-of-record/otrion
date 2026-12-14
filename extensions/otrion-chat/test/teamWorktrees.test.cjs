/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const { registerHooks } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const extension = path.resolve(process.env.OTRION_CHAT_TEST_EXTENSION ?? path.join(__dirname, '..'));
const { createWorktree, validateWorktree, worktreeDiff, sharedDiff, applyWorktree, discardWorktree } = require(path.join(extension, 'out', 'teamWorktrees.js'));

function git(cwd, ...args) {
	return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=', '-c', 'user.name=Test', '-c', 'user.email=test@otrion.invalid', '-c', 'commit.gpgSign=false', ...args],
		{ cwd, encoding: 'utf8', windowsHide: true }).trim();
}

async function tempFolder(t) {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'otrion worktree-')));
	t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 3 }));
	return root;
}

async function fixture(t) {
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

function workspaceFixture(t, cwd) {
	const hooks = registerHooks({
		resolve: (name, context, next) => name === 'vscode' ? { url: 'fixture:vscode', shortCircuit: true } : next(name, context),
		load: (url, context, next) => url === 'fixture:vscode' ? {
			format: 'module', shortCircuit: true,
			source: 'export const workspace = { isTrusted: true, textDocuments: [] }; export const window = { showWarningMessage: async (_, __, action) => action, showInformationMessage(text) { this.message = text; } };',
		} : next(url, context),
	});
	t.after(() => hooks.deregister());
	const { TeamWorkspace } = require(path.join(extension, 'out', 'teamWorkspace.js'));
	const records = new Map([['root', { id: 'root', cwd }]]);
	const add = (id, options) => {
		const record = { id, cwd, member: { name: id, parent: 'root', state: 'working', role: 'worker', isolated: true, ...options } };
		records.set(id, record);
		return record;
	};
	const workspace = new TeamWorkspace(records, () => [...records.values()].slice(1), () => false, () => {});
	return { workspace, add, window: require('vscode').window };
}

for (const folder of ['plain folder', 'repository without a commit']) {
	test('A ' + folder + ' still reports observed edits and disables Git previews', async t => {
		const root = await tempFolder(t);
		if (folder !== 'plain folder') { git(root, 'init', '--quiet'); }
		const { workspace, add, window } = workspaceFixture(t, root);
		const worker = add('worker-1', {
			isolated: false, files: ['unobserved.txt'], observedFiles: Array.from({ length: 20 }, (_, i) => i + '.txt'),
		});
		assert.equal(await workspace.canIsolate('root'), false);
		await workspace.prepare(worker);
		assert.equal(workspace.canDiff(worker), false);
		const summary = await workspace.changes(worker.id, false);
		assert.match(summary, /Changes detected by Otrion\nObserved edits: 0\.txt.*8 more\nLine counts unavailable/);
		assert.doesNotMatch(summary, /unobserved|19\.txt/);
		assert.equal(await workspace.changes(worker.id, true), summary);
		await workspace.action(worker, 'diff');
		assert.match(window.message, /Git repository with a commit/);
	});
}

test('Shared summaries distinguish observed edits from scoped Git stats and limit patch size', async t => {
	const root = await fixture(t);
	const cwd = path.join(root, 'project');
	const { workspace, add } = workspaceFixture(t, cwd);
	const worker = add('worker-1', { isolated: false, files: ['a.txt', 'unused.txt'], observedFiles: ['a.txt', '[id].txt'] });
	add('worker-2', { isolated: false, observedFiles: ['a.txt'] });
	add('worker-3', { observedFiles: ['a.txt'] });
	await fs.writeFile(path.join(cwd, 'a.txt'), 'first\n');
	await fs.writeFile(path.join(cwd, 'i.txt'), 'outside\n');
	await fs.writeFile(path.join(cwd, '[id].txt'), 'second\n');
	assert.equal(await workspace.canIsolate('root'), true);
	assert.equal(workspace.canDiff(worker), true);
	const summary = await workspace.changes(worker.id, false);
	assert.match(summary, /Observed edits: a\.txt, \[id\]\.txt\nShared workspace vs HEAD .*pre-existing.*worker-2.*2 files changed, 2 insertions\(\+\), 1 deletion\(-\)/);
	assert.doesNotMatch(summary, /unused|worker-3|diff --git/);
	const patch = await workspace.changes(worker.id, true);
	assert.ok(patch.startsWith(summary));
	assert.match(patch, /diff --git a\/a\.txt b\/a\.txt[\s\S]*\+first/);
	assert.match(patch, /\+second/);
	assert.doesNotMatch(patch, /outside/);
	await fs.writeFile(path.join(cwd, '[id].txt'), 'long line\n'.repeat(20_000));
	const clipped = await workspace.changes(worker.id, true);
	assert.ok(clipped.length <= 30_000);
	assert.match(clipped, /\+long line[\s\S]*diff shortened\)$/);
});

test('Isolated summaries and changes compare to the inherited baseline, never the conductor checkout', async t => {
	const root = await fixture(t);
	const { workspace, add } = workspaceFixture(t, root);
	await fs.writeFile(path.join(root, 'user.txt'), 'inherited\n');
	const worker = add('worker-1', { dependsOn: ['prior'], observedFiles: ['user.txt'] });
	await workspace.prepare(worker);
	await fs.writeFile(path.join(root, 'user.txt'), 'elsewhere\n');
	await fs.writeFile(path.join(worker.cwd, 'user.txt'), 'inherited\nadded\n');
	const summary = await workspace.changes(worker.id, false);
	assert.equal(workspace.canDiff(worker), true);
	assert.match(summary, /Observed edits: user\.txt\nIsolated worktree vs base: 1 file changed, 1 insertion/);
	assert.doesNotMatch(summary, /deletion|diff --git/);
	const patch = await workspace.changes(worker.id, true);
	assert.match(patch, / inherited\n\+added/);
	assert.doesNotMatch(patch, /elsewhere/);
	await discardWorktree(worker.member.worktree);
	assert.match(await workspace.changes(worker.id, true), /user\.txt\nLine counts unavailable/);
});

test('A retried task owns the original checkout, its reviewer shares it and apply unblocks a dependent checkout', async t => {
	const cwd = await fixture(t);
	const { workspace, add } = workspaceFixture(t, cwd);
	const first = add('worker-1');
	await workspace.prepare(first);
	await fs.writeFile(path.join(first.cwd, 'result.txt'), 'output');
	first.member.state = 'failed';
	first.member.supersededBy = 'worker-2';
	const next = add('worker-2', { workspaceOf: first.id });
	await workspace.prepare(next);
	assert.equal(next.cwd, first.cwd);
	assert.equal(first.member.worktree, undefined);
	await workspace.validate(next);
	next.member.state = 'done';
	const reviewer = add('reviewer-1', { role: 'reviewer', isolated: false, workspaceOf: next.id, pending: true });
	await workspace.prepare(reviewer);
	await workspace.validate(reviewer);
	assert.equal(reviewer.cwd, next.cwd);
	await assert.rejects(workspace.action(next, 'apply'), /reviewers/);
	reviewer.member.pending = false;
	reviewer.member.state = 'done';
	await workspace.action(next, 'apply');
	assert.equal(next.member.applied, true);
	assert.match(workspace.unavailable(reviewer), /closed/);
	const downstream = add('worker-3', { dependsOn: [next.id] });
	await workspace.prepare(downstream);
	assert.equal(await fs.readFile(path.join(downstream.cwd, 'result.txt'), 'utf8'), 'output');
	assert.equal(await worktreeDiff(downstream.member.worktree), '');
	await workspace.action(next, 'discard');
	assert.equal(next.member.worktree, undefined);
	assert.equal(next.member.state, 'done');
	assert.equal(await fs.readFile(path.join(cwd, 'result.txt'), 'utf8'), 'output');
});

test('Isolated work starts at HEAD, previews new and committed files, and applies without altering either index', async t => {
	const root = await fixture(t);
	await fs.writeFile(path.join(root, 'user.txt'), 'staged user edit\n');
	git(root, 'add', 'user.txt');
	await fs.writeFile(path.join(root, 'user.txt'), 'unstaged user edit\n');
	const staged = git(root, 'diff', '--cached');
	const project = path.join(root, 'project');
	const tree = await createWorktree(project);
	await validateWorktree(JSON.parse(JSON.stringify(tree)), project);
	assert.equal(tree.cwd, path.join(tree.path, 'project'));
	assert.equal(await fs.readFile(path.join(tree.path, 'user.txt'), 'utf8'), 'user\n');
	assert.equal(await applyWorktree(tree), false);
	await fs.writeFile(path.join(tree.cwd, 'a.txt'), 'changed\n');
	git(tree.path, 'commit', '-am', 'edit');
	await fs.unlink(path.join(tree.cwd, 'b.txt'));
	git(tree.path, 'add', '-u');
	await fs.writeFile(path.join(tree.cwd, '파일.bin'), Buffer.from([0, 1, 255, 128]));
	await fs.writeFile(path.join(tree.cwd, 'new file.txt'), 'untracked\n');
	await fs.writeFile(path.join(tree.cwd, 'secret.ignore'), 'ignored\n');
	const workerState = git(tree.path, 'status', '--porcelain');
	const diff = await worktreeDiff(tree);
	assert.match(diff, /\+changed/);
	assert.match(diff, /-original/);
	assert.match(diff, /\+untracked/);
	assert.doesNotMatch(diff, /secret.ignore/);
	assert.equal(await applyWorktree(tree), true);
	assert.equal(await fs.readFile(path.join(project, 'a.txt'), 'utf8'), 'changed\n');
	await assert.rejects(fs.stat(path.join(project, 'b.txt')), { code: 'ENOENT' });
	assert.deepEqual(await fs.readFile(path.join(project, '파일.bin')), Buffer.from([0, 1, 255, 128]));
	assert.equal(await fs.readFile(path.join(root, 'user.txt'), 'utf8'), 'unstaged user edit\n');
	assert.equal(git(root, 'diff', '--cached'), staged);
	assert.equal(git(tree.path, 'status', '--porcelain'), workerState);
	await discardWorktree(tree);
	await assert.rejects(fs.stat(tree.path), { code: 'ENOENT' });
	assert.equal(await fs.readFile(path.join(project, 'new file.txt'), 'utf8'), 'untracked\n');
});

test('Applying a worktree refuses overlapping staged, unstaged and untracked changes without partially updating files', async t => {
	const root = await fixture(t);
	const tree = await createWorktree(root);
	const local = path.join(root, 'user.txt');
	const added = path.join(root, 'new.txt');
	await fs.writeFile(path.join(tree.path, 'user.txt'), 'worker\n');
	await fs.writeFile(path.join(tree.path, 'new.txt'), 'added\n');
	await fs.writeFile(local, 'mine\n');
	await assert.rejects(applyWorktree(tree), /also changed user.txt/);
	git(root, 'add', 'user.txt');
	await fs.writeFile(local, 'user\n');
	await assert.rejects(applyWorktree(tree), /also changed user.txt/);
	assert.equal(git(root, 'show', ':user.txt'), 'mine');
	await assert.rejects(fs.stat(added), { code: 'ENOENT' });
	git(root, 'add', 'user.txt');
	await fs.writeFile(added, 'untracked user file\n');
	await assert.rejects(applyWorktree(tree));
	assert.equal(await fs.readFile(added, 'utf8'), 'untracked user file\n');
	assert.equal(await fs.readFile(local, 'utf8'), 'user\n');
	await discardWorktree(tree);
});

test('Invalid restored metadata cannot launch in another project or remove an unrelated directory', async t => {
	const root = await fixture(t);
	const tree = await createWorktree(root);
	await assert.rejects(validateWorktree(tree, path.join(root, 'project')));
	await assert.rejects(discardWorktree({ ...tree, path: root, cwd: root }));
	await assert.rejects(discardWorktree({ ...tree, cwd: path.join(tree.path, 'project') }));
	await assert.rejects(applyWorktree({ ...tree, base: 'HEAD' }));
	await validateWorktree(tree, root);
	await discardWorktree(tree);
	await assert.rejects(validateWorktree(tree, root));
	assert.equal(git(root, 'status', '--porcelain'), '');
});

test('Shared previews are scoped to declared workspace paths, including untracked files', async t => {
	const root = await fixture(t);
	const project = path.join(root, 'project');
	await fs.writeFile(path.join(project, 'a.txt'), 'first\n');
	await fs.writeFile(path.join(project, 'b.txt'), 'second\n');
	await fs.writeFile(path.join(project, 'c.txt'), 'third\n');
	await fs.writeFile(path.join(root, 'user.txt'), 'outside\n');
	const state = git(root, 'status', '--porcelain');
	assert.match(await sharedDiff(root, ['project/**']), /\+third/);
	const scope = await sharedDiff(project, ['a.txt', 'c.txt']);
	assert.match(scope, /\+first/);
	assert.match(scope, /\+third/);
	assert.doesNotMatch(scope, /\+second|\+outside/);
	assert.equal(await sharedDiff(root, ['missing/**']), '');
	await assert.rejects(sharedDiff(project, ['../user.txt']));
	await assert.rejects(sharedDiff(project, [':(top)*']));
	await assert.rejects(sharedDiff(project, []));
	assert.equal(git(root, 'status', '--porcelain'), state);
});

test('A dependent worker receives unstaged, staged and new inputs but only applies its own edits', async t => {
	const root = await fixture(t);
	const added = path.join(root, 'upstream.txt');
	const tracked = path.join(root, 'user.txt');
	await fs.writeFile(added, 'prior work\n');
	await fs.writeFile(tracked, 'intermediate work\n');
	git(root, 'add', 'user.txt');
	await fs.writeFile(tracked, 'staged then updated\n');
	await fs.writeFile(path.join(root, 'secret.ignore'), 'omitted\n');
	const original = git(root, 'status', '--porcelain');
	const hash = git(root, 'hash-object', 'upstream.txt');
	const tree = await createWorktree(root, true);
	const registration = git(tree.path, 'rev-parse', '--absolute-git-dir');
	assert.equal(git(root, 'status', '--porcelain'), original);
	assert.equal(await fs.readFile(path.join(tree.path, 'upstream.txt'), 'utf8'), 'prior work\n');
	assert.equal(await fs.readFile(path.join(tree.path, 'user.txt'), 'utf8'), 'staged then updated\n');
	await assert.rejects(fs.stat(path.join(tree.path, 'secret.ignore')), { code: 'ENOENT' });
	assert.equal(await worktreeDiff(tree), '');
	await fs.writeFile(path.join(tree.path, 'upstream.txt'), 'downstream edit\n');
	await fs.writeFile(path.join(tree.path, 'user.txt'), 'a worker edit\n');
	const diff = await worktreeDiff(tree);
	assert.match(diff, /-prior work/);
	assert.match(diff, /-staged then updated/);
	assert.match(diff, /\+downstream edit/);
	await fs.writeFile(added, 'later user change\n');
	await assert.rejects(applyWorktree(tree), /also changed upstream.txt/);
	await fs.writeFile(added, 'prior work\n');
	assert.equal(await applyWorktree(tree), true);
	assert.equal(await fs.readFile(added, 'utf8'), 'downstream edit\n');
	assert.equal(await fs.readFile(tracked, 'utf8'), 'a worker edit\n');
	assert.equal(git(root, 'show', ':user.txt'), 'intermediate work');
	await discardWorktree(tree);
	await assert.rejects(fs.stat(registration), { code: 'ENOENT' });
	assert.ok(!git(root, 'cat-file', '--batch-check', '--batch-all-objects').includes(hash));
});

test('Isolation also works when the conductor is itself in a linked checkout', async t => {
	const root = await fixture(t);
	const parent = await createWorktree(root);
	await fs.writeFile(path.join(parent.path, 'new.txt'), 'upstream\n');
	const child = await createWorktree(parent.path, true);
	await validateWorktree(child, parent.path);
	await assert.rejects(validateWorktree(child, root));
	assert.equal(await fs.readFile(path.join(child.path, 'new.txt'), 'utf8'), 'upstream\n');
	await fs.writeFile(path.join(child.path, 'new.txt'), 'integrated\n');
	assert.equal(await applyWorktree(child), true);
	assert.equal(await fs.readFile(path.join(parent.path, 'new.txt'), 'utf8'), 'integrated\n');
	assert.equal(git(root, 'status', '--porcelain'), '');
	await discardWorktree(child);
	await discardWorktree(parent);
});
