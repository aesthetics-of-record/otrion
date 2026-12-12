/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { lstat, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import * as path from 'node:path';
import type { AgentId } from './agentCatalog';

// Match each CLI's user scope. In particular, never write a workspace .mcp.json
// or use Grok's discovery HOME in place of its active GROK_HOME.
export function mcpConfig(id: AgentId, env: NodeJS.ProcessEnv) {
	const home = (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || homedir();
	switch (id) {
		case 'codex': return path.join(env.CODEX_HOME || path.join(home, '.codex'), 'config.toml');
		case 'grok': return path.join(env.GROK_HOME || path.join(home, '.grok'), 'config.toml');
		case 'claude': return path.join(env.CLAUDE_CONFIG_DIR || home, '.claude.json');
		case 'antigravity': return path.join(home, '.gemini', 'config', 'mcp_config.json');
	}
}

// Claude's .claude.json also has nested, project-specific mcpServers maps.
// Only position the editor at the user's top-level map.
export function mcpConfigOffset(file: string, text: string) {
	if (file.endsWith('.toml')) {
		const section = text.search(/^[ \t]*\[\s*mcp_servers[.\]]/m);
		return section === -1 ? text.length : section;
	}
	let depth = 0;
	for (const token of text.matchAll(/"(?:[^"\\]|\\.)*"|[{}]/g)) {
		if (token[0] === '{') { depth++; }
		else if (token[0] === '}') { depth--; }
		else if (depth === 1 && token[0] === '"mcpServers"') {
			const field = /^"mcpServers"\s*:\s*\{/.exec(text.slice(token.index));
			if (field) { return token.index + field[0].length; }
		}
	}
	return text.indexOf('{') + 1;
}

export async function ensureMcpConfig(id: AgentId, env: NodeJS.ProcessEnv) {
	const file = mcpConfig(id, env);
	if (!path.isAbsolute(file)) { throw new Error('Invalid profile.'); }
	await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	const template = file.endsWith('.toml')
		? '# [mcp_servers.example]\n# url = "https://example.org/mcp"\n'
		: '{\n  "mcpServers": {\n  }\n}\n';
	try { await writeFile(file, template, { flag: 'wx', mode: 0o600 }); }
	catch (error) { if (error.code !== 'EEXIST') { throw error; } }
	if (!(await lstat(file)).isFile()) { throw new Error('Expected a regular configuration file.'); }
	return file;
}
