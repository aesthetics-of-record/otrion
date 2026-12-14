/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

{
	const host = acquireVsCodeApi();
	const sections = Array.from(document.querySelectorAll<HTMLElement>('.agents section'));
	const search = document.querySelector<HTMLInputElement>('#search')!;
	const navigation = document.querySelectorAll<HTMLButtonElement>('nav button[aria-controls]');
	function showPage(id: string) {
		for (const button of navigation) {
			const target = button.getAttribute('aria-controls')!;
			const active = target === id;
			document.getElementById(target)!.hidden = !active;
			button.setAttribute('aria-current', active ? 'page' : 'false');
		}
	}
	function navigate(id: string) {
		showPage(id);
		host.postMessage({ action: 'navigate', page: id.slice('page-'.length) });
	}
	const openPlugins = createPluginBrowser(host, navigate);
	const openOrchestrators = createOrchestratorPage(host, navigate);
	for (const button of navigation) {
		button.addEventListener('click', () => {
			if (button.getAttribute('aria-current') === 'page') { return; }
			const id = button.getAttribute('aria-controls')!;
			navigate(id);
			if (id === 'page-plugins') { openPlugins(); }
			if (id === 'page-orchestrators') { openOrchestrators(); }
		});
	}

	search.addEventListener('input', () => {
		const term = search.value.trim().toLowerCase();
		for (const section of sections) {
			const keywords = section.querySelector('.agent-info')!.textContent + ' ' + section.dataset.provider;
			section.hidden = !keywords.toLowerCase().includes(term);
			if (section.hidden) { section.querySelector<HTMLElement>('.menu')!.hidePopover(); }
		}
		document.getElementById('empty')!.hidden = sections.some(section => !section.hidden);
	});

	interface ReleaseInfo {
		part: 'adapter' | 'cli';
		latest?: string;
		cached?: string[];
		published?: string[];
		fallback?: string;
	}
	function versionRows(section: HTMLElement) {
		return Array.from(section.querySelectorAll<HTMLElement>('.version-row'));
	}
	function selectedVersion(row: HTMLElement) {
		const value = row.querySelector('select')!.value;
		return value === 'other' ? row.querySelector('input')!.value.trim() : value;
	}
	function updateChoice(row: HTMLElement) {
		const select = row.querySelector('select')!;
		const input = row.querySelector('input')!;
		const apply = row.querySelector<HTMLButtonElement>('.version-apply')!;
		input.hidden = select.value !== 'other';
		const version = selectedVersion(row);
		const same = version === row.dataset.current && !row.dataset.bundled;
		apply.disabled = select.disabled || same || !version;
		apply.textContent = same ? 'Current' : row.dataset.bundled ? 'Install' : version === row.dataset.update ? 'Update' : 'Switch';
	}
	function renderChoices(row: HTMLElement, info: ReleaseInfo) {
		const select = row.querySelector('select')!;
		const previous = select.value;
		const { latest, cached = [], published = [], fallback } = info;
		const versions = new Set([...cached, ...published, fallback, row.dataset.current]);
		versions.delete(latest);
		const options = [new Option(latest ? 'Latest · ' + latest : 'Latest', latest ?? ''), new Option('Other version…', 'other')];
		for (const version of versions) {
			if (!version) { continue; }
			const suffix = version === row.dataset.current ? ' · Current' : cached.includes(version) ? ' · Installed' : '';
			options.push(new Option(version + suffix, version));
		}
		select.replaceChildren(...options);
		if (row.dataset.chosen && options.some(option => option.value === previous)) { select.value = previous; }
		const current = row.dataset.current;
		const update = current && latest && latest.localeCompare(current, 'en', { numeric: true }) > 0;
		row.dataset.update = update ? latest : '';
		updateChoice(row);
	}
	const releases = new Map<HTMLElement, ReleaseInfo>();
	function renderVersions(section: HTMLElement) {
		const rows = versionRows(section);
		for (const row of rows) {
			const info = releases.get(row);
			if (info) { renderChoices(row, info); }
		}
		const count = rows.filter(row => row.dataset.update).length;
		const unavailable = rows.some(row => releases.has(row) && !releases.get(row)?.latest);
		section.querySelector('.release-label')!.textContent = count ? (count === 1 ? 'Update available' : count + ' updates')
			: unavailable ? 'Update check unavailable' : '';
	}
	for (const section of sections) {
		section.querySelector('.open-plugins')!.addEventListener('click', () => {
			navigate('page-plugins');
			openPlugins(section.id);
		});
		const toggle = section.querySelector<HTMLButtonElement>('.version-toggle')!;
		const manager = section.querySelector<HTMLElement>('.version-manager')!;
		toggle.addEventListener('click', () => {
			manager.hidden = !manager.hidden;
			toggle.setAttribute('aria-expanded', String(!manager.hidden));
			if (!manager.hidden && versionRows(section).some(row => !releases.get(row)?.published)) {
				host.postMessage({ action: 'listVersions', id: section.id });
			}
		});
		for (const row of versionRows(section)) {
			const select = row.querySelector('select')!;
			const input = row.querySelector('input')!;
			select.addEventListener('change', () => {
				row.dataset.chosen = 'true';
				updateChoice(row);
				if (!input.hidden) { input.focus(); }
			});
			input.addEventListener('input', () => updateChoice(row));
		}
		section.addEventListener('click', event => {
			const button = event.target instanceof Element ? event.target.closest('button') : null;
			const action = button?.dataset.action;
			if (!action || !button) { return; }
			section.querySelector<HTMLElement>('.menu')!.hidePopover();
			const requested: Record<string, string> = {};
			if (action === 'install' || action === 'update') {
				for (const row of versionRows(section)) {
					if (action === 'update' && !row.contains(button)) { continue; }
					const version = selectedVersion(row);
					if (!row.querySelector('input')!.hidden && !/^\d{1,8}\.\d{1,8}\.\d{1,8}$/.test(version)) {
						section.querySelector('.error')!.textContent = 'Enter a stable version such as 1.2.3.';
						row.querySelector('input')!.focus();
						return;
					}
					if (version) { requested[row.dataset.part!] = version; }
				}
			}
			button.disabled = true;
			host.postMessage(action === 'enable' || action === 'disable'
				? { id: section.id, action: 'allow', value: action === 'enable' }
				: { id: section.id, action, value: requested });
		});
	}
	const gallery = document.querySelector<HTMLFormElement>('#gallery')!;
	const service = document.querySelector<HTMLInputElement>('#serviceUrl')!;
	const item = document.querySelector<HTMLInputElement>('#itemUrl')!;
	const reset = document.querySelector<HTMLButtonElement>('#reset')!;
	const reload = document.querySelector<HTMLButtonElement>('#reload')!;
	gallery.addEventListener('submit', event => {
		event.preventDefault();
		host.postMessage({ action: 'saveGallery', serviceUrl: service.value.trim(), itemUrl: item.value.trim() });
	});
	reset.addEventListener('click', () => host.postMessage({ action: 'resetGallery' }));
	reload.addEventListener('click', () => host.postMessage({ action: 'reload' }));
	const background = document.querySelector<HTMLInputElement>('#background-sessions')!;
	const notifications = document.querySelector<HTMLSelectElement>('#notifications')!;
	const notificationTest = document.querySelector<HTMLButtonElement>('#notification-test')!;
	const notificationSystem = document.querySelector<HTMLButtonElement>('#notification-system')!;
	const notificationStatus = document.getElementById('notification-status')!;
	background.addEventListener('change', () => host.postMessage({ action: 'setPreference', name: 'backgroundSessions', value: background.checked }));
	notifications.addEventListener('change', () => host.postMessage({ action: 'setPreference', name: 'notifications', value: notifications.value }));
	notificationTest.addEventListener('click', () => {
		notificationStatus.textContent = 'Sending…';
		host.postMessage({ action: 'testNotification' });
	});
	notificationSystem.addEventListener('click', () => host.postMessage({ action: 'notificationSettings' }));
	const comparison = document.getElementById('comparison') as HTMLDetailsElement;
	const check = document.getElementById('check-features') as HTMLButtonElement;
	const status = document.getElementById('feature-status')!;
	function compare() {
		if (check.disabled) { return; }
		check.disabled = true;
		status.textContent = 'Checking…';
		host.postMessage({ action: 'compareFeatures' });
	}
	comparison.addEventListener('toggle', () => { if (comparison.open) { compare(); } });
	check.addEventListener('click', compare);
	interface Column { id: string; cli?: boolean; features?: Record<string, boolean>; error?: boolean }
	function featureLabel({ id, features, cli, error }: Column, key: string) {
		if (!features) { return error ? 'Unavailable' : 'Off'; }
		switch (key) {
			case 'approval': return 'On request';
			case 'form': return id === 'grok' ? 'Unverified' : 'On request';
			case 'subagents': return id === 'codex' || id === 'claude' ? 'On event' : 'Unverified';
			case 'stdio': return 'Configurable';
			case 'title': return features.title ? 'Yes' : 'Local';
			case 'delete':
				if (features.delete) { return id === 'codex' ? 'Archive' : 'Yes'; }
				return id === 'antigravity' && cli || id === 'grok' ? 'CLI' : '—';
			case 'fork': return features.fork ? 'Yes' : id === 'grok' && cli ? 'Terminal' : '—';
			default: return features[key] ? 'Yes' : '—';
		}
	}
	function renderComparison(columns: Column[]) {
		const rows = [
			['Session history', 'history'], ['Image input', 'images'], ['Tool approvals', 'approval'], ['Question forms', 'form'],
			['Subagent transcripts', 'subagents'], ['Fork conversation', 'fork'], ['Rename', 'title'], ['Remove from history', 'delete'],
			['HTTP MCP servers', 'http'], ['Local MCP programs', 'stdio'], ['Extra working folders', 'directories'], ['Steer active reply', 'steering']
		];
		const body = comparison.querySelector('tbody')!;
		body.replaceChildren();
		for (const [label, key] of rows) {
			const row = body.insertRow();
			const heading = document.createElement('th');
			heading.scope = 'row';
			heading.textContent = label;
			row.append(heading);
			for (const column of columns) {
				const cell = row.insertCell();
				const status = document.createElement('span');
				const value = featureLabel(column, key);
				status.textContent = value;
				if (value === 'Yes') { status.className = 'supported'; }
				else if (['Off', 'Unavailable', 'Unverified', '—'].includes(value)) { status.className = 'unavailable'; }
				else if (['Local', 'CLI', 'Terminal', 'Archive'].includes(value)) { status.className = 'alternate'; }
				cell.append(status);
			}
		}
		check.disabled = false;
		status.textContent = columns.some(c => !c.features) ? 'Only enabled agents in trusted workspaces can be checked.' : '';
	}
	function showProgress(id: string, percent?: number) {
		const label = document.getElementById(id)?.querySelector<HTMLElement>('.install-progress');
		if (!label) { return; }
		label.hidden = percent === undefined;
		label.textContent = percent === undefined ? '' : 'Installation · ' + percent + '%';
	}
	window.addEventListener('message', ({ data }) => {
		if (data.columns) { renderComparison(data.columns); }
		if (data.installProgress) { showProgress(data.installProgress.id, data.installProgress.percent); }
		if (data.focusAgent) {
			showPage('page-agents');
			const target = data.focusAgent === 'agents' ? search : sections.find(section => section.id === data.focusAgent);
			if (target) {
				if (target.hidden) { search.value = ''; search.dispatchEvent(new Event('input')); }
				target.focus({ preventScroll: true });
				target.scrollIntoView({ block: 'nearest' });
				host.postMessage({ action: 'focusedAgent', id: data.focusAgent });
			}
		}
		if (data.focusMarketplace) { showPage('page-general'); }
		if (data.focusOrchestrators) {
			showPage('page-orchestrators');
			openOrchestrators();
		}
		if (data.gallery) {
			service.value = data.gallery.serviceUrl;
			item.value = data.gallery.itemUrl;
			gallery.inert = false;
			gallery.removeAttribute('aria-busy');
		}
		if (data.preferences) {
			const { backgroundSessions, notifications: mode, available, systemSettings, hint } = data.preferences;
			background.checked = backgroundSessions;
			background.disabled = false;
			notifications.value = mode;
			notifications.disabled = !available;
			notificationTest.disabled = !available;
			notificationSystem.hidden = !systemSettings;
			document.getElementById('notification-hint')!.textContent = hint;
		}
		if (data.notificationStatus) { notificationStatus.textContent = data.notificationStatus; }
		if (data.notice) {
			document.getElementById('gallery-status')!.textContent = data.notice;
			reload.hidden = !data.saved;
		}
		if (data.agentUpdate) {
			const { id, parts } = data.agentUpdate;
			const section = document.getElementById(id);
			if (section) {
				for (const info of parts as ReleaseInfo[]) {
					const row = versionRows(section).find(item => item.dataset.part === info.part);
					if (!row) { continue; }
					const previous = releases.get(row);
					releases.set(row, { ...info, cached: info.cached ?? previous?.cached, published: info.published ?? previous?.published });
				}
				renderVersions(section);
				section.querySelector<HTMLButtonElement>('[data-action="checkUpdate"]')!.disabled = false;
			}
		}
		if (!data.rows) { return; }
		for (const row of data.rows) {
			const section = document.getElementById(row.id)!;
			showProgress(row.id, row.percent);
			const primary = section.querySelector<HTMLButtonElement>('.primary')!;
			const external = row.source === 'External installation';
			const release = section.querySelector<HTMLElement>('.agent-release')!;
			const toggle = section.querySelector<HTMLButtonElement>('.version-toggle')!;
			const manager = section.querySelector<HTMLElement>('.version-manager')!;
			release.hidden = !row.source && (row.custom || !!row.installIssue);
			toggle.disabled = external;
			toggle.querySelector<HTMLElement>('.versions-title')!.hidden = external;
			if (external) { manager.hidden = true; toggle.setAttribute('aria-expanded', 'false'); }
			const labels = [];
			const parts = versionRows(section);
			const split = parts.length > 1;
			for (const item of parts) {
				const part = item.dataset.part!;
				const version = row.versions?.[part] ?? '';
				const bundled = !!row.version && split && part === 'cli' && !row.separate;
				if (version !== item.dataset.current || bundled !== !!item.dataset.bundled) {
					delete item.dataset.chosen;
					item.dataset.current = version;
					item.dataset.bundled = bundled ? 'true' : '';
					item.querySelector('input')!.value = '';
					const info = releases.get(item);
					if (version && info?.cached && !bundled && !info.cached.includes(version)) { info.cached.unshift(version); }
				}
				if (row.source) {
					const label = document.createElement('span');
					label.textContent = item.querySelector('label')!.textContent + ' ' + (version || 'unavailable');
					labels.push(label);
				}
				item.querySelector('.current-version')!.textContent = (version || '—') + (bundled ? ' · Bundled' : '');
				item.querySelector('select')!.disabled = item.querySelector('input')!.disabled = row.installing || !row.trusted;
				item.querySelector<HTMLButtonElement>('.version-apply')!.hidden = !row.version;
				if (!releases.has(item)) { renderChoices(item, { part: part as ReleaseInfo['part'] }); }
			}
			manager.classList.toggle('first-install', !row.version);
			manager.querySelector('.version-hint')!.textContent = !row.trusted ? 'Trust this workspace to manage versions.'
				: !row.version ? (split ? 'Install sets up both the CLI and ACP adapter.' : 'ACP is built into this CLI.')
				: split && !row.separate ? 'Install a separate CLI to update it independently.'
				: 'Changes apply to new connections.';
			release.querySelector('.version-label')!.replaceChildren(...labels);
			renderVersions(section);
			if (external) { release.querySelector('.release-label')!.textContent = 'Managed externally'; }
			const enabled = !!row.source && row.allowed;
			const auth = section.querySelector<HTMLElement>('.auth')!;
			const byok = row.mode === 'key';
			for (const button of section.querySelectorAll<HTMLButtonElement>('.auth-options button')) {
				button.disabled = false;
				const action = button.dataset.action;
				if (button.classList.contains('open-plugins')) {
					button.hidden = !enabled;
					button.disabled = row.installing || !row.trusted;
				} else if (action === 'cli' || action === 'key') {
					button.setAttribute('aria-pressed', String(action === row.mode));
				} else if (action === 'login' || action === 'guide') {
					button.hidden = byok || !enabled || row.authenticated;
					button.disabled = row.signingIn;
				} else {
					button.hidden = !byok || (action === 'removeKey' && !row.hasKey);
					if (action === 'replaceKey') { button.textContent = row.hasKey ? 'Replace key' : 'Add key'; }
				}
			}
			section.querySelector<HTMLElement>('.auth-options')!.hidden = !enabled && !byok;
			const note = section.querySelector<HTMLElement>('.auth-note');
			if (note) { note.hidden = !byok; }
			auth.textContent = byok ? (row.hasKey ? 'API key saved' : 'API key required') : row.authenticated ? row.auth
				: row.signingIn ? 'Signing in…' : row.auth === 'Unknown' ? 'Login status unavailable' : row.auth ?? '';
			auth.classList.toggle('signed-in', byok ? row.hasKey : row.authenticated);
			primary.hidden = enabled;
			primary.dataset.action = row.source ? 'enable' : 'install';
			const unavailable = row.installed || row.installIssue;
			primary.disabled = row.installing || (!row.source && (unavailable || !row.trusted || row.custom));
			primary.textContent = row.installing ? (data.remote ? 'Installing ' + data.location + '…' : 'Installing…') : row.source ? 'Enable' : unavailable ? 'Unavailable' : 'Install';
			section.querySelector<HTMLElement>('.enabled')!.hidden = !enabled;
			section.querySelector('.agent-info')!.setAttribute('title', row.availability);
			const menu = section.querySelector<HTMLElement>('.menu')!;
			for (const item of menu.querySelectorAll<HTMLButtonElement>('button')) {
				item.disabled = false;
				item.hidden = item.dataset.action === 'checkUpdate' ? !row.version || row.installing
					: item.dataset.action === 'install' ? !row.source || row.installed || row.installing || !row.trusted || row.custom || !!row.installIssue
					: item.dataset.action === 'key' ? enabled || byok
					: item.dataset.action === 'disable' && !row.allowed;
			}
			const more = section.querySelector<HTMLButtonElement>('.more')!;
			more.disabled = !menu.querySelector('button:not([hidden])');
			if (more.disabled) { menu.hidePopover(); }
			const unavailableReason = row.availability === 'Not installed' ? row.installIssue : row.availability;
			section.querySelector('.error')!.textContent = row.error || (!row.source && unavailableReason) || '';
		}
	});
	host.postMessage({ action: 'ready' });
}
