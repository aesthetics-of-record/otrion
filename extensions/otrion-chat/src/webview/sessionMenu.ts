/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

const chatPaths = {
	compare: 'M2 4h6v12H2z M12 4h6v12h-6z',
	check: 'm3.5 10 4 4 9-9',
	close: 'm5 5 10 10M5 15 15 5',
	back: 'm11.5 4-6 6 6 6',
	next: 'm8 5 5 5-5 5',
	fork: 'M5 6v8m10-8v1q0 3-4 3H9q-4 0-4 4M7 4a2 2 0 1 1-4 0 2 2 0 1 1 4 0M17 4a2 2 0 1 1-4 0 2 2 0 1 1 4 0M7 16a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
	remove: 'M2 5h16M7 5V3h6v2M4 5l1 12h10l1-12M8 9v5m4-5v5',
	folder: 'M2 5q0-1 1-1h5l2 2h7q1 0 1 1v8q0 1-1 1H3q-1 0-1-1z',
	plugins: 'M2 2h6.5v6.5H2zM11.5 11.5H18V18h-6.5zM2 11.5h6.5V18H2zM15 2v6.5M11.5 5.25H18',
	plug: 'M7 2v4m6-4v4M4 6h12M5 6v3a5 5 0 0 0 10 0V6m-5 8v4',
	add: 'M4 10h12m-6-6v12',
	file: activityPaths.read,
	edit: activityPaths.edit,
	terminal: activityPaths.execute,
};

function chatGlyph(name: keyof typeof chatPaths) {
	const svg = strokeIcon(chatPaths[name]);
	svg.classList.add('chat-glyph');
	return svg;
}

function chatLabel<K extends keyof HTMLElementTagNameMap>(tag: K, text: string, className = '') {
	const node = document.createElement(tag);
	node.textContent = text;
	node.className = className;
	return node;
}

type InstalledEntry = import('../agentPlugins').PluginEntry;
type MenuServer = import('../agentCli').AgentServer;
type MenuData = import('../sessionActions').SessionMenuModel;
type MenuAction = Omit<import('../sessionActions').SessionAction, 'key'>;

