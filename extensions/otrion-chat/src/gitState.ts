/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { execFile } from 'node:child_process';
import { normalize } from 'node:path';
import { promisify } from 'node:util';

export interface GitState {
	kind: 'repo' | 'no-commit' | 'none' | 'unavailable';
	root?: string;
	/** Branch name, or the short commit ID for a detached HEAD. */
	branch?: string;
	detached?: boolean;
	reason?: string;
}

/** Always use the session's checkout, even when the host inherited a different Git environment. */
export function gitEnvironment(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
	for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_PREFIX', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES']) {
		delete env[key];
	}
	return env;
}

const execute = promisify(execFile);

/** One read-only process for the root, a verified commit and its symbolic ref. */
async function detect(cwd: string, run: typeof execute): Promise<GitState> {
	try {
		// Check .git relative to this checkout. A linked checkout can live under another repository's .git.
		const { stdout } = await run('git', ['rev-parse', '--show-prefix', '--show-toplevel', 'HEAD^{commit}', '--symbolic-full-name', 'HEAD', '--'], {
			cwd, windowsHide: true, timeout: 3000, env: { ...gitEnvironment(), LC_ALL: 'C', GIT_NO_LAZY_FETCH: '1' },
		});
		const [prefix, root, commit, ref] = stdout.split(/\r?\n/);
		if (prefix.startsWith('.git/')) { return { kind: 'none' }; }
		if (!root || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) || !ref) {
			return { kind: 'unavailable', reason: 'Git could not verify HEAD.' };
		}
		if (ref === 'HEAD') {
			return { kind: 'repo', root: normalize(root), branch: commit.slice(0, 8), detached: true };
		}
		return { kind: 'repo', root: normalize(root), branch: ref.replace(/^refs\/heads\//, '') };
	} catch (error) {
		if (error.killed || error.code === 'ETIMEDOUT') { return { kind: 'unavailable', reason: 'Git timed out.' }; }
		if (error.code === 'ENOENT') { return { kind: 'unavailable', reason: 'Git or the working directory was not found on this host.' }; }
		const message: string = error.stderr?.trim() ?? '';
		if (/^fatal: (not a git repository|this operation must be run in a work tree|cannot use bare repository)/m.test(message)) {
			return { kind: 'none' };
		}
		// The trailing -- makes Git treat HEAD as a revision even if a file has that name.
		if (error.stdout && message === 'fatal: bad revision \'HEAD^{commit}\'') {
			const [prefix, root] = error.stdout.split(/\r?\n/);
			if (prefix.startsWith('.git/')) { return { kind: 'none' }; }
			if (root) { return { kind: 'no-commit', root: normalize(root) }; }
		}
		if (message.includes('dubious ownership')) {
			return { kind: 'unavailable', reason: 'Git refused this repository due to dubious ownership (safe.directory).' };
		}
		return { kind: 'unavailable', reason: message.split(/\r?\n/, 1)[0].replace(/^fatal: /, '').slice(0, 160) || 'Git could not read this folder.' };
	}
}

interface Observation {
	state?: GitState;
	expires: number;
	pending?: Promise<GitState>;
}

const observations = new Map<string, Observation>();

/** For synchronous views only. Decisions and prompts should always await gitState. */
export function cachedGitState(cwd: string): GitState | undefined {
	return observations.get(cwd)?.state;
}

/** Coalesce simultaneous probes. Explicit refreshes bypass the short burst cache. */
export function gitState(cwd: string, refresh = false, run = execute): Promise<GitState> {
	const entry = observations.get(cwd) ?? { expires: 0 };
	if (entry.pending) { return entry.pending; }
	if (!refresh && entry.state && entry.expires > Date.now()) { return Promise.resolve(entry.state); }
	observations.delete(cwd);
	observations.set(cwd, entry);
	if (observations.size > 128) { observations.delete(observations.keys().next().value!); }
	entry.pending = detect(cwd, run).then(state => {
		entry.state = state;
		entry.expires = Date.now() + 1500;
		entry.pending = undefined;
		return state;
	});
	return entry.pending;
}
