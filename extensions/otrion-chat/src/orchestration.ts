/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { agents, isAgent, type AgentId } from './agentCatalog';

/** The parts a team member can play for its conductor. */
export type MemberRole = 'worker' | 'reviewer';

/** The agent that plays a role. Without a model or mode, its sessions start as that agent's new chats do. */
export interface RoleSetup {
	agent: AgentId;
	model?: string;
	mode?: string;
}

/** A team the user set up: who conducts, who does the work, and who reviews it. */
export interface Orchestrator {
	id: string;
	name: string;
	conductor: RoleSetup;
	worker: RoleSetup;
	reviewer?: RoleSetup;
}

/** Where this host keeps the user's orchestrators. */
export const orchestratorsKey = 'orchestrators.v1';
export const maximumOrchestrators = 20;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}

function readRole(value: unknown): RoleSetup | undefined {
	if (!isRecord(value) || !isAgent(value.agent)) { return undefined; }
	const option = (entry: unknown) => typeof entry === 'string' && entry && entry.length <= 200 ? entry : undefined;
	return { agent: value.agent, model: option(value.model), mode: option(value.mode) };
}

/** Reads one orchestrator from storage or from the settings page. Returns nothing for one that cannot run. */
export function readOrchestrator(value: unknown): Orchestrator | undefined {
	if (!isRecord(value)) { return undefined; }
	const name = typeof value.name === 'string' ? value.name.trim().replace(/\s+/g, ' ').slice(0, 60) : '';
	const conductor = readRole(value.conductor);
	const worker = readRole(value.worker);
	if (!name || !conductor || !worker || typeof value.id !== 'string' || !/^[\w-]{1,64}$/.test(value.id)) { return undefined; }
	return { id: value.id, name, conductor, worker, reviewer: readRole(value.reviewer) };
}

export function readOrchestrators(value: unknown): Orchestrator[] {
	const found = Array.isArray(value) ? value.flatMap(entry => readOrchestrator(entry) ?? []) : [];
	return found.filter((entry, index) => found.findIndex(other => other.id === entry.id) === index).slice(0, maximumOrchestrators);
}

/** The roles of a team in the order they are shown, with the agent of each. */
export function describeRoles(team: { conductor: RoleSetup; worker: RoleSetup; reviewer?: RoleSetup }) {
	const roles: [string, RoleSetup | undefined][] = [['Conductor', team.conductor], ['Worker', team.worker], ['Reviewer', team.reviewer]];
	return roles.flatMap(([label, role]) => role ? [label + ' ' + agents[role.agent].name] : []).join(' · ');
}

/** The team of a conductor's session: the orchestrator as it was when the session started. */
export interface TeamSetup {
	name: string;
	conductor: RoleSetup;
	worker: RoleSetup;
	reviewer?: RoleSetup;
	/** Whether the conductor has been told how the team works. */
	briefed?: boolean;
	/** How many members each role has had, to name the next one. */
	count?: Partial<Record<MemberRole, number>>;
}

export type MemberState = 'working' | 'done' | 'failed' | 'stopped' | 'interrupted';

/** What a session that works for a conductor knows about its place in the team. */
export interface TeamMember {
	/** The conductor's session. */
	parent: string;
	role: MemberRole;
	/** How the conductor names it, such as `worker-1`. */
	name: string;
	state: MemberState;
	/** Whether a turn the conductor asked for is running. */
	pending?: boolean;
	/** Whether the conductor knows how the last turn it asked for went. */
	reported?: boolean;
	/** The member's last reply to the conductor, or why there is none. */
	result?: string;
}

/** How a session's turn ended. */
export interface TurnEnd {
	/** Someone stopped the turn. */
	cancelled: boolean;
	/** The agent ended the turn itself. */
	finished: boolean;
	/** The agent's last message of the turn. */
	reply?: string;
	/** Why the turn failed or ended early. */
	note?: string;
}

/** The roles a conductor can delegate to. */
export function memberRoles(team: TeamSetup): MemberRole[] {
	return team.reviewer ? ['worker', 'reviewer'] : ['worker'];
}

