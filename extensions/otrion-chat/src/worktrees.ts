/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants, copyFile, cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import type { CancellationToken } from 'vscode';
import { gitEnvironment } from './gitState';

/** Only stored by the extension host. Never take checkout paths from a webview or an agent. */
export interface Worktree {
	/** The original checkout, which may itself be a linked worktree. */
	root: string;
	/** A comparison or review can originate inside another Otrion checkout. */
	parent?: string;
	/** The detached checkout and the session's project folder within it. */
	path: string;
	cwd: string;
	/** The commit used to create this checkout, even if the agent subsequently commits. */
	base: string;
}

const run = promisify(execFile);
const managedFolder = 'otrion-worktrees';
const marker = 'otrion-worktree.json';
const invalid = 'This worktree no longer matches the saved session. Check it with git worktree list.';
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const applying = new Set<string>();
const diff = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/'];

/** An isolated session reads project objects but writes its baseline only under its Git registration. */
interface PrivateObjects {
	directory: string;
	shared: string;
}

function privateObjects(common: string, directory: string): PrivateObjects {
	return { directory: join(directory, 'otrion-objects'), shared: join(common, 'objects') };
}

/** Git and all paths are local to the workspace extension host, including over SSH and in containers. */
async function git(cwd: string, args: string[], index?: string, objects?: PrivateObjects, allowPartialPreview = false): Promise<Buffer> {
	const env = gitEnvironment();
	if (index) { env.GIT_INDEX_FILE = index; }
	if (objects) {
		env.GIT_OBJECT_DIRECTORY = objects.directory;
		env.GIT_ALTERNATE_OBJECT_DIRECTORIES = JSON.stringify(objects.shared);
	}
	// Avoid buffering an entire large patch for a review prompt.
	const maxBuffer = allowPartialPreview ? 128 * 1024 : 16 * 1024 * 1024;
	try {
		const { stdout } = await run('git', ['-c', 'core.hooksPath=', '-c', 'core.quotePath=false', '-c', 'core.longpaths=true', ...args],
			{ cwd, env, windowsHide: true, timeout: 120_000, maxBuffer, encoding: 'buffer' });
		return stdout;
	} catch (error) {
		if (error.code === 'ENOENT') { throw new Error('Git or the working directory is unavailable on this host.'); }
		if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
			if (allowPartialPreview && error.stdout?.length === maxBuffer) { return error.stdout; }
			throw new Error('The change is larger than 16 MB. Review it directly in the worktree.');
		}
		throw new Error(error.stderr?.toString().trim() || error.message);
	}
}

function inside(root: string, path: string) {
	const part = relative(root, path);
	return !isAbsolute(part) && part !== '..' && !part.startsWith('..' + sep);
}

/** Keep project file mentions in the checkout, including selections originating in the source editor. */
export function worktreeFile(tree: Worktree, project: string, file: string) {
	if (inside(tree.path, file)) { return file; }
	if (tree.parent && inside(tree.parent, file)) { return join(tree.path, relative(tree.parent, file)); }
	if (inside(project, file)) { return join(tree.cwd, relative(project, file)); }
	if (inside(tree.root, file)) { return join(tree.path, relative(tree.root, file)); }
	return file;
}

async function repository(cwd: string) {
	const [root, common, directory, head] = (await git(cwd, ['rev-parse', '--show-toplevel', '--git-common-dir', '--absolute-git-dir', 'HEAD^{commit}', '--'])).toString().split(/\r?\n/);
	if (!objectId.test(head)) { throw new Error('Worktree isolation requires a Git repository with a commit.'); }
	return { root: await realpath(root), common: await realpath(resolve(cwd, common)), directory: await realpath(directory), head };
}

interface CheckoutOptions {
	count: number;
	includeChanges: boolean;
	parent?: Worktree;
	token?: CancellationToken;
}

