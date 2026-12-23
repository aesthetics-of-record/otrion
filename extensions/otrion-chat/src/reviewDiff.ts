/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { gitEnvironment } from './gitState';

const run = promisify(execFile);
const diff = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/'];

/** Git and all paths are local to the workspace extension host, including over SSH and in containers. */
async function git(cwd: string, args: string[], { index, preview }: { index?: string; preview?: boolean } = {}) {
	const env = gitEnvironment();
	if (index) { env.GIT_INDEX_FILE = index; }
	// Avoid buffering an entire large patch for a review prompt.
	const maxBuffer = preview ? 128 * 1024 : 16 * 1024 * 1024;
	try {
		const { stdout } = await run('git', ['-c', 'core.hooksPath=', '-c', 'core.quotePath=false', '-c', 'core.longpaths=true', ...args],
			{ cwd, env, windowsHide: true, timeout: 120_000, maxBuffer, encoding: 'buffer' });
		return stdout.toString();
	} catch (error) {
		if (preview && error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' && error.stdout?.length === maxBuffer) { return error.stdout.toString() as string; }
		throw error;
	}
}

function literal(file: string) {
	return ':(literal)' + file;
}

/** When a shell edit has no reported paths, point the reviewer at tracked changes without copying their contents. */
export async function trackedChanges(cwd: string) {
	return (await git(cwd, [...diff, '--relative', '--name-status', 'HEAD', '--', '.'], { preview: true })).trimEnd();
}

/** Restrict a review to literal files reported by the adapter, including newly created ones. */
export async function sessionDiff(cwd: string, files: string[]) {
	if (!files.length || files.some(file => !file || /^([/:]|[a-z]:)/i.test(file) || file.split(/[\\/]/).includes('..'))) {
		throw new Error('Choose files inside the session folder.');
	}
	// New files need an index entry to appear in the diff. Use a copy so the user's index stays intact.
	const folder = await mkdtemp(join(tmpdir(), 'otrion-index-'));
	try {
		const index = join(folder, 'index');
		const source = (await git(cwd, ['rev-parse', '--git-path', 'index'])).trimEnd();
		await copyFile(resolve(cwd, source), index);
		// Missing and deleted paths must not prevent review of the remaining files.
		const others = await git(cwd, ['ls-files', '-z', '--others', '--exclude-standard', '--', ...files.map(literal)], { index });
		const added = others.split('\0').filter(file => files.includes(file));
		if (added.length) { await git(cwd, ['add', '--intent-to-add', '--', ...added.map(literal)], { index }); }
		return await git(cwd, [...diff, '--stat', '--patch', '--relative', 'HEAD', '--', ...files.map(literal)], { index, preview: true });
	} finally { await rm(folder, { recursive: true, force: true, maxRetries: 3 }); }
}
