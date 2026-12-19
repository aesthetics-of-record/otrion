/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

declare function acquireVsCodeApi(): {
	postMessage(message: object): void;
	setState(state: { drafts: Record<string, Draft> }): void;
	getState(): { drafts: Record<string, Draft> } | undefined;
};

const api = acquireVsCodeApi();
const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
let tabId = '';
const drafts = api.getState()?.drafts ?? {};
function post(message: object) { api.postMessage({ ...message, tabId }); }
const thread = element('thread');
const welcome = element('welcome');
const messages = element('messages');
const input = element<HTMLElement>('input');
const send = element<HTMLButtonElement>('send');
const stopButton = element<HTMLButtonElement>('stop');

let attachedImages: InlineImage[] = [];
let readingImages = false;
let agentName = '';
let selectedAgent = '';
const starting = new Set<string>();
function worktreeRequirement(kind?: string) {
	if (kind === 'no-commit') { return 'Make the first commit to use worktrees.'; }
	if (kind === 'unavailable') { return 'Git is unavailable in this folder.'; }
	return 'Open a Git repository with a commit to use worktrees.';
}
const checkingGit = 'Checking Git status…';
let worktreeBlock = checkingGit;
let connectionIssue: 'setup' | 'connection' | undefined;
const statusLabel = element('status');
let allowed = false;
let trusted = false;
let busy = false;
let loaded = false;
type ChatOption = import('../sessionOptions').SessionOption;
interface SessionMetadata {
	recordedModel?: string;
	options: ChatOption[];
	commands?: { name: string; description?: string }[];
	configuring: boolean;
	/** The newest option request the agent has applied or rejected. */
	optionRequest?: number;
	connected: boolean;
	workspace?: string;
	/** The folders of the VS Code workspace. */
	folders?: { path: string; name: string }[];
	/** Whether the session can still move to another folder. */
	canMove?: boolean;
	cwd?: string;
	locked?: string;
	activeChildren?: boolean;
	worktree?: 'active' | 'applied' | 'discarded';
}
let metadata: SessionMetadata = { options: [], configuring: false, connected: false };
const modelButton = element<HTMLButtonElement>('model');
const contextButton = element<HTMLButtonElement>('context');
const contextPanel = element('context-panel');
const optionRows = element('model-options');
let renderedOptions = '';

const modeButton = element<HTMLButtonElement>('mode');
const choicePanel = element('choice-panel');
let choiceTrigger: HTMLButtonElement | undefined;

/** Option choices shown before the agent confirms them. */
const pendingChoices = new Map<string, { value: string | boolean; request: number; tab: string }>();
let lastOptionRequest = 0;
function chooseOption(option: ChatOption, value: string | boolean) {
	// Requests stay ordered when a session moves to another webview.
	const request = lastOptionRequest = Math.max(Date.now(), lastOptionRequest + 1);
	pendingChoices.set(option.id, { value, request, tab: tabId });
	post({ type: 'setOption', id: option.id, value, request });
	updateMetadata(metadata);
	updateComposer();
}
function confirmChoices(data: { tabId?: string; optionRequest?: number }) {
	for (const [id, choice] of pendingChoices) {
		if (choice.tab !== tabId || (choice.tab === data.tabId && choice.request <= (data.optionRequest ?? 0))) { pendingChoices.delete(id); }
	}
}
function shownOptions(options: ChatOption[]) {
	return options.map(option => {
		const choice = pendingChoices.get(option.id);
		return choice && choice.tab === tabId ? { ...option, current: choice.value } : option;
	});
}

function choiceButtons(option: ChatOption, trigger: HTMLElement) {
	return option.choices.map(choice => {
		const button = document.createElement('button');
		button.type = 'button';
		button.textContent = choice.name;
		if (choice.description) { button.title = choice.description; }
		button.setAttribute('aria-pressed', String(choice.value === option.current));
		button.addEventListener('click', () => {
			chooseOption(option, choice.value);
			if (choicePanel.contains(button)) {
				closeChoices();
				element('model-panel').focus();
			} else {
				showPanel();
				trigger.focus();
			}
		});
		return button;
	});
}

function closeChoices() {
	choicePanel.hidden = true;
	choiceTrigger?.setAttribute('aria-expanded', 'false');
	choiceTrigger?.classList.remove('choice-anchor');
	choiceTrigger = undefined;
}

