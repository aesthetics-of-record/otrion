/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import * as path from 'node:path';
import { promisify, stripVTControlCharacters } from 'node:util';
import type { AgentId } from './agentCatalog';

export interface NativeCommand { command: string; args: string[]; env: NodeJS.ProcessEnv; terminalEnv?: NodeJS.ProcessEnv }

export async function runCli(id: AgentId, native: NativeCommand, cwd: string, args: string[], timeout = 15_000, maxBuffer = 1024 * 1024) {
	const prefix = id === 'codex' ? ['cli'] : id === 'claude' ? ['--cli'] : [];
	const { stdout } = await promisify(execFile)(native.command, [...native.args, ...prefix, ...args], {
		cwd, env: { ...native.env, NO_COLOR: '1' }, windowsHide: true, timeout, maxBuffer,
	});
	return stripVTControlCharacters(stdout).trim();
}

export function serverUrl(value: string) {
	if (!URL.canParse(value)) { return; }
	const url = new URL(value);
	if (url.username || url.password || url.search || url.hash || !['https:', 'http:'].includes(url.protocol)) { return; }
	return url.href;
}

export async function addServer(id: AgentId, native: NativeCommand, cwd: string, name: string, endpoint: string) {
	const url = serverUrl(endpoint);
	if (!url || !/^[\w][\w-]{0,63}$/.test(name)) { throw new Error('Invalid server name or URL.'); }
	// Some CLIs replace an existing server on add. Recheck the live list immediately before writing.
	const existing = await agentServers(id, native, cwd);
	if (!existing) { throw new Error('Refresh the server list before adding a server.'); }
	if (existing.some(server => server.name.toLowerCase() === name.toLowerCase())) { throw new Error('A server with this name already exists.'); }
	const args = id === 'codex' ? [name, '--url', url] : id === 'antigravity' ? ['--type', 'http', name, url]
		: ['--scope', 'user', '--transport', 'http', name, url];
	try { await runCli(id, native, cwd, ['mcp', 'add', ...args]); }
	catch { throw new Error('The CLI could not add this server. Check the URL and permissions.'); }
}

export interface AgentServer {
	name: string;
	enabled?: boolean;
	status?: 'Connected' | 'Pending approval' | 'Needs auth' | 'Failed' | 'Disabled' | 'Not checked' | 'Pending' | 'Detected';
	source?: string;
	plugin?: string;
	auth?: 'OAuth' | 'Token' | 'Needs auth' | 'Unknown' | 'Unsupported';
	tools?: string[];
}

export function mcpAuth(value: unknown): AgentServer['auth'] {
	switch (value) {
		case 'o_auth': case 'oAuth': case 'oauth': return 'OAuth';
		case 'bearer_token': case 'bearerToken': return 'Token';
		case 'not_logged_in': case 'notLoggedIn': return 'Needs auth';
		case 'unsupported': return 'Unsupported';
		default: return value === undefined ? undefined : 'Unknown';
	}
}

// Only return display names and fixed status labels. CLI output can contain credentials, URLs and command arguments.
export function parseAgentServers(id: AgentId, text: string): AgentServer[] | undefined {
	if (id === 'codex' || id === 'grok') {
		const records: unknown = JSON.parse(text);
		if (!Array.isArray(records)) { return; }
		return records.flatMap(entry => typeof entry?.name === 'string' && typeof entry.enabled === 'boolean'
			? [{ name: entry.name, enabled: entry.enabled, ...(entry.auth_status !== undefined ? { auth: mcpAuth(entry.auth_status) } : {}), ...(id === 'grok' && entry.scope === 'project' ? { source: 'Project' } : {}) }] : []);
	}
	if (/^No MCP servers (configured|found)/im.test(text)) { return []; }
	const servers: AgentServer[] = [];
	for (const line of text.split(/\r?\n/)) {
		if (id === 'antigravity') {
			const match = /^\s*([\w.:-]+)\s+(?:http|sse|stdio|streamable-http)\s+(enabled|disabled)\b/i.exec(line);
			if (match) { servers.push({ name: match[1], enabled: match[2].toLowerCase() === 'enabled' }); }
			continue;
		}
		const match = /^([\p{L}\p{N}_.: @()-]{1,180}?):\s+.*\s+-\s+(.+)$/u.exec(line);
		if (!match) { continue; }
		const summary = match[2];
		const status = /pending approval/i.test(summary) ? 'Pending approval' : /disabled/i.test(summary) ? 'Disabled'
			: /needs? (?:auth|login)|authentication required|not logged in|unauthorized/i.test(summary) ? 'Needs auth' : /failed|error/i.test(summary) ? 'Failed'
			: /\bconnected\b/i.test(summary) ? 'Connected' : /pending/i.test(summary) ? 'Pending' : 'Not checked';
		const plugin = /^plugin:([\w.-]+):/.exec(match[1])?.[1];
		servers.push({ name: match[1], status, plugin });
	}
	return servers.length ? servers : undefined;
}