function createSessionTools() {
	const trigger = element<HTMLButtonElement>('session-tools');
	const panel = element('session-actions');
	const plugins = element<HTMLButtonElement>('plugin-tools');
	const agentActions = Array.from(contextPanel.querySelectorAll<HTMLButtonElement>('[data-agent-action]'));
	let active = trigger;
	let menuKey = '';
	let installed: InstalledEntry[] | undefined;
	let warning: string | undefined;
	let renderInstalled: (() => void) | undefined;
	let toggling = false;
	const review = element('jump-request');
	const request = element('agent-request');
	let pending = '';
	let back: (() => void) | undefined;
	function close(restore = false) {
		pending = '';
		back = undefined;
		panel.hidden = true;
		panel.replaceChildren();
		menuKey = '';
		installed = undefined;
		renderInstalled = undefined;
		toggling = false;
		active.setAttribute('aria-expanded', 'false');
		if (restore) { contextButton.focus(); }
	}
	function parentMenu() {
		showPanel('context');
		active.focus();
	}
	function button(label: string, run: () => void, style = '') {
		const control = chatLabel('button', label, style);
		control.type = 'button';
		control.addEventListener('click', run);
		return control;
	}
	function page(label: string, previous?: () => void) {
		back = previous ?? parentMenu;
		const header = document.createElement('header');
		const heading = chatLabel('h2', label);
		heading.id = 'actions-title';
		const exit = button('', () => close(true), 'icon-button');
		exit.append(chatGlyph('close'));
		exit.setAttribute('aria-label', 'Close session actions');
		const up = button('', back, 'icon-button');
		up.append(chatGlyph('back'));
		up.setAttribute('aria-label', 'Back');
		header.append(up, heading, exit);
		panel.replaceChildren(header);
		panel.scrollTop = 0;
		panel.focus({ preventScroll: true });
	}
	function row(icon: keyof typeof chatPaths, label: string, detail: string, run: () => void, danger = false) {
		const control = button('', run, 'session-row');
		const content = chatLabel('span', label);
		control.append(chatGlyph(icon), content);
		if (detail) { control.append(chatLabel('small', detail)); }
		control.classList.toggle('danger', danger);
		panel.append(control);
	}
	function submit(item?: MenuAction, key?: string) {
		toggling = item?.action === 'toggleServer';
		pending = crypto.randomUUID();
		page(active.textContent!);
		const status = chatLabel('p', item ? 'Updating this session…' : 'Checking available actions…');
		status.setAttribute('role', 'status');
		panel.append(status);
		post({ type: 'sessionActions', panel: active === plugins ? 'plugins' : 'session', request: pending, item: item && { ...item, key } });
	}
	function show(model: MenuData, key: string) {
		menuKey = key;
		installed = undefined;
		warning = undefined;
		const run = (item: MenuAction) => submit(item, key);
		const note = (text: string) => panel.append(chatLabel('p', text));
		function editor(label: string, previous: () => void, ok: string, action: () => void, danger = false) {
			page(label, previous);
			const form = document.createElement('form');
			const controls = document.createElement('div');
			controls.className = 'session-submit';
			const confirm = chatLabel('button', ok, danger ? 'destructive' : 'affirm');
			confirm.type = 'submit';
			controls.append(button('Cancel', previous), confirm);
			form.addEventListener('submit', event => { event.preventDefault(); action(); });
			panel.append(form);
			form.append(controls);
			return (node: HTMLElement) => form.insertBefore(node, controls);
		}
		function field(label: string, placeholder: string, type = 'text') {
			const group = chatLabel('label', label);
			const box = document.createElement('input');
			box.type = type;
			box.placeholder = placeholder;
			box.autocomplete = 'off';
			box.required = true;
			group.append(box);
			return { group, box };
		}
		function rename() {
			const { group, box } = field('Conversation name', 'Enter a name');
			box.maxLength = 160;
			box.value = model.title ?? '';
			box.pattern = '.*\\S.*';
			const add = editor('Rename conversation', home, 'Save', () => run({ action: 'title', value: box.value.trim() }));
			add(group);
			add(chatLabel('p', model.syncTitle ? 'Also updates the title in ' + agentName + '.' : 'Visible only in this workspace.'));
			box.select();
		}
		function remove() {
			const archive = model.agent === 'codex';
			const add = editor(archive ? 'Remove from history?' : 'Delete conversation?', home, archive ? 'Remove' : 'Delete',
				() => run({ action: 'delete', confirmed: true }), true);
			add(chatLabel('strong', model.title || 'Untitled conversation'));
			add(chatLabel('p', archive ? 'Removes this chat from Otrion and Codex history. Your agent may delete it permanently.'
				: 'Permanently deletes this conversation from ' + agentName + ' and Otrion.'));
			add(chatLabel('pre', model.cwd + '\n' + model.remoteId));
		}
		function http() {
			const name = field('Server name', 'docs');
			name.box.pattern = '[a-zA-Z0-9_\\-]{1,64}';
			name.box.addEventListener('input', () => name.box.setCustomValidity(model.servers.some(s => s.name === name.box.value) ? 'Name already in use.' : ''));
			const url = field('Endpoint', 'https://example.org/mcp', 'url');
			url.box.addEventListener('input', () => {
				const value = URL.canParse(url.box.value) && new URL(url.box.value);
				url.box.setCustomValidity(value && ['http:', 'https:'].includes(value.protocol) && !value.username && !value.password && !value.search && !value.hash
					? '' : 'Enter an HTTP(S) URL without credentials, query or fragment.');
			});
			const add = editor('Add MCP Server', model.programs.length ? addServer : browse, 'Connect', () => run({ action: 'http', value: name.box.value, url: url.box.value }));
			add(name.group);
			add(url.group);
			add(chatLabel('p', 'Saved for this session and its forks. Connecting restarts the agent connection. Use a trusted URL without secrets.'));
			name.box.focus();
		}
		function serverEntry(label: string, url?: string) {
			const entry = chatLabel('div', '', 'resource-entry');
			const clear = button('', () => run({ action: 'removeServer', value: label }), 'icon-button');
			clear.append(chatGlyph('close'));
			clear.title = 'Disconnect ' + label;
			clear.setAttribute('aria-label', clear.title);
			const name = chatLabel('span', label);
			name.title = url || label;
			const description = url && URL.canParse(url) ? new URL(url).hostname : 'Local';
			entry.append(chatGlyph('plug'), name, chatLabel('small', description), clear);
			panel.append(entry);
		}
		function insertMcp(command: string) {
			if (composerDraft().length) { return; }
			close();
			renderDraft(command);
			saveDraft();
			input.focus();
			window.getSelection()?.collapse(input, input.childNodes.length);
		}
		function addServer() {
			if (!model.programs.length) { http(); return; }
			page('Add MCP Server', browse);
			note('For this session and its forks.');
			if (model.http) { row('plug', 'HTTP server', '', http); }
			panel.append(chatLabel('h3', 'Available locally'));
			for (const { name, argv } of model.programs) {
				row('terminal', name, 'Connect', () => {
					const add = editor('Connect ' + name + '?', addServer, 'Connect', () => run({ action: 'stdio', value: name, confirmed: true }));
					add(chatLabel('p', 'Allow ' + agentName + ' to run this program for this session and its forks?'));
					add(chatLabel('pre', JSON.stringify(argv, null, 2)));
				});
			}
		}
		function manage(entry?: InstalledEntry) {
			close(true);
			post({ type: 'openPlugins', name: entry?.name, kind: entry?.kind });
		}
		function serverStatus(server: MenuServer) {
			if (server.enabled === false) { return 'Disabled'; }
			if (server.auth === 'Needs auth') { return 'Needs auth'; }
			return server.status ?? (server.enabled ? 'Enabled' : 'Not checked');
		}
		function serverActions(server: MenuServer, previous: () => void) {
			const { name, enabled, status } = server;
			if (typeof enabled === 'boolean' && (model.agent === 'antigravity' || model.agent === 'grok')) {
				const verb = enabled ? 'Disable' : 'Enable';
				row('plug', verb + ' server', '', () => {
					const add = editor(verb + ' ' + name + '?', previous, verb, () => run({ action: 'toggleServer', value: name, confirmed: true }), enabled);
					add(chatLabel('p', 'This changes the ' + agentName + ' configuration for new connections, including outside Otrion.'));
				});
			}
			if (model.agent !== 'claude' || !metadata.commands?.some(command => command.name === 'mcp')) { return; }
			if (composerDraft().length) { note('Use /mcp in chat to manage this server.'); return; }
			if (name !== 'all' && /^[\w][\w.:-]{0,159}$/.test(name) && status !== 'Pending approval') {
				if (status !== 'Disabled') { row('plug', 'Reconnect', 'Insert', () => insertMcp('/mcp reconnect ' + name)); }
				const action = status === 'Disabled' ? 'enable' : 'disable';
				row('terminal', action === 'enable' ? 'Enable server' : 'Disable server', 'Insert', () => insertMcp('/mcp ' + action + ' ' + name));
			} else { row('terminal', 'Manage with /mcp', 'Insert', () => insertMcp('/mcp')); }
		}
		let query = '';
		function details(entry: InstalledEntry) {
			page(entry.name, browse);
			const meta = [entry.market, entry.version, entry.scope].filter(Boolean);
			if (meta.length) { note(meta.join(' · ')); }
			if (entry.description) { note(entry.description); }
			if (entry.skills?.length) {
				row('file', 'Skills', String(entry.skills.length), () => {
					page('Skills', () => details(entry));
					for (const skill of entry.skills ?? []) { note(skill); }
				});
			}
			const components = entry.components.filter(part => !entry.skills?.length || part !== 'Skills');
			if (components.length) { note(components.join(' · ')); }
			for (const server of entry.servers ?? []) {
				const prefix = 'plugin:' + entry.name + ':';
				const label = server.name.startsWith(prefix) ? server.name.slice(prefix.length) : server.name;
				const line = chatLabel('div', '', 'resource-entry');
				line.append(chatGlyph('plug'), chatLabel('span', 'MCP · ' + label), chatLabel('small', serverStatus(server)));
				line.title = server.name;
				panel.append(line);
				serverActions(server, () => details(entry));
			}
			row('plugins', 'Open in settings', '', () => manage(entry));
		}
		function browse() {
			page('Plugins');
			row('plugins', 'Manage plugins', 'Settings', () => manage());
			if (model.http || model.programs.length) { row('add', 'Add MCP Server', 'Session', addServer); }
			if (model.servers.length) {
				panel.append(chatLabel('h3', 'This session'));
				for (const { name, url } of model.servers) { serverEntry(name, url); }
			}
			const heading = chatLabel('h3', 'Installed · ' + agentName, 'managed-heading');
			heading.append(button('Refresh', () => submit(), 'server-link'));
			const list = document.createElement('div');
			list.id = 'installed-tools';
			list.setAttribute('aria-live', 'polite');
			const search = document.createElement('input');
			search.type = 'search';
			search.placeholder = 'Search plugins and servers…';
			search.setAttribute('aria-label', 'Search plugins and servers');
			search.value = query;
			search.hidden = true;
			panel.append(heading, search, list);
			renderInstalled = () => {
				list.replaceChildren();
				if (!installed) { list.append(chatLabel('p', 'Loading…')); return; }
				if (warning) { list.append(chatLabel('p', warning)); }
				search.hidden = installed.length <= 8;
				const needle = query.trim().toLowerCase();
				let count = 0;
				for (const entry of installed) {
					const standalone = entry.kind === 'mcp';
					if (needle && ![entry.name, entry.market, ...entry.skills ?? [], ...entry.servers?.map(s => s.name) ?? [], entry.servers?.length ? 'MCP' : '']
						.some(part => part.toLowerCase().includes(needle))) { continue; }
					const control = button('', () => details(entry), 'session-row installed-tool');
					const server = standalone && entry.servers?.[0];
					const status = server ? serverStatus(server) : entry.enabled === false ? 'Disabled' : entry.enabled ? 'Enabled' : 'Installed';
					const name = chatLabel('span', entry.name);
					name.title = entry.name;
					control.append(chatGlyph(standalone ? 'plug' : 'plugins'), name, chatLabel('small', status), chatGlyph('next'));
					control.setAttribute('aria-label', entry.name + ' · ' + (standalone ? 'MCP' : 'Plugin') + ' · ' + status);
					list.append(control);
					count++;
				}
				if (!count && !warning) { list.append(chatLabel('p', needle ? 'No matches.' : 'No plugins or servers installed.')); }
			};
			search.addEventListener('input', () => { query = search.value; renderInstalled?.(); });
			renderInstalled();
		}
		function home() {
			page('Session actions');
			if (!model.saved) { note('Send a message to unlock conversation actions.'); }
			if (model.saved) { row('edit', 'Rename conversation', model.syncTitle ? '' : 'Local', rename); }
			if (model.fork) { row('fork', 'Fork conversation', 'New tab', () => run({ action: 'fork' })); }
			if (model.terminal) { row('terminal', 'Fork in Grok terminal', 'CLI account', () => run({ action: 'terminal' })); }
			if (model.remove) { row('remove', model.agent === 'codex' ? 'Remove from history…' : 'Delete conversation…', '', remove, true); }
		}
		if (active === plugins) { browse(); } else { home(); }
	}
	for (const entry of [trigger, plugins, ...agentActions]) {
		entry.addEventListener('click', () => {
			showPanel();
			active = entry;
			panel.hidden = false;
			active.setAttribute('aria-expanded', 'true');
			if (!entry.dataset.agentAction) { submit(); return; }
			page(entry.textContent!);
			pending = crypto.randomUUID();
			panel.append(chatLabel('p', 'Checking agents…'));
			post({ type: 'listAgents', request: pending });
		});
	}
	review.addEventListener('click', () => {
		request.focus({ preventScroll: true });
		request.scrollIntoView({ block: 'start' });
	});
	let visible = false;
	new IntersectionObserver(entries => {
		visible = entries.at(-1)!.isIntersecting;
		review.hidden = request.hidden || visible;
	}, { root: thread }).observe(request);
	document.addEventListener('pointerdown', event => {
		if (!panel.hidden && event.target instanceof Node && !panel.contains(event.target)) { close(); }
	}, true);
	panel.addEventListener('keydown', event => {
		if (event.key === 'Escape' && !event.isComposing) {
			event.stopPropagation();
			back?.();
		}
		if (event.target instanceof HTMLInputElement) { return; }
		if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
			const rows = Array.from(panel.querySelectorAll<HTMLButtonElement>('.session-row, .resource-entry button'));
			if (!rows.length) { return; }
			event.preventDefault();
			const i = rows.findIndex(row => row === document.activeElement);
			rows[event.key === 'ArrowDown' ? (i + 1) % rows.length : i <= 0 ? rows.length - 1 : i - 1].focus();
		}
	});
	document.addEventListener('focusin', event => {
		if (!panel.hidden && event.target instanceof Node && !panel.contains(event.target)) { close(); }
	});
	return {
		close,
		agents(id: string, items: AgentChoice[]) {
			if (panel.hidden || pending !== id || !active.dataset.agentAction) { return; }
			pending = '';
			page(active.textContent!);
			renderAgentChoices(panel, active.dataset.agentAction, items, () => close());
		},
		installed(key: string, entries: InstalledEntry[], message?: string) {
			if (panel.hidden || key !== menuKey) { return; }
			installed = entries;
			warning = message;
			renderInstalled?.();
		},
		update(agent?: string) {
			for (const entry of [trigger, plugins, ...agentActions]) {
				const action = entry.dataset.agentAction;
				const reason = metadata.worktree || action === 'review' || action === 'compare' ? worktreeBlock : '';
				entry.disabled = !!reason || !trusted || !allowed || busy || !!metadata.activeChildren || metadata.configuring || !request.hidden || !!metadata.locked;
				entry.hidden = (action === 'continue' || action === 'review') && !transcriptRows.length;
				entry.title = reason || (busy || metadata.activeChildren ? 'Available after the reply finishes' : '');
			}
			if (busy || !agent || !allowed || !trusted || metadata.locked || !request.hidden || active.disabled) { close(); }
			review.hidden = request.hidden || visible;
		},
		result(data: { request: string; model?: MenuData; key: string; error?: string }) {
			if (panel.hidden || data.request !== pending) { return; }
			pending = '';
			if (data.error) {
				page(active.textContent!);
				const error = chatLabel('p', data.error);
				error.setAttribute('role', 'alert');
				panel.append(error, button('Try again', () => submit(), 'session-row'));
			} else if (data.model) { show(data.model, data.key); }
			else if (toggling) { submit(); }
			else { close(true); }
		}
	};
}

