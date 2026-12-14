/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

interface TeamEntry {
	id: string;
	role: 'conductor' | 'worker' | 'reviewer';
	agent: string;
	title: string;
	detail: string;
	state: 'idle' | 'input' | import('../orchestration').MemberState;
	name?: string;
	profile?: number;
	attempt?: number;
	supersededBy?: string;
	files?: string[];
	dependsOn?: string[];
	reviewOf?: string;
	workspaceOf?: string;
	batch?: number;
	report?: 'batch' | 'each';
	held?: boolean;
	readOnly?: boolean;
	reason?: string;
	worktree?: string;
	isolated?: boolean;
	applied?: boolean;
	unavailable?: string;
	canDiff?: boolean;
	canRetry?: boolean;
	activity?: string;
	startedAt?: number;
	elapsedMs?: number;
	tokens?: number;
	contextTokens?: number;
}

interface TeamState {
	name: string;
	git?: import('../gitState').GitState;
	cwd?: string;
	members: TeamEntry[];
	profiles?: string[];
	elapsed?: number;
	started?: number;
	tokens?: number;
	contextTokens?: number;
}

/**
 * Splits a prompt into what the user reads and the team instructions sent along with it.
 * Mirrors `plainPrompt` in orchestration.ts: agents replay prompts with the instructions in them.
 */
function teamPrompt(text: string): { text: string; fromConductor?: boolean; report?: string } {
	const report = /^\s*<otrion-team-report>\n?(?<body>[\s\S]*?)\n?<\/otrion-team-report>\s*$/.exec(text);
	if (report?.groups) {
		const body = report.groups.body
			.replace(/\r?\n\r?\n<otrion-team from="workspace">[^<]*<\/otrion-team>\s*$/, '')
			.replace(/\r?\n\r?\n<otrion-team role="conductor" reminder="true">[^<]*<\/otrion-team>\s*$/, '');
		return { text: 'Team report', report: body };
	}
	const brief = /\s*<otrion-team(?<attributes>\s[^>]*)?>[\s\S]*<\/otrion-team>\s*$/.exec(text);
	if (!brief) { return { text }; }
	return { text: text.slice(0, brief.index), fromConductor: !/^Message from (?:worker|reviewer)-\d+\n/.test(text) && /\sfrom="conductor"/.test(brief.groups?.attributes ?? '') };
}

const teamStates = {
	idle: 'Idle', working: 'Running', input: 'Needs input', queued: 'Queued', blocked: 'Blocked', done: 'Done', failed: 'Failed', stopped: 'Stopped', interrupted: 'Interrupted',
};

const teamIcons = {
	idle: 'M16 10a6 6 0 1 1-12 0 6 6 0 1 1 12 0',
	working: 'M10 3a7 7 0 1 1-7 7',
	input: 'M17 9a7 7 0 1 0-12 5l-1 4 5-2h1a7 7 0 0 0 7-7M10 6v3m0 3v.2',
	queued: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M10 6v4l3 2',
	blocked: 'M10 2 1.5 17h17zM10 8v3m0 3v.1',
	done: chatPaths.check,
	failed: chatPaths.close,
	stopped: 'M5 5h10v10H5z',
	interrupted: 'M7 5v10m6-10v10',
};

function taskStatus(member: TeamEntry) {
	return member.held && member.state === 'done' ? 'Done · waiting for batch' : teamStates[member.state];
}

function teamUsage(item: TeamState | TeamEntry) {
	const value = item.tokens ?? item.contextTokens;
	return value === undefined ? '' : value.toLocaleString() + (item.tokens === undefined ? ' in context' : ' tokens');
}

function taskTime(elapsed = 0, start?: number) {
	const seconds = Math.floor((elapsed + (start ? Math.max(0, Date.now() - start) : 0)) / 1000);
	if (seconds < 60) { return seconds + 's'; }
	return seconds < 3600 ? Math.floor(seconds / 60) + 'm\u00a0' + seconds % 60 + 's' : Math.floor(seconds / 3600) + 'h\u00a0' + Math.floor(seconds / 60) % 60 + 'm';
}

