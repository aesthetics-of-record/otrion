/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { randomUUID } from 'node:crypto';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as vscode from 'vscode';
import { AcpClient, AuthenticationRequired, type PromptPart, type SessionUpdate } from './acp';
import { agents, agentLocation, AgentStore, allowed, type AgentId } from './agents';
import { readSessionOptions, type SessionOption } from './sessionOptions';
import { applyTranscriptUpdate, lineFragment, mentionedLines, mentionName, type ChatMessage, type MessagePart } from './transcript';
import { reviewEdit } from './editReview';

class AgentSetupError extends Error {}

/**
 * Replaces mentions of selected lines with the lines themselves, as they read in the editor now.
 * Agents that do not accept embedded resources get the same context as text.
 */
function withSelections(parts: PromptPart[], embedded: boolean) {
	return Promise.all(parts.map(async (part): Promise<PromptPart> => {
		const lines = part.type === 'resource_link' ? mentionedLines(part.uri) : undefined;
		if (part.type !== 'resource_link' || !lines) { return part; }
		try {
			const document = await vscode.workspace.openTextDocument(vscode.Uri.parse(part.uri).with({ fragment: '' }));
			if (lines[0] > document.lineCount) { return part; }
			const last = document.lineAt(Math.min(lines[1], document.lineCount) - 1).range.end;
			const text = document.getText(new vscode.Range(lines[0] - 1, 0, last.line, last.character));
			return embedded ? { type: 'resource', resource: { uri: part.uri, text } }
				: { type: 'text', text: '\n<context ref="' + part.uri + '">\n' + text + '\n</context>\n' };
		} catch {
			// A deleted or unreadable file stays a mention the agent can try to open.
			return part;
		}
	}));
}

interface Turn {
	activity: string;
	cancelled: boolean;
	prompting: boolean;
	start: number;
	timer?: NodeJS.Timeout;
}

const toolActivity: Record<string, string> = {
	read: 'Reading files', search: 'Searching', edit: 'Editing files', execute: 'Running a command',
};

function activityForRow(row: ChatMessage) {
	switch (row.kind) {
		case 'thought': return 'Thinking';
		case 'plan': return 'Planning';
		case 'tool':
			return row.status === 'pending' || row.status === 'in_progress'
				? toolActivity[row.toolKind ?? ''] ?? 'Using a tool' : 'Working';
		case 'compaction': return row.status === 'in_progress' ? 'Compacting context' : 'Working';
		case 'notice': return undefined;
		default: return 'Responding';
	}
}

// Codex currently sends its resume-model hint as a human-readable ACP notice.
function recordedModelFromNotice(title?: string, description?: string) {
	const pattern = /^This session was recorded with model `([^`\n]+)`,?\s+but is resuming with `[^`\n]+`/i;
	return pattern.exec(title ?? '')?.[1] ?? pattern.exec(description ?? '')?.[1];
}

interface QueuedMessage {
	uncertain?: boolean;
	id: string;
	input: unknown[];
	label: string;
}

export interface SessionRecord {
	updatedAt?: string;
	queue?: QueuedMessage[];
	options?: Record<string, string | boolean>;
	pendingModel?: string;
	recordedModel?: string;
	id: string;
	agent: AgentId;
	messages: ChatMessage[];
	remoteId?: string;
	pendingFirstPrompt?: boolean;
	ordinal?: number;
	cwd?: string;
	title?: string;
}

export async function workspaceDirectory(context: vscode.ExtensionContext) {
	const folder = vscode.workspace.workspaceFolders?.[0];
	if (folder) {
		if (folder.uri.scheme !== 'file') { throw new Error(vscode.l10n.t('Open a local, SSH, or dev container folder to use agent chat.')); }
		return folder.uri.fsPath;
	}
	const dir = vscode.Uri.joinPath(context.globalStorageUri, 'empty-workspace');
	await vscode.workspace.fs.createDirectory(dir);
	return dir.fsPath;
}

