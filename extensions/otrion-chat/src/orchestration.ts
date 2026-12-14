/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { agents, isAgent, type AgentId } from './agentCatalog';
import type { GitState } from './gitState';
import type { TeamWorktree } from './teamWorktrees';

/** The parts a team member can play for its conductor. */
export type MemberRole = 'worker' | 'reviewer';

/** The agent that plays a role. Without a model or mode, its sessions start as that agent's new chats do. */
export interface RoleSetup {
	agent: AgentId;
	model?: string;
	mode?: string;
	description?: string;
}

/** A team the user set up: who conducts, who does the work, and who reviews it. */
export interface Orchestrator {
	id: string;
	name: string;
	conductor: RoleSetup;
	worker: RoleSetup;
	/** Full roster. Presets from before rosters have only the first worker. */
	workers?: RoleSetup[];
	parallel?: number;
	isolation?: 'shared' | 'auto' | 'isolated';
	autoFix?: boolean;
	reviewCycles?: number;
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
	const description = text(value.description, 240).replace(/\s+/g, ' ');
	return { agent: value.agent, model: option(value.model), mode: option(value.mode), ...(description ? { description } : {}) };
}

/** Reads one orchestrator from storage or from the settings page. Returns nothing for one that cannot run. */
export function readOrchestrator(value: unknown): Orchestrator | undefined {
	if (!isRecord(value)) { return undefined; }
	const name = typeof value.name === 'string' ? value.name.trim().replace(/\s+/g, ' ').slice(0, 60) : '';
	const conductor = readRole(value.conductor);
	const workers = Array.isArray(value.workers) ? value.workers.slice(0, 8).flatMap(entry => readRole(entry) ?? []) : [];
	if (Array.isArray(value.workers) && workers.length !== value.workers.length) { return undefined; }
	const worker = workers[0] ?? readRole(value.worker);
	if (!name || !conductor || !worker || typeof value.id !== 'string' || !/^[\w-]{1,64}$/.test(value.id)) { return undefined; }
	const preset: Orchestrator = { id: value.id, name, conductor, worker, reviewer: readRole(value.reviewer) };
	if (workers.length) { preset.workers = workers; }
	if (value.isolation === 'shared' || value.isolation === 'isolated' || value.isolation === 'auto') { preset.isolation = value.isolation; }
	if (typeof value.parallel === 'number' && Number.isInteger(value.parallel)) { preset.parallel = Math.min(8, Math.max(1, value.parallel)); }
	if (typeof value.reviewCycles === 'number' && Number.isInteger(value.reviewCycles)) { preset.reviewCycles = Math.min(3, Math.max(1, value.reviewCycles)); }
	if (preset.reviewer && typeof value.autoFix === 'boolean') { preset.autoFix = value.autoFix; }
	return preset;
}

export function readOrchestrators(value: unknown): Orchestrator[] {
	const found = Array.isArray(value) ? value.flatMap(entry => readOrchestrator(entry) ?? []) : [];
	return found.filter((entry, index) => found.findIndex(other => other.id === entry.id) === index).slice(0, maximumOrchestrators);
}

/** The roles of a team in the order they are shown, with the agent of each. */
export function describeRoles(team: Pick<TeamSetup, 'conductor' | 'worker' | 'workers' | 'reviewer'>) {
	const roles: [string, RoleSetup | undefined][] = [['Conductor', team.conductor]];
	for (const worker of team.workers ?? [team.worker]) { roles.push(['Worker', worker]); }
	roles.push(['Reviewer', team.reviewer]);
	return roles.flatMap(([label, role]) => role ? [label + ' ' + agents[role.agent].name] : []).join(' · ');
}

/** The team of a conductor's session: the orchestrator as it was when the session started. */
export interface TeamSetup extends Omit<Orchestrator, 'id'> {
	/** Last workspace status delivered to this conductor, independent of the UI's refreshes. */
	lastGitStatus?: string;
	inbox?: string[];
	/** Recover a delivery if the conductor's turn fails or is lost on reload. */
	delivery?: SentReport;
	/** Current conductor turn. Delegations in one turn share a report. */
	batch?: number;
	/** Whether the conductor has been told how the team works. */
	briefed?: boolean;
	/** How many members each role has had, to name the next one. */
	count?: Partial<Record<MemberRole, number>>;
}

export type MemberState = 'queued' | 'blocked' | 'working' | 'done' | 'failed' | 'stopped' | 'interrupted';

