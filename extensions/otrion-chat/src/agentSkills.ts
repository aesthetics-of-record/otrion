/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { lstat, mkdir, readdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';
import type { AgentId } from './agentCatalog';
import { skillDescription } from './pluginInventory';
import type { PluginEntry } from './agentPlugins';

function userSkills(id: AgentId, env: NodeJS.ProcessEnv) {
	const home = env.HOME || homedir();
	switch (id) {
		case 'grok': return path.join(env.GROK_HOME || path.join(home, '.grok'), 'skills');
		case 'claude': return path.join(env.CLAUDE_CONFIG_DIR || path.join(home, '.claude'), 'skills');
		case 'codex': return path.join(env.CODEX_HOME || path.join(home, '.codex'), 'skills');
		case 'antigravity': return path.join(home, '.gemini', 'config', 'skills');
	}
}

export async function standaloneSkills(id: AgentId, env: NodeJS.ProcessEnv, cwd: string) {
	const roots = new Map<string, string>([[userSkills(id, env), 'User']]);
	if (id === 'codex') { roots.set(path.join(env.HOME || homedir(), '.agents', 'skills'), 'Shared user'); }
	const project = id === 'claude' ? '.claude' : id === 'grok' ? '.grok' : '.agents';
	const folder = path.join(cwd, project, 'skills');
	if (!roots.has(folder)) { roots.set(folder, project === '.agents' ? 'Shared project' : 'Project'); }
	const entries: PluginEntry[] = [];
	for (const [dir, scope] of roots) {
		if (!(await lstat(dir).catch(() => undefined))?.isDirectory()) { continue; }
		for (const item of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
			if (!item.isDirectory() || !/^[\w][\w.-]{0,159}$/.test(item.name)) { continue; }
			const skillFile = path.join(dir, item.name, 'SKILL.md');
			if ((await lstat(skillFile).catch(() => undefined))?.isFile()) {
				entries.push({ kind: 'skill', name: item.name, scope, market: '', skillFile, description: await skillDescription(skillFile), components: [], actions: [] });
			}
		}
	}
	return entries;
}

// Never create skills in a shared workspace or replace a user's skill.
export async function createSkill(id: AgentId, env: NodeJS.ProcessEnv, name: string) {
	if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) || name.length > 64) { throw new Error('Invalid skill name.'); }
	const root = userSkills(id, env);
	await mkdir(root, { recursive: true });
	if (!(await lstat(root)).isDirectory()) { throw new Error('Invalid skills directory.'); }
	const folder = path.join(root, name);
	await mkdir(folder);
	const file = path.join(folder, 'SKILL.md');
	await writeFile(file, '---\nname: ' + name + '\ndescription: Describe when to use this skill.\n---\n\n# ' + name + '\n\n', { flag: 'wx' });
	return file;
}
