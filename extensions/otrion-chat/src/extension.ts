/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { agents, agentLocation, AgentStore, allowed, isAgent, type AgentId } from './agents';
import { agentIds, retiredAgents } from './agentCatalog';
import { SessionHistory } from './history';
import { registerUsageStatus } from './usageStatus';
import { registerSettings } from './settings';
import { chatHtml } from './chatHtml';
import { createSession, inSessionWorkspace, workspaceDirectory, type SessionNotice, type SessionRecord } from './chatSession';
import { cachedGitState, gitState, type GitState } from './gitState';
import { BackgroundAgents } from './backgroundAgents';
import type { AgentTransport } from './agentTransport';
import { firstPrompt, lineFragment, mentionName, type MessagePart } from './transcript';
import { TranscriptStore, restoreRecords, type StoredRecord } from './transcriptStore';
import { registerThemeGuide } from './themeGuide';
import { registerEditReview } from './editReview';
import { transferDraft } from './chatTransfer';
import { comparisonAnswer, comparisonTargets, ComparisonChanges } from './comparison';
import { SessionWorktrees } from './sessionWorktree';
import { discardWorktree } from './worktrees';

let flushTranscripts: (() => Promise<unknown>) | undefined;
let parkSessions: (() => Promise<unknown>) | undefined;

/**
 * Hands running agents to the background service and waits for scheduled transcript writes before
 * the extension host stops. Sessions are disposed as soon as this returns, so the handover starts first.
 */
export function deactivate() {
	return Promise.all([parkSessions?.(), flushTranscripts?.()]);
}

/** Whether `id` names an agent Otrion no longer offers. */
function isRetired(id: string) {
	return Object.hasOwn(retiredAgents, id);
}

/**
 * Moves this host's settings off agents Otrion no longer offers. Cursor became Grok Build, so
 * enabling Cursor enables Grok Build. Other agents' settings, keys and installs are removed.
 */
async function retireAgentSettings(context: vscode.ExtensionContext, store: AgentStore) {
	const config = vscode.workspace.getConfiguration('otrion.chat');
	const enabled = config.inspect<string[]>('enabledAgents')?.globalValue;
	if (enabled?.some(isRetired)) {
		const next = new Set(enabled.flatMap(id => isRetired(id) ? retiredAgents[id] ?? [] : [id]));
		await config.update('enabledAgents', [...next], vscode.ConfigurationTarget.Global);
	}
	for (const name of ['agentPaths', 'usageProviders']) {
		const value = config.inspect<Record<string, string>>(name)?.globalValue;
		if (value && Object.keys(value).some(isRetired)) {
			await config.update(name, Object.fromEntries(Object.entries(value).filter(([id]) => !isRetired(id))), vscode.ConfigurationTarget.Global);
		}
	}
	const key = 'retiredAgents.v1';
	if (!context.globalState.get(key)) {
		await store.removeRetired();
		await context.globalState.update(key, true);
	}
}

