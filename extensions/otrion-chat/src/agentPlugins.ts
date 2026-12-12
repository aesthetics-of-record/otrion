/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { isAbsolute } from 'node:path';
import type { AgentId } from './agentCatalog';
import { agentServers, grokInspection, mcpAuth, runCli, toggleServer, type AgentServer, type NativeCommand } from './agentCli';
import { pluginInventory, skillDescription, skillFiles } from './pluginInventory';
import { cursorMarket, cursorRepository, publicPlugins } from './pluginCatalog';
import { standaloneSkills } from './agentSkills';
import { AcpClient } from './acp';

export type PluginPage = 'installed' | 'marketplace' | 'sources';
export type PluginAction = 'removeServer' | 'enableServer' | 'disableServer' | 'install' | 'enable' | 'disable' | 'update' | 'uninstall' | 'refresh' | 'remove' | 'add';
export interface PluginEntry {
	kind?: 'mcp' | 'skill';
	owner?: string;
	author?: string;
	displayName?: string;
	website?: string;
	repository?: string;
	skillDescriptions?: (string | undefined)[];
	childIndex?: number;
	canOpenSkill?: boolean;
	issue?: string;
	cursorTarget?: string;
	skillFile?: string;
	servers?: AgentServer[];
	skills?: string[];
	name: string;
	market: string;
	version?: string;
	enabled?: boolean;
	scope?: string;
	description?: string;
	components: string[];
	actions: PluginAction[];
}

async function describe(entry: PluginEntry, inventory: Awaited<ReturnType<typeof pluginInventory>>) {
	if (!inventory) { return; }
	entry.author = inventory.author;
	entry.displayName = inventory.displayName;
	entry.description ||= inventory.description;
	entry.website = inventory.website;
	entry.repository = inventory.repository;
	entry.version ||= inventory.version;
	if (inventory.skills.length) {
		const files = inventory.skills.map(skill => skill.file);
		skillFiles.set(entry, files);
		entry.canOpenSkill = true;
		entry.skills = inventory.skills.map(skill => skill.name);
		entry.skillDescriptions = await Promise.all(files.map(skillDescription));
	}
}

const namePattern = /^[\w][\w.-]{0,159}$/;
const marketPattern = /^[\w][\w. -]{0,159}$/;
function label(value: unknown, pattern: RegExp) {
	return typeof value === 'string' && pattern.test(value) ? value : '';
}

export function directPlugin(page: PluginPage, value: string): PluginEntry {
	if (page === 'sources') {
		const [owner, repo, extra] = value.split('/');
		if (extra !== undefined || !namePattern.test(owner) || !namePattern.test(repo ?? '')) { throw new Error('Enter a GitHub repository as owner/repository.'); }
		return { name: value, market: '', components: [], actions: ['add'] };
	}
	const [name, market, extra] = value.split('@');
	if (page !== 'marketplace' || !namePattern.test(name) || !marketPattern.test(market ?? '') || extra !== undefined) {
		throw new Error('Enter a plugin ID such as name@marketplace.');
	}
	return { name, market, components: [], actions: ['install'] };
}

