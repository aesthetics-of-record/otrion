/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { SessionRecord } from '../src/chatSession';

const extension = path.resolve(process.env.OTRION_CHAT_TEST_EXTENSION ?? path.join(import.meta.dirname, '..'));
const { createWorktrees, validateWorktree, worktreeDiff, worktreeFile, worktreeSummary, sessionDiff, trackedChanges, applyWorktree, discardWorktree } =
	createRequire(import.meta.url)(path.join(extension, 'out', 'worktrees.js')) as typeof import('../src/worktrees');

async function createWorktree(cwd: string, includeChanges = false) {
	const [tree] = await createWorktrees(cwd, { count: 1, includeChanges });
	return tree;
}

function git(cwd: string, ...args: string[]) {
	return execFileSync('git', ['-c', 'core.autocrlf=false', '-c', 'core.hooksPath=', '-c', 'user.name=Test', '-c', 'user.email=test@otrion.invalid', '-c', 'commit.gpgSign=false', ...args],
		{ cwd, encoding: 'utf8', windowsHide: true }).trim();
}

async function tempFolder(t: TestContext) {
	const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'otrion worktree-')));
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
	const isolatedState = git(tree.path, 'status', '--porcelain');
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
	assert.equal(git(tree.path, 'status', '--porcelain'), isolatedState);
	await discardWorktree(tree);
	await assert.rejects(fs.stat(tree.path), { code: 'ENOENT' });
	assert.equal(await fs.readFile(path.join(project, 'new file.txt'), 'utf8'), 'untracked\n');
});