function taskActions(member: TeamEntry, profiles: string[]) {
	const details = chatLabel('div', '', 'task-details');
	const note = (text?: string) => {
		if (text) { details.append(chatLabel('div', text)); }
	};
	note([member.name, member.attempt && member.attempt > 1 ? 'Attempt ' + member.attempt : ''].filter(Boolean).join(' · '));
	note(member.reason);
	if (member.files?.length) { note('Files · ' + member.files.join(', ')); }
	if (member.dependsOn?.length) { note('Depends on ' + member.dependsOn.join(', ')); }
	if (member.supersededBy) { note('Replaced by ' + member.supersededBy); }
	if (member.unavailable && !member.reason && !member.supersededBy && !member.applied) { note('Session is read-only'); }
	if (member.worktree) {
		const path = chatLabel('div', member.applied ? 'Changes applied' : 'Isolated worktree', 'task-worktree');
		path.title = member.worktree;
		details.append(path);
	}

	const actions = chatLabel('div', '', 'task-actions');
	const button = (label: string, action: string, profile?: number) => {
		const control = chatLabel('button', label);
		control.type = 'button';
		control.dataset.action = action + (profile ?? '');
		control.addEventListener('click', () => post({ type: 'teamAction', action, id: member.id, profile }));
		return control;
	};
	const running = ['working', 'input', 'queued', 'blocked'].includes(member.state);
	if (running && member.role !== 'conductor') { actions.append(button('Stop task', 'stop')); }
	if (member.canRetry) { actions.append(button('Retry', 'retry')); }
	if (member.worktree ? member.canDiff !== false : member.canDiff && !['blocked', 'queued'].includes(member.state)) { actions.append(button('View changes', 'diff')); }
	if (member.worktree) {
		actions.append(button('Open folder', 'open'));
		if (!running && !member.supersededBy) {
			if (!member.applied) { actions.append(button('Apply changes', 'apply')); }
			actions.append(button('Discard worktree…', 'discard'));
		}
	}
	details.append(actions);
	if (member.role === 'worker' && member.canRetry && profiles.length > 1) {
		const assign = document.createElement('details');
		assign.append(chatLabel('summary', 'Reassign to another profile'));
		profiles.forEach((label, index) => {
			if (member.profile !== index + 1) { assign.append(button((index + 1) + ' · ' + label, 'reassign', index + 1)); }
		});
		details.append(assign);
	}
	return details;
}

interface TeamNode {
	id: string;
	member?: TeamEntry;
	children: TeamNode[];
}

function reviewTarget(member: TeamEntry) {
	return member.role === 'reviewer' ? member.reviewOf ?? member.workspaceOf : undefined;
}

/** Resolve names before attaching children. A retry can appear after all its dependents. */
function teamTree(members: TeamEntry[]) {
	const nodes: TeamNode[] = members.map(member => ({ id: member.id, member, children: [] }));
	const root = nodes.find(node => node.member?.role === 'conductor');
	const byName = new Map(nodes.map(node => [node.member?.name ?? node.id, node]));
	function latest(name?: string) {
		let node = name ? byName.get(name) : undefined;
		const seen = new Set<TeamNode>();
		while (node && node.member?.supersededBy) {
			if (seen.has(node)) { return undefined; }
			seen.add(node);
			node = byName.get(node.member.supersededBy);
		}
		return node;
	}

	const parents = new Map<TeamNode, TeamNode>();
	const histories = new Map<TeamNode, TeamNode>();
	for (const node of nodes) {
		if (node === root) { continue; }
		const member = node.member!;
		const replacement = latest(member.supersededBy);
		if (replacement) {
			let history = histories.get(replacement);
			if (!history) {
				history = { id: 'history-' + replacement.id, children: [] };
				histories.set(replacement, history);
				replacement.children.unshift(history);
			}
			parents.set(node, history);
			history.children.push(node);
			continue;
		}

		let parent = latest(reviewTarget(member)) ?? latest(member.dependsOn?.[0]) ?? root;
		// Break malformed dependency cycles at the root so every session stays reachable.
		for (let ancestor = parent; ancestor; ancestor = parents.get(ancestor)) {
			if (ancestor === node) { parent = root; break; }
		}
		if (parent) {
			parents.set(node, parent);
			parent.children.push(node);
		}
	}
	return nodes.filter(node => !parents.has(node));
}