/** What a session that works for a conductor knows about its place in the team. */
export interface TeamMember {
	/** The conductor's session. */
	parent: string;
	role: MemberRole;
	/** How the conductor names it, such as `worker-1`. */
	name: string;
	state: MemberState;
	/** Whether a turn is queued or running. */
	pending?: boolean;
	/** Whether the conductor knows how the last turn it asked for went. */
	reported?: boolean;
	batch?: number;
	report?: 'batch' | 'each';
	/** The latest report, including earlier turns still awaiting delivery. */
	result?: string;
	/** This scheduled turn is already the one request for a fuller report. */
	requestingReport?: boolean;
	/** Original assignment and selected roster entry (one-based). */
	task?: string;
	profile?: number;
	reasoning?: string;
	/** The original declaration. Missing means unknown scope, [] means read-only. */
	files?: string[];
	observedFiles?: string[];
	conflict?: string;
	dependsOn?: string[];
	/** A user stop can block a chain of dependents without requiring a new turn. */
	blockedByStop?: boolean;
	reason?: string;
	queuedPrompt?: string;
	inbox?: string[];
	startedAt?: number;
	elapsedMs?: number;
	attempt?: number;
	supersededBy?: string;
	isolated?: boolean;
	isolationFallback?: boolean;
	fallbackReason?: string;
	workspaceOf?: string;
	worktree?: TeamWorktree;
	applied?: boolean;
	discarded?: boolean;
	/** Set only for a reviewer managed by the automatic review loop. */
	reviewOf?: string;
	cycle?: number;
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

// The chat view folds inline fallbacks, task context and older briefs away.
// Keep the patterns in webview/team.ts in step.
const briefBlock = /\s*<otrion-team(?:\s[^>]*)?>[\s\S]*<\/otrion-team>\s*$/;
const reportBlock = /^\s*<otrion-team-report>[\s\S]*<\/otrion-team-report>\s*$/;

/** A prompt as the user reads it, without the team instructions sent along with it. */
export function plainPrompt(text: string) {
	return reportBlock.test(text) ? 'Team report' : text.replace(briefBlock, '');
}

function block(attributes: string, lines: string[]) {
	return '\n\n<otrion-team ' + attributes + '>\n' + lines.join('\n') + '\n</otrion-team>';
}

function gitDescription(git: GitState, worktree = false) {
	switch (git.kind) {
		case 'repo': return 'repo (' + (worktree ? 'worktree' : git.branch) + ')';
		case 'no-commit': return 'no commits';
		case 'none': return 'not a Git repository';
		case 'unavailable': return 'unavailable: ' + git.reason;
	}
}

/** Construct this at dispatch, after a queued task has its actual working folder. */
export function workspaceBrief(cwd: string, git: GitState, team?: TeamSetup, worktree = false) {
	const status = ('Workspace: ' + cwd + ' · Git: ' + gitDescription(git, worktree)).replace(/[\r\n]/g, ' ').replaceAll('<', '&lt;');
	const lines = [status];
	if (git.kind !== 'repo') {
		if (!team) {
			lines.push(
				'Do not use Git commands to inspect or report changes. Do not run git init or commit.',
				'Others may edit this shared folder at other times. Touch only your declared files.',
				'Otrion cannot compute diffs. List every file you changed precisely in your final report.',
			);
		} else if (team.lastGitStatus === status) {
			lines.push('Shared folder only. Declare precise files, use changes for file lists only and avoid Git operations.');
		} else {
			lines.push(
				'Isolation is unavailable. Tasks run in the shared folder. Tasks with overlapping or undeclared files run one at a time.',
				'Declare precise files to keep tasks parallel. Use files: [] for read-only tasks.',
				'The changes tool returns file lists without diffs or line counts.',
				'Do not ask workers to commit, branch or use worktrees. Do not run git init or create commits unless the user asks.',
			);
			if (git.kind === 'no-commit') { lines.push('Isolation needs a first commit. Ask the user before committing.'); }
		}
	}
	return { status, brief: block('from="workspace"', lines) };
}

/** Fall back when the agent does not expose the brief or may truncate it. */
export function inlineBrief(id: AgentId, brief: string) {
	const agent = agents[id];
	if (agent.mcpInstructions && brief.length <= (agent.mcpInstructionsLimit ?? Infinity)) { return ''; }
	// Drop the MCP summary so the entire inline brief folds under the team tag.
	return brief.replace(/^[^\n]+(?=\n\n<otrion-team )/, '');
}

const conductorRules = [
	'Members cannot see this chat. Delegate complete tasks with a numeric profile, goal, constraints and expected report.',
	'Declare files as relative paths or globs. Pass files: [] for read-only work. Omit files to run alone or isolated.',
	'End your turn after assigning tasks. Reports arrive in a batch after all tasks from this turn settle, including automatic reviews. Use report: "each" for earlier results.',
	'Use changes with a worker’s name to verify its files, line counts and diff when available. Do not poll or conclude while work is pending.',
];

type ReasoningLevels = Partial<Record<AgentId, string[]>>;

/** Static MCP instructions, also usable inline for clients that ignore that field. */
export function conductorBrief(team: TeamSetup, levels: ReasoningLevels = {}) {
	const describe = (role: RoleSetup) => {
		const choices = levels[role.agent];
		return agents[role.agent].name + (role.model ? ', ' + role.model : '') + (choices?.length ? ', reasoning levels: ' + choices.join(', ') : '');
	};
	const summary = 'Otrion team conductor. Delegate implementation to workers with complete tasks. Declare files ([] = read-only). End your turn after delegating. Batched reports arrive automatically.';
	return summary + block('role="conductor"', [
		'You are the conductor of the team "' + team.name + '" in Otrion. Plan the work, use otrion-team tools and answer the user.',
		...(team.workers ?? [team.worker]).map((worker, i) => '- Worker profile ' + (i + 1) + ' (' + describe(worker) + '): ' + (worker.description || 'General implementation and investigation.')),
		...(team.reviewer ? ['- reviewer (' + describe(team.reviewer) + '), read-only: ' + (team.reviewer.description || 'Check finished work and report problems.')] : []),
		'- Delegate implementation to workers even for small changes. Answer questions yourself.',
		'- Pass `reasoning` to `delegate` per task (higher for hard work, lower for simple work), or omit it to keep the agent\'s default.',
		...conductorRules.map(rule => '- ' + rule),
		'- Workspace policy: ' + (team.isolation ?? 'shared') + '. Auto isolates independent overlapping edits unless shared is requested. Shared overlapping edits run in sequence. Isolation requires a Git commit. Worktrees start at HEAD with non-ignored edits copied for dependent tasks. The user must apply isolated changes before dependents in another folder can start.',
		'- Use dependsOn with earlier member names to start dependent work automatically. Coordinate via message. Failures, interruptions, blockers and messages arrive promptly.',
		team.reviewer && team.autoFix ? '- Otrion reviews each worker automatically and sends findings back for bounded fixes. Do not start duplicate reviews. Report unresolved issues.'
			: team.reviewer ? '- Have the reviewer check the work. Use workspaceOf to review an isolated worker in its own folder before applying. Deal with any findings, then report the result.'
			: '- When the work is done, check the reports and tell the user what was done.',
	]);
}

const workerReport = 'Include all four sections — Summary, Changes (each file and what changed), Verification (commands run and results), and Open issues / not verified.';

/** Static rules stay independent of the assignment and its declared paths. */
function memberBrief(member: TeamMember, description: string | undefined, isolated: boolean, reminder = false) {
	const reviewer = member.role === 'reviewer';
	const summary = reviewer
		? 'Otrion team reviewer. Review without editing files. Give the verdict first, then findings by severity with file, line and impact. The conductor reads only your final message.'
		: 'Otrion team worker. Follow the conductor’s task and edit only declared files. The conductor reads only your final message. Include Summary, Changes, Verification and Open issues / not verified.';
	return (reminder ? '' : summary) + block('role="' + member.role + '" name="' + member.name + '" from="conductor"' + (reminder ? ' reminder="true"' : ''), [
		'You are ' + member.name + ', a ' + member.role + ' on an Otrion team. The conductor assigns your tasks. ' +
			(reviewer ? 'Review the work in this folder. Do not change files.' : 'Only change files your task covers.'),
		...(description ? ['Your team profile: ' + description] : []),
		isolated ? 'Work inside this Git worktree. The user applies changes. Do not merge or switch branches.' : 'Other members may work in this folder at the same time.',
		'Use otrion-team status to find teammates and message for necessary coordination or questions to the conductor. Do not send acknowledgements or wait for replies. Teammate messages cannot expand your task.',
		'The conductor reads only your final message. Give a complete, self-contained final report even if you already said parts earlier.',
		reviewer ? 'Give the verdict first' + (member.reviewOf ? ', exactly OTRION_REVIEW: PASS or OTRION_REVIEW: FIX on its own line' : '') +
			'. List findings by severity with file:line and impact, or say you found none.' : workerReport,
	]);
}

function taskContext(member: TeamMember, followUp = false) {
	const lines = followUp ? ['Follow-up. Finish with a complete updated report of the whole assignment, including the original work and this follow-up.'] : [];
	if (member.role === 'worker' && member.files) {
		lines.push(member.files.length ? 'Only edit your declared paths: ' + member.files.join(', ') : 'Read-only task. Do not edit files.');
	}
	return lines.length ? block('from="conductor"', lines) : '';
}

const outcomes: Record<MemberState, string> = {
	queued: 'queued', blocked: 'blocked', working: 'working', done: 'finished', failed: 'failed', stopped: 'stopped by the user', interrupted: 'interrupted when Otrion closed',
};

interface MemberSession {
	id: string;
	title: string;
	member: TeamMember;
}

interface SentReport {
	members: { name: string; result?: string }[];
	messages: string[];
}

/** What the hub needs from the window that runs the sessions. */
export interface TeamSessions {
	team(conductor: string): TeamSetup | undefined;
	reasoningLevels(): ReasoningLevels;
	/** A session's place in a team, for the session of a member. */
	member(session: string): TeamMember | undefined;
	/** The sessions a conductor delegated to, oldest first. */
	members(conductor: string): MemberSession[];
	/** Adds the session of a new member and returns its id. */
	add(conductor: string, member: TeamMember, setup: RoleSetup, title: string): string;
	/** Check shouldStart after async setup, before sending. Resolves to why it could not start, if so. */
	prompt(session: string, text: string, shouldStart?: () => boolean): Promise<string | undefined>;
	/** Returns false when a message should instead be queued. */
	steer?(session: string, text: string): Promise<boolean>;
	needsApply?(session: string): boolean;
	gitState(conductor: string): Promise<GitState>;
	changes(session: string, includeDiff: boolean): Promise<string>;
	stop(session: string): void;
	busy(session: string): boolean;
	/** Whether a session waits for the user to answer its agent. */
	waiting(session: string): boolean;
	/** Team state changed and has to be shown and saved. */
	changed(): void;
}

/** Default number of simultaneous assignments for a team without a saved limit. */
export const maximumWorking = 4;
/** How many members a team can have. Further work goes to existing members. */
export const maximumMembers = 24;
const maximumReport = 16_000;

function fallbackReason(member: TeamMember) {
	return member.fallbackReason ?? (member.isolationFallback ? 'Isolation unavailable. Using the shared folder one task at a time.' : undefined);
}

function clip(text: string, length = maximumReport) {
	const suffix = '\n… (shortened)';
	return text.length > length ? text.slice(0, length - suffix.length) + suffix : text;
}

function text(value: unknown, length: number) {
	return typeof value === 'string' ? value.trim().slice(0, length) : '';
}

/** Only a fixed directory prefix is reliable for a glob. Treat any matching subtree
 * as owned so e.g. src/** and src/ui/*.ts cannot write to the same file at once. */
function prefix(path: string) {
	const parts = path.toLowerCase().split('/');
	const glob = parts.findIndex(part => /[*?\[\]{}]/.test(part));
	return (glob < 0 ? parts : parts.slice(0, glob)).join('/');
}

/** The paths to display and diff include unexpected edits, without changing the declaration. */
export function memberFiles(member: TeamMember) {
	return member.observedFiles ? [...new Set([...member.files ?? [], ...member.observedFiles])] : member.files;
}

function claims(member: TeamMember) {
	return member.role === 'worker' && !member.files ? ['**'] : memberFiles(member);
}

function overlaps(files: string[] | undefined, other: TeamMember) {
	if (!files?.length) { return false; }
	const right = claims(other)?.map(prefix);
	if (!right?.length) { return false; }
	return files.map(prefix).some(x => right.some(y => !x || !y || x === y || x.startsWith(y + '/') || y.startsWith(x + '/')));
}

function claimedFiles(input: unknown): string[] | undefined {
	if (input === undefined) { return undefined; }
	if (!Array.isArray(input) || input.length > 100) { throw new Error('Give at most 100 paths or globs.'); }
	return [...new Set(input.map(value => {
		const path = text(value, 1025).replaceAll('\\', '/');
		if (!path || path.length > 1024 || /^(?:\/|[A-Za-z]:)/.test(path) || path.split('/').includes('..')) {
			throw new Error('Use workspace-relative file paths or globs.');
		}
		return path.split('/').filter(part => part && part !== '.').join('/') || '**';
	}))];
}

function findMember(members: MemberSession[], name: unknown) {
	const found = members.find(({ member }) => member.name === name);
	if (!found) { throw new Error('Choose an existing member. Members: ' + (members.map(({ member }) => member.name).join(', ') || 'none') + '.'); }
	return found;
}

function profileNumber(team: TeamSetup, input: unknown = 1) {
	const count = team.workers?.length || 1;
	if (typeof input !== 'number' || !Number.isInteger(input) || input < 1 || input > count) {
		throw new Error('Choose a worker profile from 1 to ' + count + '.');
	}
	return input;
}

function roleSetup(team: TeamSetup, member: Pick<TeamMember, 'role' | 'profile'>) {
	return member.role === 'reviewer' ? team.reviewer! : team.workers?.[(member.profile ?? 1) - 1] ?? team.worker;
}

function enqueue(member: TeamMember, prompt: string, requestingReport = false) {
	member.queuedPrompt = prompt;
	member.state = 'queued';
	member.pending = true;
	member.requestingReport = requestingReport;
	member.reason = undefined;
}

/** Keep the latest reply intact. Reviewers lead with their current verdict. */
function combineReports(role: MemberRole, previous: string | undefined, latest: string) {
	if (!latest.trim()) { return previous ?? ''; }
	if (!previous || latest.length >= maximumReport) { return clip(latest); }
	const reviewer = role === 'reviewer';
	const separator = reviewer ? '\n\nEarlier review:\n' : '\n\nFollow-up:\n';
	const available = maximumReport - latest.length - separator.length;
	if (available <= 0) { return latest; }
	return reviewer ? latest + separator + previous.slice(0, available) : previous.slice(-available) + separator + latest;
}

/** Enqueueing a turn leaves the prior delivery flag intact until a new reply arrives. */
function recordReply(member: TeamMember, result: string) {
	member.result = combineReports(member.role, member.reported ? undefined : member.result, result);
	member.reported = false;
	member.requestingReport = undefined;
}

function finish(member: TeamMember, state: MemberState, result: string) {
	if (member.startedAt) {
		member.elapsedMs = (member.elapsedMs ?? 0) + Math.max(0, Date.now() - member.startedAt);
		member.startedAt = undefined;
	}
	member.pending = false;
	member.state = state;
	recordReply(member, result);
	member.queuedPrompt = undefined;
	member.reason = fallbackReason(member);
}

function outstanding(member: TeamMember) {
	return !member.supersededBy && (member.pending || member.state === 'blocked' || member.state === 'working' || member.state === 'queued');
}

/** Derive holds from durable state so the UI and report delivery agree after a reload. */
export function reportState(members: TeamMember[]) {
	const pending = members.filter(outstanding);
	const incomplete = new Set(pending.map(member => member.batch));
	const held = new Set(members.filter(member => {
		if (member.state !== 'done' || member.reported || member.supersededBy) { return false; }
		// A worker and its automatic reviewer settle together, even for "each".
		if (pending.some(other => other.reviewOf === member.name || other.name === member.reviewOf)) { return true; }
		return member.report !== 'each' && incomplete.has(member.batch);
	}));
	return { held, incomplete };
}

/** Runs the teams in one window. Queues are part of the session records, so a reload
 * preserves waiting tasks, ownership, follow-ups and which reports are outstanding. */
export class TeamHub {
	readonly #reporting = new Set<string>();
	readonly #timers = new Map<string, NodeJS.Timeout>();

