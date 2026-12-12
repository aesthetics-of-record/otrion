/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import * as vscode from 'vscode';
import { agents, allowed, type AgentStore, type AgentId } from './agents';
import { ensureMcpConfig, mcpConfigOffset } from './mcpConfig';
import { skillFiles } from './pluginInventory';
import { createSkill, standaloneSkills } from './agentSkills';
import { antigravityCatalog } from './pluginCatalog';
import { addServer } from './agentCli';
import { addRepository, checkServer, changePlugin, directPlugin, installedTools, listPlugins, marketplace, type PluginEntry, type PluginPage, type PluginAction } from './agentPlugins';

interface PluginRequest {
	request: string;
	page: PluginPage;
	key?: string;
	query?: string;
	offset?: number;
	index?: number;
	childIndex?: number;
	direct?: string;
	operation?: PluginAction | 'addServer' | 'createSkill' | 'openSkill' | 'viewCatalog' | 'openConfig' | 'checkServer' | 'signIn' | 'website' | 'repository' | 'github' | 'local';
	filter?: 'plugin' | 'mcp' | 'skill';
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
			for (const [childIndex, server] of (entry.servers ?? []).entries()) {
				const prefix = 'plugin:' + entry.name + ':';
				const name = server.name.startsWith(prefix) ? server.name.slice(prefix.length) : server.name;
				yield { index, entry: { name, kind: 'mcp', childIndex, owner: entry.name, enabled: entry.enabled, market: entry.market, servers: [server], actions: [], components: [] } };
			}
		} else if (filter === 'skill' && !entry.kind) {
			for (const [childIndex, name] of (entry.skills ?? []).entries()) {
				yield { index, entry: { name, kind: 'skill', childIndex, canOpenSkill: entry.canOpenSkill, description: entry.skillDescriptions?.[childIndex], owner: entry.name, enabled: entry.enabled, market: entry.market, actions: [], components: [] } };
			}
		} else if (!filter || (entry.kind ?? 'plugin') === filter) {
			yield { index, entry };
		}
	}
}

function priority(item: { entry: PluginEntry }) {
	const { kind, servers } = item.entry;
	if (kind === 'mcp' && servers?.some(server => server.auth === 'Needs auth' || server.status === 'Needs auth' || server.status === 'Failed' || server.status === 'Pending approval')) { return 0; }
	if (kind === 'mcp') { return servers?.[0]?.status === 'Connected' ? 2 : 3; }
	return kind === 'skill' ? 4 : 1;
}

// Keep marketplace results in the extension host. A full Codex catalog can contain tens of thousands of entries.
export class PluginManager {
	private catalog?: Catalog;
	private request?: string;
	private changing = false;
	private readonly edited = new Map<string, AgentId>();
	private readonly terminals = new Map<vscode.Terminal, AgentId>();

	saved(document: vscode.TextDocument) {
		const id = this.edited.get(document.uri.toString());
		if (id) { void this.web.postMessage({ refreshPlugins: id }); }
	}

