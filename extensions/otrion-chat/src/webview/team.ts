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
	if (report?.groups) { return { text: 'Team report', report: report.groups.body }; }
	const brief = /\s*<otrion-team(?<attributes>\s[^>]*)?>[\s\S]*<\/otrion-team>\s*$/.exec(text);
	if (!brief) { return { text }; }
	return { text: text.slice(0, brief.index), fromConductor: !/^Message from (?:worker|reviewer)-\d+\n/.test(text) && /\sfrom="conductor"/.test(brief.groups?.attributes ?? '') };
}

const teamRoles = { conductor: 'Conductor', worker: 'Worker', reviewer: 'Reviewer' };
const teamStates = {
	idle: '', working: 'Running', input: 'Needs input', queued: 'Queued', blocked: 'Blocked', done: 'Done', failed: 'Failed', stopped: 'Stopped', interrupted: 'Interrupted',
};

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
	note([member.name, member.attempt && member.attempt > 1 ? 'Attempt ' + member.attempt : '', teamUsage(member)].filter(Boolean).join(' · '));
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
	if ((member.canDiff && !['blocked', 'queued'].includes(member.state)) || member.worktree) { actions.append(button('View changes', 'diff')); }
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

/** Keep the transcript usable in a narrow sidebar. The strip maps one segment to each current assignment. */
function createTeamBar() {
	const bar = element('team-bar');
	const toggle = element<HTMLButtonElement>('team-toggle');
	const panel = element('team-panel');
	const name = element('team-name');
	const summary = element('team-summary');
	const progress = element('team-progress');
	const stats = element('team-stats');
	const list = element('team-members');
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
		if (expanded) { list.querySelector('[aria-current=true]')?.scrollIntoView({ block: 'nearest' }); }
	});

	function row(member: TeamEntry, profiles: string[]) {
		const item = chatLabel('div', '', 'task-row');
		item.dataset.id = member.id;
		item.dataset.state = member.supersededBy ? 'idle' : member.state;
		item.dataset.agent = member.agent;
		const open = document.createElement('button');
		open.type = 'button';
		open.className = 'task-open';
		open.setAttribute('aria-current', String(member.id === tabId));
		const state = member.supersededBy ? 'Replaced' : teamStates[member.state];
		const folder = member.applied ? 'Applied' : member.worktree && member.state === 'done' ? 'Review & apply' : member.isolated ? 'Worktree' : '';
		const subtitle = [member.detail, member.reason || member.activity || folder].filter(Boolean).join(' · ');
		const title = member.role === 'conductor' ? member.title + ' · ' + member.detail : member.title;
		open.title = [member.name ?? teamRoles[member.role], title, subtitle, state].filter(Boolean).join('\n');
		open.setAttribute('aria-label', 'Open ' + open.title.replaceAll('\n', ', '));
		const copy = chatLabel('span', '', 'task-copy');
		copy.append(chatLabel('span', title, 'team-title'));
		if (member.role !== 'conductor') { copy.append(chatLabel('span', subtitle, 'team-caption')); }
		const mark = chatLabel('span', state, 'team-state');
		if (member.state === 'done' && !member.supersededBy) { mark.prepend(chatGlyph('check')); }
		open.append(chatLabel('span', '', 'agent-icon'), copy, mark);
		open.addEventListener('click', () => { if (member.id !== tabId) { post({ type: 'openTeamSession', id: member.id }); } });
		const more = chatLabel('button', '', 'task-more');
		more.type = 'button';
		more.title = 'Details and actions for ' + member.title;
		more.setAttribute('aria-label', more.title);
		more.append(strokeIcon('M4 10h.5m5.25 0h.5m5.25 0h.5'));
		item.append(open, more);
		const details = taskActions(member, profiles);
		const time = chatLabel('span', '', 'task-time');
		if (member.startedAt || member.elapsedMs) { details.prepend(time); }
		more.hidden = !details.textContent && !time.parentElement && !details.querySelector('button');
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
			if (!details.hidden) { item.scrollIntoView({ block: 'nearest' }); }
		});
		item.append(details);
		return { item, tick() { time.textContent = taskTime(member.elapsedMs, member.startedAt); } };
	}

	function render(tab: string) {
		const team = shown.tab === tab ? shown.team : undefined;
		bar.hidden = !team;
		const serialized = JSON.stringify([tab, team]);
		if (serialized === rendered) { return; }
		rendered = serialized;
		window.clearInterval(timer);
		if (!team) { return; }
		const tasks = team.members.filter(member => member.role !== 'conductor' && !member.supersededBy);
		const done = tasks.filter(member => member.state === 'done').length;
		const attention = team.members.find(member => member.state === 'input') ?? tasks.find(member => member.state === 'failed' || member.state === 'blocked');
		const active = team.members.filter(member => ['working', 'input'].includes(member.state)).length;
		const queued = tasks.filter(member => member.state === 'queued').length;
		updateHeading();
		summary.dataset.state = attention?.state ?? '';
		summary.textContent = attention?.state === 'input' ? 'Needs input'
			: attention ? tasks.filter(task => task.state === attention.state).length + ' ' + teamStates[attention.state].toLowerCase()
				: tasks.length ? done + '/' + tasks.length + ' done' : active ? 'Planning' : 'Team';
		stop.hidden = !active && !queued && !tasks.some(member => member.state === 'blocked');
		progress.replaceChildren(...tasks.map(task => {
			const part = document.createElement('span');
			part.dataset.state = task.state;
			part.title = task.title + ' · ' + teamStates[task.state];
			return part;
		}));
		const counts = [attention && tasks.length ? done + '/' + tasks.length + ' done' : '', active ? active + ' active' : '', queued ? queued + ' queued' : '', teamUsage(team)];
		const rows = team.members.map(member => row(member, team.profiles ?? []));
		const tick = () => {
			stats.textContent = [...counts, team.started || team.elapsed ? taskTime(team.elapsed, team.started) : ''].filter(Boolean).map(value => value.replaceAll(' ', '\u00a0')).join('\u00a0· ');
			for (const entry of rows) { entry.tick(); }
		};
		tick();
		if (team.started || active) { timer = window.setInterval(tick, 1000); }
		const focus = list.contains(document.activeElement) ? document.activeElement as HTMLElement : undefined;
		const previous = focus?.closest<HTMLElement>('.task-row')?.dataset.id;
		const reassign = list.querySelector('details[open]')?.closest<HTMLElement>('.task-row')?.dataset.id;
		const changed = list.querySelector('[aria-current=true]')?.closest<HTMLElement>('.task-row')?.dataset.id !== tab;
		list.replaceChildren(...rows.map(entry => entry.item));
		for (const { item } of rows) {
			if (item.dataset.id === reassign) { item.querySelector('details')?.setAttribute('open', ''); }
			if (focus && item.dataset.id === previous) {
				const selector = focus.dataset.action ? '[data-action="' + focus.dataset.action + '"]' : focus.classList.contains('task-open') ? '.task-open' : '.task-more';
				(item.querySelector<HTMLElement>(selector) ?? item.querySelector<HTMLElement>('.task-more'))?.focus({ preventScroll: true });
			}
		}
		if (changed) { list.querySelector('[aria-current=true]')?.scrollIntoView({ block: 'nearest' }); }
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