/** Take one snapshot before creating any checkout. Each copy can outlive all of its siblings. */
export async function createWorktrees(cwd: string, options: CheckoutOptions): Promise<Worktree[]> {
	const { count, includeChanges, parent, token } = options;
	if (!Number.isSafeInteger(count) || count < 1) { throw new Error(invalid); }
	const project = await realpath(cwd);
	const { root, common, head } = await repository(project);
	if (!inside(root, project)) { throw new Error(invalid); }
	if (parent) {
		if (parent.path !== root || parent.cwd !== project) { throw new Error(invalid); }
		await ownedWorktree(parent);
	}
	const folder = join(common, managedFolder);
	await mkdir(folder, { recursive: true });
	if (await realpath(folder) !== folder) { throw new Error(invalid); }
	const temporary = await mkdtemp(join(folder, '.prepare-'));
	const created: Worktree[] = [];
	try {
		const objects = privateObjects(common, temporary);
		const snapshot = includeChanges ? await capture(root, head, objects) : undefined;
		for (let i = 0; i < count; i++) {
			if (token?.isCancellationRequested) { throw new Error('Worktree creation cancelled.'); }
			const path = join(folder, randomUUID());
			const tree: Worktree = {
				root: parent?.root ?? root, parent: parent?.path, base: head, path, cwd: join(path, relative(root, project)),
			};
			const directory = join(common, 'worktrees', basename(path));
			await git(root, ['worktree', 'add', '--detach', '--', path, head]);
			created.push(tree);
			if (snapshot) {
				const copy = privateObjects(common, directory);
				await cp(objects.directory, copy.directory, { recursive: true, mode: constants.COPYFILE_FICLONE });
				// Only update the new working files. The checkout's actual index stays at HEAD.
				const index = join(temporary, 'index');
				await copyFile(join(directory, 'index'), index);
				await git(path, ['read-tree', '--reset', '-u', snapshot], index, copy);
			}
			if (!(await stat(tree.cwd)).isDirectory() || await realpath(tree.cwd) !== tree.cwd) { throw new Error('The project folder must exist in the worktree.'); }
			await writeFile(join(directory, marker), JSON.stringify({ ...tree, snapshot }), { flag: 'wx' });
		}
		if (token?.isCancellationRequested) { throw new Error('Worktree creation cancelled.'); }
		return created;
	} catch (error) {
		// None of these checkouts has been exposed to a chat yet.
		await Promise.all(created.map(tree => git(root, ['worktree', 'remove', '--force', '--', tree.path])));
		throw error;
	} finally {
		await rm(temporary, { recursive: true, force: true, maxRetries: 3 });
	}
}

/** Verify Git's two-way registration and our own record independently of restored session metadata. */
async function ownedWorktree(tree: Worktree, cwd?: string) {
	if (!tree || ![tree.root, tree.path, tree.cwd].every(path => typeof path === 'string' && isAbsolute(path))
		|| typeof tree.base !== 'string' || !objectId.test(tree.base)
		|| !inside(tree.path, tree.cwd) || !/^[a-f0-9-]{36}$/.test(basename(tree.path))) { throw new Error(invalid); }
	const { root, common } = await repository(tree.root);
	const name = basename(tree.path);
	if (root !== tree.root || join(common, managedFolder, name) !== tree.path || await realpath(tree.path) !== tree.path) { throw new Error(invalid); }
	if (tree.parent !== undefined && (typeof tree.parent !== 'string' || !/^[a-f0-9-]{36}$/.test(basename(tree.parent))
		|| tree.parent === tree.path || join(common, managedFolder, basename(tree.parent)) !== tree.parent)) { throw new Error(invalid); }
	const checkout = await repository(tree.path);
	if (checkout.root !== tree.path || checkout.common !== common || checkout.directory !== join(common, 'worktrees', name)) { throw new Error(invalid); }
	const registration = await readFile(join(checkout.directory, marker), 'utf8').catch(error => {
		if (error.code !== 'ENOENT') { throw error; }
		// Worktrees created before independent sessions used this filename.
		return readFile(join(checkout.directory, 'otrion-team.json'), 'utf8');
	});
	const saved: Worktree & { snapshot?: string } = JSON.parse(registration);
	if (saved.root !== tree.root || saved.parent !== tree.parent || saved.path !== tree.path || saved.cwd !== tree.cwd || saved.base !== tree.base) { throw new Error(invalid); }
	if (saved.snapshot !== undefined && (typeof saved.snapshot !== 'string' || !objectId.test(saved.snapshot))) { throw new Error(invalid); }
	if (cwd !== undefined) {
		const project = await realpath(cwd);
		if (!inside(tree.root, project) || relative(tree.root, project) !== relative(tree.path, tree.cwd) || await realpath(tree.cwd) !== tree.cwd) {
			throw new Error(invalid);
		}
	}
	return { base: saved.snapshot ?? tree.base, objects: saved.snapshot ? privateObjects(common, checkout.directory) : undefined };
}