export async function parsePlugins(id: AgentId, page: PluginPage, output: string): Promise<PluginEntry[]> {
	const data = JSON.parse(output);
	const sources = page === 'sources';
	const installed = page === 'installed';
	const rows = Array.isArray(data) ? data : data[sources ? 'marketplaces' : installed ? 'installed' : 'available'];
	if (!Array.isArray(rows)) { throw new Error('Unsupported plugin list.'); }
	const entries: PluginEntry[] = [];
	for (const row of rows) {
		if (!row || typeof row !== 'object') { continue; }
		const key = typeof row.id === 'string' ? row.id : row.pluginId;
		const [pluginName, marketplace] = typeof key === 'string' ? key.split('@') : [];
		const name = label(row.name ?? pluginName, sources ? marketPattern : namePattern);
		if (!name) { continue; }
		const actions: PluginAction[] = [];
		if (sources) {
			const kind = label(row.marketplaceSource?.sourceType ?? row.kind ?? row.source, namePattern);
			if (id !== 'codex' || kind === 'git') { actions.push('refresh'); }
			if (id !== 'codex' || kind) { actions.push('remove'); }
			entries.push({ name, market: kind, actions, components: [] });
			continue;
		}
		if (id === 'grok' && (row.status === 'available') === installed) { continue; }
		if (!installed && (row.installed || row.installPolicy === 'NOT_AVAILABLE')) { continue; }
		const cursor = id === 'grok' && installed && row.source === cursorRepository;
		const market = cursor ? cursorMarket : label(row.marketplaceName ?? row.marketplace ?? marketplace, marketPattern);
		if ((!installed || id === 'codex' || id === 'claude') && !market) { continue; }
		const enabled = typeof row.enabled === 'boolean' ? row.enabled : undefined;
		const scope = ['user', 'project', 'local', 'managed'].includes(row.scope) ? row.scope : undefined;
		if (!installed) { actions.push('install'); }
		else if (scope !== 'managed' && row.installPolicy !== 'INSTALLED_BY_DEFAULT') {
			if (enabled !== true) { actions.push('enable'); }
			if (enabled !== false) { actions.push('disable'); }
			if (market !== 'builtin') {
				if (id !== 'antigravity' && !cursor) { actions.push('update'); }
				actions.push('uninstall');
			}
		}
		// Grok lists the entire checkout here. Inspect provides the selected plugin's subdirectory.
		const inventory = installed && id !== 'grok' ? await pluginInventory(id, row) : undefined;
		const components: string[] = [];
		for (const key of ['skills', 'commands', 'agents', 'hooks']) {
			const count = row.components?.[key]?.length;
			if (Number.isInteger(count) && count > 0) { components.push(count + ' ' + key); }
			else if (inventory?.components.includes(key)) { components.push(key[0].toUpperCase() + key.slice(1)); }
		}
		const servers = row.mcpServers ?? row.components?.mcpServers;
		const names = Array.isArray(servers) ? servers.map(server => typeof server === 'string' ? server : server?.name)
			: servers && typeof servers === 'object' ? Object.keys(servers) : inventory?.names ?? [];
		const safeNames = names.map(name => label(name, namePattern)).filter(Boolean);
		if (row.has_mcp && !safeNames.length) { components.push('MCP'); }
		const version = label(row.version, /^[\w.+-]{1,64}$/);
		const skills = row.components?.skills ?? row.skills;
		const entry: PluginEntry = { name, market, scope, enabled, actions, components,
			skills: Array.isArray(skills) ? skills.map(s => label(typeof s === 'string' ? s : s?.name, namePattern)).filter(Boolean) : undefined,
			servers: safeNames.map(name => ({ name, status: 'Not checked' })), version: version === 'unknown' ? undefined : version,
			description: typeof row.description === 'string' ? row.description.slice(0, 250) : undefined };
		await describe(entry, inventory);
		entries.push(entry);
	}
	return entries;
}

export async function listPlugins(id: AgentId, native: NativeCommand, cwd: string, page: PluginPage, inspectionTask?: ReturnType<typeof grokInspection>) {
	if (id === 'antigravity' && page !== 'installed') { return []; }
	const args = page === 'sources' ? ['plugin', 'marketplace', 'list', '--json'] : ['plugin', 'list', '--json'];
	if (page === 'marketplace') { args.push('--available'); }
	const entries = await parsePlugins(id, page, await runCli(id, native, cwd, args, 45_000, 48 * 1024 * 1024));
	if (id === 'grok' && page === 'installed') {
		const inspection = await (inspectionTask ?? grokInspection(native, cwd));
		for (const plugin of inspection?.plugins ?? []) {
			const name = label(plugin?.name, namePattern);
			if (!name || typeof plugin.enabled !== 'boolean') { continue; }
			const inventory = await pluginInventory('grok', { path: plugin.path });
			const servers = inventory?.names.map(name => ({ name, status: 'Not checked' as const }));
			const own = entries.find(item => item.name === name);
			if (own) {
				await describe(own, inventory);
				if (servers?.length) { own.servers = servers; }
				own.enabled = plugin.enabled;
				own.actions = own.actions.filter(action => action !== (plugin.enabled ? 'enable' : 'disable'));
				continue;
			}
			const components = [];
			const provides = plugin.provides;
			if (provides?.skills && Number.isInteger(provides.skills)) { components.push(provides.skills + ' skills'); }
			if (provides?.hooks) { components.push('Hooks'); }
			if (provides?.mcpServers) { components.push('MCP'); }
			const entry: PluginEntry = { name, market: 'Grok Build', components, servers, actions: [], enabled: plugin.enabled };
			await describe(entry, inventory);
			entries.push(entry);
		}
	}
	return entries;
}

export interface InstalledTools {
	entries: PluginEntry[];
	warning?: string;
}