function taskBadges(member: TeamEntry, team: TeamState) {
	const badges = chatLabel('span', '', 'team-badges');
	const badge = (label: string, title = label, kind = '') => {
		const chip = chatLabel('span', label, 'team-badge');
		chip.title = title;
		if (kind) { chip.classList.add(kind); }
		badges.append(chip);
	};
	const review = reviewTarget(member);
	if (review) { badge('Reviews ' + review, undefined, 'team-relation'); }
	if (member.workspaceOf && member.workspaceOf !== review) { badge('Workspace of ' + member.workspaceOf); }
	for (const dependency of member.dependsOn ?? []) {
		if (dependency !== (review ?? member.dependsOn?.[0])) { badge('after ' + dependency, 'Depends on ' + dependency, 'team-relation'); }
	}
	if (member.supersededBy) { badge('Attempt ' + (member.attempt ?? 1)); }
	if (member.batch !== undefined) {
		const label = 'Batch ' + member.batch;
		const batch = team.members.filter(other => other.batch === member.batch && !other.supersededBy);
		const done = batch.filter(other => other.state === 'done').length;
		const mode = member.report === 'each' ? 'reported individually' : 'reported together';
		badge(label, [label, mode, done + '/' + batch.length + ' done'].join(' · '), 'team-batch');
	} else if (member.report === 'batch') { badge('Reported together'); }
	if (member.report === 'each') { badge('Reports individually'); }
	if (member.isolated || member.worktree) { badge('Isolated', member.worktree ?? 'Isolated worktree'); }
	if (member.readOnly) { badge('Read-only', 'No file edits declared'); }
	if (member.applied) { badge('Applied', 'Changes applied', 'team-applied'); }
	if (member.files?.length) { badge(member.files.length + (member.files.length === 1 ? ' file' : ' files'), member.files.join('\n')); }
	return badges;
}

/** Keep one keyboard stop in the tree, plus the focused session's actions. */
function enableTeamNavigation(list: HTMLElement) {
	list.setAttribute('role', 'tree');
	function select(item: HTMLElement, active: boolean) {
		item.tabIndex = active ? 0 : -1;
		const more = item.querySelector<HTMLElement>(':scope > .task-row > .task-more');
		if (more) { more.tabIndex = item.tabIndex; }
	}
	function activate(item: HTMLElement) {
		const previous = list.querySelector<HTMLElement>('[role=treeitem][tabindex="0"]');
		if (previous === item) { return; }
		if (previous) { select(previous, false); }
		select(item, true);
	}
	list.addEventListener('focusin', event => {
		const item = (event.target as HTMLElement).closest<HTMLElement>('[role=treeitem]');
		if (item) { activate(item); }
	});
	list.addEventListener('keydown', event => {
		const item = event.target as HTMLElement;
		if (event.key === 'Escape' && item.closest('.task-row')) {
			const row = item.closest('.task-row')!;
			row.querySelector<HTMLButtonElement>('.task-more[aria-expanded=true]')?.click();
			row.parentElement!.focus({ preventScroll: true });
			return;
		}
		if (item.role !== 'treeitem' || event.altKey || event.ctrlKey || event.metaKey) { return; }
		const expanded = item.getAttribute('aria-expanded');
		const row = item.firstElementChild!;
		const toggle = row.querySelector<HTMLButtonElement>('.task-toggle');
		let next: HTMLElement | null | undefined;
		switch (event.key) {
			case 'ArrowRight':
				if (expanded === 'false') { toggle?.click(); }
				else { next = item.querySelector<HTMLElement>('[role=treeitem]'); }
				break;
			case 'ArrowLeft':
				if (expanded === 'true') { toggle?.click(); }
				else { next = item.parentElement?.closest<HTMLElement>('[role=treeitem]'); }
				break;
			case 'ArrowDown':
			case 'ArrowUp':
			case 'Home':
			case 'End': {
				const items = Array.from(list.querySelectorAll<HTMLElement>('[role=treeitem]')).filter(node => !node.closest('[hidden]'));
				next = event.key === 'Home' ? items[0] : event.key === 'End' ? items.at(-1)
					: items[items.indexOf(item) + (event.key === 'ArrowUp' ? -1 : 1)];
				break;
			}
			case 'Enter':
			case ' ':
				(row.querySelector<HTMLButtonElement>('.task-open') ?? toggle)?.click();
				break;
			default: return;
		}
		event.preventDefault();
		if (next) {
			next.focus({ preventScroll: true });
			next.firstElementChild!.scrollIntoView({ block: 'nearest' });
		}
	});
	return activate;
}

