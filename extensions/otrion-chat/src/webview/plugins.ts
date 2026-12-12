/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

function createPluginBrowser(host: ReturnType<typeof acquireVsCodeApi>, navigate: (page: string) => void) {
	type Page = import('../agentPlugins').PluginPage;
	type Action = import('../agentPlugins').PluginAction | 'addServer' | 'openSkill' | 'createSkill';
	type Entry = import('../agentPlugins').PluginEntry & { index: number };
	const root = document.getElementById('page-plugins')!;
	const agents = Array.from(root.querySelectorAll<HTMLButtonElement>('[data-agent]'));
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
	const verbs: Record<Action, string> = { createSkill: 'Create', openSkill: 'Open', addServer: 'Add', removeServer: 'Remove', enableServer: 'Enable', disableServer: 'Disable', install: 'Install', uninstall: 'Uninstall', update: 'Update', disable: 'Disable',
		enable: 'Enable', refresh: 'Update', remove: 'Remove', add: 'Add source' };
	let agent = '';
	let filter = 'all';
	let rendered = 0;
	let lastGroup = '';
	function sourceName(value: string) {
		return value === 'antigravity-plugins-official' ? 'Google Official' : value === 'antigravity-plugins-partners' ? 'Google Partners' : value;
	}
	function setFilter(value: string) {
		filter = value;
		for (const choice of choices) { choice.setAttribute('aria-pressed', String(choice.dataset.filter === filter)); }
		direct.hidden = page === 'installed' && filter === 'plugin';
		direct.textContent = page === 'installed' ? filter === 'skill' ? '+ New skill' : '+ Add MCP server' : page === 'sources' ? '+ Add source' : 'Install by ID';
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
		if (!offset) { list.replaceChildren(); }
		more.hidden = true;
		direct.disabled = true;
		status.textContent = page === 'marketplace' ? 'Reading marketplace…' : 'Loading…';
		status.classList.remove('error');
		root.setAttribute('aria-busy', 'true');
		send({ query: search.value, offset, filter, source: source.value, refresh: force });
	}
	function open(id = agent || agents.find(a => !document.querySelector<HTMLElement>('#' + a.dataset.agent + ' .enabled')?.hidden)?.dataset.agent || 'codex', view: Page = 'installed', name?: string) {
		if (changing || !agents.some(a => a.dataset.agent === id)) { return; }
		agent = id;
		page = view;
		for (const a of agents) { a.setAttribute('aria-pressed', String(a.dataset.agent === id)); }
		for (const tab of tabs) {
			tab.setAttribute('aria-pressed', String(tab.dataset.page === view));
			tab.hidden = tab.dataset.page === 'sources' ? view !== 'marketplace' || id === 'antigravity'
				: tab.dataset.page === 'installed' ? view !== 'marketplace' : view === 'marketplace';
			if (tab.dataset.page === 'marketplace') { tab.textContent = view === 'sources' ? 'Back to marketplace' : 'Browse marketplace'; }
		}
		profile.hidden = true;
		notice = '';
		focusName = name;
		search.value = name ?? '';
		search.placeholder = view === 'sources' ? 'Search sources…' : view === 'marketplace' ? 'Search marketplace…' : 'Search plugins, skills and MCP…';
		source.replaceChildren();
		source.hidden = true;
		filters.hidden = view !== 'installed';
		google.hidden = view !== 'marketplace' || id !== 'antigravity';
		setFilter('all');
		load(true);
	}
	function change(operation: Action, index?: number, value?: string, endpoint?: string) {
		if (!key || changing) { return; }
		changing = true;
		dismiss();
		root.inert = true;
		status.textContent = 'Applying change…';
		status.scrollIntoView({ block: 'nearest' });
		if (operation === 'createSkill') { search.value = ''; }
		notice = operation === 'openSkill' ? '' : operation === 'install' ? 'Plugin installed.' : operation === 'uninstall' ? 'Plugin uninstalled.' : 'Change saved.';
		send({ operation, index, direct: value, endpoint, confirmed: true });
	}
	function confirmChange(parent: HTMLElement, trigger: HTMLButtonElement, operation: Action, target: string, entry?: Entry, endpoint?: string) {
		dismiss();
		const box = text('div', '', 'plugin-confirm');
		prompt = box;
		const remove = operation === 'remove' || operation === 'removeServer' || operation === 'uninstall';
		const warning = operation === 'createSkill' ? 'Create SKILL.md in this agent’s user profile and open it in the editor.'
			: operation === 'install' && agent === 'antigravity' ? 'Requires a signed-in Antigravity CLI with access to this catalog. Review any requested permissions.'
			: operation === 'removeServer' ? 'This removes the server from the agent’s user configuration, including outside Otrion.'
			: operation === 'addServer' ? 'This saves the server in the agent’s CLI profile for future sessions. Only add a server you trust.'
			: operation === 'enableServer' || operation === 'disableServer' ? 'This changes the server in the agent’s CLI profile, including outside Otrion.'
			: operation === 'install' && agent === 'grok' ? 'Installing grants this plugin trust in Grok. It can run hooks and MCP programs on this host.'
			: operation === 'remove' ? 'Removing this source can uninstall its plugins and affect other projects.'
			: operation === 'uninstall' ? 'This removes the plugin from the agent, including outside Otrion.'
			: operation === 'disable' ? 'This changes the agent configuration outside Otrion too.'
			: operation === 'add' || operation === 'refresh' ? 'Only use a repository you trust. The agent will download this marketplace.'
			: 'Plugins can run hooks and MCP programs. Continue only if you trust this source.';
		const scope = entry?.scope ? ' (' + entry.scope + ')' : '';
		const agentName = agents.find(item => item.dataset.agent === agent)?.textContent;
		box.append(text('strong', verbs[operation] + ' ' + target + scope + '?'), text('p', agentName + ' · ' + warning));
		if (endpoint) { box.append(text('p', endpoint)); }
		const cancel = button('Cancel', () => { dismiss(); trigger.focus(); });
		const apply = button(verbs[operation], () => change(operation, entry?.index, entry ? undefined : target, endpoint), remove ? 'primary danger' : 'primary');
		box.append(cancel, apply);
		parent.append(box);
		parent.hidden = false;
		cancel.focus();
	}
	function render(entry: Entry) {
		const installed = page === 'installed';
		const standalone = entry.kind === 'mcp';
		const skill = entry.kind === 'skill';
		const state = standalone ? entry.servers?.[0]?.status : undefined;
		const attention = state === 'Needs auth' || state === 'Failed' || state === 'Pending approval';
		const glyph = text('span', '', 'plugin-glyph');
		glyph.append(glyphs[standalone ? 1 : skill ? 2 : 0].cloneNode(true));
		const item = text('div', '', installed ? 'plugin-installed' : 'plugin-entry');
		const body = text('div', '', 'plugin-body');
		const controls = text('div', '', 'plugin-actions');
		const details = text('div', '', 'plugin-details');
		if (installed) {
			const group = attention ? 'Needs attention' : filter === 'mcp' && state === 'Connected' ? 'Connected'
				: skill ? 'Skills' : standalone ? 'MCP servers' : 'Plugins';
			if (group !== lastGroup) { list.append(text('h2', group)); lastGroup = group; }
			const summary = button('', () => {
				dismiss();
				const expand = details.hidden;
				for (const open of list.querySelectorAll<HTMLButtonElement>('.plugin-summary[aria-expanded="true"]')) {
					open.setAttribute('aria-expanded', 'false');
					open.nextElementSibling!.setAttribute('hidden', '');
				}
				details.hidden = !expand;
				summary.setAttribute('aria-expanded', String(expand));
			}, 'plugin-summary');
			details.hidden = true;
			details.id = 'plugin-details-' + rendered;
			summary.setAttribute('aria-controls', details.id);
			summary.setAttribute('aria-expanded', 'false');
			const server = standalone ? entry.servers?.[0] : undefined;
			const enabled = server?.enabled ?? entry.enabled;
			const label = enabled === false ? 'Disabled' : state ?? (enabled === undefined ? skill ? entry.scope ?? 'Installed' : 'Installed' : 'Enabled');
			const name = text('span', entry.name, 'installed-name');
			name.title = entry.name;
			const identity = text('span', '', 'plugin-identity');
			identity.append(name);
			const counts = [entry.skills?.length && entry.skills.length + (entry.skills.length === 1 ? ' skill' : ' skills'), entry.servers?.length && entry.servers.length + ' MCP'].filter(Boolean);
			const subtitle = entry.owner ? 'Plugin · ' + entry.owner : entry.kind ? '' : counts.join(' · ');
			if (subtitle) { identity.append(text('small', subtitle)); }
			summary.append(glyph, identity, text('small', label, attention ? 'attention' : label === 'Connected' || label === 'Enabled' ? 'on' : ''), text('span', '', 'plugin-chevron'));
			item.append(summary, details);
			details.append(body, controls);
			if (entry.owner) {
				controls.append(button('View plugin', () => open(agent, 'installed', entry.owner), 'primary'));
			} else if (skill) {
				controls.append(button('Open SKILL.md', () => change('openSkill', entry.index), 'primary'));
			}
			const meta = [entry.owner, sourceName(entry.market), entry.scope, entry.version].filter(Boolean);
			if (meta.length) { body.append(text('p', meta.join(' · '))); }
			if (entry.skills?.length) {
				const skills = document.createElement('details');
				skills.append(text('summary', 'Skills (' + entry.skills.length + ')'), text('p', entry.skills.join(' · ')));
				body.append(skills);
			}
			const components = entry.components.filter(part => !entry.skills?.length || part !== 'Skills');
			if (components.length) { body.append(text('p', components.join(' · '))); }
			if (!standalone) {
				for (const s of entry.servers ?? []) {
					const line = text('div', '', 'plugin-server');
					const prefix = 'plugin:' + entry.name + ':';
					const label = s.name.startsWith(prefix) ? s.name.slice(prefix.length) : s.name;
					const status = s.status ?? (s.enabled ? 'Enabled' : 'Disabled');
					line.append(text('span', 'MCP · ' + label), text('span', status, status === 'Connected' ? 'on' : ''));
					body.append(line);
				}
			} else if (!entry.owner && !entry.actions.length) {
				body.append(text('p', server?.status === 'Detected' ? 'Managed by its source.' : 'Managed by the agent. Open Plugins in chat for available session actions.'));
			}
			if (!body.childElementCount && !entry.actions.length) { body.append(text('p', 'Managed by the agent.')); }
		} else {
			const title = text('div', '', 'plugin-name');
			title.append(text('strong', entry.name));
			if (entry.version) { title.append(text('small', entry.version)); }
			body.append(title);
			const meta = [sourceName(entry.market), ...entry.components].filter(Boolean);
			if (meta.length) { body.append(text('p', meta.join(' · '))); }
			item.append(glyph, body, controls);
			if (entry.issue) { controls.append(text('span', entry.issue, 'plugin-issue')); }
		}
		if (entry.description) { body.append(text('p', entry.description, 'plugin-description')); }
		for (const action of entry.actions) {
			const target = page === 'sources' || standalone || !entry.market ? entry.name : entry.name + '@' + entry.market;
			const control = button(verbs[action], () => confirmChange(installed ? details : item, control, action, target, entry),
				action === 'install' ? 'primary' : action === 'uninstall' || action === 'remove' ? 'danger' : '');
			control.setAttribute('aria-label', verbs[action] + ' ' + entry.name);
			controls.append(control);
		}
		list.append(item);
		rendered++;
	}
	direct.addEventListener('click', () => {
		dismiss();
		const form = document.createElement('form');
		const field = document.createElement('input');
		const skill = page === 'installed' && filter === 'skill';
		field.placeholder = skill ? 'Skill name, e.g. code-review' : page === 'installed' ? 'Server name' : page === 'sources' ? 'owner/repository' : 'name@marketplace';
		field.setAttribute('aria-label', field.placeholder);
		field.required = true;
		field.maxLength = 321;
		const endpoint = document.createElement('input');
		if (skill) {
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
		form.append(button('Cancel', () => { dismiss(); direct.focus(); }), review);
		form.addEventListener('submit', e => {
			e.preventDefault();
			confirmChange(editor, direct, skill ? 'createSkill' : page === 'installed' ? 'addServer' : page === 'sources' ? 'add' : 'install', field.value.trim(), undefined, endpoint.value || undefined);
		});
		editor.replaceChildren(form);
		editor.hidden = false;
		field.focus();
	});
	for (const choice of choices) {
		choice.addEventListener('click', () => { setFilter(choice.dataset.filter!); load(); });
	}
	source.addEventListener('change', () => load());
	function viewCatalog(name?: string) {
		host.postMessage({ action: 'plugins', id: agent, page, request: crypto.randomUUID(), direct: name, operation: 'viewCatalog', confirmed: true });
	}
	google.addEventListener('click', () => viewCatalog());
	for (const item of agents) { item.addEventListener('click', () => open(item.dataset.agent, page === 'sources' ? 'marketplace' : page)); }
	for (const tab of tabs) { tab.addEventListener('click', () => open(agent, tab.dataset.page as Page)); }
	root.addEventListener('keydown', event => { if (event.key === 'Escape' && (prompt || !editor.hidden)) { dismiss(); (search.hidden ? direct : search).focus(); } });
	refresh.addEventListener('click', () => load(true, 0, true));
	more.addEventListener('click', () => load(false, rendered));
	search.addEventListener('input', () => {
		window.clearTimeout(timer);
		if (key) { timer = window.setTimeout(() => load(), 130); }
	});
	window.addEventListener('message', ({ data }) => {
		if (data.focusPlugins) {
			navigate('page-plugins');
			open(data.focusPlugins, 'installed', data.pluginName);
		}
		const result = data.plugins;
		if (!result || result.request !== request || result.id !== agent || result.page !== page) { return; }
		root.inert = false;
		root.setAttribute('aria-busy', 'false');
		changing = false;
		if (result.error) {
			notice = '';
			status.classList.add('error');
			status.textContent = result.error;
			if (result.googlePlugin) {
				status.append(button('Open in Google catalog ↗', () => viewCatalog(result.googlePlugin), 'auth-action'));
			}
			if (result.setup) {
				key = undefined;
				list.replaceChildren();
				direct.disabled = true;
				more.hidden = true;
				status.append(button('Open Agents', () => navigate('page-agents'), 'auth-action'));
			}
			return;
		}
		if (result.changed) { load(true); return; }
		key = result.key;
		direct.disabled = false;
		profile.hidden = !result.cliProfile;
		if (result.query !== search.value) { load(); return; }
		if (!result.offset) {
			list.replaceChildren();
			rendered = 0;
			lastGroup = '';
			const selected = source.value;
			source.replaceChildren(new Option('All sources', ''));
			for (const [market, count] of result.sources ?? []) {
				source.add(new Option(sourceName(market) + ' · ' + count, market));
			}
			source.hidden = page !== 'marketplace' || source.options.length <= 1;
			source.value = selected;
			if (selected && !source.value) { load(); return; }
		}
		for (const entry of result.entries as Entry[]) {
			render(entry);
			if (focusName === entry.name) {
				list.lastElementChild?.querySelector<HTMLButtonElement>('.plugin-summary')?.click();
				focusName = undefined;
			}
		}
		focusName = undefined;
		const noun = page === 'installed' ? 'item' : page === 'sources' ? 'source' : 'plugin';
		status.textContent = notice ? notice + ' Start a new connection to pick up changes.'
			: result.count ? result.count.toLocaleString() + ' ' + noun + (result.count === 1 ? '' : 's')
			: search.value ? 'No matches.' : page === 'installed' ? 'No items in this view.' : page === 'sources' ? 'No marketplace sources.' : 'No plugins available from this agent.';
		if (result.warning) { status.textContent = (result.count ? status.textContent + ' · ' : '') + result.warning; }
		notice = '';
		more.hidden = rendered >= result.count;
	});
	return open;
}