function updateMetadata(data: SessionMetadata) {
	const commandsChanged = metadata.commands !== data.commands && JSON.stringify(metadata.commands) !== JSON.stringify(data.commands);
	if (metadata.cwd !== data.cwd) { composerGit.render(); }
	metadata = data;
	element('git').classList.toggle('isolated', !!data.worktree);
	element('git').hidden = !trusted || data.worktree === 'discarded';
	element('worktree-actions').hidden = !data.worktree || data.worktree === 'discarded';
	const apply = element('worktree-actions').querySelector<HTMLButtonElement>('[data-tree=apply]')!;
	apply.hidden = data.worktree !== 'active';
	updateWorktreeActions();
	if (commandsChanged && !suggestions.hidden && input.textContent.startsWith('/')) { suggest(); }
	const { connected, configuring } = data;
	const options = shownOptions(data.options);
	const changing = pendingChoices.size > 0;
	const model = options.find(option => option.kind === 'model');
	const modelLabel = model?.choices.find(choice => choice.value === model.current)?.name ?? (typeof model?.current === 'string' ? model.current : 'Model');
	const warning = element<HTMLDetailsElement>('resume-warning');
	const mismatch = data.recordedModel && model && model.current !== data.recordedModel && connected && !configuring && !changing;
	warning.hidden = !mismatch;
	if (!mismatch) { warning.open = false; }
	element('resume-warning-detail').textContent = mismatch ? `This session used ${data.recordedModel}. Current model: ${modelLabel}.` : '';
	element('model-name').textContent = modelLabel;
	modelButton.title = modelLabel + ' · Model settings';
	// Keep menu focus when unrelated metadata changes.
	const key = JSON.stringify(options);
	if (key !== renderedOptions) {
		renderedOptions = key;
		closeChoices();
		optionRows.replaceChildren();
		const mode = options.find(item => item.kind === 'mode');
		modeButton.textContent = mode?.choices.find(choice => choice.value === mode.current)?.name ?? 'Mode';
		element('mode-options').replaceChildren(...(mode ? choiceButtons(mode, modeButton) : []));
		for (const kind of ['model', 'reasoning', 'fast']) {
			const option = options.find(item => item.kind === kind);
			if (!option) { continue; }
			const isSwitch = typeof option.current === 'boolean' || (kind === 'fast' && ['on', 'off'].every(value => option.choices.some(choice => choice.value === value)));
			if (!isSwitch) {
				const list = document.createElement('div');
				list.className = 'model-list menu-choices';
				list.setAttribute('role', 'group');
				list.setAttribute('aria-label', option.kind);
				if (kind === 'model') {
					list.append(...choiceButtons(option, modelButton));
					optionRows.append(list);
				} else {
					const row = document.createElement('button');
					row.type = 'button';
					row.className = 'option-row';
					row.setAttribute('aria-controls', 'choice-panel');
					row.setAttribute('aria-expanded', 'false');
					const value = document.createElement('span');
					value.textContent = (option.choices.find(c => c.value === option.current)?.name ?? '') + ' ›';
					row.append(kind === 'reasoning' ? 'Reasoning' : 'Fast mode', value);
					row.addEventListener('click', () => {
						const opening = choiceTrigger !== row;
						closeChoices();
						if (!opening) { return; }
						choiceTrigger = row;
						row.classList.add('choice-anchor');
						row.setAttribute('aria-expanded', 'true');
						choicePanel.setAttribute('aria-label', kind === 'reasoning' ? 'Reasoning' : 'Fast mode');
						choicePanel.replaceChildren(...choiceButtons(option, modelButton));
						choicePanel.hidden = false;
						choicePanel.querySelector<HTMLElement>('button[aria-pressed=true]')?.focus();
					});
					optionRows.append(row);
				}
				continue;
			}
			const label = document.createElement('label');
			label.textContent = kind === 'reasoning' ? 'Reasoning' : 'Fast mode';
			label.title = option.description ?? '';
			const control = document.createElement('input');
			control.type = 'checkbox';
			control.checked = option.current === true || option.current === 'on';
			control.setAttribute('role', 'switch');
			control.setAttribute('aria-label', label.textContent);
			control.addEventListener('change', () => {
				const value = typeof option.current === 'boolean' ? control.checked : control.checked ? 'on' : 'off';
				chooseOption(option, value);
			});
			label.append(control);
			optionRows.append(label);
		}
	}
	for (const field of Array.from(document.querySelectorAll<HTMLInputElement | HTMLButtonElement>('#model-options :is(input, button), #mode-options button, #choice-panel button'))) {
		// Changes made while another is applied are queued by the session.
		field.disabled = busy || (configuring && !connected);
	}
	const note = element('option-note');
	note.textContent = configuring && !options.length ? 'Loading settings…' : !allowed || !trusted ? 'Enable the agent in a trusted workspace to see its options.'
		: !connected ? 'Open model settings to connect to the agent.' : !options.length ? 'This session has no model options.' : '';
	if (!configuring && document.activeElement === element('model-panel')) {
		optionRows.querySelector<HTMLButtonElement>('.option-row')?.focus();
	}
	note.hidden = !note.textContent;
	const modeNote = element('mode-note');
	modeNote.textContent = configuring && !options.length ? 'Loading modes…' : !allowed || !trusted ? 'Enable the agent in a trusted workspace.'
		: connected && !options.some(o => o.kind === 'mode') ? 'This agent exposes no session modes.' : '';
	modeNote.hidden = !modeNote.textContent;
	workspaceControls.render(data);
}

function beginConfiguration() {
	updateMetadata({ ...metadata, configuring: true });
	updateComposer();
}

type SessionChoice = { id: string; label: string; detail?: string; cwd?: string; agent?: string; updatedAt?: string; active?: boolean };
const composerGit = createGitIndicator();
const isolation = element<HTMLSelectElement>('isolation');
const sessionTools = createSessionTools();
const agentDraft = createAgentDraft();
const comparison = createComparison();
const workspaceControls = createWorkspaceControls();
const sessionMenu = element('session-menu');
const historySearch = element<HTMLInputElement>('history-search');
let menuKind: 'new' | 'history' = 'new';
let historyRequest = 0;
const historyStatus = element('history-status');
let sessionChoices: SessionChoice[] = [];

function sessionLogo(button: HTMLButtonElement, agent: string) {
	button.dataset.agent = agent;
	const logo = document.createElement('span');
	logo.className = 'agent-icon';
	logo.setAttribute('aria-hidden', 'true');
	button.append(logo);
}

function sessionDate(value?: string) {
	const date = new Date(value ?? '');
	if (!Number.isFinite(date.getTime())) { return { group: 'Other sessions', age: '' }; }
	const today = new Date();
	const day = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate());
	const days = Math.max(0, (day(today) - day(date)) / 86400000);
	const minutes = Math.max(0, Math.floor((today.getTime() - date.getTime()) / 60000));
	const age = days ? days + 'd' : minutes >= 60 ? Math.floor(minutes / 60) + 'h' : minutes ? minutes + 'm' : 'Now';
	return { group: days === 0 ? 'Today' : days === 1 ? 'Yesterday' : days < 7 ? 'Last 7 Days' : 'Earlier', age };
}

const sessionsSidebar = element('sessions-sidebar');
const sidebarSearch = element<HTMLInputElement>('sidebar-search');
let sidebarChoices: SessionChoice[] = [];
let sidebarRequest = 0;
let sidebarPending = false;
let sidebarRefreshTimer: number | undefined;
const choiceContent = new WeakMap<HTMLButtonElement, string>();

function refreshSidebar(render = false) {
	if (!sessionsSidebar.hidden) {
		if (render) {
			if (!sidebarChoices.length) { element('sidebar-status').dataset.status = 'Loading sessions…'; }
			renderSessionChoices(true);
		}
		sidebarPending = true;
		post({ type: 'listHistory', sidebar: true, request: ++sidebarRequest });
	}
}

function renderSessionChoices(sidebar = false) {
	const list = element(sidebar ? 'sidebar-choices' : 'session-choices');
	const query = (sidebar ? sidebarSearch : historySearch).value.toLowerCase().trim();
	const focused = list.contains(document.activeElement) ? document.activeElement as HTMLElement : undefined;
	const previous = new Map(Array.from(list.children, child => [(child as HTMLElement).dataset.key, child as HTMLElement]));
	let position = 0;
	const place = (node: HTMLElement, key: string) => {
		previous.delete(key);
		node.dataset.key = key;
		if (list.children[position] !== node) { list.insertBefore(node, list.children[position] ?? null); }
		position++;
	};
	let group = '';
	for (const item of sidebar ? sidebarChoices : sessionChoices) {
		if (!(item.label + ' ' + (item.detail ?? '') + ' ' + (item.cwd ?? '')).toLowerCase().includes(query)) { continue; }
		const date = sessionDate(item.updatedAt);
		const starting = !sidebar && menuKind === 'new';
		const section = starting ? '' : date.group;
		if (section && section !== group) {
			group = section;
			const key = 'group:' + group;
			const heading = previous.get(key) ?? document.createElement('h3');
			if (heading.textContent !== group) { heading.textContent = group; }
			place(heading, key);
		}
		const key = 'choice:' + item.id;
		let button = previous.get(key) as HTMLButtonElement | undefined;
		if (!button) {
			button = document.createElement('button');
			button.dataset.choice = item.id;
			button.addEventListener('click', () => {
				if (!sidebar) {
					sessionMenu.hidden = true;
					element('home-new').setAttribute('aria-expanded', 'false');
				}
				post(starting ? { type: 'newSession', id: item.id, isolation: isolation.value }
					: { type: 'openHistory', sidebar, id: item.id });
			});
		}
		const note = starting ? '' : date.age;
		const content = JSON.stringify([item.agent, item.label, item.detail, item.cwd, note]);
		if (choiceContent.get(button) !== content) {
			button.replaceChildren();
			sessionLogo(button, item.agent ?? item.id);
			const label = document.createElement('span');
			label.textContent = item.label;
			button.append(label);
			button.title = [item.detail, item.label, item.cwd].filter(Boolean).join('\n');
			button.setAttribute('aria-label', [item.detail, item.label, starting ? '' : date.age].filter(Boolean).join(' · '));
			if (item.detail) {
				const detail = document.createElement('small');
				detail.textContent = note;
				button.append(detail);
			}
			choiceContent.set(button, content);
		}
		if (item.active) { button.setAttribute('aria-current', 'true'); } else { button.removeAttribute('aria-current'); }
		place(button, key);
	}
	for (const node of previous.values()) { node.remove(); }
	if (focused?.isConnected && document.activeElement !== focused) { focused.focus({ preventScroll: true }); }
	if (sidebar) {
		const status = element('sidebar-status');
		const text = status.dataset.status || (position ? '' : 'No sessions found.');
		if (status.textContent !== text) { status.textContent = text; }
	} else { element('no-matches').hidden = !!position || !!historyStatus.textContent; }
}