/** Check a restored session's directory against the original project before starting a process. */
export async function validateWorktree(tree: Worktree, cwd: string): Promise<void> {
	await ownedWorktree(tree, cwd);
}

/** Use an index copy. Only a private baseline needs blobs, other previews just need intent-to-add. */
async function withIndex<T>(cwd: string, operation: (index: string) => Promise<T>,
	{ snapshot, files }: { snapshot?: PrivateObjects; files?: string[] } = {}): Promise<T> {
	const folder = await mkdtemp(join(tmpdir(), 'otrion-index-'));
	try {
		const index = join(folder, 'index');
		const source = (await git(cwd, ['rev-parse', '--git-path', 'index'])).toString().trimEnd();
		await copyFile(resolve(cwd, source), index);
		if (files) {
			// Missing and deleted paths must not prevent review of the remaining files.
			const others = await git(cwd, ['ls-files', '-z', '--others', '--exclude-standard', '--', ...files.map(literal)], index);
			const added = others.toString().split('\0').filter(file => files.includes(file));
			if (added.length) { await git(cwd, ['add', '--intent-to-add', '--', ...added.map(literal)], index); }
		} else {
			await git(cwd, ['add', ...(snapshot ? [] : ['--intent-to-add']), '--all', '--', '.'], index, snapshot);
		}
		return await operation(index);
	} finally { await rm(folder, { recursive: true, force: true, maxRetries: 3 }); }
}

/** Keep uncommitted inputs out of the shared object database. They disappear with the linked worktree. */
async function capture(root: string, head: string, objects: PrivateObjects) {
	await mkdir(objects.directory, { mode: 0o700 });
	return withIndex(root, async index => {
		const snapshot = (await git(root, ['write-tree'], index, objects)).toString().trim();
		const base = (await git(root, ['rev-parse', head + '^{tree}'])).toString().trim();
		if (snapshot === base) { return undefined; }
		const changes = await git(root, [...diff, '--cached', '--raw', head, '--'], index, objects);
		if (/^:(?:160000 |[0-7]{6} 160000 )/m.test(changes.toString())) {
			throw new Error('Changes to Git submodules must be applied manually.');
		}
		return snapshot;
	}, { snapshot: objects });
}

async function applyPatch(cwd: string, index: string, patch: Buffer) {
	// Plain git apply does not update submodule checkouts and can silently skip their gitlinks.
	if (/^(?:index [a-f0-9]+\.\.[a-f0-9]+|(?:new file|deleted file|old|new) mode) 160000$/m.test(patch.toString('latin1'))) {
		throw new Error('Changes to Git submodules must be applied manually.');
	}
	const file = index + '.patch';
	await writeFile(file, patch);
	// Git checks the entire patch before applying it. No --reject, --3way, staging or automatic commits.
	await git(cwd, ['apply', '--whitespace=nowarn', '--', file]);
}

function literal(file: string) {
	return ':(literal)' + file;
}

function preview(cwd: string, args: string[], compact: boolean, options: { objects?: PrivateObjects; files?: string[] } = {}) {
	return withIndex(cwd, async index => (await git(cwd, [...diff, '--stat', '--patch', ...args], index, options.objects, compact)).toString(), { files: options.files });
}

