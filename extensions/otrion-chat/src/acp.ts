/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import { isAbsolute } from 'node:path';
import { createInterface, type Interface } from 'node:readline';

import { agents, type AgentId } from './agentCatalog';

import { AgentRequests } from './agentRequests';
import type { ContentBlock, ToolContent, ChatMessage } from './transcript';

export interface SessionResources {
	additionalDirectories?: string[];
	mcpServers?: ({ type: 'http'; name: string; url: string; headers: never[] }
		| { name: string; command: string; args: string[]; env: never[] })[];
}

export interface SessionUpdate {
	sessionId?: string;
	childId?: string;
	parentId?: string;
	state?: { state: string; stopReason?: string };
	_meta?: {
		terminal_output?: { data?: string };
		terminal_output_delta?: { data?: string };
		terminal_exit?: { exit_code?: number | null; signal?: string | null };
	};
	compactionId?: string;
	summary?: ContentBlock[] | null;
	error?: string | null;
	toolCallId?: string;
	title?: string;
	name?: string;
	kind?: string;
	status?: string;
	description?: string;
	severity?: string;
	locations?: ChatMessage['locations'];
	entries?: ChatMessage['entries'];
	rawInput?: unknown;
	rawOutput?: unknown;
	availableCommands?: { name: string; description?: string }[];
	configOptions?: unknown;
	currentModeId?: string;
	size?: number;
	used?: number;
	sessionUpdate: string;
	messageId?: string;
	content?: ContentBlock | ToolContent[];
}

export type PromptPart = { type: 'image'; mimeType: string; data: string } | { type: 'text'; text: string } | { type: 'resource_link'; uri: string; name: string }
	| { type: 'resource'; resource: { uri: string; text: string } };

export interface AgentSessionInfo {
	sessionId: string;
	cwd: string;
	title?: string;
	updatedAt?: string;
}

export class AuthenticationRequired extends Error {}

export interface QuotaWindow {
	label?: string;
	usedPercent: number;
	windowDurationMins?: number | null;
	resetsAt?: number | null;
}

interface RateLimits {
	primary?: QuotaWindow | null;
	secondary?: QuotaWindow | null;
	planType?: string | null;
	credits?: { balance?: string | null; unlimited?: boolean } | null;
}

export interface AccountQuota {
	windows: QuotaWindow[];
	plan?: string;
	credits?: string;
	unlimited?: boolean;
	unmetered?: string[];
	balance?: { amount: number; currency: string };
}

interface AcpResult {
	data?: { name: string; authStatus?: string; tools?: Record<string, unknown>; toolsError?: unknown; serverCapabilities?: unknown; runtimeStatus?: string }[];
	account?: { type: string; planType?: string } | null;
	rateLimits?: RateLimits;
	rateLimitsByLimitId?: Record<string, RateLimits>;
	_meta?: { steering?: { supported?: boolean }; defaultAuthMethodId?: string | null };
	outcome?: string;
	sessions?: AgentSessionInfo[];
	nextCursor?: string | null;
	configOptions?: unknown;
	modes?: { currentModeId: string; availableModes: { id: string; name: string; description?: string }[] };
	models?: { currentModelId: string; availableModels: { modelId: string; name: string; description?: string }[] };
	agentCapabilities?: { promptCapabilities?: { image?: boolean; embeddedContext?: boolean }; loadSession?: boolean; mcpCapabilities?: { http?: boolean }; sessionCapabilities?: { list?: object; close?: object; title?: object; fork?: object; delete?: object; additionalDirectories?: object } };
	protocolVersion?: number;
	sessionId?: string;
	stopReason?: string;
}

interface PendingRequest {
	resolve(value: AcpResult): void;
	reject(error: Error): void;
	timer?: NodeJS.Timeout;
}