	closed(terminal: vscode.Terminal) {
		const id = this.terminals.get(terminal);
		if (id) {
			this.terminals.delete(terminal);
			void this.web.postMessage({ refreshPlugins: id });
		}
	}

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
		if (!operation) { this.request = request; }
		const listing = this.request;
		try {
			const native = await this.store.pluginCommand(id);
			if (this.request !== listing) { await send({ done: true }); return; }
			if (!native) { await send({ setup: true, error: 'Install this agent to manage plugins.' }); return; }
			const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? homedir();
			const executable = JSON.stringify([native.command, native.args, native.env.HOME, native.env.USERPROFILE, native.env.CODEX_PATH, native.env.CLAUDE_CODE_EXECUTABLE, native.env.GROK_HOME, native.env.CODEX_HOME, native.env.CLAUDE_CONFIG_DIR, native.key]);
			const catalog = this.catalog;
			const matches = catalog && catalog.id === id && catalog.page === page && catalog.cwd === cwd && catalog.key === key && catalog.executable === executable;
			if (operation) {
				if (this.changing || !matches || message.confirmed !== true || !allowed(id) || !vscode.workspace.isTrusted) { await send({ error: 'Refresh the list and confirm this change again.' }); return; }
				const row = Number.isInteger(message.index) ? catalog.rows[message.index!] : undefined;
				const child = Number.isInteger(message.childIndex) ? message.childIndex! : -1;
				if (operation === 'website' || operation === 'repository') {
					const url = row?.[operation];
					if (url && page === 'installed') { await vscode.env.openExternal(vscode.Uri.parse(url)); }
					await send({ done: true });
					return;
				}
				if (operation === 'local' || operation === 'github') {
					if (page !== 'installed') { throw new Error('Invalid page.'); }
					this.changing = true;
					try {
						let input = message.direct;
						if (operation === 'local') {
							const [folder] = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false, openLabel: 'Select repository' }) ?? [];
							if (!folder) { await send({ done: true }); return; }
							input = folder.fsPath;
							const install = id === 'antigravity' || id === 'grok';
							const action = install ? 'Install' : 'Add marketplace source';
							const ok = await vscode.window.showWarningMessage(action + ' for ' + agents[id].name + '?', {
								modal: true, detail: input + '\n\n' + (install ? 'Install only trusted plugins. Plugins can run programs and hooks.' : 'This adds a marketplace to your CLI profile.'),
							}, action);
							if (ok !== action) { await send({ done: true }); return; }
						}
						if (typeof input !== 'string' || !allowed(id) || !vscode.workspace.isTrusted) { throw new Error('Invalid source.'); }
						await addRepository(id, native, cwd, input, operation === 'local');
						this.catalog = undefined;
						await send({ changed: true, addedSource: id === 'codex' || id === 'claude' });
					} catch { await send({ error: 'Could not add this repository. Check its format and the selected CLI.' }); }
					finally { this.changing = false; }
					return;
				}
				if (operation === 'openConfig') {
					if (page !== 'installed') { throw new Error('Invalid page.'); }
					const file = await ensureMcpConfig(id, native.env);
					const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
					const position = document.positionAt(mcpConfigOffset(file, document.getText()));
					this.edited.set(document.uri.toString(), id);
					await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside, preview: false, selection: new vscode.Range(position, position) });
					await send({ done: true, note: file.endsWith('.toml') ? 'Edit [mcp_servers.name] in the selected profile.' : id === 'claude' ? 'Add a top-level mcpServers entry with type and url.' : 'Add a server under mcpServers using serverUrl or command.' });
					return;
				}
				if (operation === 'checkServer' || operation === 'signIn') {
					const server = row?.servers?.[child];
					if (page !== 'installed' || !server || row?.enabled === false || server.enabled === false || server.status === 'Disabled') { throw new Error('Invalid server.'); }
					if (operation === 'checkServer') {
						try {
							const checked = await checkServer(id, native, cwd, server, vscode.version);
							Object.assign(server, checked);
							await send({ done: true, server: checked });
						} catch { await send({ error: 'Could not verify this connection. Check the server in the agent CLI.' }); }
						return;
					}
					if (!/^[\p{L}\p{N}_][\p{L}\p{N}_.: @()-]{0,179}$/u.test(server.name)) { throw new Error('Invalid name.'); }
					const prefix = id === 'codex' ? ['cli'] : id === 'claude' ? ['--cli'] : [];
					const args = id === 'antigravity' ? [] : ['mcp', 'login', server.name];
					if ((id === 'claude' || id === 'codex') && vscode.env.remoteAuthority) { args.push('--no-browser'); }
					const terminal = vscode.window.createTerminal({ name: agents[id].name + ' · MCP', shellPath: native.command,
						shellArgs: [...native.args, ...prefix, ...args], cwd: vscode.Uri.file(cwd), env: native.terminalEnv });
					this.terminals.set(terminal, id);
					terminal.show();
					await send({ done: true, note: id === 'antigravity'
						? row?.kind === 'mcp' ? 'In Antigravity, type /mcp and choose Authenticate.' : 'In Antigravity, type /plugin, open the installed plugin and choose Sign in.'
						: 'Complete sign-in in the agent terminal, then refresh.' });
					return;
				}
				if (operation === 'openSkill' || operation === 'createSkill') {
					if (page !== 'installed') { throw new Error('Invalid page.'); }
					this.changing = true;
					try {
						const file = operation === 'openSkill' && row ? row.skillFile ?? skillFiles.get(row)?.[child]
							: operation === 'createSkill' && typeof message.direct === 'string' && !catalog.rows.some(row => row.name === message.direct || row.skills?.includes(message.direct!))
								? await createSkill(id, native.env, message.direct) : undefined;
						if (!file) { throw new Error('Invalid skill.'); }
						const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
						this.edited.set(document.uri.toString(), id);
						await vscode.window.showTextDocument(document, { viewColumn: vscode.ViewColumn.Beside, preview: true });
						await send(operation === 'createSkill' ? { changed: true } : { done: true });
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
			const rows = visibleRows(result.rows, page === 'installed' ? message.filter ?? 'plugin' : undefined);
			const ordered = page === 'installed' ? [...rows].sort((a, b) => priority(a) - priority(b)) : rows;
			for (const { index, entry } of ordered) {
				if (page === 'marketplace' && entry.market) {
					sources.set(entry.market, (sources.get(entry.market) ?? 0) + 1);
					if (message.source && message.source !== entry.market) { continue; }
				}
				if (query && ![entry.name, entry.displayName, entry.author, entry.description, entry.market, entry.owner, entry.kind, ...entry.components, ...entry.skills ?? [], ...entry.skillDescriptions ?? [], ...entry.servers?.map(server => server.name) ?? [], entry.servers?.length ? 'MCP' : ''].some(field => field?.toLowerCase().includes(query))) { continue; }
				if (count++ >= start && entries.length < 40) { entries.push({ ...entry, index, skillFile: undefined, cursorTarget: undefined }); }
			}
			await send({ entries, count, sources: [...sources], query: message.query, key: result.key, warning: result.warning, offset: start, cliProfile: id === 'antigravity' && native.key });
		} catch {
			// Never send raw CLI errors, paths or authentication details into the webview.
			await send({ error: operation === 'openConfig' ? 'Could not open the MCP configuration. Check your profile path and file permissions.'
				: operation ? 'The CLI could not complete this change. Check the plugin ID, source and CLI permissions, then refresh.'
				: 'Could not load this list. Check the CLI version and connection, then refresh.' });
		}
	}
}
