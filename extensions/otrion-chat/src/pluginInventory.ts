/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { lstat, readFile, readdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { AgentId } from './agentCatalog';

// Inspect only conventional files under an installed plugin. Never follow paths from the manifest.
async function manifest(root: string, file: string) {
	try {
		const path = join(root, file);
		const stat = await lstat(path);
		if (stat.isFile() && stat.size < 256 * 1024) { return JSON.parse(await readFile(path, 'utf8')); }
	} catch { /* Inventory is optional. */ }
	return undefined;
}

/** Count actual SKILL.md files in skills/ and grouped collections such as architect/skills/. */
async function installedSkills(root: string) {
	const names: string[] = [];
	const queue = [{ path: root, name: '', depth: 0, collection: false }];
	for (let i = 0; i < queue.length; i++) {
		const { path, name, depth, collection } = queue[i];
		const children = await readdir(path, { withFileTypes: true }).catch(() => []);
		if (collection && children.some(child => child.isFile() && child.name === 'SKILL.md')) {
			names.push(name);
			continue;
		}
		for (const child of children) {
			if (depth >= 5 || queue.length >= 512) { break; }
			if (!child.isDirectory() || !/^[\w-][\w.-]{0,159}$/.test(child.name) || child.name === 'node_modules') { continue; }
			const inside = collection || child.name === 'skills';
			if (inside || !depth) {
				queue.push({ path: join(path, child.name), name: child.name, depth: depth + 1, collection: inside });
			}
		}
	}
	return names.sort();
}

export async function pluginInventory(id: AgentId, row: { source?: { path?: string }; installPath?: string; path?: string }) {
	const directory = id === 'codex' ? row.source?.path : id === 'claude' ? row.installPath : row.path;
	if (typeof directory !== 'string' || !isAbsolute(directory)) { return; }
	const folders = await readdir(directory, { withFileTypes: true }).catch(() => []);
	const has = (name: string) => folders.some(file => file.isDirectory() && file.name === name);
	const components = ['skills', 'commands', 'agents', 'hooks'].filter(has);
	const skillNames = await installedSkills(directory);
	const metadata = '.' + id + '-plugin';
	const plugin = has(metadata) ? await manifest(join(directory, metadata), 'plugin.json') : undefined;
	const servers = plugin?.mcpServers;
	if (plugin?.hooks && !components.includes('hooks')) { components.push('hooks'); }
	const names: string[] = [];
	if (servers && typeof servers === 'object') { names.push(...Object.keys(servers)); }
	else {
		const files = ['.mcp.json', 'mcp.json', 'mcp_config.json'];
		if (has(metadata)) { files.push(metadata + '/mcp.json'); }
		for (const file of files) {
			const config = await manifest(directory, file);
			if (config?.mcpServers) {
				names.push(...Object.keys(config.mcpServers));
				break;
			}
		}
	}
	return { components, skillNames, names: names.filter(name => /^[\w][\w.-]{0,159}$/.test(name)) };
}
