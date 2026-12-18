/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

type ComparedAnswer = ReturnType<typeof import('../comparison').comparisonAnswer>;

/** The same agent list serves one destination for a draft or multiple recipients for a question. */
function renderAgentChoices(panel: HTMLElement, action: string, items: AgentChoice[], close: () => void) {
	const compare = action === 'compare';
	const choices = items.filter(agent => compare || agent.id !== selectedAgent);
	if (choices.length < (compare ? 2 : 1)) {
		const settings = chatLabel('button', 'Open Agent Settings', 'session-row');
		settings.addEventListener('click', () => { close(); post({ type: 'settings', target: 'agents' }); });
		panel.append(chatLabel('p', 'Enable another agent to use this action.'), settings);
		settings.focus();
		return;
	}
	const defaults = [selectedAgent, ...items.map(item => item.id).filter(id => id !== selectedAgent)];
	const selected = new Set(agentDraft.targets?.agents.map(agent => agent.id) ?? defaults.slice(0, 2));
	const done = chatLabel('button', 'Done', 'affirm');
	const selectedItems = () => choices.filter(item => selected.has(item.id));
	for (const agent of choices) {
		const row = document.createElement('button');
		row.className = 'session-row agent-choice';
		sessionLogo(row, agent.id);
		row.append(chatLabel('span', agent.label));
		if (compare) { row.setAttribute('aria-pressed', String(selected.has(agent.id))); }
		row.addEventListener('click', () => {
			if (compare) {
				if (selected.has(agent.id)) { selected.delete(agent.id); } else { selected.add(agent.id); }
				row.setAttribute('aria-pressed', String(selected.has(agent.id)));
				done.disabled = selectedItems().length < 2;
			} else {
				close();
				starting.add(tabId);
				updateComposer();
				post({ type: 'startChats', action, agents: agent.id });
			}
		});
		panel.append(row);
	}
	if (compare) {
		const controls = chatLabel('div', '', 'session-submit');
		done.disabled = selectedItems().length < 2;
		done.addEventListener('click', () => {
			close();
			agentDraft.setTargets(selectedItems());
			placeRange(input, lastCaret);
		});
		controls.append(done);
		panel.append(chatLabel('p', 'Each agent gets a separate worktree with your saved changes.'), controls);
	} else {
		const note = action === 'review' ? 'Review in a separate worktree. Check the draft before sending.' : 'Continue in the same folder. Check the draft before sending.';
		panel.append(chatLabel('p', note));
	}
	panel.querySelector<HTMLButtonElement>('.agent-choice')?.focus();
}

/** Keep recipients and editable context with the draft, including when moving a chat to an editor. */
function createAgentDraft() {
	const transfer = element('transfer-draft');
	const text = transfer.querySelector('textarea')!;
	const compare = element('compare-draft');
	const recipients = element<HTMLButtonElement>('recipients');
	let context: DraftContext | undefined;
	let targets: DraftTargets | undefined;
	function render() {
		transfer.hidden = !context;
		transfer.querySelector('details')!.open = false;
		transfer.querySelector('summary')!.textContent = context?.label ?? '';
		text.value = context?.text ?? '';
		compare.hidden = !targets;
		recipients.replaceChildren();
		if (targets) {
			const names = targets.agents.map(agent => agent.label).join(', ');
			recipients.title = 'Ask ' + names;
			recipients.append(chatLabel('span', recipients.title), chatGlyph('next'));
		}
	}
	text.addEventListener('input', () => {
		if (context) { context.text = text.value; saveDraft(); }
	});
	transfer.querySelector('button')!.addEventListener('click', () => {
		context = undefined;
		render();
		saveDraft();
		placeRange(input, lastCaret);
	});
	compare.querySelector('.icon-button')!.addEventListener('click', () => {
		targets = undefined;
		render();
		saveDraft();
		placeRange(input, lastCaret);
	});
	recipients.addEventListener('click', () => contextPanel.querySelector<HTMLButtonElement>('[data-agent-action=compare]')!.click());
	return {
		get targets() { return targets; },
		parts() { return [...(context ? [context] : []), ...(targets ? [targets] : [])]; },
		setTargets(agents: AgentChoice[]) {
			targets = { type: 'targets', agents };
			render();
			saveDraft();
		},
		restore(draft: Draft) {
			context = typeof draft === 'string' ? undefined : draft.find(part => part.type === 'context');
			targets = typeof draft === 'string' ? undefined : draft.find(part => part.type === 'targets');
			render();
		},
	};
}