	constructor(private readonly sessions: TeamSessions) {}

	dispose() {
		for (const timer of this.#timers.values()) { clearTimeout(timer); }
		this.#timers.clear();
		this.#reporting.clear();
	}

	/** Resolve the session against the team's saved roster, including after a reload. */
	instructions(session: string) {
		const member = this.sessions.member(session);
		const team = this.sessions.team(member?.parent ?? session);
		if (!team) { return ''; }
		if (!member) { return conductorBrief(team, this.sessions.reasoningLevels()); }
		return memberBrief(member, roleSetup(team, member)?.description, this.#isolated(member));
	}

	#isolated(member: TeamMember) {
		const workspace = member.role === 'reviewer' && member.workspaceOf
			? this.sessions.members(member.parent).find(other => other.member.name === member.workspaceOf)?.member : member;
		return !!workspace?.isolated;
	}

	#followUpContext(member: TeamMember) {
		const setup = roleSetup(this.sessions.team(member.parent)!, member);
		const isolated = this.#isolated(member);
		const reminder = inlineBrief(setup.agent, memberBrief(member, setup.description, isolated))
			? memberBrief(member, undefined, isolated, true) : '';
		return taskContext(member, true) + reminder;
	}

	/** A user-queued prompt continues in the same chat without releasing the worker's slot. */
	continueMember(session: string, reply: string) {
		const member = this.sessions.member(session);
		if (!member?.pending || member.state !== 'working' || !this.sessions.team(member.parent)) { return ''; }
		recordReply(member, reply);
		this.sessions.changed();
		return this.#followUpContext(member);
	}

