/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

/** Only render literal agent text. Keep unsent form values in this tab's DOM. */
function renderDecision(request: import('../agentRequests').Decision | undefined, agent: string) {
	const panel = element('agent-request');
	if (panel.dataset.key === request?.key) { return; }
	const hadFocus = panel.contains(document.activeElement);
	panel.replaceChildren();
	panel.hidden = !request;
	if (!request) {
		delete panel.dataset.key;
		if (hadFocus && tabId) { input.focus({ preventScroll: true }); }
		return;
	}
	messages.append(panel);
	panel.dataset.key = request.key;
	panel.dataset.kind = request.options ? 'permission' : 'question';
	const source = [agent, request.child].filter(Boolean).join(' · ');
	panel.setAttribute('aria-label', (request.options ? 'Permission request from ' : 'Question from ') + source);
	// Make it plain that the turn is paused until the user acts.
	const header = chatLabel('div', '', 'decision-header');
	header.append(chatLabel('span', '', 'decision-pulse'), chatLabel('strong', request.options ? 'Approval needed' : 'Your input needed'),
		chatLabel('span', source + ' is paused until you respond', 'decision-hint'));
	panel.append(header);
	if (request.options) { permissionPreview(panel, request); }
	else { panel.append(chatLabel('div', request.title, 'decision-prompt')); }
	const controls = document.createElement('div');
	controls.className = 'decision-actions';
	const error = document.createElement('div');
	error.setAttribute('role', 'alert');
	const reply = (action: string, values?: unknown) => {
		if (request.key !== panel.dataset.key) { return; }
		post({ type: 'agentAnswer', key: request.key, action, values });
	};
	function button(label: string, click: () => void, primary = false, parent: HTMLElement = controls) {
		const item = chatLabel('button', label);
		item.type = 'button';
		item.classList.toggle('affirm', primary);
		item.addEventListener('click', click);
		parent.append(item);
		return item;
	}
	if (request.options) {
		controls.classList.add('permission-options');
		const labels: Record<string, string> = { allow_once: 'Allow once', allow_always: 'Always allow', reject_once: 'Deny', reject_always: 'Always deny' };
		const groups = [request.options.filter(o => o.kind === 'allow_once'), request.options.filter(o => o.kind === 'allow_always'),
			request.options.filter(o => o.kind.startsWith('reject'))];
		function number(item: HTMLElement) {
			const badge = chatLabel('span', controls.childElementCount + '.', 'choice-number');
			badge.setAttribute('aria-hidden', 'true');
			item.prepend(badge);
		}
		// A distinct rejection (e.g. decline vs stop) can occupy the third slot if no persistent grant is offered.
		if (!groups[1].length && groups[2].length === 2) { groups[1].push(groups[2].shift()!); }
		for (const group of groups) {
			if (!group.length) { continue; }
			const kind = group[0].kind;
			let parent: HTMLElement = controls;
			if (group.length > 1) {
				const details = document.createElement('details');
				const summary = chatLabel('summary', kind.startsWith('reject') ? 'Deny…' : kind === 'allow_once' ? 'Allow once…' : 'Choose permission scope…');
				summary.dataset.kind = kind;
				summary.append(chatGlyph('next'));
				controls.append(details);
				details.append(summary);
				number(summary);
				parent = details;
			}
			for (const option of group) {
				const generic = /^(yes|yes, proceed|yes, just this once|allow|allow once|no|reject|deny|deny once|always allow|always deny)$/i.test(option.name.trim());
				const label = generic || !option.name.trim() ? labels[option.kind] : option.name
					.replace(/^Yes, and don't ask again for this command in this session$/, 'Allow this command for this session')
					.replace(/^No, continue without running it$/, 'Deny and continue')
					.replace(/^No, and tell Codex what to do differently$/, 'Deny and give Codex feedback');
				const item = button(label, () => reply('select', option.optionId), option.kind === 'allow_once', parent);
				item.title = option.name;
				item.dataset.kind = option.kind;
				if (parent === controls) { number(item); }
			}
		}
		if (controls.childElementCount < 3) { number(button('Cancel request', () => reply('cancel'))); }
		// Navigate only within the choices. Enter or Space confirms the focused option.
		controls.addEventListener('keydown', event => {
			if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) { return; }
			if (/^[123]$/.test(event.key)) {
				controls.querySelectorAll<HTMLElement>('.choice-number')[Number(event.key) - 1]?.parentElement?.focus();
			} else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
				const choices = Array.from(controls.querySelectorAll<HTMLElement>('button, summary')).filter(item => item.getClientRects().length);
				const step = event.key === 'ArrowDown' ? 1 : -1;
				choices[(choices.indexOf(event.target as HTMLElement) + step + choices.length) % choices.length]?.focus();
			} else { return; }
			event.preventDefault();
		});
	} else {
		// One card per question. A `<name>_custom` free-text field (the agent's per-question "Other" box) joins its question's card.
		const cards = new Map<string, HTMLElement>();
		const readers = (request.fields ?? []).map(({ field, name, choices, required }) => {
			const base = /^(?<question>.+)_custom$/.exec(name)?.groups?.question;
			let card = base !== undefined ? cards.get(base) : undefined;
			if (!card) {
				card = document.createElement('div');
				card.className = 'decision-field';
				panel.append(card);
				cards.set(name, card);
			}
			const label = document.createElement('label');
			label.textContent = (field.title || name) + (required ? ' *' : '') + (field.description ? '\n' + field.description : '');
			card.append(label);
			const multiple = field.type === 'array';
			const entries = choices ?? (field.type === 'boolean' ? [{ const: 'true', title: 'Yes' }, { const: 'false', title: 'No' }] : undefined);
			if (entries?.length && (multiple || entries.length <= 5)) {
				const group = document.createElement('fieldset');
				const legend = document.createElement('legend');
				legend.textContent = label.textContent;
				group.append(legend);
				label.replaceWith(group);
				const options = !multiple && !required ? [...entries, { const: '', title: 'Skip', description: undefined }] : entries;
				const boxes = options.map(choice => {
					const option = document.createElement('label');
					const box = document.createElement('input');
					box.type = multiple ? 'checkbox' : 'radio';
					box.name = name;
					const caption = chatLabel('span', choice.title);
					if (choice.description) { caption.append(chatLabel('small', choice.description)); }
					option.append(box, caption);
					group.append(option);
					return box;
				});
				return () => {
					const selected = entries.filter((_, i) => boxes[i].checked).map(c => c.const);
					if (!required && !selected.length) { return null; }
					if (!multiple) {
						if (!selected.length) {
							boxes[0].focus();
							throw new Error('Choose an option for ' + (field.title || name) + '.');
						}
						return field.type === 'boolean' ? selected[0] === 'true' : selected[0];
					}
					if (selected.length < (field.minItems ?? 1) || selected.length > (field.maxItems ?? Infinity)) {
						boxes[0]?.focus();
						throw new Error('Check the number of selections for ' + (field.title || name) + '.');
					}
					return selected;
				};
			}
			if (entries) {
				const select = document.createElement('select');
				select.add(new Option('Choose…', ''));
				select.required = required;
				for (const [index, choice] of entries.entries()) {
					select.add(new Option([choice.title, choice.description].filter(Boolean).join(' — '), String(index)));
				}
				label.append(select);
				return () => {
					if (!select.reportValidity()) { throw new Error(select.validationMessage); }
					if (!select.value) { return null; }
					return entries[Number(select.value)].const;
				};
			}
			const box = document.createElement('input');
			box.required = required;
			if (field.type === 'string') {
				if (field._meta?.codex?.isSecret) { box.type = 'password'; box.autocomplete = 'off'; }
				if (typeof field.minLength === 'number') { box.minLength = field.minLength; }
				if (typeof field.maxLength === 'number') { box.maxLength = field.maxLength; }
			} else {
				box.type = 'number';
				box.step = field.type === 'integer' ? '1' : 'any';
				if (typeof field.minimum === 'number') { box.min = String(field.minimum); }
				if (typeof field.maximum === 'number') { box.max = String(field.maximum); }
			}
			label.append(box);
			return () => {
				if (!box.reportValidity()) { throw new Error(box.validationMessage); }
				return !box.value ? null : box.type === 'number' ? box.valueAsNumber : box.value;
			};
		});
		button('Send answer', () => {
			try { reply('accept', readers.map(read => read())); }
			catch (e) { error.textContent = e.message; }
		}, true);
		button('Decline', () => reply('decline'));
		button('Cancel', () => reply('cancel'));
	}
	panel.append(error, controls);
	if (hadFocus) { panel.focus({ preventScroll: true }); }
}

