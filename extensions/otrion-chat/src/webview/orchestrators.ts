/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

/** The settings page where the user sets up teams: who conducts, who works, and who reviews. */
function createOrchestratorPage(host: ReturnType<typeof acquireVsCodeApi>, navigate: (page: string) => void) {
	type Orchestrator = import('../orchestration').Orchestrator;
	type RoleSetup = import('../orchestration').RoleSetup;
	type Choices = { value: string; name: string }[];
	type Role = 'conductor' | 'worker' | 'reviewer';
	interface AgentChoice { id: string; name: string; available: boolean }

	const root = document.getElementById('page-orchestrators')!;
	const overview = root.querySelector<HTMLElement>('#orchestrator-overview')!;
	const list = root.querySelector<HTMLElement>('#orchestrator-list')!;
	const create = root.querySelector<HTMLButtonElement>('#orchestrator-new')!;
	const hint = root.querySelector<HTMLElement>('#orchestrator-hint')!;
	const editor = root.querySelector<HTMLFormElement>('#orchestrator-editor')!;
	const heading = root.querySelector<HTMLElement>('#orchestrator-editor-title')!;
	const name = root.querySelector<HTMLInputElement>('#orchestrator-name')!;
	const status = root.querySelector<HTMLElement>('#orchestrator-status')!;
	const save = editor.querySelector<HTMLButtonElement>('button[type=submit]')!;
	const rows = Array.from(editor.querySelectorAll<HTMLElement>('.role'));

	let items: Orchestrator[] = [];
	let agents: AgentChoice[] = [];
	let trusted = true;
	/** The orchestrator in the editor, or nothing while the list is shown. */
	let editing: { id?: string } | undefined;
	/** What each agent offers, once it has answered. */
	const offered = new Map<string, { model: Choices; mode: Choices; error?: string }>();
	const loading = new Set<string>();

	const field = (row: HTMLElement, key: 'agent' | 'model' | 'mode') => row.querySelector<HTMLSelectElement>('[data-field="' + key + '"]')!;
	const agentName = (id: string) => agents.find(agent => agent.id === id)?.name ?? id;

	/** What a role's model or permission mode is called, or its id when the agent no longer lists it. */
	function choiceName(setup: RoleSetup, key: 'model' | 'mode') {
		const value = setup[key];
		return value && (offered.get(setup.agent)?.[key].find(choice => choice.value === value)?.name ?? value);
	}

	function option(value: string, label: string) {
		const node = document.createElement('option');
		node.value = value;
		node.textContent = label;
		return node;
	}

	/** Fills a model or mode menu, keeping a saved choice that the agent no longer lists. */
	function fill(select: HTMLSelectElement, choices: Choices, selected: string) {
		const known = choices.some(choice => choice.value === selected);
		select.replaceChildren(option('', 'Default'), ...choices.map(choice => option(choice.value, choice.name)),
			...(selected && !known ? [option(selected, selected + ' (not offered now)')] : []));
		select.value = selected;
	}

	function requestOptions(agent: string, reload = false) {
		if (!agent || loading.has(agent) || (!reload && offered.has(agent))) { return; }
		loading.add(agent);
		host.postMessage({ action: 'roleOptions', id: agent, reload });
	}

	function renderRow(row: HTMLElement) {
		const agent = field(row, 'agent').value;
		const options = offered.get(agent);
		for (const key of ['model', 'mode'] as const) {
			const select = field(row, key);
			const selected = row.dataset[key] ?? '';
			if (!agent) {
				select.replaceChildren(option('', '—'));
			} else if (options) {
				fill(select, options[key], selected);
			} else {
				select.replaceChildren(option(selected, loading.has(agent) ? 'Loading…' : selected || 'Default'));
			}
			select.disabled = !agent || !options;
		}
	}

	function renderEditor() {
		for (const row of rows) { renderRow(row); }
		const busy = rows.some(row => loading.has(field(row, 'agent').value));
		const failed = rows.map(row => offered.get(field(row, 'agent').value)?.error).find(Boolean);
		status.textContent = busy ? 'Asking the agents for their models and permission modes…' : failed ?? '';
		status.classList.toggle('error', !busy && !!failed);
	}

	function edit(orchestrator?: Orchestrator) {
		editing = { id: orchestrator?.id };
		heading.textContent = orchestrator ? 'Edit Orchestrator' : 'New Orchestrator';
		name.value = orchestrator?.name ?? '';
		const first = agents.find(agent => agent.available)?.id ?? '';
		for (const row of rows) {
			const role = row.dataset.role as Role;
			const setup: RoleSetup | undefined = orchestrator ? orchestrator[role] : role === 'reviewer' ? undefined : { agent: first as RoleSetup['agent'] };
			const select = field(row, 'agent');
			select.replaceChildren(...(role === 'reviewer' ? [option('', 'None')] : []),
				...agents.filter(agent => agent.available || agent.id === setup?.agent).map(agent => option(agent.id, agent.available ? agent.name : agent.name + ' (not enabled)')));
			select.value = setup?.agent ?? '';
			row.dataset.model = setup?.model ?? '';
			row.dataset.mode = setup?.mode ?? '';
			requestOptions(select.value);
		}
		overview.hidden = true;
		editor.hidden = false;
		renderEditor();
		name.focus();
	}

	function showList() {
		editing = undefined;
		editor.hidden = true;
		overview.hidden = false;
	}

	function renderList() {
		const ready = agents.some(agent => agent.available);
		create.disabled = !ready || !trusted;
		hint.hidden = ready && trusted;
		hint.replaceChildren(trusted ? 'Enable an agent first. ' : 'Trust this workspace to set up orchestrators.');
		if (trusted && !ready) {
			const link = document.createElement('button');
			link.type = 'button';
			link.className = 'auth-action';
			link.textContent = 'Open Agents';
			link.addEventListener('click', () => navigate('page-agents'));
			hint.append(link);
		}
		list.hidden = !items.length;
		list.replaceChildren(...items.map(item => {
			const row = document.createElement('div');
			row.className = 'orchestrator';
			const info = document.createElement('div');
			info.className = 'orchestrator-info';
			const title = document.createElement('h3');
			title.textContent = item.name;
			const roles = document.createElement('p');
			const parts: [string, RoleSetup | undefined][] = [['Conductor', item.conductor], ['Worker', item.worker], ['Reviewer', item.reviewer]];
			for (const [label, setup] of parts) {
				if (!setup) { continue; }
				const part = document.createElement('span');
				const role = document.createElement('small');
				role.textContent = label;
				part.append(role, [agentName(setup.agent), choiceName(setup, 'model'), choiceName(setup, 'mode')].filter(Boolean).join(' · '));
				roles.append(part);
			}
			info.append(title, roles);
			const change = document.createElement('button');
			change.type = 'button';
			change.className = 'primary';
			change.textContent = 'Edit';
			change.setAttribute('aria-label', 'Edit ' + item.name);
			change.addEventListener('click', () => edit(item));
			const remove = document.createElement('button');
			remove.type = 'button';
			remove.className = 'orchestrator-delete';
			remove.textContent = 'Delete';
			remove.setAttribute('aria-label', 'Delete ' + item.name);
			remove.addEventListener('click', () => host.postMessage({ action: 'deleteOrchestrator', value: item.id }));
			row.append(info, change, remove);
			return row;
		}));
	}

	create.addEventListener('click', () => edit());
	root.querySelector('#orchestrator-cancel')!.addEventListener('click', showList);
	root.querySelector('#orchestrator-reload')!.addEventListener('click', () => {
		for (const agent of new Set(rows.map(row => field(row, 'agent').value))) { requestOptions(agent, true); }
		renderEditor();
	});
	for (const row of rows) {
		field(row, 'agent').addEventListener('change', () => {
			// Models and modes belong to an agent.
			row.dataset.model = '';
			row.dataset.mode = '';
			requestOptions(field(row, 'agent').value);
			renderEditor();
		});
		for (const key of ['model', 'mode'] as const) {
			field(row, key).addEventListener('change', () => { row.dataset[key] = field(row, key).value; });
		}
	}
	editor.addEventListener('submit', event => {
		event.preventDefault();
		if (!editing || save.disabled) { return; }
		const role = (row: HTMLElement) => {
			const agent = field(row, 'agent').value;
			return agent ? { agent, model: row.dataset.model || undefined, mode: row.dataset.mode || undefined } : undefined;
		};
		const value: Record<string, unknown> = { id: editing.id, name: name.value };
		for (const row of rows) { value[row.dataset.role!] = role(row); }
		save.disabled = true;
		host.postMessage({ action: 'saveOrchestrator', value });
	});

	window.addEventListener('message', ({ data }) => {
		if (data.orchestrators) {
			items = data.orchestrators.items;
			agents = data.orchestrators.agents;
			trusted = data.orchestrators.trusted;
			const known: Record<string, { model?: Choices; mode?: Choices } | undefined> = data.orchestrators.options;
			for (const [agent, options] of Object.entries(known)) {
				if (options && !offered.has(agent)) { offered.set(agent, { model: options.model ?? [], mode: options.mode ?? [] }); }
			}
			save.disabled = false;
			if (data.orchestrators.saved) { showList(); }
			renderList();
		}
		if (data.orchestratorError) {
			save.disabled = false;
			status.textContent = data.orchestratorError;
			status.classList.add('error');
		}
		if (data.roleOptions) {
			const { agent, model, mode, error } = data.roleOptions;
			loading.delete(agent);
			offered.set(agent, { model, mode, error });
			if (editing) { renderEditor(); } else { renderList(); }
		}
	});

	return () => {
		if (!editing) { host.postMessage({ action: 'orchestrators' }); }
	};
}