export class AcpClient {
	#process: ChildProcessWithoutNullStreams;
	#lines: Interface;
	#pending = new Map<number, PendingRequest>();
	#nextId = 0;
	#closed = false;
	#codexAppServer = false;
	#sessionId?: string;
	#configOptions: { category?: string; id?: string }[] = [];
	#legacyOptions = new Map<'mode' | 'model', { currentValue: string; options: { value: string; name: string; description?: string }[] }>();
	// Some adapters publish usage or settings before replying to session/new.
	#initialUpdates = new Map<string, SessionUpdate[]>();
	get closed() { return this.#closed; }

	#onUpdate: (update: SessionUpdate) => void;
	readonly #children = new Map<string, string>();
	readonly requests = new AgentRequests(message => this.#write(message), receipt => this.onRequest?.(receipt));
	#resources: SessionResources = {};
	#canClose = false;
	features = { fork: false, title: false, delete: false, directories: false, http: false, history: false };

	constructor(private readonly id: AgentId, command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, onUpdate: (update: SessionUpdate) => void, private readonly onClose?: () => void, private readonly onRequest?: (receipt?: string) => void) {
		this.#onUpdate = onUpdate;
		this.#process = spawn(command, args, {
			cwd,
			env: id === 'codex' ? { ...env, INITIAL_AGENT_MODE: 'read-only', NO_BROWSER: '1' } : env,
			stdio: ['pipe', 'pipe', 'pipe'],
			windowsHide: true,
		});
		this.#process.stderr.resume();
		this.#lines = createInterface({ input: this.#process.stdout });
		this.#lines.on('line', line => this.#receive(line));
		this.#process.on('error', (error: NodeJS.ErrnoException) => this.dispose(error.code === 'ENOENT'
			? new Error('Agent executable not found. Open Otrion Settings to install it.')
			: error));
		this.#process.stdin.on('error', () => this.dispose(new Error('The ACP agent connection closed.')));
		this.#process.on('close', code => this.dispose(new Error(`ACP agent disconnected (${code ?? 'terminated'}).`)));
	}

	supportsImages = false;
	/** Whether prompts can include file contents as embedded resources. */
	supportsEmbeddedContext = false;
	supportsSteering = false;

	async #initialize(version: string, timeout = 30_000) {
		const result = await this.#request('initialize', {
			protocolVersion: 1,
			clientCapabilities: {
				...(this.onRequest ? { elicitation: { form: {} }, subagents: {} } : {}),
				_meta: { terminal_output: true, terminal_output_delta: true },
				session: { configOptions: { boolean: {} }, notices: {}, compaction: {} },
			},
			clientInfo: { name: 'otrion', title: 'Otrion', version },
		}, timeout);
		if (result?.protocolVersion !== 1) {
			throw new Error('ACP agent did not negotiate protocol version 1.');
		}
		const caps = result.agentCapabilities;
		const sessions = caps?.sessionCapabilities;
		this.features = {
			fork: !!sessions?.fork && !!caps?.loadSession, title: !!sessions?.title, delete: !!sessions?.delete,
			directories: !!sessions?.additionalDirectories, http: !!caps?.mcpCapabilities?.http, history: !!sessions?.list && !!caps?.loadSession,
		};
		this.supportsSteering = result._meta?.steering?.supported === true;
		this.supportsImages = result.agentCapabilities?.promptCapabilities?.image === true;
		this.supportsEmbeddedContext = result.agentCapabilities?.promptCapabilities?.embeddedContext === true;
		return result;
	}

	async inspectFeatures(version: string) {
		try {
			await this.#initialize(version, 8000);
			return { ...this.features, steering: this.supportsSteering, images: this.supportsImages };
		} finally { this.dispose(); }
	}

	async checkProtocol(version: string) {
		try { await this.#initialize(version); }
		finally { await this.shutdown(); }
	}

	/** Let the current writer exit before moving its executable or reopening its session. */
	async shutdown() {
		const exited = !this.#closed && this.#process.pid
			? once(this.#process, 'close', { signal: AbortSignal.timeout(5000) }) : undefined;
		this.dispose();
		await exited;
	}

	// Used only by a dedicated Codex app-server process. Both protocols use JSON-RPC over stdio.
	async #initializeAppServer(version: string) {
		this.#codexAppServer = true;
		await this.#request('initialize', { clientInfo: { name: 'otrion', title: 'Otrion', version } }, 5000);
		this.#write({ method: 'initialized' });
	}

	async codexMcpStatus(version: string, serverName: string) {
		await this.#initializeAppServer(version);
		const result = await this.#request('mcpServerStatus/list', { serverName, detail: 'toolsAndAuthOnly' }, 20000);
		return result.data?.find(entry => entry.name === serverName);
	}

	async setCodexPluginEnabled(version: string, plugin: string, enabled: boolean) {
		if (!/^[\w.-]+@[\w.-]+$/.test(plugin)) { throw new Error('Invalid Codex plugin ID.'); }
		await this.#initializeAppServer(version);
		await this.#request('config/value/write', { keyPath: 'plugins."' + plugin + '".enabled', value: enabled, mergeStrategy: 'upsert' }, 8000);
	}

	async readCodexQuota(version: string): Promise<AccountQuota | undefined> {
		await this.#initializeAppServer(version);
		const { account } = await this.#request('account/read', { refreshToken: false }, 5000);
		if (!account?.type.startsWith('chatgpt')) { return undefined; }
		const result = await this.#request('account/rateLimits/read', {}, 8000);
		const limits = result.rateLimitsByLimitId?.codex ?? result.rateLimits;
		const windows = [limits?.primary, limits?.secondary].filter((w): w is QuotaWindow =>
			!!w && Number.isFinite(w.usedPercent) && w.usedPercent >= 0 && w.usedPercent <= 100);
		const credits = limits?.credits ?? result.rateLimits?.credits;
		return { windows, plan: limits?.planType ?? account.planType, credits: credits?.balance ?? undefined, unlimited: credits?.unlimited === true };
	}

	async readGrokBilling(version: string): Promise<unknown> {
		const init = await this.#initialize(version, 5000);
		if (init._meta?.defaultAuthMethodId !== 'cached_token') { return undefined; }
		return this.#request('_x.ai/billing', {}, 8000);
	}

	async accountStatus(version: string) {
		try {
			const result = await this.#initialize(version, 5000);
			if (this.id === 'grok') {
				// Grok lists sessions even while signed out. Only the selected credential is meaningful.
				const method = result._meta?.defaultAuthMethodId;
				if (method === 'cached_token') { return 'Signed in'; }
				if (method === 'xai.api_key') { return 'CLI API key'; }
				return method === null ? 'Signed out' : 'Unknown';
			}
			if (this.id === 'antigravity' && result.agentCapabilities?.sessionCapabilities?.list) {
				// This read-only request requires authentication. Only inspect the first response.
				const page = await this.#request('session/list', {}, 5000);
				if (Array.isArray(page.sessions)) { return 'Signed in'; }
			}
		} catch (error) {
			if (error instanceof AuthenticationRequired) { return 'Signed out'; }
		}
		return 'Unknown';
	}

	async listSessions(version: string, onPage: (sessions: AgentSessionInfo[]) => void) {
		const { agentCapabilities: capabilities } = await this.#initialize(version);
		if (!capabilities?.sessionCapabilities?.list) {
			throw new Error('This adapter does not support session history.');
		}
		let cursor: string | undefined;
		const seen = new Set<string>();
		do {
			const page = await this.#request('session/list', { cursor }, 30_000);
			if (!Array.isArray(page?.sessions)) { throw new Error('Invalid session list from the adapter.'); }
			onPage(page.sessions.filter(info => typeof info?.sessionId === 'string' && info.sessionId
				&& typeof info.cwd === 'string' && isAbsolute(info.cwd)));
			cursor = page.nextCursor ?? undefined;
			if (cursor && seen.has(cursor)) { throw new Error('The adapter repeated a history page.'); }
			if (cursor) { seen.add(cursor); }
		} while (cursor);
	}

	async manage(action: 'fork' | 'title' | 'delete', cwd: string, title?: string) {
		const sessionId = this.#sessionId;
		if (!sessionId || !this.features[action]) { throw new Error('Session action unavailable.'); }
		if (action === 'title') { await this.#request('session/set_title', { sessionId, title }, 30_000); }
		if (action === 'delete') { await this.#request('session/delete', { sessionId }, 30_000); }
		if (action === 'fork') {
			const result = await this.#request('session/fork', { sessionId, cwd, ...this.#resources }, 60_000);
			if (!result.sessionId || typeof result.sessionId !== 'string' || result.sessionId === sessionId) { throw new Error('Invalid fork session ID.'); }
			// Codex keeps the fork's writer lock even after session/close. The original tab reconnects on selection.
			if (this.id === 'codex' || !this.#canClose) { await this.shutdown(); }
			else { await this.#request('session/close', { sessionId: result.sessionId }, 10_000); }
			return result.sessionId;
		}
		return undefined;
	}

	async initialize(cwd: string, version: string, previousId?: string, resources: SessionResources = {}) {
		const { agentCapabilities: capabilities } = await this.#initialize(version);
		if (previousId && !capabilities?.loadSession) {
			throw new Error('This adapter cannot resume archived sessions. Start a new tab to continue.');
		}
		// session/load replays messages before the response arrives.
		this.#canClose = !!capabilities?.sessionCapabilities?.close;
		this.#resources = {
			mcpServers: resources.mcpServers?.filter(server => Object.hasOwn(server, 'command') || this.features.http) ?? [],
			...(this.features.directories && resources.additionalDirectories?.length ? { additionalDirectories: resources.additionalDirectories } : {}),
		};
		this.#sessionId = previousId;
		const session = previousId
			? await this.#request('session/load', { sessionId: previousId, cwd, ...this.#resources }, 60_000)
			: await this.#request('session/new', { cwd, ...this.#resources }, 60_000);
		const sessionId = previousId ?? session?.sessionId;
		if (typeof sessionId !== 'string' || !sessionId) {
			throw new Error('ACP agent did not return a session ID.');
		}
		this.#sessionId = sessionId;
		if (Array.isArray(session.modes?.availableModes)) {
			this.#legacyOptions.set('mode', { currentValue: session.modes.currentModeId,
				options: session.modes.availableModes.map(({ id, name, description }) => ({ value: id, name, description })) });
		}
		if (Array.isArray(session.models?.availableModels)) {
			this.#legacyOptions.set('model', { currentValue: session.models.currentModelId,
				options: session.models.availableModels.map(({ modelId, name, description }) => ({ value: modelId, name, description })) });
		}
		if (Array.isArray(session.configOptions)) { this.#configOptions = session.configOptions; }
		if (this.#configOptions.length || this.#legacyOptions.size) { this.#publishOptions(); }
		for (const update of this.#initialUpdates.get(sessionId) ?? []) {
			this.#update(update);
		}
		this.#initialUpdates.clear();
		return sessionId;
	}

	async setOption(configId: string, value: string | boolean) {
		for (const [kind, option] of this.#legacyOptions) {
			if (configId === 'acp.' + kind && typeof value === 'string' && !this.#hasConfig(kind)) {
				await this.#request('session/set_' + kind, { sessionId: this.#sessionId, [kind + 'Id']: value }, 30_000);
				option.currentValue = value;
				this.#publishOptions();
				return;
			}
		}
		const result = await this.#request('session/set_config_option', {
			sessionId: this.#sessionId, configId, value,
			...(typeof value === 'boolean' ? { type: 'boolean' } : {}),
		}, 30_000);
		if (Array.isArray(result?.configOptions)) {
			this.#update({ sessionUpdate: 'config_option_update', configOptions: result.configOptions });
		}
	}

	#hasConfig(kind: string) {
		return this.#configOptions.some(option => option?.category === kind || option?.id === 'acp.' + kind);
	}

	#publishOptions() {
		const configOptions: unknown[] = [...this.#configOptions];
		for (const [kind, option] of this.#legacyOptions) {
			if (!this.#hasConfig(kind)) { configOptions.push({ id: 'acp.' + kind, category: kind, type: 'select', ...option }); }
		}
		this.#onUpdate({ sessionUpdate: 'config_option_update', configOptions });
	}

	#update(update: SessionUpdate) {
		if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
			this.#configOptions = update.configOptions;
			this.#publishOptions();
		} else if (update.sessionUpdate === 'current_mode_update' && typeof update.currentModeId === 'string') {
			const option = this.#legacyOptions.get('mode');
			if (option) { option.currentValue = update.currentModeId; this.#publishOptions(); }
		} else {
			this.#onUpdate(update);
		}
	}

	prompt(prompt: PromptPart[]) {
		return this.#request('session/prompt', {
			sessionId: this.#sessionId,
			prompt,
		});
	}

	async steer(prompt: PromptPart[]) {
		const result = await this.#request('_session/steering', {
			sessionId: this.#sessionId, prompt, _meta: { steering: { idleBehavior: 'promptRequired' } }
		}, 30_000);
		if (result.outcome !== 'injected' && result.outcome !== 'promptRequired') {
			throw new Error('The agent did not confirm delivery.');
		}
		return result.outcome;
	}

	cancel() {
		this.requests.cancel();
		if (!this.#closed && this.#sessionId) {
			this.#write({ method: 'session/cancel', params: { sessionId: this.#sessionId } });
		}
	}

	dispose(error = new Error('The ACP agent session ended.')) {
		if (this.#closed) {
			return;
		}
		this.#closed = true;
		this.requests.cancel();
		this.#lines.close();
		this.#process.stdin.end();
		this.#process.kill();
		for (const { reject, timer } of this.#pending.values()) {
			clearTimeout(timer);
			reject(error);
		}
		this.#pending.clear();
		this.onClose?.();
	}

	#write(message: object) {
		if (this.#closed) { return; }
		this.#process.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
	}

	#request(method: string, params: object, timeout?: number): Promise<AcpResult> {
		if (this.#closed) {
			return Promise.reject(new Error('The ACP agent connection closed. Start a new chat.'));
		}
		return new Promise((resolve, reject) => {
			const id = ++this.#nextId;
			const timer = timeout ? setTimeout(() => this.dispose(new Error(`ACP agent timed out during ${method}.`)), timeout) : undefined;
			this.#pending.set(id, { resolve, reject, timer });
			this.#write({ id, method, params });
		});
	}

	#receive(line: string) {
		if (!line.trim() || this.#closed) {
			return;
		}
		let message;
		try {
			message = JSON.parse(line);
		} catch {
			this.dispose(new Error('ACP agent returned invalid JSON.'));
			return;
		}
		// Codex app-server omits the JSON-RPC version on its stdio responses.
		if (message?.jsonrpc !== '2.0' && !(this.#codexAppServer && message && message.jsonrpc === undefined && typeof message.id === 'number' && !message.method)) {
			return;
		}
		if (typeof message.method === 'string') {
			if (message.id !== undefined) {
				const permission = message.method === 'session/request_permission';
				if (permission || message.method === 'elicitation/create') {
					const params = message.params ?? {};
					const child = this.#children.get(params.sessionId);
					const known = typeof params.sessionId === 'string' ? params.sessionId === this.#sessionId || !!child
						: !permission && this.#pending.has(params.requestId);
					this.requests.add(message.id, permission, params, !!this.onRequest && known, child);
				} else {
					this.#write({ id: message.id, error: { code: -32601, message: 'Client method not supported' } });
				}
			} else if (message.method === '$/cancel_request' && message.params?.requestId !== undefined) {
				this.requests.cancel({ id: message.params.requestId });
			} else if (message.method === 'session/update' && typeof message.params?.sessionId === 'string' && message.params.update) {
				const { sessionId, update } = message.params;
				const child = this.#children.has(sessionId);
				if (sessionId === this.#sessionId || child) {
					if (update.sessionUpdate === 'subagent_update') {
						const id = update.sessionId;
						if (typeof id !== 'string' || !id || id === this.#sessionId || id === sessionId) { return; }
						this.#children.set(id, typeof update.title === 'string' && update.title || this.#children.get(id) || id);
						if (update.state?.state === 'idle') { this.requests.cancel({ sessionId: id }); }
						this.#onUpdate({ ...update, parentId: child ? sessionId : undefined });
					} else if (child) {
						this.#onUpdate({ ...update, childId: sessionId });
					} else {
						this.#update(update);
					}
				} else if (!this.#sessionId && (update.sessionUpdate === 'usage_update' || update.sessionUpdate === 'config_option_update' || update.sessionUpdate === 'current_mode_update' || update.sessionUpdate === 'available_commands_update' || update.sessionUpdate === 'notice')) {
					const updates = this.#initialUpdates.get(sessionId) ?? [];
					updates.push(update);
					this.#initialUpdates.set(sessionId, updates);
				}
			}
			return;
		}
		const pending = this.#pending.get(message.id);
		if (pending) {
			this.#pending.delete(message.id);
			this.requests.cancel({ requestId: message.id });
			clearTimeout(pending.timer);
			if (message.error) {
				const hint = message.error.code === -32000 ? ' Check the authentication settings for ' + agents[this.id].name + ' in Otrion Settings.' : '';
				const reason = (message.error.message || 'ACP agent request failed.') + hint;
				pending.reject(hint ? new AuthenticationRequired(reason) : new Error(reason));
			} else {
				pending.resolve(message.result);
			}
		}
	}
}