test('Applying a worktree refuses overlapping staged, unstaged and untracked changes without partially updating files', async t => {
	const root = await fixture(t);
	const tree = await createWorktree(root);
	const local = path.join(root, 'user.txt');
	const added = path.join(root, 'new.txt');
	await fs.writeFile(path.join(tree.path, 'user.txt'), 'isolated\n');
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

test('A session seeded from disk receives unstaged, staged and new inputs but only applies its own edits', async t => {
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
	await fs.writeFile(path.join(tree.path, 'user.txt'), 'an isolated edit\n');
	const diff = await worktreeDiff(tree);
	assert.match(diff, /-prior work/);
	assert.match(diff, /-staged then updated/);
	assert.match(diff, /\+downstream edit/);
	await fs.writeFile(added, 'later user change\n');
	await assert.rejects(applyWorktree(tree), /also changed upstream.txt/);
	await fs.writeFile(added, 'prior work\n');
	assert.equal(await applyWorktree(tree), true);
	assert.equal(await fs.readFile(added, 'utf8'), 'downstream edit\n');
	assert.equal(await fs.readFile(tracked, 'utf8'), 'an isolated edit\n');
	assert.equal(git(root, 'show', ':user.txt'), 'intermediate work');
	await discardWorktree(tree);
	await assert.rejects(fs.stat(registration), { code: 'ENOENT' });
	assert.ok(!git(root, 'cat-file', '--batch-check', '--batch-all-objects').includes(hash));
});

test('Comparisons have separate checkouts of one saved state, including untracked files, with independent diffs', async t => {
	const root = await fixture(t);
	const project = path.join(root, 'project');
	const file = path.join(project, 'a.txt');
	await fs.writeFile(file, 'staged\n');
	git(root, 'add', 'project/a.txt');
	await fs.writeFile(file, 'saved\n');
	await fs.writeFile(path.join(project, 'notes.txt'), 'untracked\n');
	await fs.writeFile(path.join(project, 'secret.ignore'), 'omit\n');
	const staged = git(root, 'diff', '--cached');
	const [first, second] = await createWorktrees(project, { count: 2, includeChanges: true });
	assert.notEqual(first.path, second.path);
	assert.equal(first.base, second.base);
	for (const tree of [first, second]) {
		await validateWorktree(tree, project);
		assert.equal(worktreeFile(tree, project, file), path.join(tree.cwd, 'a.txt'));
		assert.equal(worktreeFile(tree, project, path.join(root, 'user.txt')), path.join(tree.path, 'user.txt'));
		assert.equal(await fs.readFile(path.join(tree.cwd, 'a.txt'), 'utf8'), 'saved\n');
		assert.equal(await fs.readFile(path.join(tree.cwd, 'notes.txt'), 'utf8'), 'untracked\n');
		await assert.rejects(fs.stat(path.join(tree.cwd, 'secret.ignore')), { code: 'ENOENT' });
		assert.equal(git(tree.path, 'diff', '--cached'), '');
		assert.deepEqual(await worktreeSummary(tree), { files: 0, additions: 0, deletions: 0 });
	}
	await fs.writeFile(path.join(first.cwd, 'a.txt'), 'first\n');
	await fs.writeFile(path.join(first.cwd, 'new.txt'), 'new\nlines\n');
	git(first.path, 'commit', '-am', 'first solution');
	await fs.writeFile(path.join(second.cwd, 'a.txt'), 'second\n');
	assert.deepEqual(await worktreeSummary(first), { files: 2, additions: 3, deletions: 1 });
	assert.deepEqual(await worktreeSummary(second), { files: 1, additions: 1, deletions: 1 });
	assert.equal(await fs.readFile(file, 'utf8'), 'saved\n');
	assert.equal(await applyWorktree(first), true);
	assert.equal(await fs.readFile(file, 'utf8'), 'first\n');
	assert.equal(git(root, 'diff', '--cached'), staged);
	await discardWorktree(first);
	assert.match(await worktreeDiff(second), /-saved\n\+second/);
	await assert.rejects(applyWorktree(second), /also changed project\/a.txt/);
	assert.equal(await fs.readFile(file, 'utf8'), 'first\n');
	await discardWorktree(second);
	assert.equal(git(root, 'worktree', 'list', '--porcelain').match(/^worktree /gm)?.length, 1);
});

test('A nested review applies only to its immediate source, and siblings outlive a discarded parent', async t => {
	const root = await fixture(t);
	const project = path.join(root, 'project');
	const parent = await createWorktree(project, true);
	const file = path.join(parent.cwd, 'a.txt');
	await fs.writeFile(file, 'source\n');
	const [child, sibling] = await createWorktrees(parent.cwd, { count: 2, includeChanges: true, parent });
	await validateWorktree(child, project);
	assert.equal(worktreeFile(child, project, file), path.join(child.cwd, 'a.txt'));
	assert.equal(worktreeFile(child, project, path.join(project, 'a.txt')), path.join(child.cwd, 'a.txt'));
	await fs.writeFile(file, 'other\n');
	assert.match(await worktreeDiff(parent, true, child), /-base\n\+source/);
	await fs.writeFile(file, 'source\n');
	await fs.writeFile(path.join(child.cwd, 'a.txt'), 'review\n');
	assert.equal(await applyWorktree(child), true);
	assert.equal(await fs.readFile(file, 'utf8'), 'review\n');
	assert.equal(git(root, 'status', '--porcelain'), '');
	await discardWorktree(child);
	await discardWorktree(parent);
	await fs.writeFile(path.join(sibling.cwd, 'a.txt'), 'another\n');
	await validateWorktree(sibling, project);
	assert.match(await worktreeDiff(sibling), /\+another/);
	await assert.rejects(applyWorktree(sibling));
	assert.equal(git(root, 'status', '--porcelain'), '');
	await discardWorktree(sibling);
});

test('Invalid or cancelled comparisons never fall back to the original directory or leave partial checkouts', async t => {
	const empty = await tempFolder(t);
	const options = { count: 2, includeChanges: true };
	await assert.rejects(createWorktrees(empty, options));
	git(empty, 'init', '--quiet');
	await assert.rejects(createWorktrees(empty, options));
	const root = await fixture(t);
	await assert.rejects(createWorktrees(root, { ...options, count: 0 }));
	await fs.writeFile(path.join(root, 'local.txt'), 'saved\n');
	const before = git(root, 'worktree', 'list', '--porcelain');
	let checks = 0;
	const token = {
		get isCancellationRequested() { return ++checks > 1; },
		onCancellationRequested: () => ({ dispose() {} }),
	};
	await assert.rejects(createWorktrees(root, { ...options, token }), /cancelled/);
	assert.equal(git(root, 'worktree', 'list', '--porcelain'), before);
	assert.deepEqual(await fs.readdir(path.join(root, '.git', 'otrion-worktrees')), []);
	assert.equal(await fs.readFile(path.join(root, 'local.txt'), 'utf8'), 'saved\n');
});

test('Isolation also works when the project is itself in a linked checkout', async t => {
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

test('Applying or discarding a shared checkout respects every chat, including after a confirmation dialog', async t => {
	const project = await fixture(t);
	const tree = await createWorktree(project);
	const original = path.join(project, 'user.txt');
	await fs.writeFile(path.join(tree.cwd, 'user.txt'), 'applied\n');
	const hooks = registerHooks({
		resolve: (name, context, next) => name === 'vscode' ? { url: 'test:vscode', shortCircuit: true } : next(name, context),
		load: (url, context, next) => url === 'test:vscode'
			? { format: 'module', shortCircuit: true, source: [
				'export const workspace = { isTrusted: true, textDocuments: [] };',
				'export const l10n = { t: text => text };',
				'export const ProgressLocation = { Notification: 15 };',
				'export class CancellationTokenSource { token = { isCancellationRequested: false }; cancel() { this.token.isCancellationRequested = true; } dispose() {} }',
				'export const window = { showInformationMessage() {}, withProgress: (_, run) => run({}, { onCancellationRequested: () => ({ dispose() {} }) }) };',
			].join('\n') }
			: next(url, context),
	});
	t.after(() => hooks.deregister());
	const compiled = createRequire(path.join(extension, 'out', 'extension.js'));
	const { SessionWorktrees } = compiled('./sessionWorktree.js') as typeof import('../src/sessionWorktree');
	const { window } = compiled('vscode');
	const record: SessionRecord = { id: 'one', agent: 'codex', cwd: tree.cwd, worktree: { tree, project }, messages: [] };
	const peer: SessionRecord = { ...structuredClone(record), id: 'two', agent: 'claude' };
	const records = new Map([record, peer].map(item => [item.id, item]));
	const session = { busy: false, activeChildren: false, awaitingInput: false, configuring: false, snapshot() {}, suspend() {} };
	const other = { ...session, activeChildren: true };
	let draft = true;
	const checkouts = new SessionWorktrees(path => path === project, records, id => id === record.id ? session : other, id => id === peer.id && draft);
	const registered = git(project, 'worktree', 'list', '--porcelain');
	const options = { count: 2, includeChanges: true };
	assert.equal(await checkouts.prepare(project, options, () => false), undefined);
	const stillCurrent = () => git(project, 'worktree', 'list', '--porcelain') === registered;
	assert.equal(await checkouts.prepare(project, options, stillCurrent), undefined);
	assert.equal(git(project, 'worktree', 'list', '--porcelain'), registered);
	await assert.rejects(checkouts.action(record, 'apply'), /Wait for chats/);
	other.activeChildren = false;
	await assert.rejects(checkouts.action(record, 'discard'), /clear drafts/);
	draft = false;
	window.showWarningMessage = () => undefined;
	await checkouts.action(record, 'discard');
	await validateWorktree(tree, project);
	window.showWarningMessage = () => { other.busy = true; return 'Apply Changes'; };
	await assert.rejects(checkouts.action(record, 'apply'), /Wait for chats/);
	assert.equal(await fs.readFile(original, 'utf8'), 'user\n');
	other.busy = false;
	window.showWarningMessage = (_question: string, _options: object, choice: string) => choice;
	await checkouts.action(record, 'apply');
	assert.equal(await fs.readFile(original, 'utf8'), 'applied\n');
	assert.match(checkouts.unavailable(peer)!, /read-only/);
	await checkouts.action(peer, 'discard');
	assert.equal(record.worktree?.state, 'discarded');
	assert.equal(peer.worktree?.state, 'discarded');
	await assert.rejects(fs.stat(tree.path), { code: 'ENOENT' });
});