// Team instructions travel inside prompts, so agents replay them with the conversation.
// The chat view folds these blocks away. Keep the patterns in webview/transcriptView.ts in step.
const briefBlock = /\s*<otrion-team(?:\s[^>]*)?>[\s\S]*<\/otrion-team>\s*$/;
const reportBlock = /^\s*<otrion-team-report>[\s\S]*<\/otrion-team-report>\s*$/;

/** A prompt as the user reads it, without the team instructions sent along with it. */
export function plainPrompt(text: string) {
	return reportBlock.test(text) ? 'Team report' : text.replace(briefBlock, '');
}

function block(attributes: string, lines: string[]) {
	return '\n\n<otrion-team ' + attributes + '>\n' + lines.join('\n') + '\n</otrion-team>';
}

/** What a conductor learns about its team with the first prompt. */
export function conductorBrief(team: TeamSetup) {
	const model = (role: RoleSetup) => agents[role.agent].name + (role.model ? ', ' + role.model : '');
	return block('role="conductor"', [
		'You are the conductor of the team "' + team.name + '" in Otrion. The message above is from the user. You plan the work, hand tasks to team members with the otrion-team tools, and answer the user.',
		'',
		'Team members',
		'- worker (' + model(team.worker) + '): carries out a task and reports back.',
		...(team.reviewer ? ['- reviewer (' + model(team.reviewer) + '): checks finished work and reports problems. It does not change files.'] : []),
		'',
		'How to work',
		'- Delegate the implementation to workers. Do only what needs no delegation yourself, such as answering a question.',
		'- `delegate` starts a member and returns at once. Members do not see this conversation, so put everything into the task: the goal, the files or area, constraints, and what to report back.',
		'- Members share this folder. Give members that work at the same time different files to change.',
		'- After delegating, end your turn with a short note on what is running. The reports arrive in one message when every working member has finished. Do not wait or poll.',
		'- Use `message` for a follow-up to a member that finished' + (team.reviewer ? ', for example to fix what the reviewer found' : '') + '. It still knows its earlier work.',
		team.reviewer ? '- When the work is done, have the reviewer check it and deal with what it finds. Then tell the user what was done.'
			: '- When the work is done, check the reports and tell the user what was done.',
	]);
}

/** What a member learns about its place in the team with its first task. */
export function memberBrief(member: TeamMember) {
	return block('role="' + member.role + '" name="' + member.name + '" from="conductor"', member.role === 'reviewer' ? [
		'You are ' + member.name + ', the reviewer of a team in Otrion. The message above is a review request from the conductor, the agent that coordinates the team. Review the work it describes as it is in this folder. Do not change files.',
		'',
		'Finish with a short report for the conductor: the problems you found, most serious first, each with its file and line and why it matters, or that you found none. The conductor only reads your final message.',
	] : [
		'You are ' + member.name + ', a worker of a team in Otrion. The message above is your task from the conductor, the agent that coordinates the team. Other members may work in this folder at the same time, so change only what your task covers.',
		'',
		'Finish with a short report for the conductor: what you did, the files you changed, and anything left open or that you could not verify. The conductor only reads your final message.',
	]);
}

function followUp() {
	return block('from="conductor"', ['A follow-up from the conductor. Finish with a short report, as before.']);
}

const outcomes: Record<MemberState, string> = {
	working: 'working', done: 'finished', failed: 'failed', stopped: 'stopped by the user', interrupted: 'interrupted when Otrion closed',
};

interface MemberSession {
	id: string;
	title: string;
	member: TeamMember;
}

function reportMessage(members: MemberSession[]) {
	return '<otrion-team-report>\n' + members.map(({ title, member }) =>
		'### ' + member.name + ' · ' + title + ' — ' + outcomes[member.state] + '\n\n' + (member.result || 'It gave no report.')
	).join('\n\n') + '\n</otrion-team-report>';
}