/** Keep the transcript usable in a narrow sidebar. The strip maps one segment to each current assignment. */
function createTeamBar() {
	const bar = element('team-bar');
	const git = createGitIndicator('team-git');
	const toggle = element<HTMLButtonElement>('team-toggle');
	const panel = element('team-panel');
	const name = element('team-name');
	const summary = element('team-summary');
	const progress = element('team-progress');
	const stats = element('team-stats');
	const notice = chatLabel('span', '', 'team-notice');
	const totals = chatLabel('span', '');
	stats.append(notice, totals);
	const list = element('team-members');
	const activate = enableTeamNavigation(list);
	const expansion = new Map<string, boolean>();
	const refresh = new Map<string, (member: TeamEntry) => void>();
	const shortCount = new Intl.NumberFormat(document.documentElement.lang, { notation: 'compact', maximumFractionDigits: 1 });
	const stop = element<HTMLButtonElement>('team-stop');
	let shown: { tab: string; team?: TeamState } = { tab: '' };
	let rendered = '';
	let expanded = true;
	let detailId = '';
	let timer: number | undefined;

	function updateHeading() {
		const team = shown.team;
		if (!team) { return; }
		const current = team.members.find(member => member.id === shown.tab && member.role !== 'conductor');
		name.textContent = !expanded && current ? current.title : team.name;
		name.title = current ? team.name + ' · ' + current.title : team.name;
	}

	stop.addEventListener('click', () => post({ type: 'stopTeam' }));
	toggle.addEventListener('click', () => {
		expanded = !expanded;
		panel.hidden = !expanded;
		updateHeading();
		toggle.setAttribute('aria-expanded', String(expanded));
		if (expanded) { list.querySelector('.task-open[aria-current=true]')?.scrollIntoView({ block: 'nearest' }); }
	});

	function row(item: HTMLElement, member: TeamEntry, team: TeamState) {
		const body = chatLabel('div', '', 'task-row');
		body.dataset.id = member.id;
		body.dataset.state = member.state;
		body.dataset.agent = member.agent;
		const open = chatLabel('button', '', 'task-open');
		open.type = 'button';
		open.tabIndex = -1;
		open.setAttribute('aria-current', String(member.id === shown.tab));
		item.setAttribute('aria-current', String(member.id === shown.tab));
		const state = chatLabel('span', taskStatus(member), 'team-state');
		state.prepend(strokeIcon(teamIcons[member.state]));
		const title = chatLabel('span', member.title, 'team-title');
		const agent = member.detail + (member.profile ? ' #' + member.profile : '');
		const caption = chatLabel('span', '', 'team-caption');
		const identity = chatLabel('span', [agent, member.name].filter(Boolean).join(' · '), 'team-identity');
		if (member.profile) { identity.title = team.profiles?.[member.profile - 1] ?? agent; }
		const meta = chatLabel('span', '', 'team-meta');
		caption.append(chatLabel('span', '', 'agent-icon'), identity, meta);
		const badges = taskBadges(member, team);
		open.append(title, state, caption, badges);
		if (member.held) { state.classList.add('team-held'); }
		if (member.reason) { open.append(chatLabel('span', member.reason, 'team-reason')); }
		const label = [member.title, taskStatus(member), agent, member.name, ...Array.from(badges.children, badge => badge.textContent), member.reason].filter(Boolean).join(', ');
		item.setAttribute('aria-label', label);
		open.setAttribute('aria-label', 'Open ' + label);
		open.addEventListener('click', () => {
			item.focus({ preventScroll: true });
			if (member.id !== tabId) { post({ type: 'openTeamSession', id: member.id }); }
		});

		const more = chatLabel('button', '', 'task-more');
		more.type = 'button';
		more.tabIndex = -1;
		more.title = 'Details and actions for ' + member.title;
		more.setAttribute('aria-label', more.title);
		more.append(strokeIcon('M4 10h.5m5.25 0h.5m5.25 0h.5'));
		const details = taskActions(member, team.profiles ?? []);
		const usage = chatLabel('div', '');
		details.prepend(usage);
		const hasDetails = !!details.textContent || !!details.querySelector('button');
		function expand(show: boolean) {
			more.setAttribute('aria-expanded', String(show));
			details.hidden = !show;
		}
		expand(detailId === member.id);
		more.addEventListener('click', () => {
			const previous = list.querySelector<HTMLButtonElement>('.task-more[aria-expanded=true]');
			if (previous && previous !== more) {
				previous.setAttribute('aria-expanded', 'false');
				previous.nextElementSibling!.setAttribute('hidden', '');
			}
			detailId = details.hidden ? member.id : '';
			expand(detailId === member.id);
			if (!details.hidden) { body.scrollIntoView({ block: 'nearest' }); }
		});
		body.append(open, more, details);
		refresh.set(member.id, current => {
			const elapsed = current.startedAt || current.elapsedMs ? taskTime(current.elapsedMs, current.startedAt) : '';
			const count = current.tokens ?? current.contextTokens;
			const tokens = count === undefined ? '' : shortCount.format(count) + (current.tokens === undefined ? ' context' : ' tok');
			const text = [elapsed, tokens].filter(Boolean).join(' · ');
			if (meta.textContent !== text) { meta.textContent = text; }
			const full = [current.activity, teamUsage(current), elapsed].filter(Boolean).join(' · ');
			if (!open.title || usage.textContent !== full) {
				usage.textContent = full;
				more.hidden = !hasDetails && !full;
				open.title = [label, full].filter(Boolean).join('\n');
			}
		});
		return body;
	}

	function treeItem(node: TeamNode, level: number, team: TeamState, reveal: boolean): HTMLElement {
		const item = chatLabel('div', '', node.member ? 'task-node' : 'task-node task-history');
		item.dataset.id = node.id;
		item.setAttribute('role', 'treeitem');
		item.setAttribute('aria-level', String(level));
		item.tabIndex = -1;
		const body = node.member ? row(item, node.member, team) : chatLabel('div', '', 'task-row');
		item.append(body);
		if (node.children.length) {
			const group = chatLabel('div', '');
			group.setAttribute('role', 'group');
			group.append(...node.children.map(child => treeItem(child, level + 1, team, reveal)));
			item.append(group);
			const button = chatLabel('button', '', 'task-toggle');
			button.type = 'button';
			button.tabIndex = -1;
			button.append(chatGlyph('next'));
			const title = node.member?.title ?? (node.children.length === 1 ? '1 earlier attempt' : node.children.length + ' earlier attempts');
			if (!node.member) {
				button.append(title);
				item.setAttribute('aria-label', title);
			}
			const expand = (show: boolean) => {
				item.setAttribute('aria-expanded', String(show));
				group.hidden = !show;
				button.title = (show ? 'Collapse ' : 'Expand ') + title;
				button.setAttribute('aria-label', button.title);
			};
			if (reveal && group.querySelector('[aria-current=true]')) { expansion.set(node.id, true); }
			expand(expansion.get(node.id) ?? !!node.member);
			button.addEventListener('click', () => {
				expand(!!group.hidden);
				expansion.set(node.id, !group.hidden);
				item.focus({ preventScroll: true });
			});
			body.prepend(button);
		}
		return item;
	}

	function renderTree(team: TeamState, tab: string, tick: () => void) {
		const focus = list.contains(document.activeElement) ? document.activeElement as HTMLElement : undefined;
		const previous = (focus ?? list.querySelector('[role=treeitem][tabindex="0"]'))?.closest<HTMLElement>('[role=treeitem]')?.dataset.id;
		const reassign = list.querySelector('details[open]')?.closest<HTMLElement>('.task-row')?.dataset.id;
		const changed = list.querySelector<HTMLElement>('.task-node[aria-current=true]')?.dataset.id !== tab;
		const scroll = list.scrollTop;
		refresh.clear();
		list.replaceChildren(...teamTree(team.members).map(node => treeItem(node, 1, team, changed)));
		tick();
		const items = Array.from(list.querySelectorAll<HTMLElement>('[role=treeitem]'));
		const current = items.find(item => item.dataset.id === tab);
		const target = items.find(item => item.dataset.id === previous && !item.closest('[role=group][hidden]'));
		const active = (changed ? current : target) ?? items[0];
		if (active) { activate(active); }
		if (reassign) { items.find(item => item.dataset.id === reassign)?.querySelector('details')?.setAttribute('open', ''); }
		if (focus && target && !changed) {
			const selector = focus.dataset.action ? '[data-action="' + focus.dataset.action + '"]'
				: focus.tagName === 'SUMMARY' ? 'summary' : focus.classList.contains('task-more') ? '.task-more' : '';
			const control = selector ? target.firstElementChild!.querySelector<HTMLElement>(selector) : undefined;
			(control ?? target).focus({ preventScroll: true });
		} else if (focus) { active?.focus({ preventScroll: true }); }
		list.scrollTop = scroll;
		if (changed && expanded) { current?.firstElementChild!.scrollIntoView({ block: 'nearest' }); }
	}

	function render(tab: string) {
		const team = shown.tab === tab ? shown.team : undefined;
		bar.hidden = !team;
		git.render(team?.git, team?.cwd);
		window.clearInterval(timer);
		if (!team) { return; }
		const tick = () => {
			const text = [teamUsage(team), team.started || team.elapsed ? taskTime(team.elapsed, team.started) : ''].filter(Boolean).join(' · ');
			if (totals.textContent !== text) { totals.textContent = text; }
			for (const member of team.members) { refresh.get(member.id)?.(member); }
		};
		if (team.started || team.members.some(member => member.startedAt)) { timer = window.setInterval(tick, 1000); }

		// Frequent usage and activity messages only touch the live values. Keep the tree,
		// its scroll position, focus, action controls and spinner animations intact.
		const structure = JSON.stringify([tab, team.name, team.members, team.profiles], (key, value) =>
			['tokens', 'contextTokens', 'activity', 'startedAt', 'elapsedMs'].includes(key) ? undefined : value);
		if (structure === rendered) { tick(); return; }
		rendered = structure;
		renderTree(team, tab, tick);
		const tasks = team.members.filter(member => member.role !== 'conductor' && !member.supersededBy);
		const done = tasks.filter(member => member.state === 'done').length;
		const attention = team.members.find(member => member.state === 'input') ?? tasks.find(member => member.state === 'failed' || member.state === 'blocked');
		const active = team.members.filter(member => ['working', 'input'].includes(member.state)).length;
		updateHeading();
		summary.dataset.state = attention?.state ?? '';
		summary.textContent = tasks.length ? done + '/' + tasks.length + ' done' : active ? 'Planning' : 'Team';
		stop.hidden = !active && !tasks.some(member => member.state === 'queued' || member.state === 'blocked');
		progress.replaceChildren(...tasks.map(task => {
			const part = document.createElement('span');
			part.dataset.state = task.state;
			part.title = task.title + ' · ' + taskStatus(task);
			return part;
		}));
		notice.dataset.state = attention?.state ?? '';
		notice.textContent = attention?.state === 'input' ? 'Needs input'
			: attention ? tasks.filter(task => task.state === attention.state).length + ' ' + teamStates[attention.state].toLowerCase()
				: active ? active + ' active' : '';
	}

	return {
		locked(tab: string) {
			return shown.tab === tab ? shown.team?.members.find(member => member.id === tab)?.unavailable : undefined;
		},
		update(tab: string, team: TeamState | undefined, current: string) {
			shown = { tab, team };
			render(current);
		},
		show: render,
	};
}