/** Lists the folders of the VS Code workspace and marks the one this session works in. */
function createWorkspaceControls() {
	const add = element<HTMLButtonElement>('workspace-add');
	const list = element('workspace-folders');
	const status = element('workspace-status');
	const chip = element<HTMLButtonElement>('folder');
	let rendered = '';
	add.addEventListener('click', () => post({ type: 'addWorkspaceFolder' }));
	chip.addEventListener('click', () => {
		const opening = contextPanel.hidden;
		showPanel(opening ? 'context' : undefined);
		if (opening) { (list.querySelector<HTMLButtonElement>('button:enabled:not([aria-pressed=true])') ?? list.querySelector('button'))?.focus(); }
	});
	function entry(path: string, label: string, current: boolean) {
		const row = document.createElement('button');
		row.type = 'button';
		row.className = 'workspace-folder';
		row.title = path || label;
		row.setAttribute('aria-pressed', String(current));
		row.append(chatGlyph('folder'), chatLabel('span', label));
		row.addEventListener('click', () => {
			if (!current) { post({ type: 'sessionFolder', path }); }
			showPanel();
			(chip.hidden ? contextButton : chip).focus();
		});
		return row;
	}
	return {
		render(data: SessionMetadata) {
			const workspace = data.worktree ? [] : data.folders ?? [];
			// A session resumed from history may work outside the workspace.
			const folders = !data.cwd || workspace.some(folder => folder.path === data.cwd) ? workspace
				: [{ path: data.cwd, name: data.worktree ? 'Worktree · ' + data.workspace : data.workspace ?? data.cwd }, ...workspace];
			const signature = JSON.stringify([data.cwd, folders]);
			if (rendered !== signature) {
				rendered = signature;
				const names = folders.map(folder => folder.name || displayPath(folder.path).name);
				const label = (index: number) => names.indexOf(names[index]) !== names.lastIndexOf(names[index]) ? folders[index].path : names[index];
				list.replaceChildren(...(folders.length ? folders.map((folder, index) => entry(folder.path, label(index), folder.path === data.cwd))
					: [entry('', 'Empty workspace', true)]));
				const current = folders.findIndex(folder => folder.path === data.cwd);
				chip.hidden = folders.length < 2 || current < 0;
				if (current >= 0) {
					element('folder-name').textContent = label(current);
					chip.title = 'Session folder: ' + folders[current].path;
				}
			}
			const locked = !data.canMove || !allowed || !trusted || busy;
			for (const row of list.querySelectorAll<HTMLButtonElement>('button[aria-pressed=false]')) { row.disabled = locked; }
			add.disabled = !trusted;
			status.hidden = data.canMove !== false || folders.length < 2;
			status.textContent = status.hidden ? '' : 'Start a new session to work in another folder.';
		}
	};
}
