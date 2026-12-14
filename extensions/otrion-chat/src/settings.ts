/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import * as vscode from 'vscode';
import { agents, agentLocation, AgentStore, allowed, configuredPath, installIssue, isAgent, setAllowed, supportsKey, type AgentId } from './agents';
import { PluginManager } from './pluginManager';
import { agentIds } from './agentCatalog';
import { AcpClient } from './acp';
import { homedir } from 'node:os';
import { bundledVersion, components, parseInstalledVersion, publishedVersions, type AgentComponent } from './agentUpdates';
import { knownAgentOptions, loadAgentOptions, type AgentOptions } from './agentOptions';
import { maximumOrchestrators, orchestratorsKey, readOrchestrator, readOrchestrators } from './orchestration';

export function registerSettings(context: vscode.ExtensionContext, store: AgentStore, onSetup: (id: AgentId) => void) {
	const remote = !!vscode.env.remoteAuthority;
	let panel: vscode.WebviewPanel | undefined;
	let currentPage: 'general' | 'agents' | 'orchestrators' | 'plugins' = 'general';
	let focusPlugins: AgentId | undefined;
	let pluginName: string | undefined;
	let focusMcp = false;
	let focusAgent: AgentId | 'agents' | undefined;
	const installing = new Map<AgentId, number>();
	const changingAuth = new Set<AgentId>();
	const loginTerminals = new Map<AgentId, vscode.Terminal>();
	let loginRefresh: ReturnType<typeof setTimeout> | undefined;
	const errors = new Map<AgentId, string>();
	let revision = 0;
	let enableChange = Promise.resolve();

	async function showVersions(current: vscode.WebviewPanel, id: AgentId, history = false, force = false) {
		const parts = await Promise.all(components(id).map(async part => {
			const [latest, cached, published] = await Promise.all([
				store.latest(id, part, force).catch(() => undefined),
				history ? store.cachedVersions(id, part) : undefined,
				history ? publishedVersions(id, part).catch(() => []) : undefined,
			]);
			return { part, latest: latest?.version, cached, published, fallback: bundledVersion(id, part).version };
		}));
		if (current === panel) { await current.webview.postMessage({ agentUpdate: { id, parts } }); }
	}

	async function notifyUpdates() {
		const available = await Promise.all(agentIds.map(async id => {
			try {
				const launch = await store.launch(id);
				if (!launch?.release) { return; }
				const changes = await Promise.all(components(id).map(async part => {
					const version = part === 'cli' && agents[id].cli ? launch.cliVersion : launch.release!.version;
					if (!version) { return; }
					const next = await store.availableUpdate(id, { version }, false, part).catch(() => undefined);
					return next && part + '-' + next.version;
				}));
				const target = changes.filter(Boolean).join('/');
				const key = 'agentUpdateNotice.' + (vscode.env.remoteAuthority ?? 'local') + '.' + id;
				if (!target || context.globalState.get(key) === target) { return; }
				return { id, key, target };
			} catch { return; }
		}));
		const updates = available.filter(item => !!item);
		if (!updates.length) { return; }
		await Promise.all(updates.map(item => context.globalState.update(item.key, item.target)));
		const names = updates.map(item => agents[item.id].name).join(', ');
		if (await vscode.window.showInformationMessage('Agent updates available: ' + names, 'View updates')) {
			await vscode.commands.executeCommand('otrion.settings.open', updates.length === 1 ? updates[0].id : 'agents');
		}
	}
	const startupCheck = setTimeout(() => { void notifyUpdates(); }, 15_000);
	const updateCheck = setInterval(() => { void notifyUpdates(); if (panel?.visible) { void refresh(); } }, 3_600_000);
	context.subscriptions.push({ dispose() { clearTimeout(startupCheck); clearInterval(updateCheck); } });

	async function refresh(ids = agentIds) {
		clearTimeout(loginRefresh);
		const current = panel;
		if (!current || currentPage !== 'agents') { return; }
		const sequence = ++revision;
		const rows = await Promise.all(ids.map(async id => {
			const launch = await store.launch(id);
			const installed = !!launch?.release || await store.isInstalled(id);
			const setting = configuredPath(id);
			const missingRuntime = 'Check the managed executable and Node.js installation.';
			const missing = setting && setting !== agents[id].binary ? 'Check the configured executable: ' + setting : installed ? missingRuntime : 'Not installed';
			const choice = await store.authChoice(id);
			const [auth, versions] = await Promise.all([
				choice.mode === 'cli' && launch && allowed(id) ? store.authStatus(id, launch) : undefined,
				launch ? store.installedVersions(id, launch) : undefined,
			]);
			const custom = !!setting && setting !== agents[id].binary;
			const authenticated = auth === 'Signed in' || auth === 'CLI API key';
			return { id, custom, versions, separate: !!launch?.cliVersion, version: launch?.release?.version, trusted: vscode.workspace.isTrusted, auth, authenticated, ...choice, installed, source: launch?.source, availability: launch?.source ?? missing, installIssue: installIssue(id), allowed: allowed(id), installing: installing.has(id), percent: installing.get(id), signingIn: changingAuth.has(id) || loginTerminals.has(id), error: errors.get(id) };
		}));
		if (panel === current && currentPage === 'agents' && sequence === revision) {
			for (const row of rows) {
				if (!loginTerminals.has(row.id)) { continue; }
				if (row.authenticated) {
					loginTerminals.delete(row.id);
					onSetup(row.id);
				} else if (!row.allowed || row.mode !== 'cli') {
					loginTerminals.delete(row.id);
				}
			}
			if (loginTerminals.size && current.visible) {
				loginRefresh = setTimeout(() => {
					if (current.visible) { void refresh([...loginTerminals.keys()]); }
				}, 4000);
			}
			await current.webview.postMessage({ rows, remote, location: agentLocation() });
			for (const row of rows) {
				if (row.version) { void showVersions(current, row.id); }
			}
		}
	}

	/** Sends the General page its switches, and what the system this window runs on does with notifications. */
	async function showPreferences(web: vscode.Webview) {
		const config = vscode.workspace.getConfiguration('otrion.chat');
		const system = await vscode.commands.executeCommand<string>('_otrion.chat.notificationSystem').then(undefined, () => undefined);
		const hints: Record<string, string> = {
			macos: 'macOS asks for permission the first time Otrion sends a notification. Change it later in System Settings → Notifications → Otrion.',
			windows: 'Windows shows notifications without asking. Do Not Disturb and Settings → System → Notifications can hide them.',
			linux: 'Notifications use your desktop’s notification service. Do Not Disturb can hide them.',
		};
		if (panel?.webview === web) {
			await web.postMessage({ preferences: {
				backgroundSessions: config.get('backgroundSessions', true), notifications: config.get('notifications', 'unfocused'),
				available: !!system, systemSettings: system === 'macos' || system === 'windows', hint: hints[system ?? ''] ?? 'This window cannot show system notifications.',
			} });
		}
	}

	/** Sends the Orchestrators page its list, and which agents can play a role on this host. */
	async function showOrchestrators(web: vscode.Webview, saved = false) {
		const choices = await Promise.all(agentIds.map(async id => ({ id, name: agents[id].name, available: allowed(id) && !!await store.launch(id) })));
		if (panel?.webview === web) {
			await web.postMessage({ orchestrators: { items: readOrchestrators(context.globalState.get(orchestratorsKey)), agents: choices,
				options: Object.fromEntries(agentIds.map(id => [id, knownAgentOptions(context, id)])), trusted: vscode.workspace.isTrusted, saved } });
		}
	}

	const optionLoads = new Map<AgentId, Promise<AgentOptions>>();
	/** Sends the models and permission modes an agent offers. An agent that never ran a session here is asked once. */
	async function showRoleOptions(web: vscode.Webview, agent: AgentId, reload: boolean) {
		let options = knownAgentOptions(context, agent);
		let error: string | undefined;
		if (!options || reload) {
			try {
				if (!allowed(agent) || !vscode.workspace.isTrusted) { throw new Error(agents[agent].name + ' is not enabled in this workspace.'); }
				let load = optionLoads.get(agent);
				if (!load) {
					load = loadAgentOptions(context, store, agent).finally(() => optionLoads.delete(agent));
					optionLoads.set(agent, load);
				}
				options = await load;
			} catch (failure) {
				error = 'Could not load the options of ' + agents[agent].name + ': ' + failure.message;
			}
		}
		if (panel?.webview === web) { await web.postMessage({ roleOptions: { agent, model: options?.model ?? [], mode: options?.mode ?? [], error } }); }
	}

	async function saveOrchestrator(web: vscode.Webview, value: unknown) {
		const draft = typeof value === 'object' && value !== null ? value as Record<string, unknown> : {};
		const orchestrator = readOrchestrator({ ...draft, id: typeof draft.id === 'string' && draft.id ? draft.id : randomUUID() });
		const items = readOrchestrators(context.globalState.get(orchestratorsKey));
		const index = items.findIndex(item => item.id === orchestrator?.id);
		const problem = !orchestrator ? 'Enter a name and choose an agent for the conductor and the worker.'
			: items.some(item => item.id !== orchestrator.id && item.name.toLowerCase() === orchestrator.name.toLowerCase()) ? 'Another orchestrator already has this name.'
				: index < 0 && items.length >= maximumOrchestrators ? 'Delete an orchestrator before adding another one.' : undefined;
		if (!orchestrator || problem) {
			await web.postMessage({ orchestratorError: problem });
			return;
		}
		if (index < 0) { items.push(orchestrator); } else { items[index] = orchestrator; }
		await context.globalState.update(orchestratorsKey, items);
		await showOrchestrators(web, true);
	}

	async function deleteOrchestrator(web: vscode.Webview, id: unknown) {
		const items = readOrchestrators(context.globalState.get(orchestratorsKey));
		const item = items.find(entry => entry.id === id);
		if (!item) { return; }
		const remove = vscode.l10n.t('Delete');
		const choice = await vscode.window.showWarningMessage(vscode.l10n.t('Delete the orchestrator "{0}"?', item.name),
			{ modal: true, detail: vscode.l10n.t('Sessions that were started with it keep their team.') }, remove);
		if (choice !== remove) { return; }
		await context.globalState.update(orchestratorsKey, readOrchestrators(context.globalState.get(orchestratorsKey)).filter(entry => entry.id !== id));
		await showOrchestrators(web);
	}

	async function testNotification(web: vscode.Webview) {
		const result = await vscode.commands.executeCommand<{ shown?: boolean } | undefined>('_otrion.chat.notify', {
			session: '', notice: 'test', title: 'Otrion', agent: 'Otrion',
		}).then(undefined, () => undefined);
		if (panel?.webview === web) {
			await web.postMessage({ notificationStatus: result?.shown
				? 'Sent. If nothing appeared, allow notifications for Otrion in your system settings.'
				: 'This system could not show the notification.' });
		}
	}

	async function compareFeatures(web: vscode.Webview) {
		const columns = await Promise.all(agentIds.map(async id => {
			try {
				const launch = allowed(id) && vscode.workspace.isTrusted && await store.launch(id);
				if (!launch || !allowed(id)) { return { id }; }
				const probe = new AcpClient(id, launch.command, launch.args, homedir(), { ...process.env, ...launch.env }, () => {});
				const [features, auth] = await Promise.all([probe.inspectFeatures(context.extension.packageJSON.version), store.authChoice(id)]);
				return { id, features, cli: auth.mode === 'cli' };
			} catch { return { id, error: true }; }
		}));
		if (panel?.webview === web) { await web.postMessage({ columns }); }
	}

	async function handle(action: unknown, id: AgentId, value: unknown) {
		errors.delete(id);
		try {
			if (action === 'cli' || action === 'key' || action === 'replaceKey' || action === 'removeKey') {
				if (changingAuth.has(id)) { return; }
				changingAuth.add(id);
				try { await store.changeAuth(id, action); } finally { changingAuth.delete(id); }
			} else if (action === 'checkUpdate' || action === 'listVersions') {
				if (panel) { await showVersions(panel, id, true, action === 'checkUpdate'); }
				return;
			} else if (action === 'install' || action === 'update') {
				if (installing.has(id)) { return; }
				const requested: Partial<Record<AgentComponent, string>> = {};
				for (const part of components(id)) {
					if (!value || typeof value !== 'object' || !Object.hasOwn(value, part)) { continue; }
					const version = (value as Record<string, unknown>)[part];
					if (typeof version !== 'string' || !parseInstalledVersion(id, version)) { throw new Error('Enter a supported stable version such as 1.2.3.'); }
					requested[part] = version;
				}
				const part = components(id).find(key => requested[key]);
				const progress = (percent: number) => {
					if (installing.get(id) === percent) { return; }
					installing.set(id, percent);
					void panel?.webview.postMessage({ installProgress: { id, percent } });
				};
				progress(0);
				void refresh();
				try {
					if (action === 'update') {
						if (!part) { throw new Error('Choose a version to install.'); }
						await store.update(id, requested[part]!, progress, part);
					} else { await store.install(id, progress, requested); }
					onSetup(id);
				} finally { installing.delete(id); }
			} else if (action === 'allow' && typeof value === 'boolean') {
				const change = enableChange.then(() => setAllowed(id, value));
				enableChange = change.catch(() => {});
				await change;
			} else if (action === 'login') {
				if (changingAuth.has(id) || loginTerminals.has(id)) { return; }
				changingAuth.add(id);
				void refresh();
				try {
					const terminal = await store.signIn(id);
					if (!terminal.exitStatus) { loginTerminals.set(id, terminal); }
					else if (terminal.exitStatus.code === 0) { onSetup(id); }
				} finally { changingAuth.delete(id); }
			} else if (action === 'guide') {
				await vscode.env.openExternal(vscode.Uri.parse(agents[id].website));
			}
		} catch (error) {
			errors.set(id, error.message);
		}
		await refresh();
	}

	context.subscriptions.push(store.onAuthChange(() => { void refresh(); }), vscode.window.onDidCloseTerminal(t => {
		const pending = agentIds.find(id => loginTerminals.get(id) === t);
		if (pending) {
			loginTerminals.delete(pending);
			if (t.exitStatus?.code === 0) { onSetup(pending); }
			void refresh();
			return;
		}
	}), vscode.window.onDidChangeWindowState(state => {
		if (state.focused && panel?.visible) { void refresh(); }
	}), vscode.workspace.onDidChangeConfiguration(e => {
		if (e.affectsConfiguration('otrion.chat')) {
			void refresh();
			if (panel) { void showPreferences(panel.webview); }
		}
	}), vscode.commands.registerCommand('otrion.settings.open', async (target?: unknown) => {
		const pluginsTarget = (target as { plugins?: unknown } | undefined)?.plugins;
		focusPlugins = isAgent(pluginsTarget) ? pluginsTarget : undefined;
		const name = (target as { name?: unknown } | undefined)?.name;
		focusMcp = (target as { kind?: unknown } | undefined)?.kind === 'mcp';
		pluginName = focusPlugins && typeof name === 'string' ? name.slice(0, 160) : undefined;
		focusAgent = isAgent(target) || target === 'agents' ? target : undefined;
		const marketplace = target === 'marketplace';
		const orchestrators = target === 'orchestrators';
		if (focusPlugins) { currentPage = 'plugins'; }
		else if (orchestrators) { currentPage = 'orchestrators'; }
		else if (focusAgent) { currentPage = 'agents'; }
		else if (marketplace || !panel) { currentPage = 'general'; }
		if (panel) {
			panel.reveal();
			if (focusPlugins) { void panel.webview.postMessage({ focusPlugins, pluginName, focusMcp }); }
			else if (orchestrators) { void panel.webview.postMessage({ focusOrchestrators: true }); }
			else if (focusAgent) { void panel.webview.postMessage({ focusAgent }); }
			else if (marketplace) { void panel.webview.postMessage({ focusMarketplace: true }); }
			void refresh();
			return;
		}
		panel = vscode.window.createWebviewPanel('otrion.settings', 'Otrion Settings', vscode.ViewColumn.Active, {
			enableScripts: true, localResourceRoots: [], retainContextWhenHidden: true,
		});
		const web = panel.webview;
		const plugins = new PluginManager(store, web);
		const listener = web.onDidReceiveMessage(message => {
			if (message?.action === 'ready') {
				void web.postMessage({ focusAgent, focusPlugins, pluginName, focusMcp, gallery: vscode.workspace.getConfiguration().get('otrion.marketplace') });
				void showPreferences(web);
				void showOrchestrators(web);
				void refresh();
			} else if (message?.action === 'orchestrators') {
				void showOrchestrators(web);
			} else if (message?.action === 'saveOrchestrator') {
				void saveOrchestrator(web, message.value);
			} else if (message?.action === 'deleteOrchestrator') {
				void deleteOrchestrator(web, message.value);
			} else if (message?.action === 'roleOptions' && isAgent(message.id)) {
				void showRoleOptions(web, message.id, message.reload === true);
			} else if (message?.action === 'plugins' && isAgent(message.id)) {
				void plugins.handle(message.id, message);
			} else if (message?.action === 'compareFeatures') {
				void compareFeatures(web);
			} else if (message?.action === 'navigate' && (message.page === 'general' || message.page === 'agents' || message.page === 'orchestrators' || message.page === 'plugins')) {
				currentPage = message.page;
				if (currentPage === 'agents') { void refresh(); }
				if (currentPage === 'orchestrators') { void showOrchestrators(web); }
			} else if (message?.action === 'focusedAgent' && message.id === focusAgent) {
				focusAgent = undefined;
			} else if (message?.action === 'saveGallery' || message?.action === 'resetGallery') {
				void (async () => {
					try {
						const config = vscode.workspace.getConfiguration();
						const normalize = (value: unknown) => {
							if (typeof value !== 'string' || !URL.canParse(value)) { throw new Error('Enter a valid URL.'); }
							const url = new URL(value);
							if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
								throw new Error('Use an HTTP or HTTPS base URL without credentials, query, or fragment.');
							}
							return url.href.replace(/\/+$/, '');
						};
						const value = message.action === 'resetGallery' ? undefined : {
							serviceUrl: normalize(message.serviceUrl), itemUrl: normalize(message.itemUrl)
						};
						await config.update('otrion.marketplace', value, vscode.ConfigurationTarget.Global);
						await web.postMessage({ gallery: vscode.workspace.getConfiguration().get('otrion.marketplace'), notice: 'Saved. Reload the window to apply.', saved: true });
					} catch (error) { await web.postMessage({ notice: error.message }); }
				})();
			} else if (message?.action === 'setPreference') {
				const value = message.name === 'backgroundSessions' ? typeof message.value === 'boolean' && message.value
					: message.name === 'notifications' && ['unfocused', 'always', 'off'].includes(message.value) ? message.value : undefined;
				if (value !== undefined) {
					void vscode.workspace.getConfiguration('otrion.chat').update(message.name, value, vscode.ConfigurationTarget.Global)
						.then(undefined, error => vscode.window.showErrorMessage(vscode.l10n.t('Could not save the setting: {0}', error.message)));
				}
			} else if (message?.action === 'testNotification') { void testNotification(web); }
			else if (message?.action === 'notificationSettings') { void vscode.commands.executeCommand('_otrion.chat.openNotificationSettings').then(undefined, () => undefined); }
			else if (message?.action === 'reload') { void vscode.commands.executeCommand('workbench.action.reloadWindow'); }
			else if (isAgent(message?.id)) { void handle(message.action, message.id, message.value); }
		});
		panel.onDidChangeViewState(e => { if (e.webviewPanel.active) { void refresh(); } });
		const saved = vscode.workspace.onDidSaveTextDocument(document => plugins.saved(document));
		const closed = vscode.window.onDidCloseTerminal(terminal => plugins.closed(terminal));
		panel.onDidDispose(() => { closed.dispose(); saved.dispose(); listener.dispose(); clearTimeout(loginRefresh); panel = undefined; });
		// Inline host-local assets so the webview also works over SSH.
		const current = panel;
		const asset = (file: string) => readFile(context.asAbsolutePath(file), 'utf8');
		const iconUrl = async (name: string) => 'url("data:image/svg+xml;base64,' + Buffer.from(await asset('media/' + name + '.svg')).toString('base64') + '")';
		const [css, script, pluginScript, orchestratorScript, orbit, agentIcons] = await Promise.all([
			asset('media/settings.css'), asset('out/webview/settings.js'), asset('out/webview/plugins.js'), asset('out/webview/orchestrators.js'), iconUrl('orbit'),
			Promise.all(agentIds.map(async id => '#' + id + ' .agent-icon, .matrix .' + id + ', .plugin-agents .' + id + ' { mask-image: ' + await iconUrl(id) + '; }')),
		]);
		if (panel !== current) { return; }
		const nonce = randomBytes(16).toString('base64');
		const cards = agentIds.map(id => {
			const agent = agents[id];
			const keySupported = supportsKey(id);
			return `
			<section id="${id}" data-provider="${agent.npm?.package ?? agent.binary}" tabindex="-1" aria-labelledby="${id}-name">
				<span class="agent-icon" aria-hidden="true"></span>
				<div class="agent-info">
					<h3 id="${id}-name">${agent.name}</h3><p class="agent-description" title="${agent.description}">${agent.description}</p><span class="auth" role="status"></span>
					<small class="install-progress" role="status" hidden></small>
					<button class="agent-release version-toggle" hidden aria-expanded="false" aria-controls="${id}-versions">
						<span class="versions-title">Versions</span>
						<span class="version-label"></span><span class="release-label"></span>
					</button>
				</div>
				<button class="primary" disabled>Checking…</button>
				<span class="enabled" hidden>Enabled</span>
				<button class="more" popovertarget="${id}-menu" aria-label="More actions for ${agent.name}" title="More actions" disabled>•••</button>
				<div class="menu" id="${id}-menu" popover>
					<button data-action="install">Install managed versions</button>
					<button data-action="checkUpdate" hidden>Check for updates</button>
					${keySupported ? '<button data-action="key">Set up API key</button>' : ''}
					<button data-action="guide">Provider setup guide</button>
					<button data-action="disable">Disable</button>
				</div>
				<div class="auth-options" hidden>
					${keySupported ? `<div class="auth-method" role="group" aria-label="Authentication for ${agent.name}">
						<button data-action="cli" title="Use the CLI configuration ${agentLocation()}" disabled>CLI account</button><button data-action="key" disabled>API key</button>
					</div>` : ''}
					<button class="auth-action open-plugins" type="button">Plugins</button>
					<button class="auth-action" data-action="login" hidden>Sign in</button>
					${keySupported ? `<button class="auth-action" data-action="replaceKey" hidden>Replace key</button>
					<button class="auth-action" data-action="removeKey" hidden>Remove key</button>
					<p class="auth-note" hidden>Provider API billing applies.</p>` : ''}
				</div>
				<div class="version-manager" id="${id}-versions" hidden>
					${components(id).map(part => {
						const label = part === 'cli' ? 'CLI' : 'ACP adapter';
						return `<div class="version-row" data-part="${part}">
							<label for="${id}-${part}">${label}</label><span class="current-version"></span>
							<select id="${id}-${part}" aria-label="${agent.name} ${label} version"></select>
							<input aria-label="Exact ${agent.name} ${label} version" placeholder="1.2.3" maxlength="26" spellcheck="false" hidden>
							<button class="version-apply" data-action="update" disabled>Update</button>
						</div>`;
					}).join('')}
					<p class="version-hint"></p>
				</div>
				<p class="error" role="alert"></p>
			</section>`;
		}).join('');
		const icon = (path: string) => `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
		const navigation = [
			{ page: 'general', label: 'General', symbol: 'M2 5h7m3 0h2M2 11h2m3 0h7M9 3.5h3v3H9zM4 9.5h3v3H4z' },
			{ page: 'agents', label: 'Agents', symbol: 'M3 2.5h10a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1ZM4.5 6l2 2-2 2m4.5 0h2.5' },
			{ page: 'orchestrators', label: 'Orchestrators', symbol: 'M8 5.5a1.75 1.75 0 1 0 0-3.5 1.75 1.75 0 0 0 0 3.5ZM3.5 14a1.75 1.75 0 1 0 0-3.5 1.75 1.75 0 0 0 0 3.5ZM12.5 14a1.75 1.75 0 1 0 0-3.5 1.75 1.75 0 0 0 0 3.5ZM8 5.5V8m0 0H3.5v2.5M8 8h4.5v2.5' },
			{ page: 'plugins', label: 'Plugins', symbol: 'M2 2h5v5H2zM9 9h5v5H9zM2 9h5v5H2zM11.5 2v5M9 4.5h5' }
		].map(({ page, label, symbol }) =>
			`<button type="button" aria-label="${label}" title="${label}" aria-controls="page-${page}" aria-current="${currentPage === page ? 'page' : 'false'}">${icon(symbol)}<span>${label}</span></button>`
		).join('');
		web.html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
			<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
			<style nonce="${nonce}">${css}
.brand-mark { mask-image: ${orbit}; }
${agentIcons.join('\n')}</style>
			</head><body>
			<nav aria-label="Otrion Settings"><div class="nav-title" title="Otrion Settings"><span class="brand-mark" aria-hidden="true"></span><span>Otrion Settings</span></div>${navigation}</nav>
			<main><div id="page-general" ${currentPage === 'general' ? '' : 'hidden'}>
			<h1>General</h1>
			<h2>Agent sessions</h2>
			<div class="catalog preferences">
				<label class="preference"><span class="preference-text"><strong>Keep sessions running in the background</strong>
					<small>Agents keep working while a window reloads or closes, and their sessions continue when you return. They stop when Otrion updates.</small></span>
					<input type="checkbox" role="switch" id="background-sessions" disabled></label>
			</div>
			<h2>Notifications</h2>
			<div class="catalog preferences">
				<label class="preference"><span class="preference-text"><strong>Notify me</strong>
					<small>When an agent needs an approval or an answer, finishes its response, or stops with an error.</small></span>
					<select id="notifications" disabled><option value="unfocused">When Otrion is in the background</option><option value="always">Always</option><option value="off">Never</option></select></label>
				<div class="preference-actions"><button class="primary" type="button" id="notification-test" disabled>Send Test Notification</button>
					<button type="button" id="notification-system" hidden>Open System Settings</button>
					<p id="notification-hint"></p><p id="notification-status" role="status"></p></div>
			</div>
			<h2>Extension marketplace</h2>
			<form id="gallery" class="catalog" inert aria-busy="true">
			<label for="serviceUrl">Gallery service URL</label><input type="url" id="serviceUrl" required>
			<label for="itemUrl">Extension page URL</label><input type="url" id="itemUrl" required>
			<div class="gallery-actions"><button class="primary" type="submit">Save</button><button type="button" id="reset">Reset to Open VSX</button>
			<button type="button" id="reload" hidden>Reload Window</button></div><p id="gallery-status" role="status"></p></form></div>
			<div id="page-agents" ${currentPage === 'agents' ? '' : 'hidden'}><h1>Agents</h1>
			${remote ? `<p class="agent-host">${vscode.l10n.t('Agents run {0}.', agentLocation())}</p>` : ''}
			<div class="catalog agent-catalog"><div class="agent-search">${icon('M11 11l3 3M12 7a5 5 0 1 1-10 0 5 5 0 1 1 10 0Z')}<input id="search" type="search" placeholder="Search agents…" aria-label="Search agents"></div>
			<div class="agents">${cards}</div><p id="empty" hidden>No matching agents.</p></div>
			<details id="comparison"><summary>Compare agent features</summary>
			<p>Checked on this host without starting a conversation. Open <strong>+ → Session actions</strong> in chat to manage the current conversation.</p>
			<div class="matrix" tabindex="0" role="region" aria-label="Agent feature comparison"><table><thead><tr><th scope="col">Feature</th>${agentIds.map(id => '<th scope="col"><span class="agent-icon ' + id + '" aria-hidden="true"></span>' + agents[id].name + '</th>').join('')}</tr></thead><tbody></tbody></table></div>
			<p>Requests and child sessions appear when the agent reports them. Local changes stay in this workspace. CLI actions depend on your installed version and session ID.</p>
			<button type="button" class="auth-action" id="check-features">Refresh features</button><span id="feature-status" role="status"></span></details>
			</div>
			<div id="page-orchestrators" ${currentPage === 'orchestrators' ? '' : 'hidden'}>
				<div id="orchestrator-overview">
					<h1>Orchestrators</h1>
					<p class="page-intro">Choose a team under <strong>New Session</strong> in chat. Its conductor assigns tasks to workers and brings their results back to you.</p>
					<div id="orchestrator-list" class="catalog" hidden></div>
					<div class="orchestrator-actions"><button class="primary" type="button" id="orchestrator-new" disabled>New Orchestrator</button><p id="orchestrator-hint" hidden></p></div>
				</div>
				<form id="orchestrator-editor" hidden>
					<h1 id="orchestrator-editor-title">New Orchestrator</h1>
					<div class="catalog orchestrator-form">
					<label class="orchestrator-field"><span>Name</span><input id="orchestrator-name" type="text" maxlength="60" required spellcheck="false" placeholder="Feature team"></label>
					<div class="role" data-role="conductor">
						<div class="role-name"><strong>Conductor</strong><small>Plans the work, hands out tasks and answers you.</small></div>
						<label><span>Agent</span><select data-field="agent" aria-label="Conductor agent"></select></label>
						<label><span>Model</span><select data-field="model" aria-label="Conductor model"></select></label>
						<label><span>Permission</span><select data-field="mode" aria-label="Conductor permission mode"></select></label>
					</div>
					<div class="profiles-header"><div class="role-name"><strong>Worker profiles</strong><small>The conductor chooses a profile for each task. Profiles can run more than once.</small></div>
						<button type="button" class="primary" id="add-worker">Add profile</button></div>
					<div id="worker-profiles"></div>
					<template id="worker-template"><div class="role" data-role="worker">
						<div class="role-name"><strong></strong><button class="auth-action" type="button">Remove</button></div>
						<label><span>Agent</span><select data-field="agent" aria-label="Worker agent"></select></label>
						<label><span>Model</span><select data-field="model" aria-label="Worker model"></select></label>
						<label><span>Permission</span><select data-field="mode" aria-label="Worker permission mode"></select></label>
						<label class="role-description"><span>When to use this profile</span><input type="text" maxlength="240" placeholder="Optional, e.g. API design and integration tests"></label>
					</div></template>
					<div class="role" data-role="reviewer">
						<div class="role-name"><strong>Reviewer</strong><small>Checks completed work. Optional.</small></div>
						<label><span>Agent</span><select data-field="agent" aria-label="Reviewer agent"></select></label>
						<label><span>Model</span><select data-field="model" aria-label="Reviewer model"></select></label>
						<label><span>Permission</span><select data-field="mode" aria-label="Reviewer permission mode"></select></label>
					</div>
					<div id="review-options" hidden>
						<label class="preference"><span class="preference-text"><strong>Fix review findings automatically</strong><small>Ask workers to address issues and have the reviewer check again.</small></span>
							<input role="switch" type="checkbox" id="auto-fix"></label>
						<label class="preference" id="cycle-limit" hidden><span class="preference-text">Maximum repair attempts</span>
							<select id="review-cycles"><option>1</option><option>2</option><option>3</option></select></label>
					</div>
					<p class="role-note">Default uses the agent’s usual chat settings. Permission controls which actions need your approval.</p>
					</div>
					<h2>Execution</h2>
					<div class="catalog orchestrator-form">
						<label class="preference"><span class="preference-text"><strong>Parallel tasks</strong><small>Additional tasks wait for a free slot.</small></span>
							<select id="team-parallel"><option>1</option><option>2</option><option>3</option><option>4</option><option>5</option><option>6</option><option>7</option><option>8</option></select></label>
						<label class="preference"><span class="preference-text"><strong>Workspace</strong><small id="isolation-description"></small></span>
							<select id="team-isolation"><option value="shared">Shared folder</option><option value="auto">Automatic</option><option value="isolated">Git worktrees</option></select></label>
					</div>
					<div class="orchestrator-footer">
					<div class="gallery-actions"><button class="primary" type="submit">Save</button><button type="button" id="orchestrator-cancel">Cancel</button>
						<button type="button" id="orchestrator-reload" class="auth-action">Reload Options</button></div>
					</div>
					<p id="orchestrator-status" role="status"></p>
				</form>
			</div>
			<div id="page-plugins" ${currentPage === 'plugins' ? '' : 'hidden'}>
				<div class="plugin-catalog">
					<h1>Plugins</h1>
					<div class="plugin-tools">
						<label class="plugin-search">${icon('M11 6.5a4.5 4.5 0 1 1-9 0 4.5 4.5 0 1 1 9 0M10 10l4 4')}<input id="plugin-search" type="search" aria-label="Search" maxlength="160"></label>
						<div class="plugin-tabs">
							<button data-page="marketplace">Browse marketplace</button>
							<button data-page="installed" hidden>Back to installed</button>
						</div>
					</div>
					<div class="plugin-toolbar">
						<label class="plugin-agents">
							<span class="agent-icon" aria-hidden="true"></span>
							<select id="plugin-agent" aria-label="Agent">${agentIds.map(id => `<option value="${id}">${agents[id].name}</option>`).join('')}</select>
							${icon('M4 6l4 4 4-4')}
						</label>
						<div class="plugin-filters" role="group" aria-label="Filter installed items">
							<button data-filter="plugin" aria-pressed="true">Plugins</button>
							<button data-filter="mcp">MCP</button>
							<button data-filter="skill">Skills</button>
						</div>
						<select id="plugin-source" aria-label="Marketplace source" hidden></select>
						<button id="plugin-google" hidden>Google catalog ↗</button>
						<button id="plugin-refresh" title="Refresh list" aria-label="Refresh list">${icon('M13 6a5.5 5.5 0 1 0 .2 3.5M13 2v4H9')}</button>
					</div>
					<div class="plugin-heading">
						<h2 id="plugin-count"></h2>
						<button id="plugin-add" popovertarget="plugin-add-menu" hidden>+ Add</button>
						<div id="plugin-add-menu" class="menu" popover>
							<button data-from="marketplace">From marketplace</button>
							<button data-from="github">From GitHub repository</button>
							<button data-from="local">From local repository</button>
							<div id="plugin-marketplace-management" hidden>
								<button data-from="sources">Manage marketplace sources</button>
							</div>
						</div>
						<button id="plugin-direct" hidden></button>
					</div>
					<template id="plugin-glyphs">${icon('M2 2h5v5H2zM9 9h5v5H9zM2 9h5v5H2zM11.5 2v5M9 4.5h5')}${icon('M5 2v4m6-4v4M2 6h12M3.5 6v1.5a4.5 4.5 0 0 0 9 0V6M8 12v2.5')}${icon('M9.5 1.5 3 9h4.5l-1 5.5L13 7H8.5z')}</template>
					<p id="plugin-profile" hidden>Antigravity manages plugins in the CLI profile. API key sessions use a separate profile.</p>
					<div id="plugin-status" role="status"></div>
					<div id="plugin-editor" hidden></div>
					<div id="plugin-list"></div>
					<button id="plugin-more" class="auth-action" hidden>Show more</button>
					<div id="plugin-custom" hidden>
						<button id="plugin-config" class="plugin-summary"><span class="plugin-glyph">${icon('M8 2.5v11M2.5 8h11')}</span><span class="plugin-identity">New MCP server<small></small></span>${icon('M4 12l8-8M4 4h8v8')}</button>
						<button id="plugin-url">Add by URL</button>
					</div>
				</div>
				<section class="plugin-detail" hidden></section>
			</div></main><script nonce="${nonce}">${pluginScript}\n${orchestratorScript}\n${script}</script></body></html>`;
	}), { dispose: () => { clearTimeout(loginRefresh); loginTerminals.clear(); panel?.dispose(); } });
}
