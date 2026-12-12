/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import * as vscode from 'vscode';
import { allowed, type AgentStore, type AgentId } from './agents';
import { createSkill, standaloneSkills } from './agentSkills';
import { antigravityCatalog } from './pluginCatalog';
import { addServer } from './agentCli';
import { changePlugin, directPlugin, installedTools, listPlugins, marketplace, type PluginEntry, type PluginPage, type PluginAction } from './agentPlugins';

interface PluginRequest {
	request: string;
	page: PluginPage;
	key?: string;
	query?: string;
	offset?: number;
	index?: number;
	direct?: string;
	operation?: PluginAction | 'addServer' | 'createSkill' | 'openSkill' | 'viewCatalog';
	filter?: 'all' | 'plugin' | 'mcp' | 'skill';
	source?: string;
	refresh?: boolean;
	endpoint?: string;
	confirmed?: boolean;
}

interface Catalog {
	id: AgentId;
	key: string;
	page: PluginPage;
	cwd: string;
	executable: string;
	rows: PluginEntry[];
	warning?: string;
}

// Filtered views point to the owning plugin. Only catalog rows can be changed.
function* visibleRows(rows: PluginEntry[], filter: PluginRequest['filter']): Generator<{ index: number; entry: PluginEntry }> {
	for (const [index, entry] of rows.entries()) {
		if (filter === 'mcp' && !entry.kind) {
			for (const server of entry.servers ?? []) {
				const prefix = 'plugin:' + entry.name + ':';
				const name = server.name.startsWith(prefix) ? server.name.slice(prefix.length) : server.name;
				yield { index, entry: { name, kind: 'mcp', owner: entry.name, enabled: entry.enabled, market: entry.market, servers: [server], actions: [], components: [] } };
			}
		} else if (filter === 'skill' && !entry.kind) {
			for (const name of entry.skills ?? []) {
				yield { index, entry: { name, kind: 'skill', owner: entry.name, enabled: entry.enabled, market: entry.market, actions: [], components: [] } };
			}
		} else if (!filter || filter === 'all' || (entry.kind ?? 'plugin') === filter) {
			yield { index, entry };
		}
	}
}

function priority(item: { entry: PluginEntry }) {
	const { kind, servers } = item.entry;
	if (kind === 'mcp' && servers?.some(server => server.status === 'Needs auth' || server.status === 'Failed' || server.status === 'Pending approval')) { return 0; }
	if (kind === 'mcp') { return servers?.[0]?.status === 'Connected' ? 2 : 3; }
	return kind === 'skill' ? 4 : 1;
}

// Keep marketplace results in the extension host. A full Codex catalog can contain tens of thousands of entries.
export class PluginManager {
	private catalog?: Catalog;
	private request?: string;
	private changing = false;

	constructor(private readonly store: AgentStore, private readonly web: vscode.Webview) {}

