/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { gitEnvironment } from './gitState';

/** Only stored by the extension host. Never take checkout paths from a webview or an agent. */
export interface TeamWorktree {
	/** The original checkout, which may itself be a linked worktree. */
	root: string;
	/** The detached checkout and the worker's project folder within it. */
	path: string;
	cwd: string;
	/** The commit used to create this checkout, even if the worker subsequently commits. */
	base: string;
}

const run = promisify(execFile);
const managedFolder = 'otrion-worktrees';
const marker = 'otrion-team.json';
const invalid = 'This worktree no longer matches the saved team workspace. Check it with git worktree list.';
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const applying = new Set<string>();
const diff = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/'];

/** A dependent worker reads project objects but writes its baseline only under its Git registration. */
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
	// The conductor sees at most 30k characters. Avoid buffering an entire large patch just to clip it.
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

async function repository(cwd: string) {
	const [root, common, directory, head] = (await git(cwd, ['rev-parse', '--show-toplevel', '--git-common-dir', '--absolute-git-dir', 'HEAD^{commit}'])).toString().split(/\r?\n/);
	if (!objectId.test(head)) { throw new Error('Worktree isolation requires a Git repository with a commit.'); }
	return { root: await realpath(root), common: await realpath(resolve(cwd, common)), directory: await realpath(directory), head };
}

/** Start at HEAD. Downstream tasks additionally need the results of previously applied work. */
export async function createWorktree(cwd: string, includeChanges = false): Promise<TeamWorktree> {
	const project = await realpath(cwd);
	const { root, common, head } = await repository(project);
	if (!inside(root, project)) { throw new Error(invalid); }
	// Keep it outside the project file list, on the same mount as the repository metadata.
	const parent = join(common, managedFolder);
	await mkdir(parent, { recursive: true });
	if (await realpath(parent) !== parent) { throw new Error(invalid); }
	const path = join(parent, randomUUID());
	const tree = { root, path, cwd: join(path, relative(root, project)), base: head };
	const directory = join(common, 'worktrees', basename(path));
	await git(root, ['worktree', 'add', '--detach', '--', path, head]);
	try {
		const snapshot = includeChanges ? await inheritChanges(tree, privateObjects(common, directory)) : undefined;
		if (!(await stat(tree.cwd)).isDirectory() || await realpath(tree.cwd) !== tree.cwd) { throw new Error('The project folder must exist in the current commit.'); }
		await writeFile(join(directory, marker), JSON.stringify({ ...tree, snapshot }), { flag: 'wx' });
		return tree;
	} catch (error) {
		await git(root, ['worktree', 'remove', '--force', '--', path]);
		throw error;
	}
}

/** Verify Git's two-way registration and our own record independently of restored session metadata. */
async function ownedWorktree(tree: TeamWorktree, cwd?: string) {
	if (!tree || ![tree.root, tree.path, tree.cwd].every(path => typeof path === 'string' && isAbsolute(path))
		|| typeof tree.base !== 'string' || !objectId.test(tree.base)
		|| !inside(tree.path, tree.cwd) || !/^[a-f0-9-]{36}$/.test(basename(tree.path))) { throw new Error(invalid); }
	const { root, common } = await repository(tree.root);
	const name = basename(tree.path);
	if (root !== tree.root || join(common, managedFolder, name) !== tree.path || await realpath(tree.path) !== tree.path) { throw new Error(invalid); }
	const worker = await repository(tree.path);
	if (worker.root !== tree.path || worker.common !== common || worker.directory !== join(common, 'worktrees', name)) { throw new Error(invalid); }
	const saved: TeamWorktree & { snapshot?: string } = JSON.parse(await readFile(join(worker.directory, marker), 'utf8'));
	if (saved.root !== tree.root || saved.path !== tree.path || saved.cwd !== tree.cwd || saved.base !== tree.base) { throw new Error(invalid); }
	if (saved.snapshot !== undefined && (typeof saved.snapshot !== 'string' || !objectId.test(saved.snapshot))) { throw new Error(invalid); }
	if (cwd !== undefined) {
		const project = await realpath(cwd);
		if (!inside(tree.root, project) || relative(tree.root, project) !== relative(tree.path, tree.cwd) || await realpath(tree.cwd) !== tree.cwd) {
			throw new Error(invalid);
		}
	}
	return { base: saved.snapshot ?? tree.base, objects: saved.snapshot ? privateObjects(common, worker.directory) : undefined };
}

/** Check a restored worker's directory against the current conductor before starting a process. */
export async function validateWorktree(tree: TeamWorktree, cwd: string): Promise<void> {
	await ownedWorktree(tree, cwd);
}

