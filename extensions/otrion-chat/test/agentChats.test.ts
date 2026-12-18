/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import type { SessionUpdate } from '../src/acp';
import type { AgentId } from '../src/agentCatalog';
import type { SessionRecord } from '../src/chatSession';
import type { ChatMessage } from '../src/transcript';

const extension = path.resolve(process.env.OTRION_CHAT_TEST_EXTENSION ?? path.join(import.meta.dirname, '..'));
const compiled = createRequire(path.join(extension, 'out', 'extension.js'));
const { restoreRecords } = compiled('./transcriptStore.js') as typeof import('../src/transcriptStore');
const { transferDraft } = compiled('./chatTransfer.js') as typeof import('../src/chatTransfer');
const { comparisonAnswer, comparisonTargets } = compiled('./comparison.js') as typeof import('../src/comparison');
const { applyTranscriptUpdate, contextText, endActivity, hasActiveSubagents, restoreContexts } =
	compiled('./transcript.js') as typeof import('../src/transcript');

const user = (text: string): ChatMessage => ({ role: 'You', text });
const answer = (text: string): ChatMessage => ({ role: 'Codex', text });

test('Review context falls back to reported edits without sending internal agent activity', async t => {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'otrion-review-'));
	t.after(() => fs.rm(cwd, { recursive: true, force: true }));
	const source: SessionRecord = {
		id: 'from', agent: 'codex', remoteId: 'private-id', messages: [
			user('Add an option.'),
			{ ...answer('private reasoning'), kind: 'thought' },
			{ ...answer('private approval'), kind: 'decision' },
			{ ...answer('private task'), kind: 'subagent', conversation: [
				{ ...answer(''), kind: 'tool', toolKind: 'edit', status: 'completed', locations: [{ path: '../private.txt' }, { path: 'feature.ts' }],
					input: 'private argument', output: 'private log', artifacts: [
						{ label: path.join(cwd, 'feature.ts'), before: 'off', after: 'on' },
						{ label: '../private.txt', after: 'private data' },
					] },
				answer('private child output'),
			] },
			{ ...answer(''), kind: 'tool', toolKind: 'edit', status: 'failed', locations: [{ path: 'private-file' }] },
			answer('Added a setting.'),
		]
	};
	const [context, draft] = await transferDraft(source, cwd, 'review');
	assert.equal(context.label, 'Changes from Codex');
	assert.match(context.text, /Edited files\nfeature\.ts\n\nRecorded edits/);
	assert.match(context.text, /Before\noff\nAfter\non/);
	assert.doesNotMatch(context.text, /private/);
	assert.match(draft.text, /without editing files/);
	assert.equal(source.messages.length, 6);
});

test('Handoffs retain the goal and latest turns through multiple agents, with bounded context', async () => {
	const messages: ChatMessage[] = [user('Keep the keyboard shortcut working.'), { ...answer('private'), kind: 'thought' }];
	for (let i = 0; i < 30; i++) { messages.push(user('Question ' + i), answer('x'.repeat(6000))); }
	messages.push({ role: 'Connection', text: 'private connection error' }, user('Check the fallback.'), answer('The menu needs a test.'));
	const [context, draft] = await transferDraft({ id: 'chat', agent: 'codex', messages }, process.cwd(), 'continue');
	assert.match(context.text, /Keep the keyboard shortcut working\./);
	assert.match(context.text, /Check the fallback\.\n\nCodex\nThe menu needs a test\./);
	assert.doesNotMatch(context.text, /private|Question 0/);
	assert.ok(context.text.length < 18000);
	const [next] = await transferDraft({ id: 'chat', agent: 'claude', messages: [
		{ ...user(draft.text), context }, { role: 'Claude Code', text: 'Tests passed.' }
	] }, process.cwd(), 'continue');
	assert.match(next.text, /Keep the keyboard shortcut working\./);
	assert.match(next.text, /Tests passed/);
});

test('Session replay only folds the exact context that went with each prompt', () => {
	const context = { type: 'context', label: 'Conversation from Codex', text: 'My edited context' } as const;
	const previous = [{ ...user('Why?'), context }, user('Then?')];
	const replay = [
		user('Why?' + contextText(context)),
		user('Then?'),
		answer('Why?' + contextText(context)),
		user('Why?' + contextText(context) + ' changed'),
	];
	restoreContexts(previous, replay);
	assert.equal(replay[0].text, 'Why?');
	assert.deepEqual(replay[0].context, context);
	assert.equal(replay[1].text, 'Then?');
	assert.ok(replay[2].text.endsWith(contextText(context)));
	assert.ok(replay[3].text.endsWith(' changed'));
});