/** Keep the CLI's real server ID for commands. A declared server alone is not proof of a connection. */
export function combineInstalled(id: AgentId, plugins: PluginEntry[], servers: AgentServer[]) {
	const entries = [...plugins];
	for (const server of servers) {
		const matches = plugins.filter(entry => server.plugin ? entry.name === server.plugin
			: entry.enabled !== false && entry.servers?.some(declared => declared.name === server.name));
		if (matches.length === 1) {
			const owner = matches[0];
			const prefix = 'plugin:' + owner.name + ':';
			const name = server.name.startsWith(prefix) ? server.name.slice(prefix.length) : server.name;
			const declared = owner.servers ??= [];
			const index = declared.findIndex(item => item.name === name || item.name === server.name);
			if (index >= 0) { declared[index] = server; }
			else { declared.push(server); }
			owner.components = owner.components.filter(part => part !== 'MCP');
			continue;
		}
		const actions: PluginAction[] = [];
		if ((id === 'grok' || id === 'antigravity') && typeof server.enabled === 'boolean' && /^[\w][\w.:-]{0,127}$/.test(server.name)) {
			actions.push(server.enabled ? 'disableServer' : 'enableServer');
		}
		if (!server.plugin && !server.source && server.status !== 'Pending approval' && server.status !== 'Detected' && /^[\w][\w-]{0,63}$/.test(server.name)) {
			actions.push('removeServer');
		}
		entries.push({ kind: 'mcp', name: server.name, market: server.source ?? server.plugin ?? '', servers: [server], components: [], actions });
	}
	return entries;
}

export async function installedTools(id: AgentId, native: NativeCommand, cwd: string): Promise<InstalledTools> {
	const inspection = id === 'grok' ? grokInspection(native, cwd) : undefined;
	const [plugins, servers] = await Promise.all([
		listPlugins(id, native, cwd, 'installed', inspection).catch(() => undefined),
		agentServers(id, native, cwd, inspection),
	]);
	const warning = !plugins && !servers ? 'Could not read plugins or MCP servers.' : !plugins ? 'Plugin list unavailable.'
		: !servers ? 'MCP status unavailable.' : undefined;
	return { entries: combineInstalled(id, plugins ?? [], servers ?? []), warning };
}

function conflicts(entry: PluginEntry, installed: PluginEntry[]) {
	const name = entry.name.toLowerCase();
	const servers = new Set(entry.servers?.map(server => server.name.toLowerCase()));
	const skills = new Set(entry.skills?.map(skill => skill.toLowerCase()));
	return installed.some(item => item.name.toLowerCase() === name || item.servers?.some(server => servers.has(server.name.toLowerCase()))
		|| item.skills?.some(skill => skills.has(skill.toLowerCase())) || item.kind === 'skill' && skills.has(item.name.toLowerCase()));
}

export async function marketplace(id: AgentId, native: NativeCommand, cwd: string, refresh: boolean): Promise<InstalledTools> {
	if (id !== 'grok' && id !== 'antigravity') { return { entries: await listPlugins(id, native, cwd, 'marketplace') }; }
	const [local, extra, installed, skills] = await Promise.all([
		listPlugins(id, native, cwd, 'marketplace').catch(() => undefined),
		publicPlugins(id, refresh).catch(() => undefined),
		installedTools(id, native, cwd),
		standaloneSkills(id, native.env, cwd),
	]);
	installed.entries.push(...skills);
	const warning = [
		!local && 'CLI marketplace unavailable.',
		!extra && (id === 'grok' ? 'Cursor unavailable. Check Git and your connection.' : 'Google catalog unavailable. Install by ID or refresh.'),
		installed.warning,
	].filter(Boolean).join(' ');
	const entries = [...local ?? [], ...extra ?? []].map(entry => {
		if (conflicts(entry, installed.entries)) { return { ...entry, issue: 'Already installed or in use', actions: [] }; }
		if (installed.warning) { return { ...entry, issue: 'Check installed items', actions: [] }; }
		return entry;
	});
	return { entries, warning };
}