	/** ACP can surface paths not declared at assignment time. Reserve them for
	 * subsequent tasks and flag concurrent edits already in flight. */
	observeEdit(session: string, path: string) {
		const member = this.sessions.member(session);
		if (!member || member.role !== 'worker' || member.state !== 'working' ||
			!path || path.length > 1024 || /[\r\n\0]/.test(path) || member.observedFiles?.includes(path)) { return; }
		const files = member.observedFiles ??= [];
		const declared = member.files?.includes(path);
		// Declared edits must not consume the existing budget for reserving unexpected paths.
		if (declared || files.length < 200 || files.filter(file => !member.files?.includes(file)).length < 200) { files.push(path); }
		if (declared || (member.isolated && member.files?.length !== 0)) {
			this.sessions.changed();
			return;
		}
		if (member.files?.length === 0) { member.conflict = 'Edited ' + path + ' although the task was declared read-only'; }
		for (const other of this.sessions.members(member.parent)) {
			const peer = other.member;
			if (member.isolated || peer === member || peer.state !== 'working' || peer.isolated || !overlaps([path], peer)) { continue; }
			if (member.files?.length !== 0) { member.conflict = 'Possible overlap with ' + peer.name + ' on ' + path; }
			if (peer.files?.length !== 0) { peer.conflict = 'Possible overlap with ' + member.name + ' on ' + path; }
		}
		this.sessions.changed();
	}

