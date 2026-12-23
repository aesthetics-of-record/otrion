/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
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
const { comparisonAnswer, comparisonPrompt, comparisonTargets } = compiled('./comparison.js') as typeof import('../src/comparison');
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
	const question = { type: 'text', text: 'Compare this.' };
	const [only, ...rest] = comparisonPrompt([question]) as { label: string; text: string }[];
	assert.equal(only.label, 'Answer only');
	assert.match(only.text, /without creating, editing or deleting files/);
	assert.deepEqual(rest, [question]);
	const [merged, ...others] = comparisonPrompt([{ type: 'context', label: 'Notes', text: 'Keep this' }, question]) as { label: string; text: string }[];
	assert.equal(merged.label, 'Notes');
	assert.match(merged.text, /Answer without .*\n\nKeep this$/);
	assert.deepEqual(others, [question]);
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

test('Chats from worktrees and teams move to their project with their conversation and title', () => {
	const checkout = '/project/.git/otrion-worktrees/one';
	const restored = restoreRecords([
		{ id: 'lead', agent: 'codex', cwd: '/project', remoteId: 'kept', team: { name: 'Feature' }, teamClock: {}, tokens: 123 },
		{ id: 'author', agent: 'codex', cwd: '/checkout', remoteId: 'old', rows: 4, member: { parent: 'lead', worktree: { cwd: '/checkout' } }, setup: {} },
		{ id: 'reader', agent: 'claude', cwd: '/checkout', member: { parent: 'lead' }, preview: 'Review' },
		{ id: 'isolated', agent: 'grok', cwd: checkout, remoteId: 'old', rows: 2, title: 'Fix it', worktree: { project: '/project' } },
	]);
	assert.deepEqual(restored, [
		{ id: 'lead', agent: 'codex', cwd: '/project', remoteId: 'kept', localTitle: 'Feature' },
		{ id: 'author', agent: 'codex', cwd: '/project', rows: 4, earlierRows: 4 },
		{ id: 'reader', agent: 'claude', cwd: '/project', preview: 'Review', earlierRows: undefined },
		{ id: 'isolated', agent: 'grok', cwd: '/project', rows: 2, title: 'Fix it', earlierRows: 2 },
	]);
	assert.deepEqual(restoreRecords(restored), restored);
});

test('Reloading a chat that left its worktree keeps the conversation from before the move', { timeout: 10000 }, async t => {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'otrion-moved-'));
	t.after(() => fs.rm(cwd, { recursive: true, force: true, maxRetries: 3 }));
	const agent = `
		const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
		const say = (sessionUpdate, text) => send({ method: 'session/update', params: { sessionId: 'new', update: { sessionUpdate, content: { type: 'text', text } } } });
		require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
			const { id, method } = JSON.parse(line);
			if (method === 'initialize') { send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }); }
			else if (method === 'session/new') { send({ id, result: { sessionId: 'new' } }); }
			else if (method === 'session/load') { say('user_message_chunk', 'Next'); say('agent_message_chunk', 'New answer'); send({ id, result: {} }); }
			else if (method === 'session/prompt') { say('agent_message_chunk', 'New answer'); send({ id, result: { stopReason: 'end_turn' } }); }
		});`;
	Object.assign(globalThis, { otrionTestVscode: {
		env: {}, window: {}, commands: {}, Uri: { file: (fsPath: string) => ({ scheme: 'file', fsPath }) },
		workspace: { isTrusted: true, workspaceFolders: [{ uri: { scheme: 'file', fsPath: cwd }, name: 'work' }],
			getConfiguration: () => ({ get: (key: string, fallback: unknown) => key.endsWith('Allowed') || fallback }) },
	} });
	const hooks = registerHooks({
		resolve: (specifier, context, next) => specifier === 'vscode' ? { url: 'otrion-test:vscode', shortCircuit: true } : next(specifier, context),
		load: (url, context, next) => url === 'otrion-test:vscode'
			? { format: 'module', source: 'export const { env, workspace, Uri, window, commands } = globalThis.otrionTestVscode; export const l10n = { t: text => text };', shortCircuit: true }
			: next(url, context),
	});
	t.after(() => { hooks.deregister(); Reflect.deleteProperty(globalThis, 'otrionTestVscode'); });
	const { createSession } = compiled('./chatSession.js');
	const command = { command: process.execPath, args: ['-e', agent], env: process.env };
	const store = { launch: async () => ({ ...command, baseArgs: [], env: {} }), sessionCommand: async () => command };
	const context = { extension: { packageJSON: { version: 'test' } }, globalState: { get: (_key: string, fallback: unknown) => fallback, update: async () => {} } };
	const record: SessionRecord = { id: 'moved', agent: 'claude', cwd, earlierRows: 2, messages: [user('Before'), { role: 'Claude Code', text: 'Old answer' }] };
	const texts = () => record.messages.map((row: ChatMessage) => row.text);
	const expected = ['Before', 'Old answer', 'Next', 'New answer'];
	const first = createSession(context, store, record, () => {}, () => {});
	await first.send([{ type: 'text', text: 'Next' }]);
	first.dispose();
	assert.deepEqual(texts(), expected);
	const second = createSession(context, store, record, () => {}, () => {});
	await second.configure();
	assert.equal(second.status, '');
	second.dispose();
	assert.deepEqual(texts(), expected);
});