interface GrokPlugin {
	name: string;
	enabled: boolean;
	path: string;
	provides?: { skills?: number; mcpServers?: number; hooks?: boolean };
}

interface GrokServer {
	name: string;
	source?: { type?: string; plugin_name?: string; path?: string };
}

function within(root: string, file: string) {
	const relative = path.relative(root, file);
	return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

// Inspect includes other agents' plugins, sometimes with the same name as
// a local install. Match the source directory before using any of its data.
export async function grokInspection(native: NativeCommand, cwd: string) {
	try {
		const data = JSON.parse(await runCli('grok', native, cwd, ['inspect', '--json'], 8000, 8 * 1024 * 1024));
		const home = native.env.GROK_HOME;
		const workspace = await realpath(cwd);
		const plugins: GrokPlugin[] = Array.isArray(data.plugins) ? data.plugins.filter((plugin: GrokPlugin) => {
			if (typeof plugin?.path !== 'string' || !path.isAbsolute(plugin.path)) { return false; }
			if (home && within(home, plugin.path)) { return true; }
			const folder = path.dirname(plugin.path);
			const profile = path.dirname(folder);
			return path.basename(folder) === 'plugins' && path.basename(profile) === '.grok' && within(path.dirname(profile), workspace);
		}) : [];
		const servers: GrokServer[] = Array.isArray(data.mcpServers) ? data.mcpServers.filter((server: GrokServer) => {
			const source = server?.source;
			if (source?.type === 'plugin') {
				return plugins.some(plugin => plugin.name === source.plugin_name && plugin.path === source.path);
			}
			return source?.type === 'mcpJson' && typeof source.path === 'string' && path.isAbsolute(source.path)
				&& path.basename(source.path) === '.mcp.json' && within(path.dirname(source.path), workspace);
		}) : [];
		return { plugins, servers };
	} catch { return undefined; }
}

export async function agentServers(id: AgentId, native: NativeCommand, cwd: string, inspectionTask?: ReturnType<typeof grokInspection>) {
	const args = ['mcp', 'list'];
	if (id === 'codex' || id === 'grok') { args.push('--json'); }
	let servers: AgentServer[] | undefined;
	try { servers = parseAgentServers(id, await runCli(id, native, cwd, args)); }
	catch { return undefined; }
	if (id === 'grok' && servers) {
		const inspection = await (inspectionTask ?? grokInspection(native, cwd));
		for (const server of inspection?.servers ?? []) {
			const name = server?.name;
			if (typeof name !== 'string' || !/^[\w.:-]{1,160}$/.test(name) || servers.some(item => item.name === name)) { continue; }
			const source = server.source;
			const plugin = source?.type === 'plugin' && typeof source.plugin_name === 'string' && /^[\w.-]+$/.test(source.plugin_name) ? source.plugin_name : undefined;
			servers.push({ name, status: 'Detected', plugin, source: source?.type === 'mcpJson' ? 'Project · .mcp.json' : undefined });
		}
	}
	return servers;
}

export async function toggleServer(id: AgentId, native: NativeCommand, cwd: string, server: AgentServer) {
	if ((id !== 'grok' && id !== 'antigravity') || typeof server.enabled !== 'boolean' || !/^[\w][\w.:-]{0,127}$/.test(server.name)) {
		throw new Error('This server cannot be changed from Otrion.');
	}
	try { await runCli(id, native, cwd, ['mcp', server.enabled ? 'disable' : 'enable', server.name]); }
	catch { throw new Error('The agent could not change this MCP server. Check its CLI configuration.'); }
}
