/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

function createPluginBrowser(host: ReturnType<typeof acquireVsCodeApi>, navigate: (page: string) => void) {
	type Page = import('../agentPlugins').PluginPage;
	type Action = import('../agentPlugins').PluginAction | 'addServer' | 'createSkill' | 'github' | 'local';
	type Server = import('../agentCli').AgentServer;
	type Entry = import('../agentPlugins').PluginEntry & { index: number };
	const root = document.getElementById('page-plugins')!;
	const catalog = root.querySelector<HTMLElement>('.plugin-catalog')!;
	const detail = root.querySelector<HTMLElement>('.plugin-detail')!;
	const agents = root.querySelector<HTMLSelectElement>('#plugin-agent')!;
	const count = root.querySelector<HTMLElement>('#plugin-count')!;
	const add = root.querySelector<HTMLButtonElement>('#plugin-add')!;
	const addMenu = root.querySelector<HTMLElement>('#plugin-add-menu')!;
	const marketplaceManagement = root.querySelector<HTMLElement>('#plugin-marketplace-management')!;
	const custom = root.querySelector<HTMLElement>('#plugin-custom')!;
	const urlButton = root.querySelector<HTMLButtonElement>('#plugin-url')!;
	const config = root.querySelector<HTMLButtonElement>('#plugin-config')!;
	const main = root.closest('main')!;
	const tabs = root.querySelectorAll<HTMLButtonElement>('[data-page]');
	const filters = root.querySelector<HTMLElement>('.plugin-filters')!;
	const choices = filters.querySelectorAll<HTMLButtonElement>('[data-filter]');
	const source = root.querySelector<HTMLSelectElement>('#plugin-source')!;
	const google = root.querySelector<HTMLButtonElement>('#plugin-google')!;
	const glyphs = root.querySelector<HTMLTemplateElement>('#plugin-glyphs')!.content.children;
	const refresh = root.querySelector<HTMLButtonElement>('#plugin-refresh')!;
	const more = root.querySelector<HTMLButtonElement>('#plugin-more')!;
	const direct = root.querySelector<HTMLButtonElement>('#plugin-direct')!;
	const search = root.querySelector<HTMLInputElement>('#plugin-search')!;
	const status = document.getElementById('plugin-status')!;
	const list = document.getElementById('plugin-list')!;
	const editor = document.getElementById('plugin-editor')!;
	const profile = document.getElementById('plugin-profile')!;
	const verbs: Record<Action, string> = { github: 'Add repository', local: 'Select folder', createSkill: 'Create', addServer: 'Add', removeServer: 'Remove', enableServer: 'Enable', disableServer: 'Disable', install: 'Install', uninstall: 'Uninstall', update: 'Update', disable: 'Disable',
		enable: 'Enable', refresh: 'Update', remove: 'Remove', add: 'Add marketplace source' };
	let agent = '';
	let filter = 'plugin';
	let backFocus: HTMLElement | undefined;
	let scroll = 0;
	let currentDetail: Entry | undefined;
	const pending = new Map<string, { button: HTMLButtonElement; update?: (server: Server) => void }>();
	let rendered = 0;

	function sourceName(value: string) {
		return value === 'antigravity-plugins-official' ? 'Google Official' : value === 'antigravity-plugins-partners' ? 'Google Partners' : value;
	}
	function setFilter(value: string) {
		filter = value;
		for (const choice of choices) { choice.setAttribute('aria-pressed', String(choice.dataset.filter === filter)); }
		add.hidden = page !== 'installed' || filter !== 'plugin';
		root.querySelector<HTMLElement>('.plugin-heading')!.hidden = page === 'installed' && filter === 'mcp';
		direct.hidden = page === 'installed' && filter !== 'skill';
		direct.textContent = page === 'installed' ? '+ New skill' : page === 'sources' ? '+ Add marketplace source' : 'Install by ID';
		const label = page === 'sources' ? 'marketplace sources' : page === 'marketplace' ? 'marketplace' : filter === 'plugin' ? 'plugins' : filter === 'mcp' ? 'MCP servers' : 'skills';
		search.placeholder = 'Search ' + label + '…';
		search.setAttribute('aria-label', 'Search ' + label);
	}
	let page: Page = 'installed';
	let request = '';
	let key: string | undefined;
	let timer: number | undefined;
	let changing = false;
	let notice = '';
	let focusName: string | undefined;
	let prompt: HTMLElement | undefined;

	function text(tag: string, label: string, style = '') {
		const node = document.createElement(tag);
		node.className = style;
		node.textContent = label;
		return node;
	}
	function button(label: string, run: () => void, style = '') {
		const node = document.createElement('button');
		node.type = 'button';
		node.textContent = label;
		node.className = style;
		node.addEventListener('click', run);
		return node;
	}
	function dismiss() {
		if (addMenu.matches(':popover-open')) { addMenu.hidePopover(); }
		prompt?.remove();
		prompt = undefined;
		editor.hidden = true;
		editor.replaceChildren();
	}
	function send(options: object) {
		window.clearTimeout(timer);
		request = crypto.randomUUID();
		host.postMessage({ action: 'plugins', id: agent, page, request, key, ...options });
	}
	function load(reset = false, offset = 0, force = false) {
		if (changing) { return; }
		dismiss();
		if (reset) { key = undefined; }
		if (!offset) {
			hideDetail();
			list.classList.toggle('skill-list', page === 'installed' && filter === 'skill');
			count.textContent = '';
			list.replaceChildren();
			custom.hidden = true;
		}
		more.hidden = true;
		add.disabled = direct.disabled = true;
		status.textContent = page === 'marketplace' ? 'Reading marketplace…' : 'Loading…';
		status.classList.remove('error');
		root.setAttribute('aria-busy', 'true');
		send({ query: search.value, offset, filter, source: source.value, refresh: force });
	}
	function open(id = agent || Array.from(agents.options).find(a => !document.querySelector<HTMLElement>('#' + a.value + ' .enabled')?.hidden)?.value || 'codex', view: Page = 'installed', name?: string, tab = 'plugin') {
		if (changing || !Array.from(agents.options).some(a => a.value === id)) { return; }
		agent = id;
		page = view;
		agents.value = id;
		root.querySelector('.plugin-agents .agent-icon')!.className = 'agent-icon ' + id;
		catalog.querySelector('h1')!.textContent = page === 'installed' ? 'Plugins' : page === 'marketplace' ? 'Marketplace' : 'Marketplace sources';
		config.querySelector('small')!.textContent = 'Edit ' + agents.selectedOptions[0].text + ' · ' + (id === 'claude' ? '.claude.json' : id === 'antigravity' ? 'mcp_config.json' : 'config.toml');
		main.scrollTop = 0;
		marketplaceManagement.hidden = id === 'antigravity';
		for (const tab of tabs) {
			tab.hidden = tab.dataset.page === 'installed' ? view === 'installed' : view !== 'installed';
		}
		profile.hidden = true;
		notice = '';
		focusName = name;
		search.value = name ?? '';
		source.replaceChildren();
		source.hidden = true;
		filters.hidden = view !== 'installed';
		google.hidden = view !== 'marketplace' || id !== 'antigravity';
		setFilter(tab);
		load(true);
	}
	function change(operation: Action, index?: number, value?: string, endpoint?: string) {
		if (!key || changing) { return; }
		changing = true;
		dismiss();
		root.inert = true;
		message('Applying change…');
		if (operation === 'createSkill') { search.value = ''; }
		notice = operation === 'install' ? 'Plugin installed.' : operation === 'uninstall' ? 'Plugin uninstalled.' : 'Change saved.';
		send({ operation, index, direct: value, endpoint, confirmed: true });
	}
	function confirmChange(parent: HTMLElement, trigger: HTMLButtonElement, operation: Action, target: string, entry?: Entry, endpoint?: string) {
		dismiss();
		const box = text('div', '', 'plugin-confirm');
		prompt = box;
		const remove = operation === 'remove' || operation === 'removeServer' || operation === 'uninstall';
		const warning = operation === 'github' ? (agent === 'codex' || agent === 'claude'
			? 'Add this repository as a marketplace source, then choose a plugin to install.'
			: 'Install this trusted plugin directly. It can run hooks and programs on this host.')
			: operation === 'createSkill' ? 'Create SKILL.md in this agent’s user profile and open it in the editor.'
			: operation === 'install' && agent === 'antigravity' ? 'Requires a signed-in Antigravity CLI with access to this catalog. Review any requested permissions.'
			: operation === 'removeServer' ? 'This removes the server from the agent’s user configuration, including outside Otrion.'
			: operation === 'addServer' ? 'This saves the server in the agent’s CLI profile for future sessions. Only add a server you trust.'
			: operation === 'enableServer' || operation === 'disableServer' ? 'This changes the server in the agent’s CLI profile, including outside Otrion.'
			: operation === 'install' && agent === 'grok' ? 'Installing grants this plugin trust in Grok. It can run hooks and MCP programs on this host.'
			: operation === 'remove' ? 'Removing this marketplace source can uninstall its plugins and affect other projects.'
			: operation === 'uninstall' ? 'This removes the plugin from the agent, including outside Otrion.'
			: operation === 'disable' ? 'This changes the agent configuration outside Otrion too.'
			: operation === 'add' || operation === 'refresh' ? 'Only use a repository you trust. The agent will download this marketplace.'
			: 'Plugins can run hooks and MCP programs. Continue only if you trust this source.';
		const scope = entry?.scope ? ' (' + entry.scope + ')' : '';
		const agentName = agents.selectedOptions[0].text;
		box.append(text('strong', verbs[operation] + ' ' + target + scope + '?'), text('p', agentName + ' · ' + warning));
		if (endpoint) { box.append(text('p', endpoint)); }
		const cancel = button('Cancel', () => { dismiss(); trigger.focus(); });
		const apply = button(verbs[operation], () => change(operation, entry?.index, entry ? undefined : target, endpoint), remove ? 'primary danger' : 'primary');
		box.append(cancel, apply);
		parent.append(box);
		parent.hidden = false;
		cancel.focus();
	}
	function hideDetail() {
		currentDetail = undefined;
		detail.replaceChildren();
		detail.hidden = true;
		catalog.hidden = false;
	}
	function back() {
		dismiss();
		hideDetail();
		main.scrollTop = scroll;
		backFocus?.focus({ preventScroll: true });
	}
	function message(label: string, error = false) {
		const output = detail.hidden ? status : detail.querySelector<HTMLElement>('[role=status]')!;
		output.textContent = label;
		output.classList.toggle('error', error);
	}
	function run(trigger: HTMLButtonElement, operation: string, entry?: Entry, childIndex?: number, update?: (server: Server) => void) {
		if (!key || changing || trigger.disabled) { return; }
		const id = crypto.randomUUID();
		trigger.disabled = true;
		pending.set(id, { button: trigger, update });
		message('');
		host.postMessage({ action: 'plugins', id: agent, page, request: id, key, operation, index: entry?.index, childIndex, confirmed: true });
	}
	function glyph(kind?: Entry['kind']) {
		const icon = text('span', '', 'plugin-glyph');
		icon.append(glyphs[kind === 'mcp' ? 1 : kind === 'skill' ? 2 : 0].cloneNode(true));
		return icon;
	}
	function identity(title: string, description?: string) {
		const node = text('span', '', 'plugin-identity');
		const name = text('span', title, 'installed-name');
		name.title = title;
		node.append(name);
		if (description) {
			const sub = text('small', description);
			sub.title = description;
			node.append(sub);
		}
		return node;
	}
	function heading(title: string, total: number) {
		const node = text('h2', title);
		node.append(text('span', String(total)));
		return node;
	}
	function serverState(server: Server, entry: Entry) {
		if (entry.enabled === false || server.enabled === false || server.status === 'Disabled') { return 'Disabled'; }
		if (server.auth === 'Needs auth') { return 'Needs auth'; }
		if (server.status === 'Connected') { return 'Connected'; }
		if (server.status && server.status !== 'Not checked' && server.status !== 'Detected') { return server.status; }
		if (server.auth === 'OAuth') { return 'OAuth saved'; }
		if (server.auth === 'Token') { return 'Token configured'; }
		return 'Not checked';
	}
	function needsAttention(label: string) {
		return label === 'Needs auth' || label === 'Failed' || label === 'Pending approval';
	}
	function stateLabel(label: string) {
		return text('small', label, needsAttention(label) ? 'attention' : label === 'Connected' || label === 'Enabled' ? 'on' : '');
	}
	function actions(parent: HTMLElement, entry: Entry) {
		const controls = text('div', '', 'plugin-actions');
		for (const action of entry.actions) {
			const target = page === 'sources' || entry.kind || !entry.market ? entry.name : entry.name + '@' + entry.market;
			const control = button(verbs[action], () => confirmChange(parent, control, action, target, entry),
				action === 'install' ? 'primary' : action === 'uninstall' || action === 'remove' || action === 'removeServer' ? 'danger' : '');
			control.setAttribute('aria-label', verbs[action] + ' ' + entry.name);
			controls.append(control);
		}
		if (entry.issue) { controls.append(text('span', entry.issue, 'plugin-issue')); }
		parent.append(controls);
	}
	function skillRow(entry: Entry, name: string, description?: string, child?: number) {
		const item = button('', () => run(item, 'openSkill', entry, child), 'plugin-summary skill-row');
		item.append(glyph('skill'), identity(name, description));
		if (child !== undefined && !entry.canOpenSkill) {
			item.disabled = true;
			item.title = 'The agent did not provide a local SKILL.md file.';
		} else {
			item.append(text('span', '↗', 'skill-open'));
			item.setAttribute('aria-label', 'Open ' + name + ' in editor');
		}
		return item;
	}
	function serverRow(entry: Entry, server: Server, child: number, standalone: boolean) {
		const item = text('div', '', 'plugin-installed mcp-row');
		const label = serverState(server, entry);
		item.dataset.group = needsAttention(label) ? 'Needs attention' : label === 'Connected' ? 'Connected' : 'Configured';
		const prefix = 'plugin:' + entry.name + ':';
		const name = standalone ? entry.name : server.name.startsWith(prefix) ? server.name.slice(prefix.length) : server.name;
		const moreInfo = text('div', '', 'mcp-info');
		moreInfo.hidden = true;
		const summary = button('', () => {
			moreInfo.hidden = !moreInfo.hidden;
			summary.setAttribute('aria-expanded', String(!moreInfo.hidden));
		}, 'plugin-summary');
		summary.setAttribute('aria-expanded', 'false');
		const auth = server.auth === 'OAuth' || server.auth === 'Token' ? server.auth : undefined;
		const toolCount = server.tools && server.tools.length + (server.tools.length === 1 ? ' tool' : ' tools');
		const info = identity(name, [server.source, label === 'Connected' && auth, toolCount].filter(Boolean).join(' · '));
		if (entry.owner) { info.firstElementChild!.append(text('span', 'Plugin', 'owner-tag')); }
		summary.append(glyph('mcp'), info, stateLabel(label), text('span', '', 'plugin-chevron'));
		item.append(summary);
		const refreshRow = (checked: Server) => {
			Object.assign(server, checked, { tools: checked.tools });
			const updated = serverRow(entry, server, child, standalone);
			item.replaceWith(updated);
			if (standalone) { groupServers(); }
			const toggle = updated.querySelector<HTMLButtonElement>('.plugin-summary')!;
			if (!moreInfo.hidden) { toggle.click(); }
			toggle.focus({ preventScroll: true });
		};
		const controls = text('div', '', 'mcp-checks');
		if (label !== 'Disabled' && label !== 'Pending approval') {
			const loginLabel = agent === 'antigravity' ? (entry.owner || !standalone ? 'Open /plugin' : 'Open /mcp') : 'Sign in';
			const login = button(loginLabel, () => run(login, 'signIn', entry, child), 'mcp-login');
			if (label === 'Needs auth') { item.append(login); }
			if (agent !== 'antigravity') {
				const check = button('', () => run(check, 'checkServer', entry, child, refreshRow), 'mcp-check');
				check.setAttribute('aria-live', 'polite');
				check.append(refresh.firstElementChild!.cloneNode(true), text('span', 'Check connection'), text('span', 'Checking…'));
				controls.append(check);
			}
			if (label !== 'Needs auth' && (agent === 'antigravity' || (label !== 'Connected' && (!server.auth || server.auth === 'Unknown' || (server.auth === 'OAuth' && label === 'Failed')) && !server.source))) {
				controls.append(login);
			}
		}
		if (entry.owner) {
			const owner = button(entry.owner === name ? 'View plugin' : 'View ' + entry.owner, () => open(agent, 'installed', entry.owner), 'auth-action');
			owner.title = 'View ' + entry.owner;
			controls.append(owner);
		}
		if (standalone && entry.actions.length) { actions(moreInfo, entry); }
		if (server.tools?.length) {
			const tools = text('ul', '', 'server-tools');
			tools.hidden = true;
			tools.id = 'mcp-tools-' + entry.index + '-' + child;
			tools.setAttribute('aria-label', name + ' tools');
			tools.tabIndex = 0;
			for (const tool of server.tools) { tools.append(text('li', tool)); }
			const toggle = button('Tools', () => {
				tools.hidden = !tools.hidden;
				toggle.setAttribute('aria-expanded', String(!tools.hidden));
			}, 'mcp-tools-toggle');
			toggle.setAttribute('aria-controls', tools.id);
			toggle.setAttribute('aria-expanded', 'false');
			toggle.append(text('span', '', 'plugin-chevron'));
			controls.append(toggle);
			moreInfo.append(tools);
		}
		if (controls.childElementCount) { moreInfo.prepend(controls); }
		if (!moreInfo.childElementCount) { moreInfo.append(text('p', label === 'Pending approval' ? 'Review this server in the agent CLI.' : 'Managed by the plugin or agent.')); }
		item.append(moreInfo);
		return item;
	}
	function showDetail(entry: Entry, trigger: HTMLElement) {
		dismiss();
		backFocus = trigger;
		scroll = main.scrollTop;
		main.scrollTop = 0;
		currentDetail = entry;
		catalog.hidden = true;
		detail.hidden = false;
		const goBack = button('←  Plugins', back, 'detail-back');
		const header = text('div', '', 'detail-header');
		const title = text('div', '', 'detail-title');
		title.append(text('h1', entry.displayName || entry.name), text('p', [entry.author, agents.selectedOptions[0].text].filter(Boolean).join(' · ')));
		header.append(glyph(), title, stateLabel(entry.enabled === undefined ? 'Installed' : entry.enabled ? 'Enabled' : 'Disabled'));
		detail.replaceChildren(goBack, header);
		if (entry.description) { detail.append(text('p', entry.description, 'detail-description')); }
		const ops = text('div', '', 'detail-operations');
		actions(ops, entry);
		const feedback = text('p', '', 'detail-feedback');
		feedback.setAttribute('role', 'status');
		detail.append(ops, feedback);
		if (entry.servers?.length) {
			detail.append(heading('MCP', entry.servers.length));
			entry.servers.forEach((server, i) => detail.append(serverRow(entry, server, i, false)));
		}
		const skills = entry.skills ?? [];
		if (skills.length) {
			const group = text('div', '', 'skill-list');
			detail.append(heading('Skills', skills.length), group);
			const expand = button('', () => renderSkills(expand.getAttribute('aria-expanded') !== 'true'), 'skill-more');
			function renderSkills(all: boolean) {
				group.replaceChildren();
				for (const [i, skill] of skills.slice(0, all ? undefined : 5).entries()) {
					group.append(skillRow(entry, skill, entry.skillDescriptions?.[i], i));
				}
				expand.setAttribute('aria-expanded', String(all));
				expand.textContent = all ? 'Show less' : 'Show ' + (skills.length - 5) + ' more';
			}
			renderSkills(false);
			if (skills.length > 5) { detail.append(expand); }
		}
		const meta = text('dl', '', 'detail-meta');
		for (const [name, value] of [['Version', entry.version], ['Marketplace', sourceName(entry.market)], ['Scope', entry.scope]]) {
			if (value) { meta.append(text('dt', name!), text('dd', value)); }
		}
		for (const key of ['website', 'repository'] as const) {
			const url = entry[key];
			if (!url) { continue; }
			const dd = text('dd', '');
			const link = button(url.replace(/^https:\/\//, '').replace(/\/$/, '') + ' ↗', () => run(link, key, entry), 'detail-link');
			link.title = url;
			dd.append(link);
			meta.append(text('dt', key === 'website' ? 'Website' : 'Repository'), dd);
		}
		if (meta.childElementCount) { detail.append(meta); }
		goBack.focus({ preventScroll: true });
	}
	function groupServers() {
		const rows = Array.from(list.querySelectorAll<HTMLElement>('.mcp-row'));
		list.replaceChildren();
		for (const name of ['Needs attention', 'Connected', 'Configured']) {
			const group = rows.filter(row => row.dataset.group === name);
			if (group.length) { list.append(more.hidden ? heading(name, group.length) : text('h2', name), ...group); }
		}
	}
	function render(entry: Entry) {
		if (page !== 'installed') {
			const item = text('div', '', 'plugin-entry');
			const body = text('div', '', 'plugin-body');
			const title = text('div', '', 'plugin-name');
			title.append(text('strong', entry.name));
			if (entry.version) { title.append(text('small', entry.version)); }
			body.append(title);
			const meta = [sourceName(entry.market), ...entry.components].filter(Boolean);
			if (meta.length) { body.append(text('p', meta.join(' · '))); }
			if (entry.description) { body.append(text('p', entry.description, 'plugin-description')); }
			item.append(glyph(), body);
			actions(item, entry);
			list.append(item);
		} else if (entry.kind === 'mcp') {
			const server = entry.servers![0];
			list.append(serverRow(entry, server, entry.childIndex ?? 0, true));
		} else if (entry.kind === 'skill') {
			const row = skillRow(entry, entry.name, entry.description, entry.childIndex);
			row.insertBefore(text('small', entry.owner || entry.scope || '', 'skill-owner'), row.querySelector('.skill-open'));
			list.append(row);
		} else {
			const item = button('', () => showDetail(entry, item), 'plugin-summary plugin-installed');
			const counts = [
				entry.skills?.length && entry.skills.length + (entry.skills.length === 1 ? ' skill' : ' skills'),
				entry.servers?.length && entry.servers.length + ' MCP'
			].filter(Boolean);
			item.append(glyph(), identity(entry.displayName || entry.name, entry.author || counts.join(' · ') || sourceName(entry.market)));
			if (entry.enabled === false) { item.append(stateLabel('Disabled')); }
			item.append(text('span', '', 'plugin-chevron'));
			list.append(item);
		}
		rendered++;
	}
	function formEditor(github = false) {
		dismiss();
		const trigger = github ? add : page === 'installed' && filter === 'mcp' ? urlButton : direct;
		const form = document.createElement('form');
		const field = document.createElement('input');
		const skill = !github && page === 'installed' && filter === 'skill';
		field.placeholder = github ? 'owner/repository' : skill ? 'Skill name, e.g. code-review' : page === 'installed' ? 'Server name' : page === 'sources' ? 'owner/repository' : 'name@marketplace';
		field.setAttribute('aria-label', field.placeholder);
		field.required = true;
		field.maxLength = 321;
		const endpoint = document.createElement('input');
		if (github) {
			field.pattern = '[a-zA-Z0-9_.\\-]+/[a-zA-Z0-9_.\\-]+';
			field.title = 'Enter owner/repository or paste a GitHub repository URL.';
			field.addEventListener('input', () => {
				const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/?$/i.exec(field.value.trim());
				if (match) { field.value = match[1].replace(/\.git$/, ''); }
			});
			form.append(field);
		} else if (skill) {
			field.pattern = '[a-z0-9]+(-[a-z0-9]+)*';
			field.maxLength = 64;
			form.append(field);
		} else if (page === 'installed') {
			field.pattern = '[A-Za-z0-9_][A-Za-z0-9_\\-]{0,63}';
			field.maxLength = 64;
			endpoint.placeholder = 'https://example.org/mcp';
			endpoint.setAttribute('aria-label', 'Server URL');
			endpoint.type = 'url';
			endpoint.required = true;
			endpoint.addEventListener('input', () => {
				const url = URL.canParse(endpoint.value) && new URL(endpoint.value);
				endpoint.setCustomValidity(url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash
					? '' : 'Enter an HTTP(S) URL without credentials, query or fragment.');
			});
			form.append(field, endpoint);
		} else { form.append(field); }
		const review = button('Review', () => {}, 'primary');
		review.type = 'submit';
		form.append(button('Cancel', () => { dismiss(); trigger.focus(); }), review);
		form.addEventListener('submit', e => {
			e.preventDefault();
			confirmChange(editor, trigger, github ? 'github' : skill ? 'createSkill' : page === 'installed' ? 'addServer' : page === 'sources' ? 'add' : 'install', field.value.trim(), undefined, endpoint.value || undefined);
		});
		editor.replaceChildren(form);
		editor.hidden = false;
		field.focus();
	}
	direct.addEventListener('click', () => formEditor());
	urlButton.addEventListener('click', () => formEditor());
	config.addEventListener('click', () => run(config, 'openConfig'));
	for (const option of addMenu.querySelectorAll<HTMLButtonElement>('[data-from]')) {
		option.addEventListener('click', () => {
			dismiss();
			switch (option.dataset.from) {
				case 'marketplace': open(agent, 'marketplace'); break;
				case 'github': formEditor(true); break;
				case 'local': change('local'); break;
				case 'sources': open(agent, 'sources'); break;
			}
		});
	}
	for (const choice of choices) {
		choice.addEventListener('click', () => {
			if (choice.dataset.filter === filter) { return; }
			search.value = '';
			setFilter(choice.dataset.filter!);
			load();
		});
	}
	source.addEventListener('change', () => load());
	function viewCatalog(name?: string) {
		host.postMessage({ action: 'plugins', id: agent, page, request: crypto.randomUUID(), direct: name, operation: 'viewCatalog', confirmed: true });
	}
	google.addEventListener('click', () => viewCatalog());
	agents.addEventListener('change', () => open(agents.value, page === 'sources' && agents.value === 'antigravity' ? 'installed' : page, undefined, filter));
	for (const tab of tabs) { tab.addEventListener('click', () => open(agent, tab.dataset.page as Page)); }
	root.addEventListener('keydown', event => {
		if (event.key !== 'Escape') { return; }
		if (prompt || !editor.hidden) {
			dismiss();
			if (detail.hidden) { search.focus(); }
			else { detail.querySelector('button')?.focus(); }
		} else if (!detail.hidden) { back(); }
	});
	refresh.addEventListener('click', () => load(true, 0, true));
	more.addEventListener('click', () => load(false, rendered));
	search.addEventListener('input', () => {
		window.clearTimeout(timer);
		if (key) { timer = window.setTimeout(() => load(), 130); }
	});
	window.addEventListener('message', ({ data }) => {
		if (data.focusPlugins) {
			navigate('page-plugins');
			open(data.focusPlugins, 'installed', data.pluginName, data.focusMcp ? 'mcp' : 'plugin');
		}
		if (data.refreshPlugins === agent && page === 'installed' && !changing && !prompt && editor.hidden) {
			focusName = currentDetail?.name;
			load(true);
		}
		const result = data.plugins;
		if (!result) { return; }
		const side = pending.get(result.request);
		if (side) {
			pending.delete(result.request);
			side.button.disabled = false;
			if (result.id === agent && result.page === page && side.button.isConnected && !changing) {
				message(result.error ?? result.note ?? '', !!result.error);
				if (result.server) { side.update?.(result.server); }
			}
			return;
		}
		if (result.request !== request || result.id !== agent || result.page !== page) { return; }
		root.inert = false;
		root.setAttribute('aria-busy', 'false');
		changing = false;
		if (result.error) {
			notice = '';
			message(result.error, true);
			if (result.googlePlugin) {
				status.append(button('Open in Google catalog ↗', () => viewCatalog(result.googlePlugin), 'auth-action'));
			}
			if (result.setup) {
				key = undefined;
				list.replaceChildren();
				add.disabled = direct.disabled = true;
				more.hidden = true;
				status.append(button('Open Agents', () => navigate('page-agents'), 'auth-action'));
			}
			return;
		}
		if (result.done) { notice = ''; message(''); return; }
		if (result.addedSource) {
			open(agent, 'marketplace');
			notice = 'Marketplace source added. Choose a plugin to install.';
			return;
		}
		if (result.changed) { load(true); return; }
		key = result.key;
		add.disabled = direct.disabled = false;
		custom.hidden = page !== 'installed' || filter !== 'mcp';
		profile.hidden = !result.cliProfile;
		if (result.query !== search.value) { load(); return; }
		if (!result.offset) {
			list.replaceChildren();
			rendered = 0;
			const selected = source.value;
			source.replaceChildren(new Option('All marketplaces', ''));
			for (const [market, count] of result.sources ?? []) {
				source.add(new Option(sourceName(market) + ' · ' + count, market));
			}
			source.hidden = page !== 'marketplace' || source.options.length <= 1;
			source.value = selected;
			if (selected && !source.value) { load(); return; }
		}
		const servers = page === 'installed' && filter === 'mcp';
		const title = page === 'installed' ? filter === 'skill' ? 'Skills' : servers ? 'MCP servers' : 'Installed'
			: page === 'sources' ? 'Marketplace sources' : 'Available';
		count.replaceChildren(title, text('span', result.count.toLocaleString()));
		const empty = search.value ? 'No matches.' : page === 'installed'
			? servers ? 'No servers configured.' : filter === 'skill' ? 'No skills found.' : 'No plugins installed.'
			: page === 'sources' ? 'No marketplace sources.' : 'No plugins available from this agent.';
		status.textContent = [notice, result.count ? '' : empty, result.warning].filter(Boolean).join(' ');
		notice = '';
		for (const entry of result.entries as Entry[]) {
			render(entry);
			if (focusName === entry.name) {
				const row = list.lastElementChild as HTMLElement;
				(row.matches('.plugin-summary') ? row : row.querySelector<HTMLButtonElement>('.plugin-summary'))?.click();
				focusName = undefined;
			}
		}
		more.hidden = rendered >= result.count;
		if (servers) { groupServers(); }
		focusName = undefined;
	});
	return open;
}
