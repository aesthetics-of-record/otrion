/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

/** The settings page where the user sets up teams: who conducts, who works, and who reviews. */
function createOrchestratorPage(host: ReturnType<typeof acquireVsCodeApi>, navigate: (page: string) => void) {
	type Orchestrator = import('../orchestration').Orchestrator;
	type RoleSetup = import('../orchestration').RoleSetup;
	type Choices = { value: string; name: string }[];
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
	const rows = () => Array.from(editor.querySelectorAll<HTMLElement>('.role'));
	const conductor = editor.querySelector<HTMLElement>('[data-role="conductor"]')!;
	const reviewer = editor.querySelector<HTMLElement>('[data-role="reviewer"]')!;
	const profiles = editor.querySelector<HTMLElement>('#worker-profiles')!;
	const add = editor.querySelector<HTMLButtonElement>('#add-worker')!;
	const template = editor.querySelector<HTMLTemplateElement>('#worker-template')!;
	const autoFix = editor.querySelector<HTMLInputElement>('#auto-fix')!;
	const cycles = editor.querySelector<HTMLSelectElement>('#review-cycles')!;
	const parallel = editor.querySelector<HTMLSelectElement>('#team-parallel')!;
	const isolation = editor.querySelector<HTMLSelectElement>('#team-isolation')!;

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
		const current = rows();
		for (const row of current) { renderRow(row); }
		editor.querySelector<HTMLElement>('#review-options')!.hidden = !field(reviewer, 'agent').value;
		editor.querySelector<HTMLElement>('#cycle-limit')!.hidden = !autoFix.checked;
		editor.querySelector<HTMLElement>('#isolation-description')!.textContent = isolation.value === 'isolated'
			? 'Workers start at HEAD. Dependent tasks also receive local changes, including untracked files outside .gitignore. Apply changes in task details.'
			: isolation.value === 'auto' ? 'Use Git worktrees for overlapping independent edits. Apply changes from task details.'
				: 'Workers share your folder. Tasks with overlapping file assignments run in sequence.';
		const busy = current.some(row => loading.has(field(row, 'agent').value));
		const failed = current.map(row => offered.get(field(row, 'agent').value)?.error).find(Boolean);
		status.textContent = busy ? 'Asking the agents for their models and permission modes…' : failed ?? '';
		status.classList.toggle('error', !busy && !!failed);
	}

	function initialize(row: HTMLElement, setup?: RoleSetup) {
		const select = field(row, 'agent');
		select.replaceChildren(...(row === reviewer ? [option('', 'None')] : []),
			...agents.filter(agent => agent.available || agent.id === setup?.agent).map(agent => option(agent.id, agent.available ? agent.name : agent.name + ' (not enabled)')));
		select.value = setup?.agent ?? (row === reviewer ? '' : agents.find(agent => agent.available)?.id ?? '');
		row.dataset.model = setup?.model ?? '';
		row.dataset.mode = setup?.mode ?? '';
		requestOptions(select.value);
	}

	function numberProfiles() {
		const workers = Array.from(profiles.querySelectorAll<HTMLElement>('.role'));
		workers.forEach((row, i) => {
			const label = 'Worker ' + (i + 1);
			row.querySelector('strong')!.textContent = label;
			const remove = row.querySelector('button')!;
			remove.hidden = workers.length === 1;
			remove.setAttribute('aria-label', 'Remove ' + label);
			for (const control of row.querySelectorAll<HTMLElement>('select, input')) {
				control.setAttribute('aria-label', label + ' ' + (control.dataset.field ?? 'description'));
			}
		});
		add.disabled = workers.length >= 8;
	}

	function addProfile(setup?: RoleSetup) {
		const row = template.content.firstElementChild!.cloneNode(true) as HTMLElement;
		profiles.append(row);
		initialize(row, setup);
		row.querySelector('input')!.value = setup?.description ?? '';
		row.querySelector('button')!.addEventListener('click', () => {
			row.remove();
			numberProfiles();
			renderEditor();
			add.focus();
		});
		return row;
	}

	add.addEventListener('click', () => {
		const row = addProfile();
		numberProfiles();
		renderEditor();
		field(row, 'agent').focus();
	});

	function edit(orchestrator?: Orchestrator) {
		editing = { id: orchestrator?.id };
		heading.textContent = orchestrator ? 'Edit Orchestrator' : 'New Orchestrator';
		name.value = orchestrator?.name ?? '';
		initialize(conductor, orchestrator?.conductor);
		initialize(reviewer, orchestrator?.reviewer);
		profiles.replaceChildren();
		for (const worker of orchestrator?.workers ?? [orchestrator?.worker]) { addProfile(worker); }
		numberProfiles();
		autoFix.checked = orchestrator?.autoFix ?? false;
		cycles.value = String(orchestrator?.reviewCycles ?? 2);
		parallel.value = String(orchestrator?.parallel ?? 4);
		isolation.value = orchestrator?.isolation ?? 'shared';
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
			const parts: [string, RoleSetup | undefined][] = [['Conductor', item.conductor], ...(item.workers ?? [item.worker]).map<[string, RoleSetup]>((profile, index) => ['Worker ' + (index + 1), profile]), ['Reviewer', item.reviewer]];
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
		for (const agent of new Set(rows().map(row => field(row, 'agent').value))) { requestOptions(agent, true); }
		renderEditor();
	});
	editor.addEventListener('change', event => {
		const select = event.target;
		if (select === autoFix || select === isolation) { renderEditor(); return; }
		if (!(select instanceof HTMLSelectElement)) { return; }
		const row = select.closest<HTMLElement>('.role');
		if (!row) { return; }
		if (select.dataset.field === 'agent') {
			row.dataset.model = '';
			row.dataset.mode = '';
			requestOptions(select.value);
			renderEditor();
		} else if (select.dataset.field) {
			row.dataset[select.dataset.field] = select.value;
		}
	});
	editor.addEventListener('submit', event => {
		event.preventDefault();
		if (!editing || save.disabled) { return; }
		const role = (row: HTMLElement) => {
			const agent = field(row, 'agent').value;
			return agent ? { agent, model: row.dataset.model || undefined, mode: row.dataset.mode || undefined, description: row.querySelector('input')?.value.trim() || undefined } : undefined;
		};
		const workers = Array.from(profiles.querySelectorAll<HTMLElement>('.role'), role);
		const value = {
			id: editing.id, name: name.value, conductor: role(conductor), worker: workers[0], workers, reviewer: role(reviewer),
			autoFix: !!field(reviewer, 'agent').value && autoFix.checked, reviewCycles: Number(cycles.value), parallel: Number(parallel.value), isolation: isolation.value,
		};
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