export function activate(context: vscode.ExtensionContext) {
	const media = vscode.Uri.joinPath(context.extensionUri, 'media');
	const scripts = vscode.Uri.joinPath(context.extensionUri, 'out', 'webview');
	const store = new AgentStore(vscode.Uri.joinPath(context.globalStorageUri, 'agents').fsPath, context.secrets);
	void retireAgentSettings(context, store).catch(error => console.error('Could not remove retired agents', error));
	registerThemeGuide(context);
	registerEditReview(context);
	const history = new SessionHistory(context, store);
	const recent = new SessionHistory(context, store);
	const sidebar = new SessionHistory(context, store);
	let enabledAgents = new Set(agentIds.filter(allowed));
	context.subscriptions.push(history, recent, sidebar);
	const key = 'chatSessions.v1';
	const saved = context.workspaceState.get<{ records: StoredRecord[]; tabs: string[]; active: string }>(key);
	const savedTabs = saved?.tabs ?? [];
	const transcripts = new TranscriptStore(vscode.Uri.joinPath(context.storageUri ?? context.globalStorageUri, 'transcripts').fsPath);
	context.subscriptions.push(transcripts);
	flushTranscripts = () => transcripts.flush();
	const background = new BackgroundAgents(context.globalStorageUri.fsPath);
	// Transcripts load when their session opens. Closed sessions only keep what history and titles need.
	const unloaded = new Map<string, { rows: number; preview?: string }>();
	const records = new Map<string, SessionRecord>();
	let legacy = false;
	let retired = false;
	for (const { messages, rows, preview, ...stored } of restoreRecords(saved?.records ?? [])) {
		// Cursor sessions continue in Grok Build. Sessions of other retired agents cannot be reopened.
		const agent: string = stored.agent;
		if (isRetired(agent)) { retired = true; }
		const successor = isRetired(agent) ? retiredAgents[agent] : stored.agent;
		if (!successor) {
			transcripts.update(stored.id, []);
			continue;
		}
		const record = { ...stored, agent: successor };
		if (messages?.length) {
			transcripts.update(record.id, messages);
			legacy = true;
		}
		const count = messages?.length || rows;
		if (count) { unloaded.set(record.id, { rows: count, preview: preview ?? firstPrompt(messages ?? []) }); }
		records.set(record.id, { ...record, messages: [] });
	}
	// Older versions kept every transcript in workspace state. Keep that copy until each transcript has its own file.
	let migration: Promise<void> | undefined = legacy ? transcripts.flush().then(written => {
		if (written) { migration = undefined; save(); }
	}) : undefined;
	// Save the moved and removed sessions once activation has set up the session list.
	if (retired) { void Promise.resolve().then(save); }
	const tabs = new Map<string, ReturnType<typeof createSession>>();
	const editors = new Map<string, vscode.WebviewPanel>();
	const drafts = new Map<string, unknown[]>();
	const isBusy = (id: string) => !!tabs.get(id)?.busy;
	const sideIds = () => [...tabs.keys()].filter(id => !editors.has(id));
	const isSaved = (id: string) => !drafts.get(id)?.length && !records.get(id)?.queue?.length && !isBusy(id);
	let active = '';
	let setupTab: string | undefined;
	registerSettings(context, store, agent => {
		if (!active) { void refreshHome(); }
		if (setupTab && records.get(setupTab)?.agent === agent) { tabs.get(setupTab)?.retrySetup(); }
	});
	let view: vscode.WebviewView | undefined;
	let header = '';
	let pendingMenu: { menu: 'new' | 'history'; home: boolean } | undefined;
	let newProject: { tabId: string; path: string; kind: GitState['kind'] } | undefined;
	let ready = false;
	let restoreDrafts = true;

	const tabLogos = new Map<AgentId, string>();
	const spinner = new vscode.ThemeIcon('loading~spin');
	const editorIcons = new Map<AgentId, vscode.Uri>();
	function editorIcon(id: string) {
		const agent = records.get(id)!.agent;
		if (isBusy(id)) { return spinner; }
		let icon = editorIcons.get(agent);
		if (!icon) { editorIcons.set(agent, icon = vscode.Uri.joinPath(media, agent + '.svg')); }
		return icon;
	}
	void Promise.all(agentIds.map(async id => {
		const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(media, id + '.svg'));
		tabLogos.set(id, Buffer.from(bytes).toString('base64'));
	})).then(() => { if (tabs.size) { save(); } }, error => console.error('Could not load session icons', error));

	const { refresh: refreshUsage, resetAccount } = registerUsageStatus(context, store, () => enabledAgents, () => {
		const focused = [...editors].find(([, editor]) => editor.active)?.[0] ?? active;
		return [...tabs].flatMap(([id, session]) => session.connected ? [{ agent: records.get(id)!.agent, active: id === focused }] : []);
	}, id => tabLogos.get(id));

	let homeRevision = 0;
	let publishSidebar: (() => void) | undefined;

	async function agentChoices() {
		const adapters = await Promise.all(agentIds.map(async id => ({
			id, installed: !!await store.launch(id).catch(() => undefined), enabled: allowed(id)
		})));
		return {
			available: adapters.filter(adapter => adapter.installed && adapter.enabled),
			installed: adapters.some(adapter => adapter.installed)
		};
	}

	async function refreshHome() {
		if (!ready || active || !view) { return; }
		const current = view;
		const revision = ++homeRevision;
		const { available, installed } = await agentChoices();
		if (current !== view || active || revision !== homeRevision) { return; }
		await current.webview.postMessage({
			type: 'empty', needsSetup: !available.length, installed, location: agentLocation()
		});
	}

	function empty() {
		active = '';
		if (view) { gitViews.delete(view.webview); }
		save();
		return refreshHome();
	}

	async function presentMenu() {
		if (!ready || !view || !pendingMenu) { return; }
		const request = pendingMenu;
		const current = view;
		const { menu, home } = request;
		const tabId = active;
		const project = menu === 'new' && vscode.workspace.isTrusted && vscode.workspace.workspaceFolders?.length
			? records.get(active)?.worktree?.project ?? tabs.get(active)?.cwd ?? await workspaceDirectory(context).catch(() => undefined) : undefined;
		const [available, git] = await Promise.all([
			menu === 'new' ? agentChoices().then(result => result.available.map(({ id }) => id)) : [],
			project && inSessionWorkspace(context, project) ? gitState(project, true) : undefined,
		]);
		if (pendingMenu !== request || view !== current) { return; }
		pendingMenu = undefined;
		if (tabId !== active) { return; }
		if (menu === 'new' && !available.length) {
			await vscode.commands.executeCommand('otrion.settings.open', 'agents');
			return;
		}
		const items = available.map(id => ({ id, label: agents[id].name }));
		newProject = project && git ? { tabId, path: project, kind: git.kind } : undefined;
		const fromWorktree = !!records.get(tabId)?.worktree;
		const parallel = fromWorktree || [...tabs.values()].some(tab => tab.cwd === project && (tab.busy || tab.activeChildren));
		void view.webview.postMessage({ type: 'sessionMenu', menu, items, home, fromWorktree, parallel,
			project: git?.kind === 'repo' ? project : undefined, gitKind: git?.kind });
	}

	/** The project can get its first commit or lose its repository while the picker is open. */
	async function refreshSessionLocation() {
		const shown = newProject;
		if (!shown || shown.tabId !== active || !view?.visible) { return; }
		const kind = vscode.workspace.isTrusted && inSessionWorkspace(context, shown.path) ? (await gitState(shown.path, true)).kind : 'none';
		if (newProject !== shown || shown.tabId !== active || kind === shown.kind) { return; }
		shown.kind = kind;
		void view.webview.postMessage({ type: 'sessionLocation', project: kind === 'repo' ? shown.path : undefined, gitKind: kind });
	}

	/** Selections waiting for the chat view to load before they join the composer. */
	let pendingComposer: MessagePart[] | undefined;
	function presentComposer() {
		if (!ready || !view || !pendingComposer) { return; }
		const parts = pendingComposer;
		pendingComposer = undefined;
		void view.webview.postMessage({ type: 'focusComposer', tabId: active, parts: active ? parts : [] });
	}

	/** The enabled agent of the most recently updated session, or the first enabled agent. */
	async function recentAgent() {
		const { available } = await agentChoices();
		const ids = new Set(available.map(({ id }) => id));
		const sessions = [...records.values()].filter(record => ids.has(record.agent));
		sessions.sort((a, b) => (Date.parse(b.updatedAt ?? '') || 0) - (Date.parse(a.updatedAt ?? '') || 0));
		return sessions[0]?.agent ?? available[0]?.id;
	}

	/** Reveals the composer, adding lines of `file` first. Cmd+L and Ctrl+L in an editor call this. */
	async function focusComposer(file?: unknown, lines?: unknown) {
		const parts: MessagePart[] = [];
		if (file instanceof vscode.Uri && file.scheme === 'file' && Array.isArray(lines) && vscode.workspace.isTrusted) {
			for (const range of lines) {
				const [start, end] = Array.isArray(range) ? range : [];
				if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && end >= start) {
					parts.push({ type: 'resource_link', uri: file.with({ fragment: lineFragment(start, end) }).toString(), name: mentionName(basename(file.fsPath), [start, end]), folder: false });
				}
			}
		}
		if (parts.length && !active) {
			// Selections need a session. Start one with the agent used last.
			const agent = await recentAgent();
			if (agent && !active) { add(agent); }
		}
		pendingComposer = [...pendingComposer ?? [], ...parts];
		await vscode.commands.executeCommand('otrion.chat.focus');
		presentComposer();
	}

	async function requestMenu(menu: 'new' | 'history', home = false) {
		pendingMenu = { menu, home };
		if (!view?.visible) { await vscode.commands.executeCommand('otrion.chat.focus'); }
		presentMenu();
	}

	function sessionName(record: SessionRecord) {
		const name = record.localTitle || record.title || firstPrompt(record.messages) || unloaded.get(record.id)?.preview || agents[record.agent].name + ' Session';
		return record.worktree ? vscode.l10n.t('{0} · Worktree', name) : name;
	}
	function title(record: SessionRecord) {
		const name = sessionName(record);
		return tabs.get(record.id)?.awaitingInput ? vscode.l10n.t('Needs input · {0}', name) : name;
	}
	/** Asks the workbench to tell the user about a session while they look elsewhere. */
	function notify(record: SessionRecord, notice: SessionNotice, detail?: string) {
		void vscode.commands.executeCommand('_otrion.chat.notify', {
			session: record.id, notice, title: sessionName(record), agent: agents[record.agent].name, detail: detail?.slice(0, 300),
		}).then(undefined, () => { /* This workbench has no notifications. */ });
	}
	function hasTranscript(record: SessionRecord) {
		return record.messages.length > 0 || unloaded.has(record.id);
	}
	const loading = new Map<string, Promise<void>>();
	/** Reads the transcript of a closed session. Sessions must be loaded before they mount. */
	function load(record: SessionRecord) {
		if (!unloaded.has(record.id)) { return Promise.resolve(); }
		let promise = loading.get(record.id);
		if (!promise) {
			promise = transcripts.read(record.id).then(messages => {
				loading.delete(record.id);
				if (unloaded.delete(record.id)) { record.messages = messages; }
			});
			loading.set(record.id, promise);
		}
		return promise;
	}
	function unload(record: SessionRecord) {
		transcripts.update(record.id, record.messages);
		if (record.messages.length) {
			unloaded.set(record.id, { rows: record.messages.length, preview: firstPrompt(record.messages) });
			record.messages = [];
		}
	}
	function stored(record: SessionRecord): StoredRecord {
		const { messages, ...rest } = record;
		const transcript = unloaded.get(record.id);
		return { ...rest, messages: [], rows: messages.length || transcript?.rows, preview: firstPrompt(messages) ?? transcript?.preview };
	}
	/** New tabs use their current folder until the agent records a working directory. */
	function historyDirectory(record: SessionRecord) {
		const cwd = record.worktree?.project ?? record.cwd ?? tabs.get(record.id)?.cwd;
		return inSessionWorkspace(context, cwd) ? cwd : undefined;
	}
	function historyItems(source: SessionHistory) {
		const known = new Map([...records.values()].filter(record => record.remoteId).map(record => [record.agent + '/' + record.remoteId, record]));
		const items = [...source.entries].filter(([, info]) => enabledAgents.has(info.agent)).map(([id, info]) => ({
			id, label: known.get(id)?.worktree ? title(known.get(id)!) : known.get(id)?.localTitle || info.title || info.sessionId, agent: info.agent, detail: agents[info.agent].name,
			cwd: info.cwd, updatedAt: known.get(id)?.pendingFirstPrompt ? undefined : known.get(id)?.updatedAt ?? info.updatedAt, active: known.get(id)?.id === active
		}));
		if (vscode.workspace.isTrusted) {
			for (const record of records.values()) {
				if (!enabledAgents.has(record.agent) || (!tabs.has(record.id) && !record.worktree && !hasTranscript(record))
					|| (record.remoteId && source.entries.has(record.agent + '/' + record.remoteId))) { continue; }
				const cwd = historyDirectory(record);
				if (!cwd) { continue; }
				items.push({ id: record.id, label: title(record), agent: record.agent, detail: agents[record.agent].name,
					cwd, updatedAt: record.updatedAt, active: record.id === active });
			}
		}
		items.sort((a, b) => (Date.parse(b.updatedAt ?? '') || 0) - (Date.parse(a.updatedAt ?? '') || 0) || a.id.localeCompare(b.id));
		return items;
	}

	const workspaces = new SessionWorktrees(project => !!vscode.workspace.workspaceFolders?.length && inSessionWorkspace(context, project), records,
		id => tabs.get(id), id => !!drafts.get(id)?.length);
	const gitViews = new WeakMap<vscode.Webview, { id: string; cwd: string; git?: GitState; canInit?: boolean; canIsolate?: boolean }>();
	const gitTarget = (id: string) => editors.get(id) ?? (id === active ? view : undefined);
	/** A session can change folder or be replaced while Git or the command registry is responding. */
	async function refreshGit(id: string, refresh = false) {
		const target = gitTarget(id);
		const cwd = tabs.get(id)?.cwd;
		if (!target?.visible || !cwd || !vscode.workspace.isTrusted) { return; }
		const checkout = records.get(id)?.worktree;
		// A discarded chat can still show other answers in the same project.
		const folder = checkout?.state === 'discarded' ? checkout.project : cwd;
		const webview = target.webview;
		const previous = gitViews.get(webview);
		const same = previous?.id === id && previous.cwd === cwd;
		if (!refresh && same && previous.git === cachedGitState(folder)) { return; }
		const request = same ? { ...previous } : { id, cwd };
		gitViews.set(webview, request);
		let git: GitState;
		try {
			if (!records.get(id)?.cwd && !vscode.workspace.workspaceFolders?.length) { await workspaceDirectory(context); }
			git = await gitState(folder, refresh || !same);
		} catch {
			git = { kind: 'unavailable', reason: 'The working folder is unavailable.' };
		}
		const canIsolate = git.kind === 'repo' && !!vscode.workspace.workspaceFolders?.length
			&& inSessionWorkspace(context, checkout?.project ?? cwd)
			&& (!checkout || checkout.project === folder || (await gitState(checkout.project, refresh)).kind === 'repo');
		const canInit = !checkout && git.kind === 'none' && await vscode.commands.getCommands(true).then(commands => commands.includes('git.init'), () => false);
		if (gitViews.get(webview) !== request || gitTarget(id) !== target || tabs.get(id)?.cwd !== cwd) { return; }
		gitViews.set(webview, { id, cwd, git, canInit, canIsolate });
		if (!same || previous.canInit !== canInit || previous.canIsolate !== canIsolate || JSON.stringify(previous.git) !== JSON.stringify(git)) {
			void webview.postMessage({ type: 'gitState', tabId: id, cwd, git, canInit, canIsolate });
		}
	}
	async function initializeGit(webview: vscode.Webview, id: string) {
		const shown = gitViews.get(webview);
		if (!shown?.canInit || records.get(id)?.worktree || shown.id !== id || !vscode.workspace.isTrusted || tabs.get(id)?.cwd !== shown.cwd) { return; }
		try {
			if ((await gitState(shown.cwd, true)).kind === 'none' && gitTarget(id)?.webview === webview && tabs.get(id)?.cwd === shown.cwd) {
				await vscode.commands.executeCommand('git.init');
			}
		} catch (error) {
			void vscode.window.showErrorMessage(error.message);
		} finally {
			refreshGitViews();
		}
	}
	let gitPoll: NodeJS.Timeout | undefined;
	function refreshGitViews() {
		const visible = [...editors].filter(([, panel]) => panel.visible).map(([id]) => id);
		if (view?.visible && active) { visible.push(active); }
		for (const id of visible) { void refreshGit(id, true); }
		void refreshSessionLocation();
		if (visible.length) { gitPoll ??= setInterval(refreshGitViews, 10_000); }
		else { clearInterval(gitPoll); gitPoll = undefined; }
	}
	// The first commit can create the branch ref without touching HEAD itself.
	const watcher = vscode.workspace.createFileSystemWatcher('**/{.git,.git/HEAD,.git/refs/heads/**}');
	context.subscriptions.push(watcher, watcher.onDidCreate(refreshGitViews), watcher.onDidDelete(refreshGitViews),
		watcher.onDidChange(refreshGitViews), vscode.window.onDidChangeWindowState(state => { if (state.focused) { refreshGitViews(); } }),
		{ dispose: () => clearInterval(gitPoll) });
	function save() {
		publishSidebar?.();
		if (!migration) { void context.workspaceState.update(key, { records: [...records.values()].map(stored), tabs: sideIds(), active }); }
		for (const [id, panel] of editors) {
			const name = title(records.get(id)!);
			if (panel.title !== name) { panel.title = name; }
			const icon = editorIcon(id);
			if (panel.iconPath !== icon) { panel.iconPath = icon; }
		}
		const strip = sideIds().map(id => ({ id, title: title(records.get(id)!), agent: agents[records.get(id)!.agent].name, logo: tabLogos.get(records.get(id)!.agent), active: id === active, saved: isSaved(id), busy: isBusy(id) }));
		const serialized = JSON.stringify(strip);
		if (serialized !== header) {
			header = serialized;
			void vscode.commands.executeCommand('setContext', 'otrion.chat.tabs', strip);
		}
	}
	// Only send answer text to a view while its comparison is open.
	const comparing = new WeakMap<vscode.Webview, string>();
	const changes = new ComparisonChanges();
	function comparisonPeers(group: string) {
		return [...records.values()].filter(record => record.comparison === group && allowed(record.agent) && historyDirectory(record));
	}
	function publishComparison(group: string) {
		if (!vscode.workspace.isTrusted) { return; }
		const targets = [...editors].map(([id, panel]) => ({ id, web: panel.webview }));
		if (view) { targets.push({ id: active, web: view.webview }); }
		const visible = targets.filter(({ web, id }) => comparing.get(web) === id && records.get(id)?.comparison === group);
		if (!visible.length) { return; }
		const answers = comparisonPeers(group).map(record => {
			const session = tabs.get(record.id);
			const busy = !!(session?.busy || session?.activeChildren || session?.configuring || session?.awaitingInput);
			return comparisonAnswer(record, session, changes.read(record, busy, () => publishComparison(group)));
		});
		for (const { web, id } of visible) { void web.postMessage({ type: 'answers', tabId: id, answers }); }
	}

	function mount(record: SessionRecord, running?: { transport: AgentTransport; state: string }) {
		records.set(record.id, record);
		const controller = createSession(context, store, record, message => {
			if (tabs.get(record.id) !== controller) { return; }
			// A failed comparison can restore a draft in a tab whose webview is showing a different chat.
			if (message.type === 'restoreDraft' && Array.isArray(message.parts) && !drafts.get(record.id)?.length) {
				drafts.set(record.id, message.parts);
			}
			if (message.type === 'metadata' || message.type === 'state') { refreshUsage(); }
			if (record.comparison && (message.type === 'transcript' || message.type === 'state')) {
				if (controller.busy || controller.activeChildren) { changes.invalidate(record); }
				publishComparison(record.comparison);
			}
			const panel = editors.get(record.id);
			if (panel) { void panel.webview.postMessage(message); }
			else if (active === record.id || message.type === 'restoreDraft') { void view?.webview.postMessage(message); }
			if (message.type === 'state' || message.type === 'metadata') { void refreshGit(record.id); }
		}, () => {
			transcripts.update(record.id, record.messages);
			save();
		}, {
			launcher: () => background.launcher(),
			label: () => agents[record.agent].name + ' · ' + sessionName(record),
			notify: (notice, detail) => notify(record, notice, detail),
			unavailable: () => workspaces.unavailable(record),
			validateFolder: () => workspaces.validate(record),
		});
		tabs.set(record.id, controller);
		if (running) { controller.adopt(running.transport, running.state); }
	}
	parkSessions = () => {
		const kept = background.enabled ? [...tabs].map(([id, tab]) => {
			transcripts.update(id, records.get(id)!.messages);
			return tab.park();
		}) : [];
		// The connection must stay open until the service has confirmed every handover.
		return Promise.all(kept).finally(() => background.dispose());
	};
	/** Sessions whose agents kept running while this workspace had no window carry on where they are. */
	async function resumeParked() {
		for (const { key } of await background.parked()) {
			const record = records.get(key);
			if (!record || tabs.has(key)) { continue; }
			const running = await background.claim(key);
			if (!running) { continue; }
			if (tabs.has(key) || !isAgent(record.agent) || !allowed(record.agent) || !vscode.workspace.isTrusted) {
				// Agents only run for sessions this window may use.
				running.transport.kill();
				continue;
			}
			if (record.worktree && (workspaces.unavailable(record) || !await workspaces.validate(record).then(() => true, () => false))) {
				running.transport.kill();
				continue;
			}
			unloaded.delete(key);
			mount(record, running);
		}
	}
	let resumed = false;
	const resuming = resumeParked().catch(error => console.error('Could not resume background sessions', error)).then(() => {
		resumed = true;
		if (!active && saved && tabs.has(saved.active) && !editors.has(saved.active)) { open(saved.active); }
		else if (tabs.size) { save(); }
	});
	let opening = 0;
	function open(id: string) {
		const record = records.get(id);
		if (!record || !isAgent(record.agent)) { return; }
		if (!resumed) {
			// The session may still be running in the background service.
			void resuming.then(() => open(id));
			return;
		}
		const panel = editors.get(id);
		if (panel) { panel.reveal(); return; }
		const request = ++opening;
		if (unloaded.has(id)) {
			// Skip the session if another one opens while its transcript loads.
			void load(record).then(() => { if (request === opening) { open(id); } });
			return;
		}
		if (!tabs.has(id)) { mount(record); }
		if (record.remoteId && !record.updatedAt) {
			const key = record.agent + '/' + record.remoteId;
			record.updatedAt = (sidebar.entries.get(key) ?? history.entries.get(key) ?? recent.entries.get(key))?.updatedAt;
		}
		recent.dispose();
		if (active !== id && view) { comparing.delete(view.webview); newProject = undefined; }
		active = id;
		tabs.get(id)!.select();
		refreshGitViews();
	}
	function openHistory(key: string, source: SessionHistory) {
		const info = source.entries.get(key);
		if (!info || !allowed(info.agent) || !vscode.workspace.isTrusted) { return; }
		let record = [...records.values()].find(r => r.agent === info.agent && r.remoteId === info.sessionId);
		if (!record) {
			record = { id: randomUUID(), agent: info.agent, remoteId: info.sessionId, messages: [] };
			mount(record);
		}
		record.updatedAt ??= info.updatedAt;
		if (!record.worktree) {
			record.pendingFirstPrompt = false;
			record.cwd = info.cwd;
		}
		record.title = info.title;
		open(record.id);
	}

	function newChat(agent: AgentId, cwd?: string, worktree?: SessionRecord['worktree']): SessionRecord {
		return { id: randomUUID(), agent, cwd, worktree, pendingFirstPrompt: true, messages: [] };
	}

	function add(agent: AgentId, cwd?: string) {
		const record = newChat(agent, cwd);
		mount(record);
		open(record.id);
	}

	async function startIsolated(agent: AgentId, project: string, includeChanges: boolean) {
		const prepared = await workspaces.prepare(project, { count: 1, includeChanges }, () => allowed(agent));
		if (!prepared) { return; }
		const [checkout] = prepared;
		const record = newChat(agent, checkout.tree.cwd, checkout);
		mount(record);
		open(record.id);
	}

	const starting = new Set<string>();
	/** Only an explicit handoff shares files. A comparison always starts fresh, even in an empty chat. */
	async function startChats(source: SessionRecord, web: vscode.Webview, ids: unknown, action: unknown, input?: unknown[]) {
		const session = tabs.get(source.id);
		const cwd = session?.cwd;
		const project = source.worktree?.project ?? cwd;
		const current = () => !!session && tabs.get(source.id) === session && gitTarget(source.id)?.webview === web
			&& !session.busy && !session.activeChildren && !session.awaitingInput && !session.configuring && session.cwd === cwd
			&& vscode.workspace.isTrusted && allowed(source.agent) && !workspaces.unavailable(source);
		if (!cwd || !project || !current()) { throw new Error(vscode.l10n.t('Wait for the current chat to finish.')); }
		if (!historyDirectory(source)) { throw new Error(vscode.l10n.t('Open the original project to use this chat.')); }
		const available = (await agentChoices()).available.map(agent => agent.id);
		await workspaces.validate(source);
		if (!current()) { return; }
		const missing = vscode.l10n.t('Choose installed and enabled agents.');
		const options = { includeChanges: true, parent: source.worktree?.tree };
		if (action === 'review' || action === 'continue') {
			if (!isAgent(ids) || ids === source.agent || !available.includes(ids)) { throw new Error(missing); }
			const valid = () => current() && allowed(ids);
			const checkout = action === 'review' ? (await workspaces.prepare(project, { ...options, count: 1 }, valid))?.[0] : source.worktree;
			if (action === 'review' && !checkout) { return; }
			let parts: Awaited<ReturnType<typeof transferDraft>> | undefined;
			try {
				const draft = await transferDraft(source, cwd, action, checkout?.tree);
				if (!valid()) { return; }
				parts = draft;
			} finally {
				if (!parts && action === 'review' && checkout) { await discardWorktree(checkout.tree); }
			}
			const target = newChat(ids, checkout?.tree.cwd ?? cwd, checkout);
			const topic = source.localTitle || source.title || firstPrompt(source.messages) || agents[source.agent].name;
			target.title = action === 'review' ? vscode.l10n.t('Review · {0}', topic) : vscode.l10n.t('Continue · {0}', topic);
			drafts.set(target.id, [...parts]);
			mount(target);
			open(target.id);
			await vscode.commands.executeCommand('otrion.chat.focus');
			if (active === target.id) {
				void view?.webview.postMessage({ type: 'restoreDraft', tabId: target.id, parts, focus: true });
			}
			return;
		}
		if (action !== 'compare' || !Array.isArray(input) || !input.length) { return; }
		const targets = comparisonTargets(ids, available);
		if (targets.length < 2 || !targets.every(allowed)) { throw new Error(missing); }
		const prepared = await workspaces.prepare(project, { ...options, count: targets.length }, () => current() && targets.every(allowed));
		if (!prepared) { return; }
		const comparison = randomUUID();
		const chats = targets.map((agent, index) => {
			const checkout = prepared[index];
			const record = newChat(agent, checkout.tree.cwd, checkout);
			record.comparison = comparison;
			mount(record);
			return record;
		});
		drafts.delete(source.id);
		void web.postMessage({ type: 'comparisonSent', tabId: source.id });
		const editor = editors.has(source.id);
		// Replace an unused starter tab without ever reusing its connection to the original folder.
		if (!editor && source.pendingFirstPrompt && !source.worktree && !source.messages.length && !source.resources && !source.comparison) {
			disposeSession(source.id);
		}
		for (const chat of chats) { void tabs.get(chat.id)!.send(input); }
		const first = chats[0];
		open(first.id);
		if (editor) { await vscode.commands.executeCommand('otrion.chat.focus'); }
		void gitTarget(first.id)?.webview.postMessage({ type: 'showComparison', tabId: first.id });
	}

	/** Forgets a session and what was kept for it. */
	function remove(id: string) {
		tabs.get(id)?.dispose();
		tabs.delete(id);
		drafts.delete(id);
		records.delete(id);
		unloaded.delete(id);
		transcripts.update(id, []);
	}
	function disposeSession(id: string, keepRecord = false) {
		tabs.get(id)?.dispose();
		tabs.delete(id);
		refreshUsage();
		drafts.delete(id);
		const record = records.get(id);
		if (!record) { return; }
		if (!keepRecord && !record.worktree && !record.messages.length) {
			records.delete(id);
			transcripts.update(id, []);
		} else {
			unload(record);
		}
	}
	function showRemaining() {
		const next = sideIds().at(-1);
		if (next) { open(next); } else { empty(); }
	}
	function close(id: string, mode = 'one') {
		const ids = sideIds();
		const index = ids.indexOf(id);
		if (index < 0) { return; }
		const targets = mode === 'others' ? ids.filter(other => other !== id) : mode === 'right' ? ids.slice(index + 1)
			: mode === 'saved' ? ids.filter(isSaved) : mode === 'all' ? ids : [id];
		for (const target of targets) {
			disposeSession(target);
			void view?.webview.postMessage({ type: 'forgetDraft', tabId: target });
		}
		if (targets.includes(active)) { showRemaining(); } else { save(); }
	}
	function bindWebview(webview: vscode.Webview, editorId?: string) {
		webview.options = { enableScripts: true, localResourceRoots: [media, scripts] };
		const listener = webview.onDidReceiveMessage(message => {
			const current = editorId ?? active;
			const tab = tabs.get(current);
			if (message?.type === 'ready') {
				gitViews.delete(webview);
				comparing.delete(webview);
				const initial = message.drafts ?? {};
				if (editorId) {
					const movedDraft = drafts.get(editorId);
					if (!movedDraft && Array.isArray(initial[editorId])) { drafts.set(editorId, initial[editorId]); }
					tab?.select();
					refreshGitViews();
					if (movedDraft?.length) { void webview.postMessage({ type: 'restoreDraft', tabId: editorId, parts: movedDraft }); }
					return;
				}
				ready = true;
				if (restoreDrafts) {
					restoreDrafts = false;
					const restored = savedTabs.flatMap(id => {
						const record = records.get(id);
						return record && isAgent(record.agent) && initial[id]?.length && !tabs.has(id) ? [record] : [];
					});
					for (const record of restored) { drafts.set(record.id, initial[record.id]); }
					if (restored.length) {
						void Promise.all([resuming, ...restored.map(load)]).then(() => {
							for (const record of restored) {
								if (records.get(record.id) === record && !tabs.has(record.id) && !editors.has(record.id)) { mount(record); }
							}
							save();
						});
					}
				}
				if (tab) {
					tab.resync();
					if (drafts.get(current)?.length) { void webview.postMessage({ type: 'restoreDraft', tabId: current, parts: drafts.get(current) }); }
					void presentMenu();
				} else { void empty().then(presentMenu); }
				refreshGitViews();
				presentComposer();
				return;
			}
			if (!editorId && message?.type === 'sessionsSidebarVisible') {
				void vscode.commands.executeCommand('setContext', 'otrion.chat.sessionsSidebarOpen', message.open === true);
				return;
			}
			if (!editorId && message?.type === 'toggleChat') {
				void vscode.commands.executeCommand('otrion.chat.toggle');
				return;
			}
			if (!editorId && message?.type === 'endHistory') {
				if (message.sidebar) { publishSidebar = undefined; sidebar.cancel(); } else { history.dispose(); }
				return;
			}
			if (message?.tabId !== current && !(message?.type === 'listHistory' && message.sidebar && !editorId)) { return; }
			if (!editorId && message.type === 'endNewSession') { newProject = undefined; return; }
			if (!editorId && message.type === 'newSession') {
				if (!isAgent(message.id) || !allowed(message.id)) { return; }
				const project = newProject?.tabId === current && inSessionWorkspace(context, newProject.path) ? newProject : undefined;
				newProject = undefined;
				if (message.isolation === 'head' || message.isolation === 'changes') {
					if (project?.kind === 'repo') {
						void startIsolated(message.id, project.path, message.isolation === 'changes').catch(error => vscode.window.showErrorMessage(error.message));
					}
				} else { add(message.id, project?.path); }
				return;
			}
			if (!editorId && message.type === 'chooseAgent') { void requestMenu('new', !active); return; }
			if (!editorId && message.type === 'listHistory') {
				const source = message.sidebar ? sidebar : message.home && !active ? recent : history;
				let previous = '';
				void source.refresh((status, settingsTarget) => {
					const publish = () => {
						const items = historyItems(source);
						const result = source === recent ? items.slice(0, 5) : items;
						const serialized = JSON.stringify(result);
						if (serialized === previous) { return; }
						previous = serialized;
						void webview.postMessage({ type: 'historyPage', request: message.request, home: source === recent, sidebar: source === sidebar, items: result, status, settingsTarget });
					};
					if (source === sidebar) { publishSidebar = publish; }
					publish();
				});
				return;
			}
			if (!editorId && message.type === 'openHistory') {
				const record = records.get(message.id);
				if (record && allowed(record.agent) && vscode.workspace.isTrusted && historyDirectory(record)) { open(record.id); }
				else { openHistory(message.id, message.sidebar ? sidebar : message.home ? recent : history); }
				history.dispose();
				return;
			}
			if (message.type === 'settings') {
				const target = isAgent(message.target) || message.target === 'agents' ? message.target : records.get(current)?.agent ?? 'agents';
				setupTab = tab && target === records.get(current)?.agent ? current : undefined;
				void vscode.commands.executeCommand('otrion.settings.open', target);
				return;
			}
			if (!tab) { return; }
			switch (message?.type) {
				case 'listAgents':
					void agentChoices().then(({ available }) => webview.postMessage({ type: 'agents', tabId: current, request: message.request,
						items: available.map(({ id }) => ({ id, label: agents[id].name })) }));
					break;
				case 'startChats':
					if (starting.has(current)) { break; }
					starting.add(current);
					void startChats(records.get(current)!, webview, message.agents, message.action, message.parts)
						.catch(error => vscode.window.showErrorMessage(error.message))
						.finally(() => {
							starting.delete(current);
							void refreshGit(current, true);
							void webview.postMessage({ type: 'startChatsDone', tabId: current });
						});
					break;
				case 'comparison': {
					const group = records.get(current)?.comparison;
					if (!message.open || !group || !vscode.workspace.isTrusted) { comparing.delete(webview); break; }
					comparing.set(webview, current);
					const peers = comparisonPeers(group);
					for (const peer of peers) { changes.invalidate(peer); }
					void Promise.all(peers.map(load)).then(() => publishComparison(group));
					break;
				}
				case 'openAnswer': {
					const peer = records.get(message.id);
					if (peer?.comparison && peer.comparison === records.get(current)?.comparison && vscode.workspace.isTrusted && allowed(peer.agent) && historyDirectory(peer)) {
						open(peer.id);
						if (editorId && !editors.has(peer.id)) { void vscode.commands.executeCommand('otrion.chat.focus'); }
					}
					break;
				}
				case 'worktree': {
					const source = records.get(current)!;
					const target = message.id ? records.get(message.id) : source;
					if (!target) { break; }
					const visible = () => gitTarget(current)?.webview === webview && allowed(target.agent)
						&& (target === source || (!!source.comparison && target.comparison === source.comparison && comparing.get(webview) === current));
					if (!visible()) { break; }
					void workspaces.action(target, message.action, visible)
						.catch(error => vscode.window.showErrorMessage(error.message)).finally(() => {
							save();
							refreshGitViews();
							changes.invalidate(target);
							if (target.comparison) { publishComparison(target.comparison); }
						});
					break;
				}
				case 'refreshGit': void refreshGit(current, true); break;
				case 'initGit': void initializeGit(webview, current); break;
				case 'agentAnswer':
					tab.answer(message.key, message.action, message.values);
					break;
				case 'openPlugins':
					void vscode.commands.executeCommand('otrion.settings.open', { plugins: records.get(current)?.agent, name: message.name, kind: message.kind });
					break;
				case 'addWorkspaceFolder':
					void vscode.commands.executeCommand('workbench.action.addRootFolder');
					break;
				case 'sessionFolder':
					void tab.setFolder(message.path);
					break;
				case 'sessionActions': {
					const record = records.get(current)!;
					if (message.item?.action === 'delete' && record.worktree && record.worktree.state !== 'discarded') {
						void webview.postMessage({ type: 'sessionActionResult', tabId: current, request: message.request,
							error: vscode.l10n.t('Discard the worktree from the Git menu before deleting this chat.') });
						break;
					}
					void tab.manage(message.request, message.item, () => isSaved(current), change => {
						if (tabs.get(current) !== tab) { return; }
						const key = record.agent + '/' + record.remoteId;
						for (const source of [history, sidebar, recent]) {
							source.cancel();
							const info = source.entries.get(key);
							if (change.action === 'delete') { source.entries.delete(key); }
							if (info && change.action === 'title' && record.title) { info.title = record.title; }
						}
						if (change.action === 'fork') {
							const fork: SessionRecord = { id: randomUUID(), agent: record.agent, remoteId: change.id, cwd: record.cwd,
								updatedAt: new Date().toISOString(), messages: [], resources: record.resources, worktree: record.worktree };
							mount(fork);
							open(fork.id);
							if (editorId) { void vscode.commands.executeCommand('otrion.chat.focus'); }
						} else if (change.action === 'delete') {
							const shown = active === current;
							editors.get(current)?.dispose();
							editors.delete(current);
							remove(current);
							void view?.webview.postMessage({ type: 'forgetDraft', tabId: current });
							if (shown) { showRemaining(); }
						}
						save();
						void view?.webview.postMessage({ type: 'dismissHistory' });
					}, message.panel === 'plugins');
					break;
				}
				case 'previewImages':
					void vscode.commands.executeCommand('workbench.action.chat.openImageInCarousel', {
						attachments: message.images, startIndex: message.startIndex
					}).then(undefined, () => vscode.window.showErrorMessage(vscode.l10n.t('Could not open the image preview.')));
					break;
				case 'fileIcon':
					if (typeof message.uri === 'string' && message.uri.startsWith('file:') && Number.isSafeInteger(message.request)) {
						// Replayed mentions do not say whether they name a folder, so ask the file system.
						const uri = vscode.Uri.parse(message.uri);
						const folder = typeof message.folder === 'boolean' ? Promise.resolve(message.folder)
							: Promise.resolve(vscode.workspace.fs.stat(uri)).then(stat => !!(stat.type & vscode.FileType.Directory), () => false);
						void folder.then(folder => vscode.commands.executeCommand<string>('_otrion.chat.fileIcon', uri, folder)).then(
							src => webview.postMessage({ type: 'fileIcon', request: message.request, src }),
							() => webview.postMessage({ type: 'fileIcon', request: message.request })
						);
					}
					break;
				case 'draft':
					if (Array.isArray(message.parts)) {
						const savedBefore = isSaved(current);
						drafts.set(current, message.parts);
						if (savedBefore !== isSaved(current)) { save(); }
					}
					break;
				case 'trust': void vscode.commands.executeCommand('workbench.trust.manage'); break;
				case 'openChatLink':
					if (typeof message.href === 'string') { void tab.openLink(message.href, false); }
					break;
				case 'openChatFile':
					if (typeof message.path === 'string') { void tab.openLink(message.path, true, message.line); }
					break;
				case 'openChatEdit':
					if (typeof message.path === 'string' && typeof message.before === 'string' && typeof message.after === 'string') {
						void tab.openEdit(message.path, message.before, message.after, message.diff === true);
					}
					break;
				case 'copyCode':
					if (typeof message.text === 'string') {
						void vscode.env.clipboard.writeText(message.text).then(
							() => webview.postMessage({ type: 'copied', request: message.request }),
							() => vscode.window.showErrorMessage(vscode.l10n.t('Could not copy to the clipboard.'))
						);
					}
					break;
				case 'options': void tab.configure(); break;
				case 'setOption': void tab.configure({ id: message.id, value: message.value, request: message.request }); break;
				case 'resync': tab.resync(); break;
				case 'findContext':
					if (typeof message.query === 'string') { void tab.findContext(message.query, message.request); }
					break;
				case 'addResources':
					if (Array.isArray(message.uris)) {
						const files: vscode.Uri[] = [];
						const authority = vscode.env.remoteAuthority;
						for (const value of message.uris) {
							if (typeof value !== 'string') { continue; }
							const uri = vscode.Uri.parse(value);
							if (authority ? uri.scheme === 'vscode-remote' && uri.authority === authority : uri.scheme === 'file') {
								files.push(authority ? uri.with({ scheme: 'file', authority: '' }) : uri);
							}
						}
						void tab.describeResources(files).then(parts => webview.postMessage({ type: 'insertResources', tabId: message.tabId, request: message.request, parts }));
					}
					break;
				case 'attach':
					void tab.attach(message.folder === true).then(parts => webview.postMessage({ type: 'insertResources', tabId: message.tabId, request: message.request, parts: parts ?? [] }));
					break;
				case 'sendQueued': void tab.sendQueued(message.id); break;
				case 'discardQueued': tab.discardQueued(message.id); break;
				case 'send': {
					const reason = workspaces.unavailable(records.get(current)!);
					if (reason) {
						void webview.postMessage({ type: 'restoreDraft', tabId: current, parts: message.parts });
						void vscode.window.showWarningMessage(reason);
					} else { void tab.send(message.parts); }
					break;
				}
				case 'stop': tab.stop(); break;
			}
		});
		webview.html = chatHtml(webview, media, scripts);
		return listener;
	}
	context.subscriptions.push(vscode.commands.registerCommand('_otrion.chat.refreshIcons', () => {
		void view?.webview.postMessage({ type: 'refreshIcons' });
		for (const panel of editors.values()) { void panel.webview.postMessage({ type: 'refreshIcons' }); }
	}));
	function resetHistory() {
		history.dispose();
		recent.dispose();
		publishSidebar = undefined;
		sidebar.dispose();
		void view?.webview.postMessage({ type: 'dismissHistory' });
	}
	context.subscriptions.push(store.onAuthChange(agent => {
		resetHistory();
		for (const [id, session] of tabs) {
			if (records.get(id)?.agent === agent) { session.invalidateAuth(); }
		}
		resetAccount(agent);
	}));
	context.subscriptions.push(vscode.commands.registerCommand('otrion.chat.new', () => requestMenu('new')),
	vscode.commands.registerCommand('otrion.chat.toggleSessions', () => view?.webview.postMessage({ type: 'toggleSessions' })),
	vscode.commands.registerCommand('otrion.chat.history', () => requestMenu('history')),
	vscode.commands.registerCommand('_otrion.chat.focusComposer', focusComposer),
	vscode.commands.registerCommand('otrion.chat.activateTab', open),
	vscode.commands.registerCommand('_otrion.chat.reveal', async (id: unknown) => {
		if (typeof id !== 'string' || !records.has(id)) { return; }
		open(id);
		if (!editors.has(id)) { await vscode.commands.executeCommand('otrion.chat.focus'); }
	}),
	// The workbench asks which sessions an update would interrupt, here and in other windows.
	vscode.commands.registerCommand('_otrion.chat.runningSessions', async () => {
		const own = [...tabs].flatMap(([id, tab]) => tab.busy ? [{ label: agents[records.get(id)!.agent].name + ' · ' + sessionName(records.get(id)!), waiting: tab.awaitingInput }] : []);
		const others = (await background.others()).flatMap(session => session.activity === 'idle' ? [] : [{ label: session.label, waiting: session.activity === 'waiting' }]);
		return [...own, ...others];
	}),
	vscode.commands.registerCommand('_otrion.chat.stopForUpdate', () => background.stopForUpdate()),
	vscode.commands.registerCommand('otrion.chat.closeTab', close),
	vscode.workspace.onDidChangeWorkspaceFolders(() => {
		resetHistory();
		void refreshHome();
		for (const tab of tabs.values()) { tab.snapshot(); }
		refreshGitViews();
	}),
	vscode.workspace.onDidGrantWorkspaceTrust(() => {
		refreshUsage();
		refreshGitViews();
		for (const id of editors.keys()) { void tabs.get(id)?.configure(); }
		if (active) { void tabs.get(active)?.configure(); } else { empty(); }
	}), vscode.workspace.onDidChangeConfiguration(e => {
		if (!e.affectsConfiguration('otrion.chat')) { return; }
		const previousEnabled = enabledAgents;
		enabledAgents = new Set(agentIds.filter(allowed));
		if (e.affectsConfiguration('otrion.chat.agentPaths') || e.affectsConfiguration('otrion.chat.usageProviders')) { resetAccount(); }
		else if (e.affectsConfiguration('otrion.chat.codexAcpPath')) { resetAccount('codex'); }
		else if (e.affectsConfiguration('otrion.chat.claudeAcpPath')) { resetAccount('claude'); }
		else { refreshUsage(); }
		history.dispose();
		void view?.webview.postMessage({ type: 'dismissHistory' });
		for (const [id, tab] of tabs) {
			const agent = records.get(id)!.agent;
			if (!enabledAgents.has(agent)) { tab.suspend(); }
			if (editors.has(id)) {
				if (enabledAgents.has(agent) && !previousEnabled.has(agent)) { void tab.configure(); }
				else { tab.snapshot(); }
			}
		}
		const record = records.get(active);
		if (record && enabledAgents.has(record.agent) && !previousEnabled.has(record.agent)) {
			void tabs.get(active)?.configure();
		} else {
			if (active) { tabs.get(active)?.snapshot(); } else { empty(); }
		}
	}), vscode.window.registerCustomEditorProvider('otrion.chat.session', {
		openCustomDocument(uri) {
			if (uri.scheme !== 'otrion-session' || !isAgent(records.get(uri.path.slice(1))?.agent)) { throw new Error('Chat session unavailable in this workspace.'); }
			return { uri, dispose() {} };
		},
		async resolveCustomEditor(document, panel) {
			const id = document.uri.path.slice(1);
			const record = records.get(id)!;
			if (!resumed || unloaded.has(id)) {
				let closed = false;
				const closing = panel.onDidDispose(() => { closed = true; });
				await resuming;
				await load(record);
				closing.dispose();
				if (closed) { return; }
			}
			if (!tabs.has(id)) { mount(record); }
			editors.set(id, panel);
			const focus = panel.onDidChangeViewState(() => { refreshUsage(); refreshGitViews(); });
			panel.title = title(record);
			panel.iconPath = editorIcon(id);
			const listener = bindWebview(panel.webview, id);
			panel.onDidDispose(() => {
				focus.dispose();
				listener.dispose();
				if (editors.get(id) !== panel) { return; }
				editors.delete(id);
				refreshGitViews();
				const shown = active === id;
				disposeSession(id, true);
				if (shown) { showRemaining(); } else { save(); }
			});
			void view?.webview.postMessage({ type: 'forgetDraft', tabId: id });
			if (active === id) { showRemaining(); } else { save(); }
		}
	}, { webviewOptions: { retainContextWhenHidden: true }, supportsMultipleEditorsPerDocument: false }),
	vscode.window.registerWebviewViewProvider('otrion.chat', {
		resolveWebviewView(resolved) {
			view = resolved;
			ready = false;
			const listener = bindWebview(resolved.webview);
			const visibility = resolved.onDidChangeVisibility(() => {
				refreshGitViews();
				if (resolved.visible) { void refreshHome(); }
			});
			resolved.onDidDispose(() => {
				visibility.dispose();
				listener.dispose();
				if (view === resolved) {
					void vscode.commands.executeCommand('setContext', 'otrion.chat.sessionsSidebarOpen', false);
					history.dispose();
					recent.dispose();
					sidebar.dispose();
					publishSidebar = undefined;
					view = undefined;
					refreshGitViews();
				}
			});
		}
	}), vscode.commands.registerCommand('otrion.chat.open', () => vscode.commands.executeCommand('otrion.chat.focus')),
	{ dispose: () => { for (const tab of tabs.values()) { tab.dispose(); } } });
}
