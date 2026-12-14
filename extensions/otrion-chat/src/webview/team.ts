/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

interface TeamEntry {
	id: string;
	role: 'conductor' | 'worker' | 'reviewer';
	agent: string;
	title: string;
	/** The name of the agent that plays the role. */
	detail: string;
	state: 'idle' | 'working' | 'input' | 'done' | 'failed' | 'stopped' | 'interrupted';
}

interface TeamState {
	name: string;
	members: TeamEntry[];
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
	return { text: text.slice(0, brief.index), fromConductor: /\sfrom="conductor"/.test(brief.groups?.attributes ?? '') };
}

const teamRoles = { conductor: 'Conductor', worker: 'Worker', reviewer: 'Reviewer' };
const teamStates = {
	idle: '', working: 'Working', input: 'Needs input', done: 'Done', failed: 'Failed', stopped: 'Stopped', interrupted: 'Interrupted',
};

/** The bar above a team's sessions. It moves between the conductor and its members and shows what each is doing. */
function createTeamBar() {
	const bar = element('team-bar');
	const name = element('team-name');
	const list = element('team-members');
	const stop = element<HTMLButtonElement>('team-stop');
	let shown: { tab: string; team?: TeamState } = { tab: '' };
	let rendered = '';

	stop.addEventListener('click', () => post({ type: 'stopTeam' }));
	// A mouse wheel moves along the members when there are more than fit.
	list.addEventListener('wheel', event => {
		if (event.deltaX || list.scrollWidth <= list.clientWidth) { return; }
		list.scrollLeft += event.deltaY;
		event.preventDefault();
	}, { passive: false });

	function render(tab: string) {
		const team = shown.tab === tab ? shown.team : undefined;
		bar.hidden = !team;
		const serialized = JSON.stringify([tab, team]);
		if (!team || serialized === rendered) { return; }
		rendered = serialized;
		name.textContent = team.name;
		name.title = team.name;
		const focused = list.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.id : undefined;
		list.replaceChildren(...team.members.map(member => {
			const button = document.createElement('button');
			button.type = 'button';
			button.dataset.id = member.id;
			button.dataset.state = member.state;
			button.dataset.agent = member.agent;
			button.setAttribute('role', 'tab');
			button.setAttribute('aria-selected', String(member.id === tab));
			const state = teamStates[member.state];
			button.title = [teamRoles[member.role] + ' · ' + member.detail, member.role === 'conductor' ? '' : member.title, state].filter(Boolean).join('\n');
			button.setAttribute('aria-label', [teamRoles[member.role], member.role === 'conductor' ? '' : member.title, state].filter(Boolean).join(', '));
			const logo = document.createElement('span');
			logo.className = 'agent-icon';
			const mark = document.createElement('span');
			mark.className = 'team-state';
			if (member.state === 'done') { mark.append(chatGlyph('check')); }
			button.append(logo, chatLabel('span', member.title, 'team-title'), mark);
			button.addEventListener('click', () => { if (member.id !== tabId) { post({ type: 'openTeamSession', id: member.id }); } });
			return button;
		}));
		if (focused) { list.querySelector<HTMLElement>('[data-id="' + focused + '"]')?.focus({ preventScroll: true }); }
		list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
		stop.hidden = !team.members.some(member => member.state === 'working' || member.state === 'input');
	}

	return {
		/** Keeps the team of a session. It appears once that session is the one on screen. */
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
	const failed = members.filter(member => member.outcome === 'failed').length;
	row.querySelector('small')!.textContent = members.length === 1 ? members[0].name + ' ' + members[0].outcome
		: members.length + ' members' + (failed ? ' · ' + failed + ' failed' : '');
	const details = row.querySelector('details')!;
	if (details.open) { details.lastElementChild!.replaceChildren(formatted(report)); }
}