/** Show the original answers together. Select a name to handle requests or continue just that chat. */
function createComparison() {
	const trigger = element<HTMLButtonElement>('compare-answers');
	const panel = element('comparison');
	const answers = element('answers');
	const question = element('compare-question');
	const cards = new Map<string, HTMLElement>();
	function toggle(open: boolean) {
		panel.hidden = !open;
		trigger.setAttribute('aria-expanded', String(open));
		trigger.querySelector('span')!.textContent = open ? 'Back to chat' : 'Compare answers';
		trigger.querySelector('svg')!.replaceWith(open ? chatGlyph('back') : chatGlyph('compare'));
		post({ type: 'comparison', open });
		if (!open) {
			answers.replaceChildren();
			question.textContent = '';
			cards.clear();
		}
	}
	trigger.addEventListener('click', () => { showPanel(); toggle(!!panel.hidden); });
	document.addEventListener('keydown', event => {
		if (event.key === 'Escape' && !panel.hidden && sessionMenu.hidden) {
			toggle(false);
			trigger.focus();
		}
	});
	function card(answer: ComparedAnswer) {
		const entry = document.createElement('section');
		const button = document.createElement('button');
		sessionLogo(button, answer.agent);
		button.append(chatLabel('span', answer.label), chatGlyph('next'));
		button.title = 'Continue with ' + answer.label;
		button.setAttribute('aria-label', button.title);
		button.addEventListener('click', () => {
			toggle(false);
			if (answer.id !== tabId) { post({ type: 'openAnswer', id: answer.id }); }
			else { input.focus(); }
		});
		const status = document.createElement('small');
		status.setAttribute('role', 'status');
		const header = document.createElement('header');
		const discard = chatLabel('button', '', 'icon-button discard-answer');
		discard.title = 'Discard ' + answer.label + ' worktree…';
		discard.setAttribute('aria-label', discard.title);
		discard.append(chatGlyph('remove'));
		header.append(button, discard);
		const actions = chatLabel('div', '', 'answer-changes');
		const diff = chatLabel('button', '', 'answer-diff');
		diff.title = 'View changes from ' + answer.label;
		const apply = chatLabel('button', 'Apply', 'answer-apply');
		apply.title = 'Apply changes from ' + answer.label;
		actions.append(diff, apply);
		for (const [control, action] of [[diff, 'diff'], [apply, 'apply'], [discard, 'discard']] as const) {
			control.addEventListener('click', () => post({ type: 'worktree', id: answer.id, action }));
		}
		entry.append(header, status, chatLabel('div', '', 'message-body markdown-body'), actions);
		cards.set(answer.id, entry);
		answers.append(entry);
		return entry;
	}
	function renderChanges(entry: HTMLElement, answer: ComparedAnswer) {
		const { worktree, changes } = answer;
		const summary = changes?.summary;
		const controls = entry.querySelector<HTMLElement>('.answer-changes')!;
		const discard = entry.querySelector<HTMLButtonElement>('.discard-answer')!;
		discard.hidden = !summary || worktree === 'discarded';
		controls.hidden = !summary?.files || worktree !== 'active';
		if (!summary || controls.hidden) { return; }
		const diff = controls.querySelector<HTMLButtonElement>('.answer-diff')!;
		const label = summary.files + (summary.files === 1 ? ' file' : ' files');
		diff.replaceChildren(chatLabel('span', label));
		if (summary.additions) { diff.append(chatLabel('span', '+' + summary.additions, 'added')); }
		if (summary.deletions) { diff.append(chatLabel('span', '−' + summary.deletions, 'removed')); }
		diff.setAttribute('aria-label', diff.title + ' · ' + label);
	}
	const rendered = new WeakMap<HTMLElement, string>();
	return {
		show() {
			if (trigger.hidden || !panel.hidden) { return; }
			showPanel();
			toggle(true);
			trigger.focus();
		},
		update(enabled: boolean, changed: boolean) {
			if ((changed || !enabled) && !panel.hidden) { toggle(false); }
			trigger.hidden = !enabled;
		},
		render(items: ComparedAnswer[]) {
			if (panel.hidden) { return; }
			const prompt = items.find(item => item.question)?.question ?? '';
			if (question.textContent !== prompt) { question.textContent = prompt; }
			for (const [id, entry] of cards) {
				if (!items.some(item => item.id === id)) { entry.remove(); cards.delete(id); }
			}
			for (const answer of items) {
				const entry = cards.get(answer.id) ?? card(answer);
				const status = entry.querySelector('small')!;
				const state = answer.worktree === 'discarded' ? 'Worktree discarded' : answer.worktree === 'applied' ? 'Changes applied'
					: answer.waiting ? 'Needs input' : answer.busy ? 'Working…' : answer.changes?.unavailable ? 'Worktree unavailable'
						: answer.status || (answer.text ? '' : 'No answer');
				renderChanges(entry, answer);
				if (status.textContent !== state) { status.textContent = state; }
				status.classList.toggle('waiting', !!answer.waiting);
				if (rendered.get(entry) !== answer.text) {
					rendered.set(entry, answer.text);
					entry.querySelector('.message-body')!.replaceChildren(formatted(answer.text));
				}
			}
		},
	};
}