/** Use an index copy. Only a private baseline needs blobs, other previews just need intent-to-add. */
async function withIndex<T>(cwd: string, operation: (index: string) => Promise<T>, snapshot?: PrivateObjects): Promise<T> {
	const folder = await mkdtemp(join(tmpdir(), 'otrion-index-'));
	try {
		const index = join(folder, 'index');
		const source = (await git(cwd, ['rev-parse', '--git-path', 'index'])).toString().trimEnd();
		await copyFile(resolve(cwd, source), index);
		await git(cwd, ['add', ...(snapshot ? [] : ['--intent-to-add']), '--all', '--', '.'], index, snapshot);
		return await operation(index);
	} finally { await rm(folder, { recursive: true, force: true, maxRetries: 3 }); }
}

/** Keep uncommitted inputs out of the shared object database. They disappear with the linked worktree. */
async function inheritChanges(tree: TeamWorktree, objects: PrivateObjects) {
	await mkdir(objects.directory, { mode: 0o700 });
	return withIndex(tree.root, async index => {
		const snapshot = (await git(tree.root, ['write-tree'], index, objects)).toString().trim();
		const patch = await git(tree.root, [...diff, '--cached', '--binary', '--full-index', tree.base, '--'], index, objects);
		if (patch.length) { await applyPatch(tree.path, index, patch); }
		return snapshot;
	}, objects);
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

const formats = { preview: ['--stat', '--patch'], summary: ['--shortstat'], changes: ['--shortstat', '--patch'] };

function preview(cwd: string, args: string[], format: keyof typeof formats, objects?: PrivateObjects) {
	return withIndex(cwd, async index => (await git(cwd, [...diff, ...formats[format], ...args], index, objects, format === 'changes')).toString());
}

/** A shared checkout has no per-agent baseline. Only show the member's paths, including pre-existing edits. */
export async function sharedDiff(cwd: string, files: string[], format: keyof typeof formats = 'preview', observed: string[] = []): Promise<string> {
	const paths = files.map(file => file.replaceAll('\\', '/'));
	if (!paths.length || paths.some(path => !path || /^([/:]|[a-z]:)/i.test(path) || path.split('/').includes('..'))) {
		throw new Error('This task has no valid workspace-relative file scope.');
	}
	// Observed paths are actual filenames. For example, editing [id].ts must not include i.ts.
	const literal = new Set(observed);
	const specs = paths.map(path => (literal.has(path) ? ':(literal)' : ':(glob)') + path);
	return preview(cwd, ['--relative', 'HEAD', '--', ...specs], format);
}

export async function worktreeDiff(tree: TeamWorktree, format: keyof typeof formats = 'preview', cwd?: string): Promise<string> {
	const { base, objects } = await ownedWorktree(tree, cwd);
	return preview(tree.path, [base, '--'], format, objects);
}

/** Apply as unstaged edits. Refuse overlapping changes and leave the checkout available for review. */
export async function applyWorktree(tree: TeamWorktree): Promise<boolean> {
	const { base, objects } = await ownedWorktree(tree);
	if (applying.has(tree.root)) { throw new Error('Wait for the current worktree to finish applying.'); }
	applying.add(tree.root);
	try {
		return await applyChanges(tree, base, objects);
	} finally { applying.delete(tree.root); }
}

async function applyChanges(tree: TeamWorktree, base: string, objects?: PrivateObjects) {
	return withIndex(tree.path, async index => {
		const patch = await git(tree.path, [...diff, '--binary', '--full-index', base, '--'], index, objects);
		if (!patch.length) { return false; }
		const files = async (cwd: string, cached: boolean, temp?: string) => {
			const names = await git(cwd, [...diff, '--name-only', '-z', ...(cached ? ['--cached'] : []), base, '--'], temp, objects);
			return names.toString().split('\0').filter(Boolean);
		};
		const changed = new Set(await files(tree.path, false, index));
		// Downstream tasks can build on an unstaged file if its on-disk contents still match their baseline.
		const local = objects
			? await withIndex(tree.root, temp => files(tree.root, false, temp))
			: [...await files(tree.root, true), ...await files(tree.root, false)];
		const overlaps = local.find(path => changed.has(path));
		if (overlaps) { throw new Error('Your checkout also changed ' + overlaps + '. Review the worktree and resolve the changes manually.'); }
		await applyPatch(tree.root, index, patch);
		return true;
	});
}

/** Called only after explicit user confirmation, including when the checkout has uncommitted changes. */
export async function discardWorktree(tree: TeamWorktree): Promise<void> {
	await ownedWorktree(tree);
	await git(tree.root, ['worktree', 'remove', '--force', '--', tree.path]);
}