/** When a shell edit has no reported paths, point the reviewer at tracked changes without copying their contents. */
export async function trackedChanges(cwd: string) {
	return (await git(cwd, [...diff, '--relative', '--name-status', 'HEAD', '--', '.'], undefined, undefined, true)).toString().trimEnd();
}

/** Restrict a review to literal files reported by the adapter, including newly created ones. */
export async function sessionDiff(cwd: string, files: string[]): Promise<string> {
	if (!files.length || files.some(file => !file || /^([/:]|[a-z]:)/i.test(file) || file.split(/[\\/]/).includes('..'))) {
		throw new Error('Choose files inside the session folder.');
	}
	return preview(cwd, ['--relative', 'HEAD', '--', ...files.map(literal)], true, { files });
}

export async function worktreeDiff(tree: Worktree, compact = false, snapshot?: Worktree): Promise<string> {
	const { base, objects } = await ownedWorktree(tree);
	if (snapshot && snapshot.parent !== tree.path) { throw new Error(invalid); }
	return preview(snapshot?.path ?? tree.path, [base, '--'], compact, { objects });
}

export interface ChangeSummary {
	files: number;
	additions: number;
	deletions: number;
}

/** Summarize content changes, including new files, without loading patches into the comparison. */
export async function worktreeSummary(tree: Worktree): Promise<ChangeSummary> {
	const { base, objects } = await ownedWorktree(tree);
	return withIndex(tree.path, async index => {
		const output = await git(tree.path, [...diff, '--numstat', '-z', base, '--'], index, objects);
		const summary = { files: 0, additions: 0, deletions: 0 };
		for (const file of output.toString().split('\0')) {
			if (!file) { continue; }
			const [added, deleted] = file.split('\t', 2);
			summary.files++;
			summary.additions += Number(added) || 0;
			summary.deletions += Number(deleted) || 0;
		}
		return summary;
	});
}

/** Apply as unstaged edits. Refuse overlapping changes and leave the checkout available for review. */
export async function applyWorktree(tree: Worktree): Promise<boolean> {
	const { base, objects } = await ownedWorktree(tree);
	const target = tree.parent ?? tree.root;
	if (tree.parent) {
		const parent = await repository(target);
		if (parent.root !== target || parent.common !== (await repository(tree.root)).common) { throw new Error(invalid); }
	}
	if (applying.has(target)) { throw new Error('Wait for the current worktree to finish applying.'); }
	applying.add(target);
	try {
		return await applyChanges(tree, target, base, objects);
	} finally { applying.delete(target); }
}

async function applyChanges(tree: Worktree, target: string, base: string, objects?: PrivateObjects) {
	return withIndex(tree.path, async index => {
		const patch = await git(tree.path, [...diff, '--binary', '--full-index', base, '--'], index, objects);
		if (!patch.length) { return false; }
		const files = async (cwd: string, cached: boolean, temp?: string) => {
			const names = await git(cwd, [...diff, '--name-only', '-z', ...(cached ? ['--cached'] : []), base, '--'], temp, objects);
			return names.toString().split('\0').filter(Boolean);
		};
		const changed = new Set(await files(tree.path, false, index));
		// A local file can be updated when its contents still match the snapshot.
		const local = objects
			? await withIndex(target, temp => files(target, false, temp))
			: [...await files(target, true), ...await files(target, false)];
		const overlaps = local.find(path => changed.has(path));
		if (overlaps) { throw new Error('Your checkout also changed ' + overlaps + '. Review the worktree and resolve the changes manually.'); }
		await applyPatch(target, index, patch);
		return true;
	});
}

/** Called only after explicit user confirmation, including when the checkout has uncommitted changes. */
export async function discardWorktree(tree: Worktree): Promise<void> {
	await ownedWorktree(tree);
	await git(tree.root, ['worktree', 'remove', '--force', '--', tree.path]);
}