	async handle(id: AgentId, message: PluginRequest) {
		const { page, request, operation, key } = message;
		if (!['installed', 'marketplace', 'sources'].includes(page) || typeof request !== 'string') { return; }
		const send = (result: object) => this.web.postMessage({ plugins: { id, page, request, ...result } });
		if (this.changing) { await send({ error: 'A plugin change is still running.' }); return; }
		if (!vscode.workspace.isTrusted || !allowed(id)) {
			await send({ setup: true, error: 'Enable this agent in a trusted workspace to manage plugins.' });
			return;
		}
		if (operation === 'viewCatalog') {
			if (page === 'marketplace' && id === 'antigravity' && message.confirmed === true) {
				const url = new URL(antigravityCatalog);
				if (typeof message.direct === 'string' && /^[\w.-]{1,120}$/.test(message.direct)) { url.searchParams.set('plugin', message.direct); }
				await vscode.env.openExternal(vscode.Uri.parse(url.href));
			}
			return;
		}
		this.request = request;
		try {
			const native = await this.store.pluginCommand(id);
			if (this.request !== request) { return; }
			if (!native) { await send({ setup: true, error: 'Install this agent to manage plugins.' }); return; }
			const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? homedir();
			const executable = JSON.stringify([native.command, native.args, native.env.CODEX_PATH, native.env.CLAUDE_CODE_EXECUTABLE, native.env.GROK_HOME, native.env.CODEX_HOME, native.env.CLAUDE_CONFIG_DIR, native.key]);
			const catalog = this.catalog;
			const matches = catalog && catalog.id === id && catalog.page === page && catalog.cwd === cwd && catalog.key === key && catalog.executable === executable;
			if (operation) {
				if (!matches || message.confirmed !== true) { await send({ error: 'Refresh the list and confirm this change again.' }); return; }
				if (operation === 'openSkill' || operation === 'createSkill') {
					if (page !== 'installed') { return; }
					this.changing = true;
					try {
						const file = operation === 'openSkill' && Number.isInteger(message.index) ? catalog.rows[message.index!]?.skillFile
							: operation === 'createSkill' && typeof message.direct === 'string' && !catalog.rows.some(row => row.name === message.direct || row.skills?.includes(message.direct!))
								? await createSkill(id, native.env, message.direct) : undefined;
						if (!file) { throw new Error('Invalid skill.'); }
						await vscode.window.showTextDocument(vscode.Uri.file(file));
						await send({ changed: true });
					} catch { await send({ error: 'Cannot open this skill. Check the name, existing skills and permissions.' }); }
					finally { this.changing = false; }
					return;
				}
				if (operation === 'addServer') {
					const { direct, endpoint } = message;
					if (page !== 'installed' || typeof direct !== 'string' || typeof endpoint !== 'string' || !allowed(id) || !vscode.workspace.isTrusted) {
						await send({ error: 'Reopen Installed to add this server.' });
						return;
					}
					if (catalog.rows.some(entry => entry.servers?.some(server => server.name.toLowerCase() === direct.toLowerCase()))) {
						await send({ error: 'A server with this name already exists.' });
						return;
					}
					this.changing = true;
					try {
						await addServer(id, native, cwd, direct, endpoint);
						this.catalog = undefined;
						await send({ changed: true });
					} catch (error) { await send({ error: error.message }); }
					finally { this.changing = false; }
					return;
				}
				let entry: PluginEntry | undefined;
				if (typeof message.direct === 'string') {
					if (page === 'sources' && id === 'antigravity') { return; }
					try {
						entry = directPlugin(page, message.direct);
						if (page === 'marketplace') {
							const match = catalog.rows.find(row => row.name === entry!.name && row.market === entry!.market);
							if (id === 'grok' && entry.market === 'Cursor' && !match) { throw new Error('Refresh the Cursor catalog and select a supported plugin.'); }
							entry = match ?? entry;
						}
					}
					catch (error) { await send({ error: error.message }); return; }
				} else if (typeof message.index === 'number' && Number.isInteger(message.index)) {
					entry = catalog.rows[message.index];
				}
				if (!entry?.actions.includes(operation) || !allowed(id) || !vscode.workspace.isTrusted) {
					await send({ error: 'This action is unavailable. Refresh the list.' });
					return;
				}
				this.changing = true;
				try {
					await changePlugin(id, native, cwd, entry, operation, vscode.version);
					this.catalog = undefined;
					await send({ changed: true });
				} catch (error) {
					if (operation === 'install' && id === 'antigravity') {
						await send({ error: 'Check Antigravity CLI sign-in and marketplace access.', googlePlugin: entry.name });
					} else { throw error; }
				} finally { this.changing = false; }
				return;
			}
			let result = matches ? catalog : undefined;
			if (!result) {
				const { entries: rows, warning } = page === 'installed' ? await installedTools(id, native, cwd)
					: page === 'marketplace' ? await marketplace(id, native, cwd, message.refresh === true)
					: { entries: await listPlugins(id, native, cwd, page), warning: undefined };
				if (page === 'installed') { rows.push(...await standaloneSkills(id, native.env, cwd)); }
				if (this.request !== request || !allowed(id) || !vscode.workspace.isTrusted) { return; }
				result = this.catalog = { id, key: randomUUID(), page, cwd, executable, rows, warning };
			}
			const query = typeof message.query === 'string' ? message.query.trim().toLowerCase() : '';
			const start = Number.isSafeInteger(message.offset) ? Math.max(0, message.offset!) : 0;
			const entries = [];
			let count = 0;
			const sources = new Map<string, number>();
			const rows = visibleRows(result.rows, page === 'installed' ? message.filter : undefined);
			const ordered = page === 'installed' ? [...rows].sort((a, b) => priority(a) - priority(b)) : rows;
			for (const { index, entry } of ordered) {
				if (page === 'marketplace' && entry.market) {
					sources.set(entry.market, (sources.get(entry.market) ?? 0) + 1);
					if (message.source && message.source !== entry.market) { continue; }
				}
				if (query && ![entry.name, entry.description, entry.market, entry.owner, entry.kind, ...entry.components, ...entry.skills ?? [], ...entry.servers?.map(server => server.name) ?? [], entry.servers?.length ? 'MCP' : ''].some(field => field?.toLowerCase().includes(query))) { continue; }
				if (count++ >= start && entries.length < 40) { entries.push({ ...entry, index, skillFile: undefined, cursorTarget: undefined }); }
			}
			await send({ entries, count, sources: [...sources], query: message.query, key: result.key, warning: result.warning, offset: start, cliProfile: id === 'antigravity' && native.key });
		} catch {
			// Never send raw CLI errors, paths or authentication details into the webview.
			await send({ error: operation ? 'The CLI could not complete this change. Check the plugin ID, source and CLI permissions, then refresh.'
				: 'Could not load this list. Check the CLI version and connection, then refresh.' });
		}
	}
}
