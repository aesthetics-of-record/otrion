/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { agents, agentLocation, AgentStore, allowed, isAgent, type AgentId } from './agents';
import { agentIds, retiredAgents } from './agentCatalog';
import { knownReasoningLevels } from './agentOptions';
import { SessionHistory } from './history';
import { registerUsageStatus } from './usageStatus';
import { registerSettings } from './settings';
import { chatHtml } from './chatHtml';
import { createSession, inSessionWorkspace, workspaceDirectory, type SessionNotice, type SessionRecord } from './chatSession';
import { cachedGitState, gitState, type GitState } from './gitState';
import { BackgroundAgents } from './backgroundAgents';
import type { AgentTransport } from './agentTransport';
import { firstPrompt, lineFragment, mentionName, type ChatMessage, type MessagePart } from './transcript';
import { TranscriptStore } from './transcriptStore';
import { registerThemeGuide } from './themeGuide';
import { registerEditReview } from './editReview';
import { describeRoles, memberFiles, memberRoles, orchestratorsKey, readOrchestrators, reportState, TeamHub, type Orchestrator } from './orchestration';
import { TeamServer } from './teamServer';
import { TeamWorkspace } from './teamWorkspace';

/** A session as kept in workspace state. Its transcript lives in the transcript store. */
interface StoredRecord extends Omit<SessionRecord, 'messages'> {
	/** Always empty. Older versions stored the whole transcript here. */
	messages?: ChatMessage[];
	/** The number of transcript rows in the transcript store. */
	rows?: number;
	/** The first line of the first prompt, so unloaded sessions keep their titles. */
	preview?: string;
}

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
	for (const { messages, rows, preview, ...stored } of saved?.records ?? []) {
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
	/** The sessions a conductor delegated to, oldest first. */
	const membersOf = (conductor: string) => [...records.values()].filter(record => record.member?.parent === conductor);
	/** The session a team is shown under: the conductor's, or the session itself outside a team. */
	const teamRoot = (id: string) => records.get(id)?.member?.parent ?? id;
	/** A session and the members of its team that work for it. */
	const teamIds = (id: string) => [id, ...membersOf(id).map(member => member.id)];
	const isBusy = (id: string) => teamIds(id).some(member => tabs.get(member)?.busy || records.get(member)?.member?.pending);
	// Members are reached through their conductor's tab.
	const sideIds = () => [...tabs.keys()].filter(id => !editors.has(id) && !records.get(id)?.member);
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
			id, installed: !!await store.launch(id), enabled: allowed(id)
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
		const available = menu === 'new' ? (await agentChoices()).available.map(({ id }) => id) : [];
		if (pendingMenu !== request || view !== current) { return; }
		pendingMenu = undefined;
		if (menu === 'new' && !available.length) {
			await vscode.commands.executeCommand('otrion.settings.open', 'agents');
			return;
		}
		const teams = menu === 'new' ? orchestrators().map(team => {
			const missing = new Set([team.conductor, ...team.workers ?? [team.worker], team.reviewer].flatMap(role => role && !available.includes(role.agent) ? [agents[role.agent].name] : []));
			return { id: 'team:' + team.id, label: team.name, agent: team.conductor.agent, group: 'Orchestrators',
				detail: missing.size ? 'Needs ' + [...missing].join(', ') : describeRoles(team), unavailable: missing.size > 0 };
		}) : [];
		const items = available.map(id => ({ id, label: agents[id].name, group: teams.length ? 'Agents' : undefined }));
		void view.webview.postMessage({ type: 'sessionMenu', menu, items: [...items, ...teams], home });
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
		return record.localTitle || record.title || firstPrompt(record.messages) || unloaded.get(record.id)?.preview || record.team?.name || agents[record.agent].name + ' Session';
	}
	function title(record: SessionRecord) {
		const name = sessionName(record);
		return teamIds(record.id).some(id => tabs.get(id)?.awaitingInput) ? vscode.l10n.t('Needs input · {0}', name) : name;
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
		const cwd = record.cwd ?? tabs.get(record.id)?.cwd;
		return inSessionWorkspace(context, cwd) ? cwd : undefined;
	}
	function historyItems(source: SessionHistory) {
		const known = new Map([...records.values()].filter(record => record.remoteId).map(record => [record.agent + '/' + record.remoteId, record]));
		// The sessions of team members open from their conductor's session.
		const items = [...source.entries].filter(([id, info]) => enabledAgents.has(info.agent) && !known.get(id)?.member).map(([id, info]) => ({
			id, label: known.get(id)?.localTitle || info.title || info.sessionId, agent: info.agent, detail: agents[info.agent].name,
			cwd: info.cwd, updatedAt: known.get(id)?.pendingFirstPrompt ? undefined : known.get(id)?.updatedAt ?? info.updatedAt, active: known.get(id)?.id === active
		}));
		if (vscode.workspace.isTrusted) {
			for (const record of records.values()) {
				if (record.member || !enabledAgents.has(record.agent) || (!tabs.has(record.id) && !hasTranscript(record))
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

	const publishedTeams = new Map<string, string>();
	const workspaces = new TeamWorkspace(records, membersOf, id => !!tabs.get(id)?.busy, id => tabs.get(id)?.suspend());
	const gitViews = new WeakMap<vscode.Webview, { id: string; cwd: string; git?: GitState; canInit?: boolean }>();
	const gitTarget = (id: string) => editors.get(id) ?? (id === active ? view : undefined);
	/** A session can change folder or be replaced while Git or the command registry is responding. */
	async function refreshGit(id: string, refresh = false) {
		const target = gitTarget(id);
		const cwd = tabs.get(id)?.cwd;
		if (!target?.visible || !cwd || !vscode.workspace.isTrusted) { return; }
		const webview = target.webview;
		const previous = gitViews.get(webview);
		const same = previous?.id === id && previous.cwd === cwd;
		if (!refresh && same && previous.git === cachedGitState(cwd)) { return; }
		const request = same ? { ...previous } : { id, cwd };
		gitViews.set(webview, request);
		const parent = records.get(teamRoot(id))?.cwd;
		let git: GitState;
		try {
			if (!records.get(id)?.cwd && !vscode.workspace.workspaceFolders?.length) { await workspaceDirectory(context); }
			[git] = await Promise.all([gitState(cwd, refresh || !same), parent && parent !== cwd ? gitState(parent, refresh) : undefined]);
		} catch {
			git = { kind: 'unavailable', reason: 'The working folder is unavailable.' };
		}
		const canInit = git.kind === 'none' && await vscode.commands.getCommands(true).then(commands => commands.includes('git.init'), () => false);
		if (gitViews.get(webview) !== request || gitTarget(id) !== target || tabs.get(id)?.cwd !== cwd) { return; }
		gitViews.set(webview, { id, cwd, git, canInit });
		if (!same || previous.canInit !== canInit || JSON.stringify(previous.git) !== JSON.stringify(git)) {
			void webview.postMessage({ type: 'gitState', tabId: id, cwd, git, canInit });
		}
		publishTeams();
	}
	async function initializeGit(webview: vscode.Webview, id: string) {
		const shown = gitViews.get(webview);
		if (!shown?.canInit || shown.id !== id || !vscode.workspace.isTrusted || tabs.get(id)?.cwd !== shown.cwd) { return; }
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
		if (visible.length) { gitPoll ??= setInterval(refreshGitViews, 10_000); }
		else { clearInterval(gitPoll); gitPoll = undefined; }
	}
	// The first commit can create the branch ref without touching HEAD itself.
	const watcher = vscode.workspace.createFileSystemWatcher('**/{.git,.git/HEAD,.git/refs/heads/**}');
	context.subscriptions.push(watcher, watcher.onDidCreate(refreshGitViews), watcher.onDidDelete(refreshGitViews),
		watcher.onDidChange(refreshGitViews), vscode.window.onDidChangeWindowState(state => { if (state.focused) { refreshGitViews(); } }),
		{ dispose: () => clearInterval(gitPoll) });
	// Count overlapping turns once. Time waiting in the task queue is not agent runtime.
	function updateClock(root: SessionRecord) {
		const running = teamIds(root.id).some(id => tabs.get(id)?.busy);
		const clock = root.teamClock ??= { elapsed: 0 };
		if (running) { clock.started ??= Date.now(); }
		else if (clock.started !== undefined) {
			clock.elapsed += Math.max(0, Date.now() - clock.started);
			delete clock.started;
		}
	}
	/** What the bar above a team's sessions shows: the conductor and its members, with what each is doing. */
	function teamView(id: string) {
		const root = records.get(teamRoot(id));
		if (!root?.team) { return undefined; }
		const tasks = membersOf(root.id);
		const { held } = reportState(tasks.map(record => record.member!));
		const entry = (record: SessionRecord) => {
			const tab = tabs.get(record.id);
			const task = record.member;
			const files = task && memberFiles(task);
			const state = tab?.busy ? tab.awaitingInput ? 'input' : 'working' : task?.state ?? 'idle';
			return { id: record.id, role: task?.role ?? 'conductor', agent: record.agent, state,
				title: task ? sessionName(record) : 'Conductor', detail: agents[record.agent].name,
				name: task?.name, profile: task?.profile, files, dependsOn: task?.dependsOn,
				batch: task?.batch, report: task?.report, held: task && held.has(task), readOnly: task?.role === 'worker' && task.files?.length === 0,
				reviewOf: task?.reviewOf, workspaceOf: task?.workspaceOf,
				activity: tab?.activity, reason: task?.reason || (state === 'failed' ? task?.result?.slice(0, 240) : task?.conflict),
				attempt: task?.attempt, supersededBy: task?.supersededBy, applied: task?.applied, unavailable: workspaces.unavailable(record),
				isolated: task?.isolated, worktree: task?.worktree?.cwd, canDiff: workspaces.canDiff(record),
				canRetry: !!task?.task && !task.supersededBy && ['failed', 'interrupted', 'stopped'].includes(state),
				startedAt: task?.startedAt, elapsedMs: task?.elapsedMs, tokens: record.tokens, contextTokens: record.contextTokens };
		};
		const members = [entry(root), ...tasks.map(entry)];
		const profiles = (root.team.workers ?? [root.team.worker]).map(role =>
			[agents[role.agent].name, role.model, role.description].filter(Boolean).join(' · '));
		const sum = (key: 'tokens' | 'contextTokens') => members.some(row => row[key] !== undefined)
			? members.reduce((total, row) => total + (row[key] ?? 0), 0) : undefined;
		const cwd = root.cwd ?? tabs.get(root.id)?.cwd;
		return { name: root.team.name, members, profiles, cwd, git: cwd ? cachedGitState(cwd) : undefined,
			...root.teamClock, tokens: sum('tokens'), contextTokens: sum('contextTokens') };
	}
	function publishTeams() {
		const shown: [string, vscode.Webview | undefined, string][] = [['', view?.webview, active]];
		for (const [id, panel] of editors) { shown.push([id, panel.webview, id]); }
		for (const [key, webview, id] of shown) {
			const team = id ? teamView(id) : undefined;
			const serialized = JSON.stringify([id, team]);
			if (!webview || publishedTeams.get(key) === serialized) { continue; }
			publishedTeams.set(key, serialized);
			void webview.postMessage({ type: 'team', tabId: id, team });
		}
	}
	function save() {
		if (resumed) {
			for (const record of records.values()) {
				if (record.team && (tabs.has(record.id) || record.teamClock?.started !== undefined)) { updateClock(record); }
			}
		}
		publishSidebar?.();
		publishTeams();
		if (!migration) { void context.workspaceState.update(key, { records: [...records.values()].map(stored), tabs: sideIds(), active }); }
		for (const [id, panel] of editors) {
			const name = title(records.get(id)!);
			if (panel.title !== name) { panel.title = name; }
			const icon = editorIcon(id);
			if (panel.iconPath !== icon) { panel.iconPath = icon; }
		}
		const shownTab = teamRoot(active);
		const strip = sideIds().map(id => ({ id, title: title(records.get(id)!), agent: agents[records.get(id)!.agent].name, logo: tabLogos.get(records.get(id)!.agent), active: id === shownTab, saved: isSaved(id), busy: isBusy(id) }));
		const serialized = JSON.stringify(strip);
		if (serialized !== header) {
			header = serialized;
			void vscode.commands.executeCommand('setContext', 'otrion.chat.tabs', strip);
		}
	}
	const orchestrators = () => readOrchestrators(context.globalState.get(orchestratorsKey));
	const hub = new TeamHub({
		reasoningLevels: () => knownReasoningLevels(context),
		team: id => records.get(id)?.team,
		member: id => records.get(id)?.member,
		members: id => membersOf(id).map(record => ({ id: record.id, title: sessionName(record), member: record.member! })),
		gitState: conductor => workspaces.gitState(conductor),
		changes: (id, includeDiff) => workspaces.changes(id, includeDiff),
		add(conductor, member, setup, name) {
			const record: SessionRecord = { id: randomUUID(), agent: setup.agent, pendingFirstPrompt: true, messages: [], member, localTitle: name,
				setup: { model: setup.model, mode: setup.mode, reasoning: member.reasoning }, cwd: records.get(conductor)?.cwd };
			mount(record);
			return record.id;
		},
		async prompt(id, text, shouldStart) {
			const record = records.get(id);
			if (!record || !isAgent(record.agent)) { return 'Its session is gone.'; }
			if (!allowed(record.agent)) { return agents[record.agent].name + ' is not enabled.'; }
			if (!vscode.workspace.isTrusted) { return 'The workspace is not trusted.'; }
			await load(record);
			if (shouldStart && !shouldStart()) { return 'Assignment cancelled.'; }
			if (record.member) { await workspaces.prepare(record); }
			if (shouldStart && !shouldStart()) { return 'Assignment cancelled.'; }
			if (records.get(id) !== record) { return 'Its session is gone.'; }
			if (record.member && !tabs.has(record.member.parent)) { return 'The team was closed.'; }
			if (!tabs.has(id)) { mount(record); }
			const tab = tabs.get(id)!;
			if (tab.busy) { return 'It is busy.'; }
			void tab.send([{ type: 'text', text }]);
			return undefined;
		},
		stop: id => tabs.get(id)?.stop(),
		steer: async (id, text) => tabs.get(id)?.steerTeam(text) ?? false,
		needsApply: id => {
			const task = records.get(id)?.member;
			return !!task?.worktree && !task.applied;
		},
		busy: id => !!tabs.get(id)?.busy,
		waiting: id => !!tabs.get(id)?.awaitingInput,
		changed: () => save(),
	});
	const teamServer = new TeamServer(join(context.globalStorageUri.fsPath, 'team'), async (session, tool, input) => {
		if (!vscode.workspace.isTrusted || !tabs.has(session)) { throw new Error('This team session is unavailable.'); }
		return hub.call(session, tool, input);
	});
	context.subscriptions.push(hub, teamServer);
	function mount(record: SessionRecord, running?: { transport: AgentTransport; state: string }) {
		records.set(record.id, record);
		const controller = createSession(context, store, record, message => {
			if (tabs.get(record.id) !== controller) { return; }
			if (message.type === 'metadata' || message.type === 'state') { refreshUsage(); }
			if (record.member && message.type === 'transcript') { publishTeams(); }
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
			notify: (notice, detail) => {
				// A member's work goes to its conductor, and a conductor is done when its team is.
				if (record.member && (notice === 'finished' || notice === 'failed')) { return; }
				if (notice === 'finished' && membersOf(record.id).some(member => member.member!.pending)) { return; }
				notify(record, notice, detail);
			},
			unavailable: () => workspaces.unavailable(record),
			observeEdit: path => hub.observeEdit(record.id, path),
			tools: async () => {
				if (!record.team && !record.member) { return []; }
				if (record.member) { await workspaces.validate(record); }
				return [await teamServer.tools(record.id, record.team ? memberRoles(record.team) : [], hub.instructions(record.id))];
			},
			turnEnded: end => hub.turnEnded(record.id, end),
			continueMember: reply => hub.continueMember(record.id, reply),
			inWorktree: () => !!record.member && record.cwd !== records.get(record.member.parent)?.cwd,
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
			unloaded.delete(key);
			mount(record, running);
		}
	}
	let resumed = false;
	const resuming = resumeParked().catch(error => console.error('Could not resume background sessions', error)).then(async () => {
		resumed = true;
		// A member whose agent did not survive the last window stopped in the middle of its task.
		for (const record of records.values()) {
			if (record.member?.state === 'working' && !tabs.get(record.id)?.busy) { hub.interrupt(record.id); }
		}
		for (const record of records.values()) {
			if (!record.team) { continue; }
			if (!isBusy(record.id) && record.teamClock) { delete record.teamClock.started; }
			if (vscode.workspace.isTrusted && (tabs.has(record.id) || savedTabs.includes(record.id)) &&
				(record.team.delivery || record.team.inbox?.length || membersOf(record.id).some(({ member }) =>
					member && (member.queuedPrompt || member.pending || (!member.reported && !member.supersededBy && member.state !== 'stopped'))))) {
				if (!tabs.has(record.id)) { await load(record); if (!tabs.has(record.id)) { mount(record); } }
				hub.resume(record.id);
			}
		}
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
		record.pendingFirstPrompt = false;
		record.cwd = info.cwd;
		record.title = info.title;
		open(record.id);
	}

	function add(agent: AgentId) {
		const record = { id: randomUUID(), agent, pendingFirstPrompt: true, messages: [] };
		mount(record);
		open(record.id);
	}
	function addTeam({ id: _id, ...team }: Orchestrator) {
		const { conductor } = team;
		const record: SessionRecord = { id: randomUUID(), agent: conductor.agent, pendingFirstPrompt: true, messages: [],
			team, setup: { model: conductor.model, mode: conductor.mode } };
		mount(record);
		open(record.id);
	}
	/** Forgets a session and what was kept for it. */
	function remove(id: string) {
		tabs.get(id)?.dispose();
		tabs.delete(id);
		drafts.delete(id);
		records.delete(id);
		unloaded.delete(id);
		transcripts.update(id, []);
		teamServer.forget(id);
	}
	function disposeSession(id: string, keepRecord = false) {
		tabs.get(id)?.dispose();
		tabs.delete(id);
		refreshUsage();
		drafts.delete(id);
		const record = records.get(id);
		if (!record) { return; }
		if (!keepRecord && !record.messages.length) {
			records.delete(id);
			transcripts.update(id, []);
		} else {
			unload(record);
		}
	}
	/** Stops a member's session with its team. One that is not running keeps its stored transcript as it is. */
	function closeMember(id: string) {
		if (tabs.has(id)) { disposeSession(id, true); }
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
		const shown = teamRoot(active);
		for (const target of targets) {
			// A team closes with its conductor.
			if (records.get(target)?.team) { hub.stopTeam(target); }
			for (const member of membersOf(target)) { closeMember(member.id); }
			disposeSession(target);
			void view?.webview.postMessage({ type: 'forgetDraft', tabId: target });
		}
		if (targets.includes(shown)) { showRemaining(); } else { save(); }
	}
	function bindWebview(webview: vscode.Webview, editorId?: string) {
		webview.options = { enableScripts: true, localResourceRoots: [media, scripts] };
		const listener = webview.onDidReceiveMessage(message => {
			const current = editorId ?? active;
			const tab = tabs.get(current);
			if (message?.type === 'ready') {
				publishedTeams.delete(editorId ?? '');
				gitViews.delete(webview);
				const initial = message.drafts ?? {};
				if (editorId) {
					const movedDraft = drafts.get(editorId);
					if (!movedDraft && Array.isArray(initial[editorId])) { drafts.set(editorId, initial[editorId]); }
					tab?.select();
					refreshGitViews();
					publishTeams();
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
				if (tab) { tab.resync(); void presentMenu(); } else { void empty().then(presentMenu); }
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
			if (!editorId && message.type === 'newSession') {
				const team = orchestrators().find(entry => 'team:' + entry.id === message.id);
				if (isAgent(message.id)) { add(message.id); }
				else if (team && [team.conductor, ...team.workers ?? [team.worker], team.reviewer].every(role => !role || allowed(role.agent)) && vscode.workspace.isTrusted) { addTeam(team); }
				else if (team) { void vscode.commands.executeCommand('otrion.settings.open', 'agents'); }
				return;
			}
			if (message.type === 'openTeamSession') {
				// The bar of a team moves between its conductor and its members.
				if (typeof message.id === 'string' && records.has(message.id) && teamRoot(message.id) === teamRoot(current)) {
					open(message.id);
					if (editorId && !editors.has(message.id)) { void vscode.commands.executeCommand('otrion.chat.focus'); }
				}
				return;
			}
			if (message.type === 'stopTeam') {
				if (records.get(teamRoot(current))?.team) { hub.stopTeam(teamRoot(current)); }
				return;
			}
			if (message.type === 'teamAction') {
				const target = records.get(message.id);
				if (!vscode.workspace.isTrusted || !target?.member || target.member.parent !== teamRoot(current)) { return; }
				const root = target.member.parent;
				const run = async () => {
					if (message.action === 'stop') { hub.stopMember(target.id); }
					else if (message.action === 'retry' || message.action === 'reassign') {
						await hub.retry(target.id, message.action === 'reassign' ? message.profile : undefined);
					} else {
						await workspaces.action(target, message.action);
						if (tabs.has(root) && (message.action === 'apply' || message.action === 'discard')) { hub.resume(root); }
					}
				};
				void run().catch(error => vscode.window.showErrorMessage(error.message)).finally(save);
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
				const target = isAgent(message.target) || message.target === 'agents' || message.target === 'orchestrators' ? message.target : records.get(current)?.agent ?? 'agents';
				setupTab = tab && target === records.get(current)?.agent ? current : undefined;
				void vscode.commands.executeCommand('otrion.settings.open', target);
				return;
			}
			if (!tab) { return; }
			switch (message?.type) {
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
					if (message.item?.action === 'delete' && (record.team || record.member)) {
						const owner = teamRoot(current);
						const reason = record.member ? 'Team tasks stay with their conductor. Delete the team session to remove them.'
							: isBusy(owner) ? 'Stop the team before deleting this session.'
							: membersOf(owner).some(other => other.member?.worktree) ? 'Review and discard the remaining worktrees before deleting this team.' : undefined;
						if (reason) {
							void webview.postMessage({ type: 'sessionActionResult', tabId: current, request: message.request, error: reason });
							break;
						}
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
								updatedAt: new Date().toISOString(), messages: [], resources: record.resources };
							mount(fork);
							open(fork.id);
							if (editorId) { void vscode.commands.executeCommand('otrion.chat.focus'); }
						} else if (change.action === 'delete') {
							const conductor = record.member?.parent;
							const shown = teamRoot(active) === current;
							// The agents of a team's members keep their own conversations. Here they go with the conductor's.
							for (const member of membersOf(current)) { remove(member.id); }
							editors.get(current)?.dispose();
							editors.delete(current);
							remove(current);
							void view?.webview.postMessage({ type: 'forgetDraft', tabId: current });
							if (shown && conductor && records.has(conductor)) { open(conductor); }
							else if (shown) { showRemaining(); }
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
				publishedTeams.delete(id);
				const shown = teamRoot(active) === id;
				if (record.team) { hub.stopTeam(id); }
				for (const member of membersOf(id)) { closeMember(member.id); }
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