historySearch.addEventListener('input', () => renderSessionChoices());
sidebarSearch.addEventListener('input', () => renderSessionChoices(true));
element('history-close').addEventListener('click', () => {
	showPanel();
	(tabId ? input : element('home-new')).focus();
});
document.addEventListener('keydown', event => {
	const panel = event.target instanceof Element ? event.target.closest('.popover') : null;
	if (!panel || event.target instanceof HTMLSelectElement || panel.id === 'session-actions' || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) { return; }
	if (event.target === historySearch && (event.key === 'Home' || event.key === 'End')) { return; }
	const items = Array.from(panel.querySelectorAll<HTMLElement>('button:enabled, summary, input:enabled, select:enabled')).filter(el => el.checkVisibility());
	if (!items.length) { return; }
	const index = items.indexOf(document.activeElement as HTMLElement);
	const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
		: (index + (event.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length;
	event.preventDefault();
	items[next].focus();
});

function showPanel(which?: 'model' | 'context' | 'mode') {
	composerGit.close();
	sessionTools.close();
	hideSuggestions();
	if (!sessionMenu.hidden) { post({ type: menuKind === 'history' ? 'endHistory' : 'endNewSession' }); }
	sessionMenu.hidden = true;
	element('home-new').setAttribute('aria-expanded', 'false');
	closeChoices();
	for (const id of ['model', 'context', 'mode']) {
		element(id + '-panel').hidden = id !== which;
		element(id).setAttribute('aria-expanded', String(id === which));
	}
}

function updateSessionLocation(project?: string, gitKind?: string) {
	element('session-location').title = project ?? worktreeRequirement(gitKind);
	isolation.disabled = !project;
	// Never turn an isolated selection into a shared chat behind the user's back.
	if (!project && isolation.value !== 'shared') { showPanel(); }
}

function updateWorktreeActions() {
	for (const item of element('answers').querySelectorAll<HTMLButtonElement>('.answer-changes button, .discard-answer')) {
		item.disabled = !!worktreeBlock;
	}
	for (const item of element('worktree-actions').querySelectorAll<HTMLButtonElement>('[data-tree]')) {
		const changesFiles = item.dataset.tree === 'apply' || item.dataset.tree === 'discard';
		item.disabled = !!worktreeBlock || (changesFiles && (busy || metadata.activeChildren || metadata.configuring || starting.has(tabId)));
		item.title = worktreeBlock;
	}
}

function createGitIndicator() {
	const trigger = element('git');
	const panel = element('git-panel');
	const actions = element('git-actions');
	const details = element('git-details');
	let rendered = '';
	let hideTimer: number | undefined;

	function close() {
		window.clearTimeout(hideTimer);
		if (!actions.hidden) {
			if (panel.contains(document.activeElement)) { trigger.focus(); }
			actions.hidden = true;
			panel.setAttribute('role', 'tooltip');
			panel.removeAttribute('aria-labelledby');
			trigger.setAttribute('aria-expanded', 'false');
		}
		panel.hidden = true;
	}

	function preview() {
		if (trigger.matches(':disabled') || document.querySelector('.popover:not([hidden], [role=tooltip])')) { return; }
		panel.hidden = false;
	}
	trigger.addEventListener('mouseenter', preview);
	trigger.addEventListener('focus', preview);
	for (const node of [trigger, panel]) {
		node.addEventListener('mouseleave', () => {
			// Allow the pointer to cross the gap to read or scroll the tooltip.
			hideTimer = window.setTimeout(() => {
				if (actions.hidden && !panel.matches(':hover') && !trigger.matches(':hover, :focus-visible')) { close(); }
			}, 150);
		});
		node.addEventListener('focusout', event => {
			const next = event.relatedTarget;
			if (!(next instanceof Node) || (!panel.contains(next) && !trigger.contains(next))) { close(); }
		});
	}
	window.addEventListener('blur', close);
	document.addEventListener('keydown', event => {
		if (event.key === 'Escape' && !panel.hidden) { close(); }
	});
	trigger.addEventListener('click', () => {
		if (!actions.hidden) { close(); return; }
		showPanel();
		panel.setAttribute('role', 'dialog');
		panel.setAttribute('aria-labelledby', 'git-title');
		trigger.setAttribute('aria-expanded', 'true');
		panel.hidden = actions.hidden = false;
		actions.querySelector<HTMLButtonElement>(element('worktree-actions').hidden || worktreeBlock ? '#git-refresh' : '[data-tree=diff]')?.focus();
	});
	element('git-refresh').addEventListener('click', () => post({ type: 'refreshGit' }));
	element('git-init').addEventListener('click', () => {
		close();
		post({ type: 'initGit' });
	});
	window.addEventListener('focus', () => { if (tabId) { post({ type: 'refreshGit' }); } });
	for (const button of actions.querySelectorAll<HTMLButtonElement>('button[data-tree]')) {
		button.addEventListener('click', () => {
			close();
			post({ type: 'worktree', action: button.dataset.tree });
		});
	}

	return {
		close,
		render(git?: import('../gitState').GitState, cwd?: string, canInit = false, canIsolate = false) {
			const key = JSON.stringify([git, cwd, canInit, canIsolate, metadata.worktree, metadata.workspace]);
			if (key === rendered) { return; }
			rendered = key;
			worktreeBlock = !git ? checkingGit : git.kind === 'repo' && canIsolate ? '' : worktreeRequirement(git.kind);
			updateWorktreeActions();
			trigger.toggleAttribute('disabled', !git);
			element('git-init').hidden = git?.kind !== 'none' || !canInit || !!metadata.worktree;
			if (!git || trigger.hidden) {
				close();
				details.replaceChildren();
				delete trigger.dataset.kind;
				trigger.setAttribute('aria-label', 'Checking Git status…');
				return;
			}
			trigger.dataset.kind = git.kind;
			const title = git.kind === 'repo'
				? metadata.worktree ? 'Worktree · ' + metadata.workspace + ' · ' + git.branch : 'Git: ' + git.branch + ' · ' + git.root
				: git.kind === 'no-commit' ? 'Git repository has no commits'
					: git.kind === 'none' ? 'Git is off for this folder' : 'Git is unavailable';
			trigger.setAttribute('aria-label', title);
			const heading = chatLabel('h2', title);
			heading.id = 'git-title';
			if (metadata.worktree && cwd) { heading.title = cwd; }
			details.replaceChildren(heading);
			if (git.reason) { details.append(chatLabel('p', git.reason)); }
			if (git.kind !== 'repo' && cwd) { details.append(chatLabel('p', cwd, 'git-path')); }
		},
	};
}

function openSettingsMenu(id: 'model' | 'mode') {
	const opening = element(id + '-panel').hidden;
	showPanel(opening ? id : undefined);
	if (opening && allowed && trusted && !busy && !metadata.connected && !metadata.configuring) {
		beginConfiguration();
		post({ type: 'options' });
	}
}
modelButton.addEventListener('click', () => openSettingsMenu('model'));
modeButton.addEventListener('click', () => openSettingsMenu('mode'));
window.addEventListener('blur', () => {
	if (!element('model-panel').hidden || !contextPanel.hidden) { showPanel(); }
});
contextButton.addEventListener('click', event => {
	const opening = contextPanel.hidden && element('session-actions').hidden;
	showPanel(opening ? 'context' : undefined);
	// Keyboard activation reports no clicks; move focus into the menu so arrow keys work.
	if (opening && !event.detail) { contextPanel.querySelector<HTMLButtonElement>('button:enabled')?.focus(); }
});
/** Types a suggestion trigger where the caret was, so the composer offers files or commands. */
function insertTrigger(trigger: '@' | '/') {
	if (trigger === '/') {
		// Commands are only recognized at the start of the message.
		const start = document.createRange();
		start.setStart(input, 0);
		placeRange(input, start);
	} else {
		placeRange(input, lastCaret);
	}
	const caret = currentRange(input);
	let previous: string | undefined;
	if (caret) {
		// The caret can sit on the input itself rather than in a text node.
		const before = document.createRange();
		before.setStart(input, 0);
		before.setEnd(caret.startContainer, caret.startOffset);
		previous = before.toString().at(-1);
	}
	document.execCommand('insertText', false, trigger === '@' && previous && !/\s/.test(previous) ? ' @' : trigger);
}
for (const item of contextPanel.querySelectorAll<HTMLButtonElement>('button[data-add]')) {
	item.addEventListener('click', () => {
		showPanel();
		const action = item.dataset.add;
		if (action === 'image') { element('image-picker').click(); }
		else if (action === 'attach' || action === 'folder') { requestResources({ type: 'attach', folder: action === 'folder' }); }
		else { insertTrigger(action === 'mention' ? '@' : '/'); }
	});
}
document.addEventListener('pointerdown', event => {
	if (!(event.target instanceof Element) || event.target.closest('.popover, #model, #mode, #folder, #context, #git, #home-new')) { return; }
	if (input.contains(event.target) && element('model-panel').hidden && element('mode-panel').hidden) { return; }
	showPanel();
}, true);
const mac = navigator.userAgent.includes('Mac');
document.addEventListener('keydown', event => {
	// Cmd+L or Ctrl+L shows the chat from an editor and hides it again from here.
	// The physical key works with any input source, such as Korean.
	if (event.code === 'KeyL' && (mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey) && !event.altKey && !event.shiftKey) {
		event.preventDefault();
		post({ type: 'toggleChat' });
		return;
	}
	if (event.key === 'Escape') {
		if (!choicePanel.hidden) { choiceTrigger?.focus(); closeChoices(); return; }
		if (!sessionMenu.hidden) { showPanel(); if (tabId) { input.focus(); } else { element('home-new').focus(); } return; }
		const trigger = !element('mode-panel').hidden ? modeButton : !element('model-panel').hidden ? modelButton : !element('context-panel').hidden ? contextButton : undefined;
		if (trigger) { showPanel(); trigger.focus(); }
	}
});

const defaultPlaceholder = input.getAttribute('aria-placeholder')!;
const composerPlaceholder = document.querySelector<HTMLElement>('.composer-placeholder')!;
function updateComposer() {
	const locked = metadata.locked;
	const multiple = agentDraft.targets;
	const startingChats = starting.has(tabId);
	const blocked = !!(multiple || metadata.worktree) && !!worktreeBlock;
	contextButton.disabled = startingChats;
	element<HTMLButtonElement>('recipients').disabled = startingChats || blocked;
	for (const button of document.querySelectorAll<HTMLButtonElement>('.draft-extra .icon-button')) { button.disabled = startingChats; }
	element('transfer-draft').querySelector('textarea')!.readOnly = startingChats || !!locked;
	input.contentEditable = loaded && !locked && !startingChats ? 'plaintext-only' : 'false';
	const hasDraft = !!(attachedImages.length || input.textContent.trim());
	send.hidden = busy && !hasDraft;
	const action = multiple ? 'Ask ' + multiple.agents.length + ' agents' : busy ? 'Queue message' : 'Send message';
	send.title = blocked ? worktreeBlock : action + ' (Enter)';
	send.setAttribute('aria-label', action);
	const hint = locked || (blocked && worktreeBlock !== checkingGit ? worktreeBlock : multiple ? 'Ask the same question in separate worktrees…' : busy ? 'Queue a follow-up…' : defaultPlaceholder);
	input.setAttribute('aria-placeholder', hint);
	composerPlaceholder.textContent = hint;
	composerPlaceholder.hidden = readDraft(input).length > 0;
	// Messages sent during an option change wait for it in the session.
	send.disabled = startingChats || blocked || !!multiple && (busy || !!metadata.activeChildren || metadata.configuring) || !!locked || readingImages || connectionIssue === 'setup' || !allowed || !trusted || (!attachedImages.length && !input.textContent.trim()) || !loaded;
	for (const item of contextPanel.querySelectorAll<HTMLButtonElement>('button[data-add]')) {
		item.disabled = !!locked || !allowed || !trusted || !loaded || (item.dataset.add === 'image' && readingImages);
	}
	stopButton.hidden = !busy;
	modeButton.hidden = modelButton.hidden = !!multiple || !!locked;
	modeButton.disabled = modelButton.disabled = startingChats || blocked || !allowed || !trusted || connectionIssue === 'setup';
}

/** While the agent waits on the user, the status line says so instead of disappearing. */
function renderStatus(status: string, activity?: string) {
	const request = element('agent-request');
	const waiting = request.hidden ? undefined : request.dataset.kind === 'permission' ? 'Waiting for your approval' : 'Waiting for your answer';
	const text = waiting ?? activity ?? status;
	statusLabel.hidden = !text;
	if (statusLabel.firstElementChild!.textContent !== text) { statusLabel.firstElementChild!.textContent = text; }
	statusLabel.classList.toggle('working', !!activity || !!waiting);
	statusLabel.classList.toggle('waiting', !!waiting);
	statusLabel.title = waiting ? 'Show the request' : '';
}

statusLabel.addEventListener('click', () => {
	const request = element('agent-request');
	if (!statusLabel.classList.contains('waiting') || request.hidden) { return; }
	request.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
	request.querySelector<HTMLElement>('.decision-actions button, .decision-actions summary, input')?.focus({ preventScroll: true });
});

function renderSetup(status: string, location: string, activity?: string) {
	const setup = element('setup');
	setup.hidden = trusted && allowed && !connectionIssue;
	renderStatus(setup.hidden ? status : '', setup.hidden ? activity : undefined);
	if (setup.hidden) { return; }
	const title = !trusted ? 'Workspace trust required' : !allowed || connectionIssue === 'setup'
		? 'Set up ' + agentName : 'Couldn’t connect to ' + agentName;
	element('setup-title').textContent = title;
	element('setup-text').textContent = !trusted ? 'Trust this workspace to use agent chat.' : !allowed
		? 'Enable the agent ' + location + ' to start chatting.' : status;
	element('configure').textContent = trusted ? 'Open Otrion Settings' : 'Manage workspace trust';
	element('retry-connection').hidden = !trusted || !allowed || !connectionIssue || busy || metadata.configuring;
	setup.classList.toggle('retry-first', connectionIssue === 'connection' && trusted && allowed);
}

function renderImageStrip() {
	const strip = element('attached-images');
	const previews = attachedImages.map(image => ({ label: image.name, image: 'data:' + image.mimeType + ';base64,' + image.data }));
	strip.hidden = !previews.length;
	strip.replaceChildren(...previews.map((image, index) => {
		const item = document.createElement('div');
		item.className = 'attached-image';
		const remove = document.createElement('button');
		remove.type = 'button';
		remove.className = 'remove-image';
		remove.title = 'Remove ' + image.label;
		remove.setAttribute('aria-label', remove.title);
		remove.textContent = '×';
		remove.addEventListener('click', event => {
			attachedImages.splice(index, 1);
			renderImageStrip();
			saveDraft();
			const nextThumbnail = strip.children[Math.min(index, attachedImages.length - 1)]?.querySelector('button');
			if (!event.detail && nextThumbnail) { nextThumbnail.focus(); }
			else { placeRange(input, lastCaret); }
		});
		item.append(imageThumbnail(previews, index), remove);
		return item;
	}));
}

function renderDraft(draft: Draft) {
	agentDraft.restore(draft);
	attachedImages = [];
	input.replaceChildren();
	if (typeof draft === 'string') { input.textContent = draft; }
	else {
		for (const part of draft) {
			if (part.type === 'image') { attachedImages.push(part); }
			else if (part.type === 'text' || part.type === 'resource_link') { input.append(part.type === 'text' ? part.text : resourceChip(part)); }
		}
	}
	renderImageStrip();
}

function composerDraft() {
	return [...agentDraft.parts(), ...attachedImages, ...readDraft(input)];
}

function saveDraft() {
	if (tabId) {
		drafts[tabId] = composerDraft();
		api.setState({ drafts });
		post({ type: 'draft', parts: drafts[tabId] });
	}
	updateComposer();
}

const suggestions = element('suggestions');
let suggestionRequest = 0;
let suggestionIndex = 0;
let searchTimer: number | undefined;
let suggestionRange: Range | undefined;
let lastCaret: Range | undefined;
/** A session that opens for selections added from an editor, so its composer takes focus. */
let focusTab: string | undefined;
let insertionId = 0;
const insertions = new Map<number, { tab: string; range: Range | undefined; before: DraftPart[]; after: DraftPart[] }>();
document.addEventListener('selectionchange', () => {
	const range = currentRange(input);
	if (range) { lastCaret = range; }
});
function requestResources(message: object) {
	const range = currentRange(input) ?? lastCaret;
	const before = document.createRange();
	const after = document.createRange();
	before.selectNodeContents(input);
	after.selectNodeContents(input);
	if (range && input.contains(range.commonAncestorContainer)) {
		before.setEnd(range.startContainer, range.startOffset);
		after.setStart(range.endContainer, range.endOffset);
	} else { after.collapse(false); }
	const request = ++insertionId;
	insertions.set(request, { tab: tabId, range, before: readDraft(before.cloneContents()), after: readDraft(after.cloneContents()) });
	post({ ...message, request });
}
type Suggestion = { label: string; description?: string; uri?: string; action?: string };
let choices: Suggestion[] = [];

function hideSuggestions() {
	clearTimeout(searchTimer);
	suggestionRequest++;
	suggestions.hidden = true;
	suggestions.replaceChildren();
	choices = [];
	input.removeAttribute('aria-activedescendant');
}

function highlight(index: number) {
	suggestionIndex = index;
	for (const [i, row] of Array.from(suggestions.children).entries()) {
		row.setAttribute('aria-selected', String(i === index));
	}
	const active = suggestions.children[index];
	if (active) {
		input.setAttribute('aria-activedescendant', active.id);
		active.scrollIntoView({ block: 'nearest' });
	}
}

function selectSuggestion(choice: Suggestion) {
	const replacement = choice.uri || choice.action ? '' : '/' + choice.label + ' ';
	placeRange(input, suggestionRange);
	if (choice.uri) {
		const components = choice.label.split('/').filter(Boolean);
		insertChips(input, [{ type: 'resource_link', uri: choice.uri, name: components.at(-1) ?? choice.label, folder: choice.label.endsWith('/') }], suggestionRange);
	} else if (replacement) { document.execCommand('insertText', false, replacement); }
	else { document.execCommand('delete'); }
	hideSuggestions();
	saveDraft();
	input.focus();
	if (choice.action === 'image') { element('image-picker').click(); }
	else if (choice.action === 'attach' || choice.action === 'folder') { requestResources({ type: 'attach', folder: choice.action === 'folder' }); }
	else if (choice.action === 'mode' || choice.action === 'model') { openSettingsMenu(choice.action); }
}

function renderSuggestions(items: Suggestion[], empty: string) {
	choices = items;
	suggestions.replaceChildren();
	for (const [i, choice] of items.entries()) {
		const button = document.createElement('button');
		button.id = 'suggestion-' + i;
		button.tabIndex = -1;
		button.setAttribute('role', 'option');
		button.textContent = choice.uri ? choice.label : '/' + choice.label;
		button.title = choice.description ?? choice.label;
		if (choice.description) {
			const detail = document.createElement('small');
			detail.textContent = choice.description;
			button.append(detail);
		}
		button.addEventListener('mousedown', e => e.preventDefault());
		button.addEventListener('click', () => selectSuggestion(choice));
		suggestions.append(button);
	}
	if (!items.length) { suggestions.textContent = empty; }
	suggestions.hidden = false;
	highlight(0);
}

function commandChoices(query: string) {
	const commands: Suggestion[] = [...(metadata.commands ?? [])].map(c => ({ label: c.name, description: c.description }));
	for (const [action, description] of [['image', 'Add images from this device'], ['attach', 'Attach files'], ['folder', 'Attach folders'], ['mode', 'Choose agent mode'], ['model', 'Choose model']]) {
		if (!commands.some(c => c.label === action)) { commands.push({ label: action, action, description }); }
	}
	return commands.filter(c => c.label.toLowerCase().startsWith(query.toLowerCase()));
}

function suggest() {
	hideSuggestions();
	const caret = currentRange(input);
	if (!tabId || !allowed || !trusted || !caret?.collapsed || caret.startContainer.nodeType !== Node.TEXT_NODE) { return; }
	const node = caret.startContainer;
	const value = node.textContent ?? '';
	const before = value.slice(0, caret.startOffset);
	const mention = /(?:^|\s)@([^\s@]*)$/.exec(before);
	const slash = /^\/([^\s/]*)$/.exec(before);
	if (!mention && (!slash || input.firstChild !== node)) { return; }
	const query = (mention ?? slash)![1];
	suggestionRange = document.createRange();
	suggestionRange.setStart(node, before.length - query.length - 1);
	suggestionRange.setEnd(node, caret.endOffset + (/^[^\s]*/.exec(value.slice(caret.endOffset))?.[0].length ?? 0));
	if (mention) {
		const request = suggestionRequest;
		renderSuggestions([], 'Searching files and folders…');
		searchTimer = window.setTimeout(() => post({ type: 'findContext', query, request }), 90);
	} else {
		renderSuggestions(commandChoices(query), 'No matching commands');
	}
}

let recentRequest = 0;
element('home-settings').addEventListener('click', () => post({ type: 'settings' }));
element('home-new').addEventListener('click', () => post({ type: 'chooseAgent' }));

for (const button of document.querySelectorAll<HTMLButtonElement>('.agent-settings-link')) {
	button.addEventListener('click', () => post({ type: 'settings', target: button.dataset.target }));
}
function historySettings(id: string, target?: string) {
	const button = element(id);
	button.hidden = !target;
	button.dataset.target = target ?? '';
}

function renderRecent(items: SessionChoice[], status: string, settingsTarget?: string) {
	historySettings('recent-settings', settingsTarget);
	const list = element('recent-list');
	const focused = (document.activeElement as HTMLElement | null)?.dataset.recent;
	list.replaceChildren();
	for (const item of items) {
		const row = document.createElement('button');
		row.type = 'button';
		row.dataset.recent = item.id;
		const title = document.createElement('span');
		title.textContent = item.label;
		const detail = document.createElement('small');
		detail.textContent = [item.detail, item.cwd?.split(/[\\/]/).filter(Boolean).at(-1)].filter(Boolean).join(' · ');
		row.title = [item.label, item.cwd].filter(Boolean).join('\n');
		if (item.agent) { sessionLogo(row, item.agent); }
		row.append(title, detail);
		row.addEventListener('click', () => post({ type: 'openHistory', home: true, id: item.id }));
		list.append(row);
		if (focused === item.id) { row.focus(); }
	}
	element('recent-status').textContent = status || (items.length ? '' : 'No recent conversations.');
}

function renderQueue(items: { id: string; label: string }[], canSteer: boolean, delivering: boolean, error: string) {
	const panel = element('follow-ups');
	panel.hidden = !items.length;
	element('queue-count').textContent = items.length + ' queued';
	element('queue-error').textContent = error;
	const list = element('queue-list');
	list.replaceChildren(...items.map(item => {
		const row = document.createElement('div');
		row.className = 'queued-message';
		const label = document.createElement('span');
		label.textContent = label.title = item.label;
		const deliver = document.createElement('button');
		deliver.type = 'button';
		deliver.textContent = busy ? 'Steer now' : 'Send now';
		deliver.title = busy ? 'Add to the current turn' : 'Send this message';
		deliver.disabled = delivering || !trusted || !allowed || metadata.configuring || (busy && !canSteer);
		if (busy && !canSteer) { deliver.title = 'Waiting for the next turn'; }
		deliver.onclick = () => post({ type: 'sendQueued', id: item.id });
		const remove = document.createElement('button');
		remove.type = 'button';
		remove.textContent = '×';
		remove.title = 'Remove queued message';
		remove.setAttribute('aria-label', remove.title);
		remove.disabled = delivering;
		remove.onclick = () => post({ type: 'discardQueued', id: item.id });
		row.append(label, deliver, remove);
		return row;
	}));
}

const nearEnd = () => thread.scrollHeight - thread.clientHeight - thread.scrollTop < 48;

type TranscriptUpdate = { full: true; version: number; messages: TranscriptRow[] }
	| { full: false; base: number; version: number; length: number; rows: { index: number; message: TranscriptRow }[] };
/** The transcript version shown in `messages`, or undefined while waiting for a full copy. */
let transcriptVersion: number | undefined;
let resyncing = false;
function requestTranscript(tab: string) {
	transcriptVersion = undefined;
	if (!resyncing) {
		resyncing = true;
		api.postMessage({ type: 'resync', tabId: tab });
	}
}
function applyTranscript(tab: string, update: TranscriptUpdate | undefined) {
	if (!update) {
		// A webview that has no copy of this transcript cannot use an unchanged one.
		if (transcriptVersion === undefined) { requestTranscript(tab); }
		return;
	}
	if (update.full) {
		trimTranscript(update.messages.length);
		update.messages.forEach((message, index) => renderTranscriptRow(index, message));
		resyncing = false;
	} else if (update.base === transcriptVersion) {
		trimTranscript(update.length);
		for (const { index, message } of update.rows) { renderTranscriptRow(index, message); }
	} else {
		// An update was missed. Ask once for a full copy and ignore updates until it arrives.
		requestTranscript(tab);
		return;
	}
	transcriptVersion = update.version;
}
window.addEventListener('message', ({ data, origin }) => {
	// Only the webview host can update chat state. Sandboxed frames have an opaque origin.
	if (origin !== window.origin) { return; }
	if (data.type === 'empty' || data.type === 'state') {
		element('chat-loading').hidden = true;
		thread.hidden = false;
	}
	if (data.type === 'copied') {
		confirmCopy(data.request);
	} else if (data.type === 'refreshIcons') {
		input.querySelectorAll<HTMLElement>('.resource-chip').forEach(requestChipIcon);
		messages.querySelectorAll<HTMLElement>('.resource-chip').forEach(requestChipIcon);
		messages.querySelectorAll<HTMLElement>('.edit-file-icon').forEach(requestEditIcon);
	} else if (data.type === 'fileIcon' && Number.isSafeInteger(data.request)) {
		const img = document.querySelector<HTMLImageElement>(`[data-icon-request="${data.request}"] > img`);
		if (img) {
			img.hidden = !data.src;
			if (data.src) { img.src = data.src; }
		}
	} else if (data.type === 'resourceDrag') {
		element('agent-drop').hidden = !(data.over && tabId && trusted && allowed);
	} else if (data.type === 'droppedResources') {
		element('agent-drop').hidden = true;
		if (tabId && trusted && allowed) { requestResources({ type: 'addResources', uris: data.uris }); }
	} else if (data.type === 'insertResources') {
		const target = insertions.get(data.request);
		insertions.delete(data.request);
		if (!target || target.tab !== data.tabId || !data.parts.length) { return; }
		if (target.tab === tabId) {
			insertChips(input, data.parts, target.range);
			hideSuggestions();
			saveDraft();
		} else {
			const draft = drafts[target.tab];
			const extras = Array.isArray(draft) ? draft.filter(part => part.type !== 'text' && part.type !== 'resource_link') : [];
			drafts[target.tab] = [...extras, ...target.before, ...data.parts, ...target.after];
			api.setState({ drafts });
		}
	} else if (data.type === 'focusComposer') {
		const parts: InlineResource[] = data.parts;
		if (data.tabId && data.tabId !== tabId) {
			// The session opens next. Its draft holds the selections until then.
			if (parts.length) {
				const draft = drafts[data.tabId] ?? [];
				drafts[data.tabId] = [...typeof draft === 'string' ? [{ type: 'text', text: draft } as const].filter(part => part.text) : draft, ...parts];
				api.setState({ drafts });
			}
			focusTab = data.tabId;
			return;
		}
		showPanel();
		if (!tabId) {
			element('home-new').focus();
		} else if (parts.length) {
			insertChips(input, parts, lastCaret);
			hideSuggestions();
			saveDraft();
		} else {
			placeRange(input, lastCaret);
		}
	} else if (data.type === 'forgetDraft') {
		delete drafts[data.tabId];
		api.setState({ drafts });
	} else if (data.type === 'agents' && data.tabId === tabId) {
		sessionTools.agents(data.request, data.items);
	} else if (data.type === 'startChatsDone') {
		starting.delete(data.tabId);
		if (data.tabId === tabId) { updateComposer(); }
	} else if (data.type === 'comparisonSent') {
		starting.delete(data.tabId);
		delete drafts[data.tabId];
		api.setState({ drafts });
		if (data.tabId === tabId) { renderDraft(''); lastCaret = undefined; updateComposer(); }
	} else if (data.type === 'showComparison' && data.tabId === tabId) {
		comparison.show();
	} else if (data.type === 'answers' && data.tabId === tabId) {
		comparison.render(data.answers);
		updateWorktreeActions();
	} else if (data.type === 'restoreDraft') {
		if (data.tabId === tabId && !input.textContent && !attachedImages.length) {
			renderDraft(data.parts);
			saveDraft();
			if (data.focus) { placeRange(input); }
		} else if (data.tabId !== tabId && !drafts[data.tabId]?.length) {
			drafts[data.tabId] = data.parts;
			api.setState({ drafts });
		}
	} else if (data.type === 'contextMatches') {
		if (data.tabId === tabId && data.request === suggestionRequest) { renderSuggestions(data.items, 'No matching files or folders'); }
	} else if (data.type === 'toggleSessions') {
		sessionsSidebar.hidden = !sessionsSidebar.hidden;
		post({ type: 'sessionsSidebarVisible', open: !sessionsSidebar.hidden });
		if (sessionsSidebar.hidden) {
			window.clearInterval(sidebarRefreshTimer);
			post({ type: 'endHistory', sidebar: true });
			if (tabId) { input.focus(); }
		} else {
			showPanel();
			sidebarSearch.value = '';
			refreshSidebar(true);
			sidebarRefreshTimer = window.setInterval(() => {
				if (!document.hidden && !sidebarPending) { refreshSidebar(); }
			}, 60_000);
			sidebarSearch.focus();
		}
	} else if (data.type === 'historyPage' && data.sidebar) {
		if (!sessionsSidebar.hidden && data.request === sidebarRequest) {
			sidebarPending = false;
			sidebarChoices = data.items;
			element('sidebar-status').dataset.status = data.status;
			historySettings('sidebar-settings', data.settingsTarget);
			renderSessionChoices(true);
		}
	} else if (data.type === 'installedTools' && data.tabId === tabId) {
		sessionTools.installed(data.key, data.entries, data.warning);
	} else if (data.type === 'sessionActionResult' && data.tabId === tabId) {
		sessionTools.result(data);
	} else if (data.type === 'sessionLocation' && !sessionMenu.hidden && menuKind === 'new') {
		updateSessionLocation(data.project, data.gitKind);
	} else if (data.type === 'sessionMenu') {
		const dismiss = !sessionMenu.hidden && menuKind === data.menu && sessionMenu.classList.contains('from-home') === !!data.home;
		showPanel();
		if (dismiss) { return; }
		menuKind = data.menu;
		sessionChoices = data.items;
		historySettings('history-settings');
		historyStatus.textContent = menuKind === 'history' ? 'Loading sessions…' : '';
		if (menuKind === 'history') { post({ type: 'listHistory', request: ++historyRequest }); }
		historySearch.value = '';
		historySearch.hidden = menuKind !== 'history';
		element('history-close').hidden = historySearch.hidden;
		element('session-menu-title').textContent = menuKind === 'new' ? 'New session' : 'Sessions';
		element('session-location').hidden = menuKind !== 'new';
		isolation.options[0].textContent = data.fromWorktree ? 'Project folder' : 'Current folder';
		isolation.value = data.project && data.parallel ? 'changes' : 'shared';
		updateSessionLocation(data.project, data.gitKind);
		renderSessionChoices();
		sessionMenu.classList.toggle('from-home', !!data.home);
		element('home-new').setAttribute('aria-expanded', String(!!data.home));
		sessionMenu.hidden = false;
		(menuKind === 'history' ? historySearch : sessionMenu.querySelector<HTMLButtonElement>('#session-choices button'))?.focus();
	} else if (data.type === 'historyPage' && data.home) {
		if (!loaded && data.request === recentRequest) { renderRecent(data.items, data.status, data.settingsTarget); }
	} else if (data.type === 'historyPage' && !sessionMenu.hidden && menuKind === 'history' && data.request === historyRequest) {
		sessionChoices = data.items;
		historyStatus.textContent = data.status;
		historySettings('history-settings', data.settingsTarget);
		renderSessionChoices();
	} else if (data.type === 'dismissHistory') {
		if (menuKind === 'history') { showPanel(); }
		sidebarChoices = [];
		refreshSidebar(true);
	} else if (data.type === 'gitState') {
		if (data.tabId === tabId && (!metadata.cwd || data.cwd === metadata.cwd)) {
			composerGit.render(data.git, data.cwd, data.canInit, data.canIsolate);
			sessionTools.update(selectedAgent);
			updateComposer();
		}
	} else if (data.type === 'empty') {
		element('agent-drop').hidden = true;
		showPanel();
		comparison.update(false, true);
		tabId = '';
		loaded = false;
		busy = false;
		renderDecision(undefined, '');
		renderStatus('');
		sessionTools.update();
		trimTranscript(0);
		transcriptVersion = undefined;
		resyncing = false;
		document.querySelector('footer')!.hidden = true;
		welcome.hidden = false;
		element('home').hidden = false;
		element('home-setup').hidden = !data.needsSetup;
		element('home-sessions').hidden = data.needsSetup;
		element('welcome-title').textContent = data.needsSetup ? 'Set up agent chat' : 'Otrion Chat';
		++recentRequest;
		if (data.needsSetup) {
			element('home-instruction').textContent = data.installed
				? `Enable an installed agent to start chatting ${data.location}.`
				: `Install and enable a chat agent to start chatting ${data.location}.`;
		} else {
			renderRecent([], 'Loading recent conversations…');
			post({ type: 'listHistory', home: true, request: recentRequest });
		}
	} else if (data.type === 'state') {
		comparison.update(data.comparison && data.trusted && data.allowed, tabId !== data.tabId);
		const follow = nearEnd() || !welcome.hidden || tabId !== data.tabId;
		const newRequest = data.decision && element('agent-request').dataset.key !== data.decision.key;
		if (tabId !== data.tabId) {
			trimTranscript(0);
			transcriptVersion = undefined;
			resyncing = false;
		}
		setTranscriptRoot(data.cwd ?? '');
		applyTranscript(data.tabId, data.transcript);
		welcome.hidden = data.rowCount > 0 || !!data.decision;
		busy = data.busy;
		allowed = data.allowed;
		trusted = data.trusted;
		loaded = true;
		element('home').hidden = true;
		agentName = data.agentName;
		selectedAgent = data.selected;
		document.querySelector('footer')!.hidden = false;
		element('welcome-title').textContent = 'Start a conversation';
		if (tabId !== data.tabId) {
			showPanel();
			composerGit.render();
			tabId = data.tabId;
			lastCaret = undefined;
			renderDraft(drafts[tabId] ?? '');
		}
		confirmChoices(data);
		renderDecision(data.decision, data.agentName);
		updateMetadata(data);
		sessionTools.update(data.selected);
		renderQueue(data.queue ?? [], data.canSteer, data.steering, data.deliveryError ?? '');
		connectionIssue = data.connectionIssue;
		renderSetup(data.status, data.location, data.activity);
		updateComposer();
		if (follow && newRequest) { element('agent-request').scrollIntoView({ block: 'start' }); }
		else if (follow && !data.decision) { thread.scrollTop = thread.scrollHeight; }
		if (focusTab === tabId) {
			focusTab = undefined;
			placeRange(input);
			saveDraft();
		}
	} else if (data.type === 'metadata') {
		if (data.tabId !== tabId) { return; }
		if (data.cwd) { setTranscriptRoot(data.cwd); }
		confirmChoices(data);
		updateMetadata(data);
		sessionTools.update(selectedAgent);
		updateComposer();
	} else if (data.type === 'transcript' && tabId === data.tabId) {
		const follow = nearEnd();
		applyTranscript(data.tabId, data.transcript);
		if (element('setup').hidden) { renderStatus(data.status, data.activity); }
		if (follow && element('agent-request').hidden) { thread.scrollTop = thread.scrollHeight; }
	}
});

element('retry-connection').addEventListener('click', () => post({ type: 'options' }));
element('configure').addEventListener('click', () => post({ type: trusted ? 'settings' : 'trust' }));
document.querySelector('footer > form')!.addEventListener('submit', event => {
	event.preventDefault();
	if (send.disabled) { return; }
	showPanel();
	if (agentDraft.targets) {
		starting.add(tabId);
		post({ type: 'startChats', action: 'compare', agents: agentDraft.targets.agents.map(item => item.id),
			parts: composerDraft().filter(part => part.type !== 'targets') });
		updateComposer();
		return;
	}
	if (!busy) { busy = true; renderStatus('', 'Working'); }
	for (const [id, target] of insertions) { if (target.tab === tabId) { insertions.delete(id); } }
	post({ type: 'send', parts: composerDraft() });
	renderDraft('');
	lastCaret = undefined;
	saveDraft();
	input.focus();
});
input.addEventListener('keydown', event => {
	if (!suggestions.hidden && !event.isComposing && !event.shiftKey) {
		if (choices.length && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
			event.preventDefault();
			highlight((suggestionIndex + (event.key === 'ArrowDown' ? 1 : -1) + choices.length) % choices.length);
			return;
		}
		if (choices.length && (event.key === 'Tab' || event.key === 'Enter')) {
			event.preventDefault();
			selectSuggestion(choices[suggestionIndex]);
			return;
		}
		if (event.key === 'Escape') { event.stopPropagation(); hideSuggestions(); return; }
	}
	if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
		event.preventDefault();
		input.closest('form')?.requestSubmit();
	}
});
async function addImages(files: File[]) {
	if (!files.length || readingImages || !tabId || !trusted || !allowed) { return; }
	const owner = tabId;
	drafts[owner] ??= [];
	const existing = attachedImages.reduce((bytes, image) => bytes + Math.floor(image.data.replace(/=+$/, '').length * 3 / 4), 0);
	if (files.some(f => !/^image\/(png|jpeg|gif|webp)$/.test(f.type) || !f.size) || files.reduce((n, f) => n + f.size, existing) > 4 * 1024 * 1024) {
		renderStatus('Use PNG, JPEG, GIF or WebP images, up to 4 MB per message.');
		return;
	}
	readingImages = true;
	updateComposer();
	try {
		const images = await Promise.all(files.map(file => new Promise<InlineImage>((resolve, reject) => {
			const reader = new FileReader();
			reader.onload = () => resolve({ type: 'image', name: file.name || 'Image', mimeType: file.type, data: String(reader.result).split(',')[1] });
			reader.onerror = () => reject(reader.error);
			reader.readAsDataURL(file);
		})));
		if (owner === tabId) {
			attachedImages.push(...images);
			renderImageStrip();
			saveDraft();
		} else if (Object.hasOwn(drafts, owner)) {
			const draft = drafts[owner];
			drafts[owner] = [...(typeof draft === 'string' ? [{ type: 'text' as const, text: draft }] : draft), ...images];
			api.setState({ drafts });
		}
	} catch {
		if (owner === tabId) { renderStatus('Could not read the image. Try attaching it again.'); }
	} finally {
		readingImages = false;
		updateComposer();
	}
}
const imagePicker = element<HTMLInputElement>('image-picker');
imagePicker.addEventListener('change', () => {
	placeRange(input, lastCaret);
	void addImages(Array.from(imagePicker.files ?? []));
	imagePicker.value = '';
});
input.addEventListener('paste', event => {
	const images = Array.from(event.clipboardData?.files ?? []).filter(file => file.type.startsWith('image/'));
	if (images.length) {
		event.preventDefault();
		void addImages(images);
	}
});
input.addEventListener('input', () => { saveDraft(); suggest(); });
input.addEventListener('click', suggest);
input.addEventListener('keyup', event => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) { suggest(); } });
input.addEventListener('blur', hideSuggestions);
stopButton.addEventListener('click', () => post({ type: 'stop' }));
saveDraft();
post({ type: 'ready', drafts });