/** What the hub needs from the window that runs the sessions. */
export interface TeamSessions {
	team(conductor: string): TeamSetup | undefined;
	/** A session's place in a team, for the session of a member. */
	member(session: string): TeamMember | undefined;
	/** The sessions a conductor delegated to, oldest first. */
	members(conductor: string): MemberSession[];
	/** Adds the session of a new member and returns its id. */
	add(conductor: string, member: TeamMember, setup: RoleSetup, title: string): string;
	/** Starts a turn of a session that is idle. Resolves to why it could not, if so. */
	prompt(session: string, text: string): Promise<string | undefined>;
	stop(session: string): void;
	busy(session: string): boolean;
	/** Whether a session waits for the user to answer its agent. */
	waiting(session: string): boolean;
	/** Team state changed and has to be shown and saved. */
	changed(): void;
}

/** How many members of a team work at the same time. */
export const maximumWorking = 4;
/** How many members a team can have. Further work goes to existing members. */
export const maximumMembers = 24;
const maximumReport = 16_000;

function clip(text: string, length = maximumReport) {
	return text.length > length ? text.slice(0, length) + '\n… (shortened)' : text;
}

function text(value: unknown, length: number) {
	return typeof value === 'string' ? value.trim().slice(0, length) : '';
}

/**
 * Runs the teams of a window: starts members for conductors, and tells each conductor how the
 * work it handed out went once every member it waits for has finished.
 */
export class TeamHub {
	/** Members a conductor stopped itself. It needs no report about those. */
	readonly #stoppedByConductor = new Set<string>();
	/** Conductors whose report is on its way into a turn. */
	readonly #reporting = new Set<string>();
	/** The members whose reports went into the turn a conductor is in. */
	readonly #sent = new Map<string, TeamMember[]>();

	constructor(private readonly sessions: TeamSessions) {}

	/** Runs a team tool for a conductor. Rejects with what the conductor should read instead of a result. */
	async call(conductor: string, tool: string, input: Record<string, unknown>): Promise<string> {
		const team = this.sessions.team(conductor);
		if (!team) { throw new Error('This session has no team.'); }
		const members = this.sessions.members(conductor);
		const named = () => {
			const name = text(input.member, 40);
			const found = members.find(({ member }) => member.name === name);
			if (!found) { throw new Error(members.length ? 'No member is named "' + name + '". Members: ' + members.map(({ member }) => member.name).join(', ') + '.' : 'The team has no members yet. Start one with `delegate`.'); }
			return found;
		};
		const working = () => {
			if (members.filter(({ member }) => member.pending).length >= maximumWorking) {
				throw new Error(maximumWorking + ' members are working already. Hand out more work after their reports arrive.');
			}
		};
		switch (tool) {
			case 'delegate': {
				const roles = memberRoles(team);
				const role = roles.find(candidate => candidate === input.role) ?? (input.role === undefined ? 'worker' : undefined);
				const task = text(input.task, 100_000);
				if (!role) { throw new Error('This team has no ' + text(input.role, 40) + '. Roles: ' + roles.join(', ') + '.'); }
				if (!task) { throw new Error('Describe the task.'); }
				working();
				if (members.length >= maximumMembers) { throw new Error('This team has had ' + maximumMembers + ' members, which is its limit. Send further work to a member with `message`.'); }
				const number = (team.count?.[role] ?? 0) + 1;
				team.count = { ...team.count, [role]: number };
				const member: TeamMember = { parent: conductor, role, name: role + '-' + number, state: 'working', pending: true, reported: false };
				const title = text(input.title, 80) || task.split(/\r?\n/)[0].slice(0, 80);
				const session = this.sessions.add(conductor, member, team[role]!, title);
				await this.#start(session, member, task + memberBrief(member));
				return 'Started ' + member.name + ' on "' + title + '". ' + this.#waitNote(conductor);
			}
			case 'message': {
				const { id, member } = named();
				const message = text(input.text, 100_000);
				if (!message) { throw new Error('Write the message.'); }
				if (member.pending || this.sessions.busy(id)) { throw new Error(member.name + ' is still working. Its report arrives when it has finished.'); }
				working();
				member.pending = true;
				member.state = 'working';
				member.reported = false;
				await this.#start(id, member, message + followUp());
				return 'Sent to ' + member.name + '. ' + this.#waitNote(conductor);
			}
			case 'stop': {
				const { id, member } = named();
				if (!this.sessions.busy(id)) { return member.name + ' is not working.'; }
				if (member.pending) { this.#stoppedByConductor.add(id); }
				this.sessions.stop(id);
				return 'Stopping ' + member.name + '.';
			}
			case 'status':
				return members.length ? members.map(({ id, title, member }) => {
					const state = this.sessions.busy(id) ? this.sessions.waiting(id) ? 'waiting for the user to answer it' : 'working' : outcomes[member.state];
					const result = member.state !== 'working' && member.result ? '\n' + clip(member.result, 2000).replace(/^/gm, '  ') : '';
					return '- ' + member.name + ' · ' + title + ' — ' + state + result;
				}).join('\n') : 'The team has no members yet.';
			default:
				throw new Error('The team has no tool named "' + tool + '".');
		}
	}

	async #start(session: string, member: TeamMember, prompt: string) {
		this.sessions.changed();
		const failure = await this.sessions.prompt(session, prompt);
		if (failure === undefined) { return; }
		member.pending = false;
		member.state = 'failed';
		member.result = failure;
		member.reported = true;
		this.sessions.changed();
		throw new Error('Could not start ' + member.name + ': ' + failure);
	}