export function createSession(context: vscode.ExtensionContext, store: AgentStore, record: SessionRecord,
	emit: (message: { type: string; [key: string]: unknown }) => void, changed: () => void) {
	const selected = record.agent;
	record.pendingFirstPrompt ??= !!record.ordinal && !record.messages.length && !record.title;
	let client: AcpClient | undefined;
	let authRevision = 0;
	let connectedRevision = -1;
	let sessionReady = false;
	let turn: Turn | undefined;
	const messages = record.messages;
	const queue = record.queue ??= [];
	let steering: Promise<void> | undefined;
	// Older Otrion versions persisted these transient notices as transcript rows.
	for (let index = messages.length - 1; index >= 0; index--) {
		const row = messages[index];
		const model = row.kind === 'notice' && recordedModelFromNotice(row.title, row.text);
		if (model) {
			record.recordedModel ??= model;
			messages.splice(index, 1);
		}
	}
	let disposed = false;
	let status = '';
	let connectionIssue: 'setup' | 'connection' | undefined;

	let options: SessionOption[] = [];
	let configuring = false;
	/** Option changes and reconnects run one at a time, in the order they were requested. */
	let configuration = Promise.resolve();
	let pendingConfigurations = 0;
	/** The newest webview option request that has been applied or rejected. */
	let optionRequest = 0;
	let commands: { name: string; description?: string }[] = [];
	const preferenceKey = 'sessionOptions.v1.' + selected;
	function saveSessionOptions() {
		if (options.length) { record.options = Object.fromEntries(options.map(option => [option.id, option.current])); }
	}
	function rememberOptions() {
		if (!options.length) { return; }
		saveSessionOptions();
		return context.globalState.update(preferenceKey, record.options);
	}

	function supports(option: SessionOption, value: unknown): value is string | boolean {
		return typeof option.current === 'boolean' ? typeof value === 'boolean' : option.choices.some(choice => choice.value === value);
	}

	function metadata() {
		return { options, commands, configuring, optionRequest, recordedModel: record.recordedModel, connected: !!client && !client.closed,
			workspace: record.cwd ? basename(record.cwd) : vscode.workspace.workspaceFolders?.[0]?.name, cwd: sessionDirectory() };
	}

	function sessionDirectory() {
		const folder = vscode.workspace.workspaceFolders?.[0];
		return record.cwd ?? (folder?.uri.scheme === 'file' ? folder.uri.fsPath : undefined);
	}

	function publishMetadata() {
		void emit({ type: 'metadata', tabId: record.id, ...metadata() });
	}

	// The webview receives the transcript once, then only the rows that changed.
	// Each update names the version it builds on, so a webview that missed one asks for a full copy.
	const dirtyRows = new Set<number>();
	let flushTimer: NodeJS.Timeout | undefined;
	let sentRows: ChatMessage[] = [];
	let transcriptVersion = 0;
	let sendFullTranscript = true;
	function transcriptUpdate() {
		clearTimeout(flushTimer);
		flushTimer = undefined;
		const base = transcriptVersion;
		const full = sendFullTranscript;
		const rows: { index: number; message: ChatMessage }[] = [];
		if (!full) {
			for (let index = 0; index < messages.length; index++) {
				if (sentRows[index] !== messages[index] || dirtyRows.has(index)) { rows.push({ index, message: messages[index] }); }
			}
		}
		dirtyRows.clear();
		if (!full && !rows.length && sentRows.length === messages.length) { return undefined; }
		sendFullTranscript = false;
		sentRows = messages.slice();
		transcriptVersion++;
		return full ? { full, version: transcriptVersion, messages } : { full, base, version: transcriptVersion, length: messages.length, rows };
	}
	function publishRow(index: number) {
		dirtyRows.add(index);
		flushTimer ??= setTimeout(() => {
			const transcript = transcriptUpdate();
			if (transcript) { emit({ type: 'transcript', tabId: record.id, transcript, status, activity: turn?.activity }); }
		}, 40);
	}

	function snapshot() {
		const transcript = transcriptUpdate();
		changed();
		void emit({ type: 'state', tabId: record.id, transcript, rowCount: messages.length, queue: queue.map(({ id, label }) => ({ id, label })),
			deliveryError: queue.some(item => item.uncertain) ? 'Delivery was not confirmed. Check the conversation before sending again.' : undefined,
			canSteer: !!(turn?.prompting && !turn.cancelled && client?.supportsSteering && !steering), steering: !!steering,
			status, connectionIssue, location: agentLocation(), busy: !!turn, activity: turn?.activity, selected, agentName: agents[selected].name,
			allowed: allowed(selected), trusted: vscode.workspace.isTrusted, ...metadata() });
	}

	function disconnect() {
		sessionReady = false;
		client?.dispose();
		client = undefined;
		options = [];
		commands = [];
	}

	function onUpdate(name: string, update: SessionUpdate) {
		if (update.sessionUpdate === 'available_commands_update' && Array.isArray(update.availableCommands)) {
			commands = update.availableCommands.filter(command => typeof command?.name === 'string');
			publishMetadata();
		} else if (update.sessionUpdate === 'config_option_update') {
			options = readSessionOptions(update.configOptions);
			publishMetadata();
		} else if (update.sessionUpdate === 'usage_update') {
			// Context window and cost reports are not shown.
		} else {
			const backgroundTool = update.sessionUpdate === 'tool_call_update' && update.toolCallId
				&& messages.some(row => row.toolCallId === update.toolCallId);
			if (!(turn?.prompting && !turn.cancelled && update.sessionUpdate !== 'user_message_chunk') && !backgroundTool
				&& update.sessionUpdate !== 'notice' && !update.compactionId) { return; }
			const index = applyTranscriptUpdate(messages, name, update);
			if (index !== undefined) {
				const row = messages[index];
				if (turn?.prompting && !turn.cancelled && index >= turn.start) {
					turn.activity = activityForRow(row) ?? turn.activity;
				}
				publishRow(index);
				if (!turn && (update._meta?.terminal_exit || update.status || row.kind === 'notice')) { changed(); }
			}
		}
	}

	async function connect(id: AgentId, pendingMessage?: ChatMessage) {
		if (client && !client.closed && authRevision === connectedRevision) { return client; }
		const revision = authRevision;
		disconnect();
		const workspace = await workspaceDirectory(context);
		const cwd = record.cwd ?? workspace;
		const launch = await store.launch(id);
		const command = launch && await store.sessionCommand(id, launch);
		if (disposed || turn?.cancelled || !allowed(id) || !vscode.workspace.isTrusted) {
			throw new Error('Agent session cancelled.');
		}
		if (!command) {
			throw new AgentSetupError('Install the adapter ' + agentLocation() + ' or check its configured path.');
		}
		// Codex may only persist a thread after its first prompt. Older local tabs have an ordinal.
		const previousId = record.pendingFirstPrompt ? undefined : record.remoteId;
		let replay: ChatMessage[] | undefined = previousId ? [] : undefined;
		const session: AcpClient = new AcpClient(id, command.command, command.args, cwd, command.env, update => {
			if (client !== session) { return; }
			if (update.sessionUpdate === 'notice') {
				const model = recordedModelFromNotice(update.title, update.description);
				if (model) {
					record.recordedModel = model;
					if (!replay) { publishMetadata(); }
					return;
				}
			}
			if (replay && applyTranscriptUpdate(replay, agents[id].name, update) !== undefined) { return; }
			onUpdate(agents[id].name, update);
		}, () => { if (!disposed && client === session) { publishMetadata(); } });
		client = session;
		connectedRevision = revision;
		try {
			const isNew = !previousId;
			record.remoteId = await session.initialize(cwd, context.extension.packageJSON.version, previousId);
			record.pendingFirstPrompt = isNew;
			record.cwd = cwd;
			const preferences = record.options ?? (isNew ? context.globalState.get<Record<string, string | boolean>>(preferenceKey, {}) : {});
			const loadedOptions = options.slice();
			for (const kind of ['mode', 'model', 'reasoning', 'fast'] as const) {
				// Switching models can change the available reasoning and fast-mode choices.
				const option = options.find(item => item.kind === kind);
				if (!option) { continue; }
				const candidates = previousId && kind === 'model' ? [record.pendingModel, record.recordedModel, preferences[option.id]] : [preferences[option.id]];
				candidates.push(loadedOptions.find(item => item.id === option.id)?.current);
				const saved = candidates.find(value => supports(option, value));
				if (saved !== undefined && saved !== option.current) {
					try { await session.setOption(option.id, saved); }
					catch (error) { if (session.closed) { throw error; } }
				}
			}
			if (replay?.length) {
				messages.length = 0;
				for (const message of replay) { messages.push(message); }
				if (pendingMessage) { messages.push(pendingMessage); }
			}
			replay = undefined;
			sessionReady = true;
			changed();
			return session;
		} catch (error) {
			disconnect();
			throw error;
		}
	}

	function configure(change?: { id: string; value: unknown; request?: number }) {
		if (turn || !allowed(selected) || !vscode.workspace.isTrusted) {
			acknowledge(change);
			snapshot();
			return Promise.resolve();
		}
		pendingConfigurations++;
		configuring = true;
		const run = configuration.then(() => applyConfiguration(change)).finally(() => {
			acknowledge(change);
			if (--pendingConfigurations === 0) { configuring = false; }
			snapshot();
		});
		configuration = run.catch(() => undefined);
		return run;
	}

	function acknowledge(change?: { request?: number }) {
		if (Number.isSafeInteger(change?.request)) { optionRequest = Math.max(optionRequest, change!.request!); }
	}

	async function applyConfiguration(change?: { id: string; value: unknown }) {
		if (turn || disposed || !allowed(selected) || !vscode.workspace.isTrusted) { return; }
		connectionIssue = undefined;
		if (!client || client.closed) {
			status = record.remoteId ? 'Loading conversation…' : 'Loading session options…';
			snapshot();
		}
		try {
			const session = await connect(selected);
			status = '';
			if (change) {
				const option = options.find(o => o.id === change.id);
				const value = change.value;
				if (!option || !supports(option, value)) {
					throw new Error('This option has changed. Choose an available value.');
				}
				await session.setOption(option.id, value);
				if (option.kind === 'model' && typeof value === 'string') { record.pendingModel = value; }
				await rememberOptions();
			}
		} catch (error) {
			status = error.message;
			connectionIssue = (error instanceof AgentSetupError || error instanceof AuthenticationRequired) ? 'setup' : !client || client.closed ? 'connection' : undefined;
			if (client?.closed) { disconnect(); }
		}
	}

	async function attach(folder = false) {
		if (!allowed(selected) || !vscode.workspace.isTrusted || disposed) { return; }
		const files = await vscode.window.showOpenDialog({ canSelectFiles: !folder, canSelectFolders: folder, canSelectMany: true,
			openLabel: 'Attach', defaultUri: record.cwd ? vscode.Uri.file(record.cwd) : vscode.workspace.workspaceFolders?.[0]?.uri });
		return describeResources(files ?? []);
	}

	async function describeResources(files: readonly vscode.Uri[]) {
		if (disposed || !allowed(selected) || !vscode.workspace.isTrusted) { return []; }
		return Promise.all(files.filter(uri => uri.scheme === 'file').map(async uri => {
			const stat = await vscode.workspace.fs.stat(uri).then(result => result.type, () => 0);
			return { type: 'resource_link', uri: uri.toString(), name: basename(uri.fsPath) || uri.fsPath, folder: !!(stat & vscode.FileType.Directory) };
		}));
	}

	let search: vscode.CancellationTokenSource | undefined;
	async function findContext(query: string, request: number) {
		search?.cancel();
		if (!allowed(selected) || !vscode.workspace.isTrusted || disposed) { return; }
		const token = new vscode.CancellationTokenSource();
		search = token;
		const items = new Map<string, { label: string; uri: string }>();
		try {
			const roots = record.cwd ? [vscode.Uri.file(record.cwd)] : (vscode.workspace.workspaceFolders ?? []).map(f => f.uri);
			for (const root of roots) {
				const slash = query.lastIndexOf('/');
				const directory = vscode.Uri.joinPath(root, query.slice(0, slash + 1));
				const prefix = relative(root.fsPath, directory.fsPath);
				if (prefix === '..' || prefix.startsWith('..' + sep) || isAbsolute(prefix)) { continue; }
				const add = (uri: vscode.Uri, folder: boolean) => {
					const label = relative(root.fsPath, uri.fsPath).split(sep).join('/') + (folder ? '/' : '');
					if (label.toLowerCase().includes(query.toLowerCase())) { items.set(uri.toString(), { label, uri: uri.toString() }); }
				};
				try {
					for (const [name, type] of await vscode.workspace.fs.readDirectory(directory)) {
						add(vscode.Uri.joinPath(directory, name), !!(type & vscode.FileType.Directory));
					}
				} catch { /* The typed directory may not exist. */ }
				if (query && items.size < 40 && !token.token.isCancellationRequested) {
					const literal = query.replace(/[?*{}[\]]/g, c => '[' + c + ']');
					const matches = await vscode.workspace.findFiles(new vscode.RelativePattern(root, '**/*' + literal + '*'), undefined, 40, token.token);
					for (const uri of matches) { add(uri, false); }
				}
			}
		} catch { /* Keep directory matches if file search is unavailable. */ } finally {
			if (!token.token.isCancellationRequested && !disposed) {
				emit({ type: 'contextMatches', tabId: record.id, request, items: [...items.values()].slice(0, 40) });
			}
			if (search === token) { search = undefined; }
			token.dispose();
		}
	}

	function preparePrompt(input: unknown) {
		if (!Array.isArray(input)) { return; }
		const parts: PromptPart[] = [];
		const images: NonNullable<ChatMessage['artifacts']> = [];
		const mentions: MessagePart[] = [];
		for (const part of input) {
			if (part?.type === 'text' && typeof part.text === 'string') {
				parts.push({ type: 'text', text: part.text });
				mentions.push({ type: 'text', text: part.text });
			} else if (part?.type === 'image' && typeof part.data === 'string' && part.data.length > 0 && part.data.length <= 5592408 && /^image\/(png|jpeg|webp|gif)$/.test(part.mimeType)) {
				parts.push({ type: 'image', mimeType: part.mimeType, data: part.data });
				images.push({ label: typeof part.name === 'string' && part.name ? part.name : 'Image', image: 'data:' + part.mimeType + ';base64,' + part.data });
			} else if (part?.type === 'resource_link' && typeof part.uri === 'string' && part.uri.startsWith('file://')) {
				const uri = vscode.Uri.parse(part.uri);
				const lines = mentionedLines(part.uri);
				const link = { type: 'resource_link', uri: pathToFileURL(uri.fsPath).href + (lines ? '#' + lineFragment(...lines) : ''),
					name: mentionName(basename(uri.fsPath) || uri.fsPath, lines) } as const;
				parts.push(link);
				mentions.push({ ...link, folder: part.folder === true });
			}
		}
		const text = parts.map(part => part.type === 'text' ? part.text : part.type === 'resource_link' ? '@' + part.name : '').join('');
		if (!text.trim() && !images.length) { return; }
		const pendingMessage: ChatMessage = { role: 'You', text };
		if (mentions.some(part => part.type === 'resource_link')) { pendingMessage.parts = mentions; }
		if (images.length) { pendingMessage.artifacts = images; }
		return { parts, pendingMessage };
	}

	function removeQueued(id: string) {
		const index = queue.findIndex(item => item.id === id);
		if (index >= 0) { queue.splice(index, 1); }
	}

	function discardQueued(id: string) {
		if (!steering) { removeQueued(id); snapshot(); }
	}

	async function send(input: unknown, queuedId?: string) {
		// Messages sent while an option change is applied use the new option.
		while (configuring && !disposed) { await configuration; }
		if (disposed || !allowed(selected) || !vscode.workspace.isTrusted || !Array.isArray(input)) {
			snapshot();
			return;
		}
		const prompt = preparePrompt(input);
		if (!prompt) { snapshot(); return; }
		const { parts, pendingMessage } = prompt;
		if (turn) {
			if (!queuedId) {
				const label = pendingMessage.text.trim() || pendingMessage.artifacts?.map(image => image.label).join(', ') || 'Attachment';
				queue.push({ id: randomUUID(), input, label: label.slice(0, 250) });
				snapshot();
			}
			return;
		}
		const id = selected;
		let advance = false;
		const active: Turn = { activity: client && !client.closed ? 'Working' : 'Connecting', cancelled: false, prompting: false, start: messages.length };
		turn = active;
		connectionIssue = undefined;
		messages.push(pendingMessage);
		status = '';
		snapshot();
		try {
			const session = await connect(id, pendingMessage);
			if (active.cancelled || !allowed(id)) { return; }
			active.start = messages.length;
			if (!session.supportsImages && parts.some(part => part.type === 'image')) {
				if (messages.at(-1) === pendingMessage) { messages.pop(); }
				status = 'This agent does not accept images. Remove the image or use an image-capable agent.';
				if (!queuedId) { emit({ type: 'restoreDraft', tabId: record.id, parts: input }); }
				return;
			}
			record.pendingFirstPrompt = false;
			if (queuedId) { removeQueued(queuedId); }
			record.updatedAt = new Date().toISOString();
			active.prompting = true;
			active.activity = 'Working';
			void rememberOptions();
			snapshot();
			const result = await session.prompt(await withSelections(parts, session.supportsEmbeddedContext));
			if (result?.stopReason === 'end_turn') {
				advance = true;
				delete record.recordedModel;
				delete record.pendingModel;
				saveSessionOptions();
			}
			status = result?.stopReason === 'end_turn' ? '' : 'Turn ended (' + (result?.stopReason ?? 'unknown reason') + ').';
		} catch (error) {
			disconnect();
			if (!queuedId) { emit({ type: 'restoreDraft', tabId: record.id, parts: input }); }
			if (!active.prompting && messages.at(-1) === pendingMessage) { messages.pop(); }
			if (!active.cancelled && (!active.prompting || error instanceof AuthenticationRequired)) {
				connectionIssue = (error instanceof AgentSetupError || error instanceof AuthenticationRequired) ? 'setup' : 'connection';
				status = error.message;
			} else if (!active.cancelled) {
				messages.push({ role: 'Connection', text: error.message });
				status = '';
			}
		} finally {
			clearTimeout(active.timer);
			if (active.cancelled || !client || client.closed) {
				for (let index = active.start; index < messages.length; index++) {
					const row = messages[index];
					if (row.kind === 'tool' && (row.status === 'pending' || row.status === 'in_progress')) {
						row.status = active.cancelled ? 'cancelled' : 'ended';
						dirtyRows.add(index);
					}
				}
			}
			if (active.cancelled) {
				status = 'Stopped.';
			}
			active.prompting = false;
			await steering;
			turn = undefined;
			snapshot();
			if (advance && !active.cancelled && queue.length && !queue[0].uncertain) {
				await send(queue[0].input, queue[0].id);
			}
		}
	}

	async function sendQueued(id: string) {
		const item = queue.find(entry => entry.id === id);
		if (!item || disposed || steering || configuring || !allowed(selected) || !vscode.workspace.isTrusted) { return; }
		if (!turn) { await send(item.input, id); return; }
		const session = client;
		if (!turn.prompting || turn.cancelled || !session?.supportsSteering) { return; }
		const prompt = preparePrompt(item.input);
		if (!prompt) { return; }
		steering = withSelections(prompt.parts, session.supportsEmbeddedContext).then(parts => session.steer(parts)).then(outcome => {
			if (outcome === 'injected') {
				record.updatedAt = new Date().toISOString();
				removeQueued(id);
				messages.push(prompt.pendingMessage);
			}
		}, () => { item.uncertain = true; }).finally(() => {
			steering = undefined;
			snapshot();
		});
		snapshot();
		await steering;
	}

	function stop() {
		if (!turn || turn.cancelled) {
			return;
		}
		turn.cancelled = true;
		turn.activity = 'Stopping';
		snapshot();
		if (turn.prompting) {
			client?.cancel();
			turn.timer = setTimeout(() => client?.dispose(), 5000);
		} else {
			client?.dispose();
		}
	}

	async function openLink(href: string, fileOnly: boolean, line?: number) {
		try {
			if (!fileOnly && /^(?:https?:\/\/|mailto:)/i.test(href)) {
				await vscode.env.openExternal(vscode.Uri.parse(href));
				return;
			}
			if (!vscode.workspace.isTrusted) { return; }
			let file = href;
			let column = 1;
			if (!fileOnly) {
				const fragment = /#L(\d+)(?:C(\d+)|-L?\d+)?$/i.exec(file);
				if (fragment) {
					file = file.slice(0, fragment.index);
					line = Number(fragment[1]);
					column = Number(fragment[2] ?? 1);
				}
				if (/^(?:file|vscode-remote):\/\//i.test(file)) {
					const uri = vscode.Uri.parse(file);
					if (uri.scheme === 'vscode-remote') {
						if (!vscode.env.remoteAuthority || uri.authority !== vscode.env.remoteAuthority) { return; }
						file = uri.with({ scheme: 'file', authority: '' }).fsPath;
					} else {
						file = uri.fsPath;
					}
				} else {
					file = decodeURIComponent(file);
				}
			}
			const suffix = /:(\d+)(?::(\d+))?$/.exec(file);
			if (suffix && line === undefined) {
				file = file.slice(0, suffix.index);
				line = Number(suffix[1]);
				column = Number(suffix[2] ?? 1);
			}
			if (!file || (!fileOnly && ((!isAbsolute(file) && /^[a-z][a-z0-9+.-]*:/i.test(file)) || file.startsWith('//')))) { return; }
			const cwd = record.cwd ?? await workspaceDirectory(context);
			const uri = vscode.Uri.file(resolve(cwd, file));
			const options: vscode.TextDocumentShowOptions = { preview: true };
			if (line !== undefined && Number.isSafeInteger(line)) {
				const position = new vscode.Position(Math.max(0, line - 1), Math.max(0, column - 1));
				options.selection = new vscode.Range(position, position);
			}
			await vscode.commands.executeCommand('vscode.open', uri, options);
		} catch (error) {
			void vscode.window.showWarningMessage('Could not open link: ' + error.message);
		}
	}

	async function openEdit(path: string, before: string, after: string, diff: boolean) {
		if (!vscode.workspace.isTrusted) { return; }
		try {
			const cwd = record.cwd ?? await workspaceDirectory(context);
			await reviewEdit(vscode.Uri.file(resolve(cwd, path)), before, after, diff);
		} catch (error) {
			void vscode.window.showWarningMessage(vscode.l10n.t('Could not open the edit: {0}', error.message));
		}
	}

	function suspend() {
		clearTimeout(flushTimer);
		flushTimer = undefined;
		if (turn) { turn.cancelled = true; clearTimeout(turn.timer); }
		disconnect();
	}
	function resync() {
		sendFullTranscript = true;
		snapshot();
	}
	function select() {
		// The webview may be showing another session.
		sendFullTranscript = true;
		if (!client || client.closed || authRevision !== connectedRevision) { void configure(); }
		else { snapshot(); }
	}
	async function retrySetup() {
		if (connectionIssue === 'setup') { await configure(); }
	}

	return { get connected() { return sessionReady && !!client && !client.closed && authRevision === connectedRevision; },
		retrySetup, invalidateAuth() { authRevision++; }, get busy() { return !!turn; }, select, snapshot, resync, send, sendQueued, discardQueued, openLink, openEdit, stop, configure, attach, describeResources, findContext, suspend, dispose() { disposed = true; search?.cancel(); suspend(); } };
}
