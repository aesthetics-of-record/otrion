/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import * as vscode from 'vscode';
import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import type { AcpClient, SessionResources } from './acp';
import type { SessionRecord } from './chatSession';
import { firstPrompt } from './transcript';
import type { AgentId } from './agentCatalog';
import { serverUrl, type NativeCommand } from './agentCli';

export type SessionChange = { action: 'fork'; id: string } | { action: 'delete' | 'title' | 'reconnect' };

/** Never let an empty ID, a CLI switch, a directory or a pattern become a bulk deletion. */
export function nativeDeleteArgs(agent: AgentId, id: string) {
	if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) { return; }
	if (agent === 'grok') { return ['sessions', 'delete', id]; }
	if (agent === 'antigravity') { return ['conversations', 'clean', '--yes', id]; }
	return undefined;
}

/** Persist references to approved local programs, never copy a command line from the webview. */
export interface SessionAccess {
	additionalDirectories?: string[];
	mcpServers?: { name: string; url?: string }[];
}

function localServers() {
	const config = vscode.workspace.getConfiguration('otrion.chat').get<Record<string, { command: string; args?: string[] }>>('stdioMcpServers', {});
	return new Map(Object.entries(config).filter(([name, entry]) =>
		/^[\w-]{1,64}$/.test(name) && typeof entry?.command === 'string' && isAbsolute(entry.command)
		&& (entry.args === undefined || Array.isArray(entry.args) && entry.args.every(arg => typeof arg === 'string'))));
}

export function resolveResources(access?: SessionAccess): SessionResources {
	const mcpServers: NonNullable<SessionResources['mcpServers']> = [];
	const programs = localServers();
	for (const { name, url } of access?.mcpServers ?? []) {
		if (url) {
			if (serverUrl(url)) { mcpServers.push({ type: 'http', name, url, headers: [] }); }
		} else {
			const program = programs.get(name);
			if (program) { mcpServers.push({ name, command: program.command, args: program.args ?? [], env: [] }); }
		}
	}
	return { additionalDirectories: access?.additionalDirectories, mcpServers };
}

export function sessionMenuModel(record: SessionRecord, client: AcpClient, native?: NativeCommand) {
	const { agent, remoteId, cwd } = record;
	const { fork, title, directories, http, delete: remove } = client.features;
	const saved = !!remoteId && !record.pendingFirstPrompt;
	const cli = !!(native && remoteId && nativeDeleteArgs(agent, remoteId));
	const folders = record.resources?.additionalDirectories ?? [];
	const servers = record.resources?.mcpServers ?? [];
	const programs = [...localServers()].filter(([name]) => !servers.some(server => server.name === name))
		.map(([name, program]) => ({ name, argv: [program.command, ...program.args ?? []] }));
	return { saved, agent, remoteId, cwd, title: record.localTitle ?? record.title ?? firstPrompt(record.messages), syncTitle: title,
		fork: saved && fork, terminal: saved && agent === 'grok' && cli && !fork && !native?.env.XAI_API_KEY,
		remove: saved && (remove || cli), directories, http, folders, servers, programs };
}

export type SessionMenuModel = ReturnType<typeof sessionMenuModel>;
export interface SessionAction {
	key: string;
	action: 'title' | 'delete' | 'fork' | 'terminal' | 'folder' | 'removeFolder' | 'http' | 'stdio' | 'removeServer' | 'toggleServer';
	value?: string;
	url?: string;
	confirmed?: boolean;
}

/** Only accept operations offered for this connection. Never execute a path or program supplied by the view. */
export async function sessionActions(record: SessionRecord, client: AcpClient, native: NativeCommand | undefined,
	current: () => boolean, canDelete: () => boolean, item: SessionAction): Promise<SessionChange | undefined> {
	const { agent, remoteId, cwd } = record;
	if (!remoteId || !cwd || !current()) { return; }
	const features = client.features;
	const args = native && nativeDeleteArgs(agent, remoteId);
	const model = sessionMenuModel(record, client, native);
	const folders = [...model.folders];
	const servers = [...model.servers];
	const name = item.value;
	switch (item.action) {
		case 'folder': {
			if (!model.directories) { return; }
			const [folder] = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false,
				openLabel: vscode.l10n.t('Grant session access'), defaultUri: vscode.Uri.file(cwd) }) ?? [];
			if (!folder || !current() || folder.scheme !== 'file' || folder.fsPath === cwd || folders.includes(folder.fsPath)) { return; }
			folders.push(folder.fsPath);
			break;
		}
		case 'removeFolder': {
			const index = folders.findIndex(folder => folder === name);
			if (index < 0) { return; }
			folders.splice(index, 1);
			break;
		}
		case 'removeServer': {
			const index = servers.findIndex(server => server.name === name);
			if (index < 0) { return; }
			servers.splice(index, 1);
			break;
		}
		case 'stdio':
			if (!name || item.confirmed !== true || !model.programs.some(program => program.name === name)) { return; }
			servers.push({ name });
			break;
		case 'http': {
			if (!model.http) { return; }
			if (typeof name !== 'string' || !/^[\w-]{1,64}$/.test(name) || servers.some(server => server.name === name)) {
				throw new Error('Choose a unique name using letters, numbers, underscores or hyphens.');
			}
			const url = typeof item.url === 'string' && serverUrl(item.url);
			if (!url) { throw new Error('Enter an HTTP(S) URL without credentials, query or fragment.'); }
			servers.push({ name, url });
			break;
		}
		case 'fork': {
			if (!model.fork) { return; }
			const id = await client.manage('fork', cwd);
			if (id) { return { action: 'fork', id }; }
			return;
		}
		case 'terminal':
			if (model.terminal && native && args) {
				vscode.window.createTerminal({ name: 'Grok Build', shellPath: native.command, env: native.terminalEnv,
					shellArgs: [...native.args, '--resume', remoteId, '--fork-session'], cwd: vscode.Uri.file(cwd) }).show();
			}
			return;
		case 'title': {
			const value = typeof item.value === 'string' && item.value.trim();
			if (!model.saved || !value || value.length > 160) { throw new Error('Enter a title of up to 160 characters.'); }
			if (features.title) {
				await client.manage('title', cwd, value);
				record.title = value;
				delete record.localTitle;
			} else { record.localTitle = value; }
			return { action: 'title' };
		}
		case 'delete': {
			if (!model.remove || item.confirmed !== true) { return; }
			if (!canDelete()) { throw new Error(vscode.l10n.t('Clear the draft and queued messages before deleting a conversation.')); }
			if (features.delete) { await client.manage('delete', cwd); }
			else if (native && args) {
				await client.shutdown();
				const { stdout, stderr } = await promisify(execFile)(native.command, [...native.args, ...args], { cwd, env: native.env, windowsHide: true, timeout: 30_000 });
				if (/not found|failed|cancelled|aborted/i.test(stdout + stderr)) { throw new Error(vscode.l10n.t('The CLI did not delete this session. The Otrion copy was kept.')); }
			} else { return; }
			return { action: 'delete' };
		}
		default: return;
	}
	record.resources = { additionalDirectories: folders, mcpServers: servers };
	return { action: 'reconnect' };
}