	/** Scope every tool to the caller's team. A member may only look up or contact peers. */
	async call(sender: string, tool: string, input: Record<string, unknown>): Promise<string> {
		const from = this.sessions.member(sender);
		const conductor = from?.parent ?? sender;
		const team = this.sessions.team(conductor);
		if (!team) { throw new Error('This session has no team.'); }
		const members = this.sessions.members(conductor);
		if (tool === 'status') {
			return members.length ? members.map(({ id, title, member }) => {
				const state = this.sessions.busy(id) ? this.sessions.waiting(id) ? 'waiting for the user to answer it' : 'working' : outcomes[member.state];
				const detail = member.reason ?? member.conflict ?? (member.supersededBy && 'replaced by ' + member.supersededBy);
				const result = !member.pending && member.result ? '\n' + clip(member.result, 2000).replace(/^/gm, '  ') : '';
				return '- ' + member.name + ' · ' + title + ' — ' + state + (detail ? ' (' + detail + ')' : '') + result;
			}).join('\n') : 'The team has no members yet.';
		}
		if (tool === 'message') {
			const message = text(input.text, 16_000);
			if (!message) { throw new Error('Write the message.'); }
			const target = input.member === 'conductor' ? undefined : findMember(members, input.member);
			const id = target?.id ?? conductor;
			if (id === sender) { throw new Error('Choose a teammate.'); }
			if (target?.member.supersededBy) { throw new Error('Message ' + target.member.supersededBy + ' instead.'); }
			if (from && (from.supersededBy || from.state === 'stopped' || from.state === 'interrupted')) { throw new Error('This assignment has ended.'); }
			if (target?.member.applied || target?.member.discarded) { throw new Error('This workspace has been closed. Delegate a new task.'); }
			const body = from ? 'Message from ' + from.name + '\n\n' + message : message;
			const name = target?.member.name ?? 'conductor';
			if (input.behavior === 'steer' && this.sessions.busy(id) && this.sessions.steer) {
				if (await this.sessions.steer(id, body)) { return 'Steered ' + name + '.'; }
				if (target?.member.state === 'stopped' || from?.state === 'stopped') { throw new Error('This assignment has ended.'); }
			}
			const receiver = target?.member ?? team;
			const inbox = receiver.inbox ??= [];
			if (inbox.length >= 16) { throw new Error('Their inbox is full. Please wait.'); }
			inbox.push(body);
			if (target) {
				this.#deliver(target);
				await this.#schedule(conductor);
			} else {
				this.#queueReport(conductor);
			}
			this.sessions.changed();
			return (inbox.length ? 'Queued for ' : 'Sent to ') + name + '.';
		}
		if (from) { throw new Error('Only the conductor can assign, inspect changes or stop tasks.'); }
		switch (tool) {
			case 'changes': {
				const target = findMember(members, input.member);
				if (target.member.role !== 'worker') { throw new Error('Choose a worker to inspect.'); }
				return this.sessions.changes(target.id, true);
			}
			case 'delegate': {
				const role = memberRoles(team).find(candidate => candidate === (input.role ?? 'worker'));
				const task = text(input.task, 100_000);
				if (!role) { throw new Error('This team has no ' + text(input.role, 40) + '. Roles: ' + memberRoles(team).join(', ') + '.'); }
				if (!task) { throw new Error('Describe the task.'); }
				if (input.report !== undefined && input.report !== 'each' && input.report !== 'batch') { throw new Error('Choose batch or each for report.'); }
				if (input.dependsOn !== undefined && !Array.isArray(input.dependsOn)) { throw new Error('List the names of earlier members in dependsOn.'); }
				const dependencies = new Set<string>();
				for (const name of input.dependsOn ?? []) {
					const member = findMember(members, name).member;
					dependencies.add(member.supersededBy ?? member.name);
				}
				const worker = role === 'worker';
				const target = { role, profile: worker ? profileNumber(team, input.profile) : undefined };
				const { reasoning } = input;
				if (reasoning !== undefined) {
					const levels = this.sessions.reasoningLevels()[roleSetup(team, target).agent];
					if (levels?.length && !levels.some(level => level === reasoning)) {
						throw new Error('Invalid reasoning level for ' + (worker ? 'worker profile ' + target.profile : role) + '. Valid values: ' + levels.join(', ') + '.');
					}
					if (typeof reasoning !== 'string') { throw new Error('The reasoning level must be a string.'); }
				}
				let workspaceOf: string | undefined;
				if (!worker && input.workspaceOf) {
					const owner = findMember(members, input.workspaceOf).member;
					if (owner.role !== 'worker') { throw new Error('Review the workspace of a worker.'); }
					workspaceOf = owner.supersededBy ?? owner.name;
					dependencies.add(workspaceOf);
				} else if (!worker && dependencies.size === 1) {
					workspaceOf = [...dependencies][0];
				}
				const owner = workspaceOf ? findMember(members, workspaceOf).member : undefined;
				if (owner?.applied) { workspaceOf = undefined; }
				const files = worker ? claimedFiles(input.files) : owner && memberFiles(owner);
				const conflicting = worker && team.isolation === 'auto' && input.isolated !== false && !dependencies.size &&
					members.some(other => other.member.state === 'working' && !other.member.isolated && overlaps(files ?? ['**'], other.member));
				const title = text(input.title, 80) || task.split(/\r?\n/)[0].slice(0, 80);
				team.batch ??= 1; // A conductor already running when an older window was replaced.
				const member = this.#add(conductor, team, title, {
					...target, task, reasoning,
					batch: team.batch, report: input.report ?? 'batch',
					files, dependsOn: [...dependencies], workspaceOf,
					isolated: worker && (team.isolation === 'isolated' || conflicting || (team.isolation === 'auto' && input.isolated === true)),
				});
				return this.#startOrQueue(member, title);
			}
			case 'retry':
				return this.retry(findMember(members, input.member).id, input.profile === undefined ? undefined : profileNumber(team, input.profile));
			case 'stop': {
				const { id, member } = findMember(members, input.member);
				this.stopMember(id);
				return 'Stopped ' + member.name + '.';
			}
			default:
				throw new Error('The team has no tool named "' + tool + '".');
		}
	}

	#add(conductor: string, team: TeamSetup, title: string, assignment: Pick<TeamMember, 'role'> & Partial<TeamMember> & { task: string }) {
		if (this.sessions.members(conductor).length >= maximumMembers) { throw new Error('This team has reached its limit of ' + maximumMembers + ' members. Use message to continue with an existing member.'); }
		const role = assignment.role;
		const number = (team.count?.[role] ?? 0) + 1;
		team.count = { ...team.count, [role]: number };
		const member: TeamMember = { parent: conductor, name: role + '-' + number, state: 'queued', ...assignment };
		const setup = roleSetup(team, member);
		const id = this.sessions.add(conductor, member, setup, title);
		enqueue(member, assignment.task + inlineBrief(setup.agent, this.instructions(id)) + taskContext(member));
		return member;
	}

	async #startOrQueue(member: TeamMember, title: string) {
		await this.#schedule(member.parent);
		if (member.state === 'failed') { throw new Error('Could not start ' + member.name + ': ' + member.result); }
		return (member.state === 'working' ? 'Started ' : 'Queued ') + member.name + ' on "' + title + '". ' + (member.reason ?? 'End your turn after assigning tasks.');
	}

	/** A new session preserves a failed attempt's transcript and allows a different profile. */
	async retry(session: string, profile?: number): Promise<string> {
		const old = this.sessions.member(session);
		const team = old && this.sessions.team(old.parent);
		if (!old?.task || !team || !['failed', 'interrupted', 'stopped'].includes(old.state) || old.supersededBy || this.sessions.busy(session)) {
			throw new Error('Choose a failed, interrupted or stopped assignment.');
		}
		const members = this.sessions.members(old.parent);
		const title = findMember(members, old.name).title;
		const target = { role: old.role, profile: old.role === 'worker' ? profileNumber(team, profile ?? old.profile) : undefined };
		let reasoning = old.reasoning;
		if (reasoning !== undefined && target.profile !== old.profile) {
			const levels = this.sessions.reasoningLevels()[roleSetup(team, target).agent];
			if (levels?.length && !levels.includes(reasoning)) { reasoning = undefined; }
		}
		const replacement = this.#add(old.parent, team, title, {
			...target, reasoning,
			task: old.task, files: old.files, dependsOn: old.dependsOn, attempt: (old.attempt ?? 1) + 1,
			batch: old.batch, report: old.report,
			workspaceOf: old.worktree && !old.applied && !old.discarded ? old.name : old.role === 'reviewer' ? old.workspaceOf : undefined,
			isolated: old.isolated || old.isolationFallback || !!old.fallbackReason, reviewOf: old.reviewOf,
		});
		for (const { member } of members) {
			if (member === old || member.supersededBy === old.name) { member.supersededBy = replacement.name; }
			if (member.state !== 'blocked' && member.state !== 'queued') { continue; }
			member.dependsOn = member.dependsOn?.map(name => name === old.name ? replacement.name : name);
			if (member.workspaceOf === old.name) { member.workspaceOf = replacement.name; }
		}
		return this.#startOrQueue(replacement, title);
	}

	/** A follow-up is a fresh scheduled turn, subject to the same limits as an initial task. */
	#deliver({ id, member }: Pick<MemberSession, 'id' | 'member'>) {
		if (!member.inbox?.length || member.queuedPrompt || this.sessions.busy(id) || member.state === 'working') { return; }
		const messages = member.inbox.splice(0).join('\n\n');
		enqueue(member, messages + this.#followUpContext(member));
	}

	/** Only earlier assignments can be dependencies. Failed tasks can recover when
	 * retried, so leave the blocked assignment intact and check it again then. */
	#waitFor(member: TeamMember, members: MemberSession[]): { reason: string; blocked?: boolean; blockedByStop?: boolean } | undefined {
		let waiting: string | undefined;
		for (const name of member.dependsOn ?? []) {
			const dependency = members.find(other => other.member.name === name);
			const review = members.find(other => other.member.reviewOf === name && !other.member.supersededBy);
			if (!dependency) { return { reason: 'Missing ' + name, blocked: true }; }
			const prerequisite = dependency.member.state !== 'done' ? dependency.member : review?.member;
			if (prerequisite && prerequisite.state !== 'done') {
				if (!prerequisite.pending) {
					return { reason: 'Waiting for ' + prerequisite.name + ' (' + outcomes[prerequisite.state] + ')', blocked: true,
						blockedByStop: prerequisite.state === 'stopped' || (prerequisite.state === 'blocked' && prerequisite.blockedByStop) };
				}
				waiting ??= 'Waiting for ' + prerequisite.name;
				continue;
			}
			if (member.workspaceOf !== name && this.sessions.needsApply?.(dependency.id)) {
				return { reason: 'Apply changes from ' + name, blocked: true };
			}
		}
		if (waiting) { return { reason: waiting }; }
		const checkout = (entry: TeamMember) => entry.role === 'reviewer' && entry.workspaceOf
			? members.find(other => other.member.name === entry.workspaceOf)?.member : entry;
		const current = checkout(member);
		const owner = members.find(other => {
			if (member === other.member || !(other.member.state === 'working' || this.sessions.busy(other.id))) { return false; }
			const active = checkout(other.member);
			if (current === active) { return true; }
			if (!current?.isolated && !active?.isolated && member.role === 'worker' && other.member.role === 'worker' && (member.isolationFallback || other.member.isolationFallback)) { return true; }
			return !current?.isolated && !active?.isolated && overlaps(claims(member), other.member);
		});
		if (owner) { return { reason: 'Files in use by ' + owner.member.name }; }
		return undefined;
	}

	/** Resolve isolation before reserving any slots. Re-read the queue after the
	 * shared probe, since other delegations or a stop can arrive while it runs. */
	async #schedule(conductor: string) {
		const team = this.sessions.team(conductor);
		if (!team) { return; }
		let members = this.sessions.members(conductor);
		const needsWorktree = ({ member }: MemberSession) => member.queuedPrompt && member.isolated && !member.worktree && !member.workspaceOf;
		if (members.some(needsWorktree)) {
			const git = await this.sessions.gitState(conductor);
			if (this.sessions.team(conductor) !== team) { return; }
			members = this.sessions.members(conductor);
			if (git.kind !== 'repo') {
				for (const entry of members.filter(needsWorktree)) {
					const member = entry.member;
					member.isolated = false;
					member.isolationFallback = team.isolation === 'isolated';
					member.fallbackReason = 'Isolation unavailable (Git: ' + gitDescription(git) + '). Using the shared folder' +
						(member.isolationFallback ? ' one task at a time.' : '.');
					// A saved initial prompt may already describe the requested worktree.
					if (member.task) {
						member.queuedPrompt = member.task + inlineBrief(roleSetup(team, member).agent, this.instructions(entry.id)) + taskContext(member);
					}
				}
			}
		}
		let slots = (team.parallel ?? maximumWorking) - members.filter(({ member, id }) => member.state === 'working' || this.sessions.busy(id)).length;
		const starts: Promise<void>[] = [];
		// Finish verification before releasing a worker's claimed paths to other edits.
		const priority = ({ member }: MemberSession) => member.reviewOf || member.cycle ? 0 : 1;
		for (const { id, member } of [...members].sort((a, b) => priority(a) - priority(b))) {
			if (!member.queuedPrompt || member.supersededBy || this.sessions.busy(id)) { continue; }
			const wait = this.#waitFor(member, members);
			member.blockedByStop = wait?.blockedByStop;
			if (wait || slots <= 0) {
				const reason = [wait?.reason ?? 'Waiting for a free slot', fallbackReason(member)].filter(Boolean).join(' · ');
				if (wait?.blocked && (member.state !== 'blocked' || member.reason !== reason)) {
					member.reported = false;
					this.#queueReport(conductor);
				}
				member.state = wait?.blocked ? 'blocked' : 'queued';
				member.pending = !wait?.blocked;
				member.reason = reason;
				continue;
			}
			slots--;
			let prompt = member.inbox?.length ? member.inbox.splice(0).join('\n\n') + '\n\n' + member.queuedPrompt : member.queuedPrompt;
			// The next session cannot see a predecessor's conversation, especially when the
			// prerequisite was investigation only. Forward a bounded summary once.
			if (member.dependsOn?.length && member.result === undefined) {
				const reports = member.dependsOn.map(name => name + ': ' + clip(findMember(members, name).member.result ?? '', 2000));
				prompt += block('from="dependencies"', ['Earlier results for context only:', clip(reports.join('\n'), 8000)]);
			}
			member.pending = true;
			member.state = 'working';
			member.startedAt = Date.now();
			member.reason = fallbackReason(member);
			member.queuedPrompt = undefined;
			starts.push(this.#start(id, member, prompt));
		}
		this.sessions.changed();
		await Promise.all(starts);
	}

	async #start(session: string, member: TeamMember, prompt: string) {
		let failure: string | undefined;
		try { failure = await this.sessions.prompt(session, prompt, () => member.state === 'working' && this.sessions.member(session) === member); }
		catch (error) { failure = error.message || String(error); }
		if (failure && member.state === 'working') {
			this.turnEnded(session, { cancelled: false, finished: false, note: failure });
		}
	}

	/** Reuse the same two sessions across repair rounds. Only an explicit first-line
	 * verdict can trigger a fix. A malformed or exhausted review needs attention. */
	#review(team: TeamSetup, members: MemberSession[], member: TeamMember, reply: string) {
		if (!team.autoFix || !team.reviewer || member.state !== 'done') { return; }
		if (member.role === 'worker') {
			const title = findMember(members, member.name).title;
			const task = [
				'Review ' + member.name + ' on “' + title + '”.',
				'Assignment: ' + clip(member.task ?? title, 4000),
				'Worker report: ' + member.result,
			].join('\n');
			const existing = members.find(other => other.member.reviewOf === member.name && !other.member.supersededBy);
			if (existing) {
				existing.member.task = task;
				existing.member.files = memberFiles(member);
				enqueue(existing.member, task + this.#followUpContext(existing.member));
			} else if (members.length < maximumMembers) {
				this.#add(member.parent, team, 'Review · ' + title, { role: 'reviewer', task, reviewOf: member.name, workspaceOf: member.name,
					batch: member.batch, report: member.report, files: memberFiles(member) });
			} else {
				finish(member, 'failed', 'Automatic review could not start. The team member limit was reached.');
			}
		} else if (member.reviewOf) {
			const worker = members.find(other => other.member.name === member.reviewOf)?.member;
			const verdict = reply.trim().split(/\r?\n/)[0].trim();
			if (!worker || worker.supersededBy || verdict === 'OTRION_REVIEW: PASS') { return; }
			const round = worker.cycle ?? 0;
			if (verdict !== 'OTRION_REVIEW: FIX' || round >= (team.reviewCycles ?? 2) || worker.pending || worker.applied || worker.discarded) {
				finish(member, 'failed', 'Review needs attention. No more automatic fixes will run.');
				return;
			}
			worker.cycle = round + 1;
			enqueue(worker, 'Fix the review findings for your task and verify the changes.\n\n' + clip(reply) + this.#followUpContext(worker));
		}
	}

	turnEnded(session: string, end: TurnEnd) {
		const member = this.sessions.member(session);
		if (!member) {
			const team = this.sessions.team(session);
			if (!team) { return; }
			if (team.delivery) {
				if (end.finished || end.cancelled) { team.delivery = undefined; }
				else { this.#restoreReport(session, team); }
				this.sessions.changed();
			}
			if (end.finished && !end.cancelled) { this.#queueReport(session); }
			return;
		}
		const team = this.sessions.team(member.parent);
		if (!team) { return; }
		if (member.pending && member.state === 'working') {
			const reply = end.reply ?? '';
			const thin = member.role === 'worker' && !member.requestingReport && reply.replace(/\s/g, '').length < 80 &&
				!/^OTRION_REVIEW: (?:PASS|FIX)(?:\r?\n|$)/.test(reply.trim());
			finish(member, end.cancelled ? 'stopped' : end.finished ? 'done' : 'failed',
				end.cancelled ? '' : end.finished ? end.reply || end.note || '' : end.note || 'The turn ended without a reply.');
			if (!end.finished || end.cancelled) { member.inbox = undefined; }
			else if (thin) {
				enqueue(member, 'Please provide the complete final report for the conductor. ' + workerReport + this.#followUpContext(member), true);
			} else if (!member.inbox?.length) {
				this.#review(team, this.sessions.members(member.parent), member, reply);
			}
		}
		this.#deliver({ id: session, member });
		this.resume(member.parent);
	}

	/** Revisit durable queues after a turn, a reload or the application of an isolated change. */
	resume(conductor: string) {
		const team = this.sessions.team(conductor);
		if (team?.delivery && !this.sessions.busy(conductor) && !this.#reporting.has(conductor)) {
			this.#restoreReport(conductor, team);
		}
		void this.#schedule(conductor);
		this.#queueReport(conductor);
	}

	interrupt(session: string) {
		const member = this.sessions.member(session);
		if (member?.state !== 'working') { return; }
		finish(member, 'interrupted', '');
		member.inbox = undefined;
		this.sessions.changed();
	}

	stopMember(session: string) {
		const member = this.sessions.member(session);
		if (!member) { return; }
		if (member.pending || member.state === 'blocked') {
			finish(member, 'stopped', '');
			member.inbox = undefined;
		}
		if (this.sessions.busy(session)) { this.sessions.stop(session); }
		this.resume(member.parent);
	}

	/** Clear pending assignments atomically before any stopped turn can advance the queue. */
	stopTeam(conductor: string) {
		clearTimeout(this.#timers.get(conductor));
		this.#timers.delete(conductor);
		const team = this.sessions.team(conductor);
		if (team) { team.inbox = undefined; team.delivery = undefined; }
		const members = this.sessions.members(conductor);
		for (const { member } of members) {
			if (member.pending || member.state === 'blocked') { finish(member, 'stopped', ''); }
			member.inbox = undefined;
			if (member.state !== 'stopped') { member.reported = true; }
		}
		for (const { id } of members) {
			if (this.sessions.busy(id)) { this.sessions.stop(id); }
		}
		if (this.sessions.busy(conductor)) { this.sessions.stop(conductor); }
		this.sessions.changed();
	}

	/** Debounce nearby completions across batches. A busy conductor retries on turn end. */
	#queueReport(conductor: string) {
		if (this.sessions.busy(conductor)) { return; }
		clearTimeout(this.#timers.get(conductor));
		const timer = setTimeout(async () => {
			if (this.#reporting.has(conductor)) { this.#queueReport(conductor); return; }
			this.#reporting.add(conductor);
			try { await this.#report(conductor, timer); }
			finally {
				this.#reporting.delete(conductor);
				if (this.#timers.get(conductor) === timer) { this.#timers.delete(conductor); }
			}
		}, 1200);
		this.#timers.set(conductor, timer);
	}

	#restoreReport(conductor: string, team: TeamSetup) {
		const sent = team.delivery!;
		team.delivery = undefined;
		const members = this.sessions.members(conductor);
		for (const { name, result } of sent.members) {
			const member = members.find(entry => entry.member.name === name)?.member;
			if (!member) { continue; }
			// A follow-up may already have finished while the conductor was busy.
			if (!member.reported && member.result !== result) { member.result = combineReports(member.role, result, member.result ?? ''); }
			member.reported = false;
		}
		if (sent.messages.length) { team.inbox = [...sent.messages, ...team.inbox ?? []]; }
	}

	/** Select due results only at delivery time. A user stop alone never wakes the conductor. */
	async #report(conductor: string, timer: NodeJS.Timeout) {
		const team = this.sessions.team(conductor);
		if (!team || this.sessions.busy(conductor)) { return; }
		const members = this.sessions.members(conductor);
		const { held, incomplete } = reportState(members.map(entry => entry.member));
		const news = members.filter(({ member }) => !member.reported && !member.pending && !member.supersededBy && !held.has(member)
			&& member.state !== 'queued' && member.state !== 'working');
		if (!team.inbox?.length && !news.some(({ member }) => member.state !== 'stopped' && !member.blockedByStop)) { return; }
		const summaries = await Promise.all(news.map(async ({ member, id }) => {
			if (member.role !== 'worker') { return ''; }
			try { return await this.sessions.changes(id, false); }
			catch { return 'Changes detected by Otrion: unavailable.'; }
		}));
		// Keep results and messages durable during Git I/O. A stop or newer batch invalidates this selection.
		if (this.#timers.get(conductor) !== timer || this.sessions.busy(conductor)) { return; }
		if (news.some(({ member }) => member.pending || member.supersededBy || member.reported)) {
			this.#queueReport(conductor);
			return;
		}
		const messages = team.inbox?.splice(0) ?? [];
		for (const { member } of news) { member.reported = true; }
		const pending = members.filter(({ member }) => outstanding(member));
		const progress = pending.map(({ member }) => member.name + ' (' + (member.reason ?? member.state) + ')');
		const batches = new Set(news.map(({ member }) => member.batch));
		const parts = [...batches].flatMap(batch => batch !== undefined && !incomplete.has(batch) ? ['Batch ' + batch + ' complete.'] : []);
		parts.push(...messages, ...news.map(({ title, member, id }, i) =>
			'### ' + member.name + ' · ' + title + ' — ' + outcomes[member.state] +
			(this.sessions.needsApply?.(id) ? ' · isolated changes await user application' : '') + '\n\n' +
			([member.conflict, member.reason, member.result].filter(Boolean).join('\n') || 'It gave no report.') +
			(summaries[i] ? '\n\n' + summaries[i] : '')));
		if (progress.length) { parts.push('Outstanding: ' + progress.join(', ') + '.'); }
		const sent = { members: news.map(({ member }) => ({ name: member.name, result: member.result })), messages };
		team.delivery = sent;
		let failure: string | undefined;
		try {
			const reminder = inlineBrief(team.conductor.agent, this.instructions(conductor)) ? block('role="conductor" reminder="true"', conductorRules) : '';
			failure = await this.sessions.prompt(conductor, '<otrion-team-report>\n' + parts.join('\n\n') + reminder + '\n</otrion-team-report>',
				() => this.#reporting.has(conductor) && team.delivery === sent);
		} catch (error) {
			failure = error.message || String(error);
		}
		if (failure && team.delivery === sent) {
			this.#restoreReport(conductor, team);
		}
		this.sessions.changed();
	}
}
