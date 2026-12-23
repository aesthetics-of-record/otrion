/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { agents, isAgent, type AgentId } from './agentCatalog';
import type { createSession, SessionRecord } from './chatSession';
import type { PromptContext } from './transcript';

/** Validate the complete selection before starting any of the chats. */
export function comparisonTargets(ids: unknown, enabled: AgentId[]): AgentId[] {
	if (!Array.isArray(ids) || ids.length < 2 || ids.length > enabled.length ||
		new Set(ids).size !== ids.length || !ids.every(id => isAgent(id) && enabled.includes(id))) { return []; }
	return ids;
}

/** The agents share one folder, so ask for answers instead of simultaneous edits. The chat shows this with the question. */
export function comparisonPrompt(input: readonly unknown[]): unknown[] {
	const isContext = (part: unknown): part is PromptContext => (part as Partial<PromptContext> | undefined)?.type === 'context';
	const attached = input.find(isContext);
	const note = 'Other agents are answering the same question in this folder. Answer without creating, editing or deleting files.';
	const context: PromptContext = { type: 'context', label: attached?.label ?? 'Answer only', text: attached ? note + '\n\n' + attached.text : note };
	return [context, ...input.filter(part => !isContext(part))];
}

/** Follow-ups belong to their individual conversations, outside the original comparison. */
export function comparisonAnswer(record: SessionRecord, session?: Pick<ReturnType<typeof createSession>, 'busy' | 'activeChildren' | 'awaitingInput' | 'status'>) {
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
	return { id: record.id, agent: record.agent, label: agents[record.agent].name, question, text: replies.join('\n\n'),
		busy: !followUp && !!(session?.busy || session?.activeChildren), waiting: !followUp && session?.awaitingInput, status: error || (!followUp && session?.status) || '' };
}