/** A message that carries the reports of a team's members to its conductor. */
function renderTeamReport(row: HTMLElement, report: string) {
	if (row.dataset.view !== 'report') {
		row.dataset.view = 'report';
		row.className = 'activity team-report';
		const details = document.createElement('details');
		const summary = document.createElement('summary');
		summary.className = 'activity-heading';
		summary.append(activityIcon(), chatLabel('span', 'Team report'), document.createElement('small'));
		summary.querySelector('path')!.setAttribute('d', activityPaths.plan);
		const body = document.createElement('div');
		body.className = 'activity-body markdown-body';
		details.append(summary, body);
		row.replaceChildren(details);
		details.addEventListener('toggle', () => {
			body.replaceChildren();
			if (details.open) { body.append(formatted(row.dataset.report ?? '')); }
		});
	}
	if (row.dataset.report === report) { return; }
	row.dataset.report = report;
	const members = Array.from(report.matchAll(/^### (?<name>\S+) · .* — (?<outcome>[^\n]+)$/gm), match => match.groups!);
	const failed = members.filter(member => member.outcome.startsWith('failed')).length;
	const senders = Array.from(report.matchAll(/^Message from ((?:worker|reviewer)-\d+)$/gm), match => match[1]);
	row.querySelector('summary span')!.textContent = members.length ? 'Team report' : 'Team message';
	row.querySelector('small')!.textContent = !members.length ? [...new Set(senders)].join(', ')
		: members.length === 1 ? members[0].name + ' ' + members[0].outcome.split(' · ')[0]
		: members.length + ' members' + (failed ? ' · ' + failed + ' failed' : '');
	const details = row.querySelector('details')!;
	if (details.open) { details.lastElementChild!.replaceChildren(formatted(report)); }
}