test('Comparison validates every target and displays only the first response of each chat', () => {
	const enabled: AgentId[] = ['codex', 'claude'];
	assert.deepEqual(comparisonTargets(['claude', 'codex'], enabled), ['claude', 'codex']);
	for (const invalid of [null, 'codex', [], ['codex'], ['codex', 'codex'], ['grok', 'claude'], ['claude', '__proto__']]) {
		assert.deepEqual(comparisonTargets(invalid, enabled), []);
	}
	const record: SessionRecord = { id: 'first', agent: 'codex', messages: [
		user('Compare this.'), answer('First'), { ...answer(''), kind: 'tool', output: 'private' }, answer('Second')
	] };
	const busy = { busy: true, activeChildren: false, awaitingInput: true, status: '' };
	assert.equal(comparisonAnswer(record, { ...busy, busy: false, activeChildren: true }).busy, true);
	assert.equal(comparisonAnswer(record, busy).waiting, true);
	record.messages.push(user('Follow up'), answer('Do not include'));
	const reply = comparisonAnswer(record, busy);
	assert.equal(reply.question, 'Compare this.');
	assert.equal(reply.text, 'First\n\nSecond');
	assert.equal(reply.busy, false);
	assert.equal(reply.waiting, false);
	const failed = { ...record, messages: [user('Compare this.'), { role: 'Connection', text: 'Lost connection' }] };
	assert.equal(comparisonAnswer(failed).status, 'Lost connection');
});

test('Nested native sessions route updates to the correct parent and keep sibling tools independent', () => {
	const rows = [user('Check for regressions')];
	const receive = (update: SessionUpdate) => applyTranscriptUpdate(rows, 'Codex', update);
	const child = (sessionId: string, parentId?: string, state = 'running', stopReason?: string) => receive({
		sessionUpdate: 'subagent_update', sessionId, parentId, state: { state, stopReason }
	});
	assert.equal(child('ignored', 'unknown'), undefined);
	assert.equal(child('first'), 1);
	assert.equal(child('sibling'), 2);
	assert.equal(child('nested', 'first'), 1);
	const call = { sessionUpdate: 'tool_call', toolCallId: 'read', kind: 'read', status: 'in_progress' };
	assert.equal(receive({ ...call, childId: 'nested' }), 1);
	assert.equal(receive({ ...call, childId: 'sibling' }), 2);
	assert.equal(receive({ ...call, childId: 'unknown' }), undefined);
	assert.equal(child('nested', 'sibling'), undefined);
	assert.equal(child('first', undefined, 'idle', 'end_turn'), 1);
	assert.equal(child('sibling', undefined, 'idle', 'error'), 2);
	assert.equal(hasActiveSubagents(rows), true);
	assert.equal(endActivity(rows[1], true), true);
	assert.equal(endActivity(rows[1], true), false);
	assert.equal(hasActiveSubagents(rows), false);
	assert.equal(rows[1].status, 'completed');
	assert.equal(rows[1].conversation![0].status, 'cancelled');
	assert.equal(rows[1].conversation![0].conversation![0].status, 'cancelled');
	assert.equal(rows[2].status, 'failed');
	assert.equal(rows[2].conversation![0].status, 'in_progress');
});

test('Older histories keep the checkout and chat titles without restoring roles or queued assignments', () => {
	const tree = { cwd: '/checkout/project', path: '/checkout', base: 'a'.repeat(40), root: '/original' };
	const restored = restoreRecords([
		{ id: 'lead', agent: 'codex', cwd: '/original/project', team: { name: 'Feature' }, teamClock: {}, tokens: 123 },
		{ id: 'author', agent: 'codex', cwd: tree.cwd, member: { parent: 'lead', worktree: tree, applied: true }, setup: {} },
		{ id: 'reader', agent: 'claude', cwd: tree.cwd, member: { parent: 'lead' }, preview: 'Review' },
	]);
	assert.deepEqual(restored[0], { id: 'lead', agent: 'codex', cwd: '/original/project', localTitle: 'Feature' });
	assert.deepEqual(restored[1].worktree, { tree, state: 'applied', project: '/original/project' });
	assert.deepEqual(restored[2].worktree, restored[1].worktree);
	assert.equal(restored[2].preview, 'Review');
	assert.deepEqual(restoreRecords(restored), restored);
	assert.ok(restored.every(record => !Object.hasOwn(record, 'member') && !Object.hasOwn(record, 'setup')));
});
