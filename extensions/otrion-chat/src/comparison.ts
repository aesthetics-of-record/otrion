/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { agents, isAgent, type AgentId } from './agentCatalog';
import type { createSession, SessionRecord } from './chatSession';
import { worktreeSummary, type ChangeSummary } from './worktrees';

/** Validate the complete selection before starting any of the chats. */
export function comparisonTargets(ids: unknown, enabled: AgentId[]): AgentId[] {
	if (!Array.isArray(ids) || ids.length < 2 || ids.length > enabled.length ||
		new Set(ids).size !== ids.length || !ids.every(id => isAgent(id) && enabled.includes(id))) { return []; }
	return ids;
}

/** A comparison can stream many replies per second. Inspect files only once an agent is idle. */
export class ComparisonChanges {
	private readonly entries = new WeakMap<SessionRecord, { summary?: ChangeSummary; unavailable?: boolean }>();

	invalidate(record: SessionRecord) {
		this.entries.delete(record);
	}

	read(record: SessionRecord, busy: boolean, refresh: () => void) {
		const checkout = record.worktree;
		if (!checkout || checkout.state === 'discarded' || busy) {
			this.invalidate(record);
			return undefined;
		}
		const cached = this.entries.get(record);
		if (cached) { return cached; }
		const entry: { summary?: ChangeSummary; unavailable?: boolean } = {};
		this.entries.set(record, entry);
		void worktreeSummary(checkout.tree).then(summary => { entry.summary = summary; }, () => { entry.unavailable = true; }).then(() => {
			if (this.entries.get(record) === entry) { refresh(); }
		});
		return entry;
	}
}

/** Follow-ups belong to their individual conversations, outside the original comparison. */
export function comparisonAnswer(record: SessionRecord, session?: Pick<ReturnType<typeof createSession>, 'busy' | 'activeChildren' | 'awaitingInput' | 'status'>,
	changes?: ReturnType<ComparisonChanges['read']>) {
	let question: string | undefined;
	const replies: string[] = [];
	let error: string | undefined;
	let followUp = false;
	for (const row of record.messages) {
		if (row.kind) { continue; }
		if (row.role === 'You') {
			if (question !== undefined) { followUp = true; break; }
			question = row.text;
		} else if (row.role === 'Connection') { error = row.text; }
		else if (question !== undefined) { replies.push(row.text); }
	}
	return { id: record.id, worktree: record.worktree && (record.worktree.state ?? 'active'), changes, agent: record.agent, label: agents[record.agent].name, question, text: replies.join('\n\n'),
		busy: !followUp && !!(session?.busy || session?.activeChildren), waiting: !followUp && session?.awaitingInput, status: error || (!followUp && session?.status) || '' };
}