/** Keep command whitespace intact, including newlines, independent of the sidebar width. */
function requestCode(text: string, label: string) {
	const block = document.createElement('pre');
	block.className = 'request-code';
	block.tabIndex = 0;
	block.setAttribute('role', 'region');
	block.setAttribute('aria-label', label);
	block.append(chatLabel('code', text));
	return block;
}

function fileLabel(panel: HTMLElement, path: string, operation: string) {
	const caption = chatLabel('div', '', 'decision-path');
	const name = chatLabel('span', '\u200e' + path + '\u200e');
	const root = transcriptRoot.replace(/[\\/]+$/, '');
	caption.title = !isAbsolutePath(path) && root ? root + (root.includes('\\') ? '\\' : '/') + path : path;
	name.title = caption.title;
	caption.append(chatGlyph('edit'), operation, name);
	panel.append(caption);
}

function permissionPreview(panel: HTMLElement, request: import('../agentRequests').Decision) {
	const { input, locations, content } = request.detail ? JSON.parse(request.detail) : {};
	const command = commandText({ kind: 'tool', toolKind: request.toolKind, input: JSON.stringify(input), title: request.title, text: '', role: '' });
	const paths = Array.isArray(locations) ? locations.map(location => typeof location === 'string' ? location : location?.path) : [];
	const changes: import('../transcript').ToolContent[] = Array.isArray(content) ? content.filter(part => part?.type === 'diff') : [];
	const targets = [...new Set<string>([input?.file_path, input?.path, ...paths, ...changes.map(change => change.path)]
		.filter(value => typeof value === 'string' && value))];
	const edit = request.toolKind === 'edit' || !command && (changes.length > 0 || typeof input?.new_string === 'string'
		|| typeof input?.newText === 'string' || /^(edit|write|update file)\b/i.test(request.title));
	if (command && !edit) {
		const block = requestCode(command, 'Command to run');
		const cwd = input?.cwd ?? input?.workdir ?? input?.working_directory;
		if (typeof cwd === 'string' && cwd !== transcriptRoot) {
			const directory = chatLabel('small', cwd, 'command-directory');
			directory.title = cwd;
			panel.append(directory);
		}
		panel.append(block);
		if (typeof input?.url === 'string') { panel.append(chatLabel('small', input.url, 'decision-source')); }
	} else if (edit) {
		// The transcript's pending edit card already shows the change; only name the target here.
		const operation = /^write\b/i.test(request.title) ? 'Write' : 'Edit';
		if (!targets.length) {
			const label = chatLabel('div', '', 'decision-path');
			label.title = request.title;
			label.append(chatGlyph('edit'), chatLabel('span', request.title));
			panel.append(label);
		}
		for (const path of targets) {
			fileLabel(panel, path, operation);
		}
	} else {
		const action = request.detail ? document.createElement('summary') : document.createElement('div');
		action.className = 'decision-target';
		const target = targets.join('\n') || (typeof input?.url === 'string' ? input.url : '');
		const line = chatLabel('span', request.title);
		if (target && target !== request.title) { line.append(' ', chatLabel('code', target)); }
		action.append(chatGlyph('file'), line);
		if (request.detail) {
			const details = document.createElement('details');
			details.className = 'decision-details';
			action.title = 'Request details';
			action.append(chatGlyph('next'));
			details.append(action, chatLabel('pre', request.detail));
			panel.append(details);
		} else { panel.append(action); }
	}
	if (input?.additionalPermissions) {
		panel.append(chatLabel('small', 'Additional permissions'), chatLabel('pre', JSON.stringify(input.additionalPermissions, null, 2)));
	}
}