export async function changePlugin(id: AgentId, native: NativeCommand, cwd: string, entry: PluginEntry, action: PluginAction, version: string) {
	if (!entry.actions.includes(action)) { throw new Error('Unsupported action.'); }
	if (entry.kind === 'mcp') {
		const server = entry.servers?.[0];
		if (action === 'removeServer' && server && !server.plugin && !server.source && /^[\w][\w-]{0,63}$/.test(server.name)) {
			const scope = id === 'claude' || id === 'grok' ? ['--scope', 'user'] : [];
			await runCli(id, native, cwd, ['mcp', 'remove', ...scope, server.name]);
			return;
		}
		if (!server || action !== (server.enabled ? 'disableServer' : 'enableServer')) { throw new Error('Unsupported action.'); }
		return toggleServer(id, native, cwd, server);
	}
	const { name, market } = entry;
	if (action === 'install' && (id === 'grok' || id === 'antigravity')) {
		const installed = await installedTools(id, native, cwd);
		installed.entries.push(...await standaloneSkills(id, native.env, cwd));
		if (installed.warning || conflicts(entry, installed.entries)) { throw new Error('Plugin or server conflict.'); }
	}
	if (entry.cursorTarget && (action !== 'install' || id !== 'grok' || market !== cursorMarket
		|| !/^https:\/\/github\.com\/cursor\/plugins\.git@[a-f0-9]{40}#[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/.test(entry.cursorTarget))) {
		throw new Error('Invalid Cursor source.');
	}
	const target = entry.cursorTarget ?? (market ? name + '@' + market : name);
	const toggle = action === 'enable' || action === 'disable';
	if (id === 'codex' && toggle) {
		const app = new AcpClient(id, native.command, [...native.args, 'cli', 'app-server'], cwd, native.env, () => {});
		try { await app.setCodexPluginEnabled(version, target, action === 'enable'); }
		finally { app.dispose(); }
		return;
	}
	const args = ['plugin'];
	if (action === 'refresh' || action === 'add' || action === 'remove') {
		args.push('marketplace', action === 'refresh' ? (id === 'codex' ? 'upgrade' : 'update') : action, name);
	} else if (id === 'codex') {
		// Adding again resolves the current version from the selected marketplace.
		args.push(action === 'uninstall' ? 'remove' : 'add', target, '--json');
	} else if (id === 'claude') {
		args.push(action, target, '--scope', entry.scope ?? 'user', '--json');
		if (action === 'uninstall') { args.push('--keep-data'); }
	} else {
		args.push(action, action === 'install' ? target : name);
		// Only after the user has reviewed and confirmed the exact marketplace plugin.
		if (id === 'grok' && action === 'install') { args.push('--trust'); }
	}
	await runCli(id, native, cwd, args, 120_000, 4 * 1024 * 1024);
}

export async function checkServer(id: AgentId, native: NativeCommand, cwd: string, server: AgentServer, version: string): Promise<AgentServer> {
	const { name } = server;
	if (server.enabled === false || server.status === 'Disabled') { return server; }
	if (id === 'codex') {
		const app = new AcpClient(id, native.command, [...native.args, 'cli', 'app-server'], cwd, native.env, () => {});
		try {
			const info = await app.codexMcpStatus(version, name);
			if (!info) { throw new Error('Server unavailable.'); }
			const auth = mcpAuth(info.authStatus);
			const tools = Object.keys(info.tools ?? {}).filter(tool => /^[\w.:-]{1,160}$/.test(tool));
			const status = auth === 'Needs auth' ? 'Needs auth' : info.toolsError || info.runtimeStatus === 'failed' ? 'Failed'
				: info.serverCapabilities || tools.length ? 'Connected' : 'Not checked';
			return { ...server, auth, status, tools: status === 'Connected' ? tools : undefined };
		} finally { app.dispose(); }
	}
	if (id === 'grok' && /^[\w][\w.:-]{0,159}$/.test(name)) {
		// A failed handshake can still return a structured diagnostic on stdout.
		const raw = await runCli(id, native, cwd, ['mcp', 'doctor', '--json', name], 20000).catch(error => {
			if (error.code === 1 && typeof error.stdout === 'string') { return error.stdout; }
			throw error;
		});
		const result = JSON.parse(raw).servers?.find((item: { name?: string }) => item.name === name);
		if (!result) { throw new Error('No diagnostic available.'); }
		const login = result.checks?.some((check: { passed: boolean; detail?: string; hint?: string }) =>
			check.passed === false && /\b401\b|unauthorized|authentication required|mcp login/i.test([check.hint, check.detail].join(' ')));
		return { ...server, status: login ? 'Needs auth' : result.healthy === true ? 'Connected' : 'Failed' };
	}
	const listed = await agentServers(id, native, cwd);
	const match = listed?.find(item => item.name === name);
	if (!match) { throw new Error('No status available.'); }
	return match;
}

// Codex and Claude register marketplace repositories first. Grok and
// Antigravity support direct installation from a plugin directory or URL.
export async function addRepository(id: AgentId, native: NativeCommand, cwd: string, value: string, local: boolean) {
	const source = local ? value : 'https://github.com/' + directPlugin('sources', value).name;
	if (local && !isAbsolute(source)) { throw new Error('Invalid folder.'); }
	if (id === 'codex' || id === 'claude') {
		await runCli(id, native, cwd, ['plugin', 'marketplace', 'add', source], 120000);
	} else {
		await runCli(id, native, cwd, ['plugin', 'install', source, ...(id === 'grok' ? ['--trust'] : [])], 120000);
	}
}