	#waitNote(conductor: string) {
		const names = this.sessions.members(conductor).filter(({ member }) => member.pending).map(({ member }) => member.name);
		return 'Working now: ' + names.join(', ') + '. Their reports arrive in one message when all of them have finished. End your turn unless you have more to hand out.';
	}

	/** Records how a turn of a team's session ended, and reports to the conductor when its team is done. */
	turnEnded(session: string, end: TurnEnd) {
		const member = this.sessions.member(session);
		if (!member) {
			if (!this.sessions.team(session)) { return; }
			const sent = this.#sent.get(session);
			this.#sent.delete(session);
			// A conductor the user stopped is not sent straight back to work.
			if (end.cancelled) { return; }
			if (!end.finished) {
				// The reports may not have reached the agent. They go out again after its next turn.
				for (const entry of sent ?? []) { entry.reported = false; }
				this.sessions.changed();
				return;
			}
			void this.#report(session);
			return;
		}
		// Turns the user started in a member's session are the user's own business.
		if (!member.pending) { return; }
		member.pending = false;
		member.state = end.cancelled ? 'stopped' : end.finished ? 'done' : 'failed';
		member.result = clip(end.cancelled ? '' : end.finished ? end.reply || end.note || '' : end.note || 'The turn ended without a reply.');
		member.reported = this.#stoppedByConductor.delete(session);
		this.sessions.changed();
		void this.#report(member.parent);
	}

	/** Marks a member whose turn ended with the window that ran it. */
	interrupt(session: string) {
		const member = this.sessions.member(session);
		if (!member?.pending) { return; }
		member.pending = false;
		member.state = 'interrupted';
		member.result = '';
		member.reported = false;
		this.sessions.changed();
	}

	/** Stops the conductor and every working member. */
	stopTeam(conductor: string) {
		for (const { id } of this.sessions.members(conductor)) {
			if (this.sessions.busy(id)) { this.sessions.stop(id); }
		}
		if (this.sessions.busy(conductor)) { this.sessions.stop(conductor); }
	}

	/**
	 * Sends the conductor the reports it has not seen, once nobody it waits for is working. Members
	 * the user stopped are only mentioned along with other news: stopping is the user taking over.
	 */
	async #report(conductor: string) {
		if (this.#reporting.has(conductor) || this.sessions.busy(conductor)) { return; }
		const members = this.sessions.members(conductor);
		if (members.some(({ member }) => member.pending)) { return; }
		const news = members.filter(({ member }) => !member.reported && member.state !== 'working');
		if (!news.some(({ member }) => member.state === 'done' || member.state === 'failed')) { return; }
		for (const { member } of news) { member.reported = true; }
		this.#reporting.add(conductor);
		let failure: string | undefined;
		try {
			failure = await this.sessions.prompt(conductor, reportMessage(news));
		} catch (error) {
			failure = error.message;
		} finally {
			this.#reporting.delete(conductor);
		}
		if (failure === undefined) {
			this.#sent.set(conductor, news.map(({ member }) => member));
		} else {
			// The conductor's next turn end tries again.
			for (const { member } of news) { member.reported = false; }
		}
		this.sessions.changed();
	}
}
