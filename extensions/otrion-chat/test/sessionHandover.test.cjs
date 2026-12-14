/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { registerHooks } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const extension = path.resolve(process.env.OTRION_CHAT_TEST_EXTENSION ?? path.join(__dirname, '..'));
const script = path.join(extension, 'out', 'agentDaemon.js');

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(condition, message, timeout = 8000) {
	for (const end = Date.now() + timeout; Date.now() < end; await wait(20)) {
		if (await condition()) { return; }
	}
	assert.fail('Timed out waiting for ' + message);
}

// Answers a prompt in two parts with an approval between them, slowly enough for a window to leave meanwhile.
const agent = `
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
const say = text => send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
let prompt;
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
	const message = JSON.parse(line);
	if (message.method === 'initialize') { send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }); }
	else if (message.method === 'session/new') { send({ id: message.id, result: { sessionId: 's1' } }); }
	else if (message.method === 'session/prompt') {
		prompt = message.id;
		say('Looking. ');
		setTimeout(() => {
			say('Found it. ');
			send({ id: 'approval', method: 'session/request_permission', params: { sessionId: 's1', toolCall: { title: 'Run tests' },
				options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Deny', kind: 'reject_once' }] } });
		}, 600);
	} else if (message.id === 'approval') {
		say('Done.');
		send({ id: prompt, result: { stopReason: 'end_turn' } });
	}
});`;

test('A session whose window went away carries on in the next window', { timeout: 30000 }, async () => {
	const storage = await fs.mkdtemp(path.join(os.tmpdir(), 'otrion-handover-test-'));
	const workspace = { scheme: 'file', fsPath: storage };
	globalThis.__otrionTestVscode = {
		env: {},
		workspace: { isTrusted: true, workspaceFolders: [{ uri: workspace, name: 'work' }], getConfiguration: () => ({ get: (key, fallback) => key.endsWith('Allowed') || fallback }) },
		window: {}, commands: {}, Uri: { file: fsPath => ({ scheme: 'file', fsPath }) },
	};
	const hooks = registerHooks({
		resolve: (specifier, context, next) => specifier === 'vscode' ? { url: 'otrion-test:vscode', shortCircuit: true } : next(specifier, context),
		load: (url, context, next) => url === 'otrion-test:vscode'
			? { format: 'module', source: 'export const { env, workspace, Uri, window, commands } = globalThis.__otrionTestVscode; export const l10n = { t: text => text };', shortCircuit: true }
			: next(url, context),
	});
	const { DaemonClient } = require(path.join(extension, 'out', 'daemonClient.js'));
	const { createSession } = require(path.join(extension, 'out', 'chatSession.js'));
	const open = start => DaemonClient.open(storage, start, script, { exitMs: 300 });
	const context = { extension: { packageJSON: { version: '0.1.0' } }, globalState: { get: (_, fallback) => fallback, update: async () => {} } };
	const command = { command: process.execPath, args: ['-e', agent], env: process.env };
	const store = { launch: async () => ({ ...command, baseArgs: [], env: {} }), sessionCommand: async () => command };
	const notices = [];
	const host = client => ({ launcher: async () => (...launch) => client.spawn(...launch), label: () => 'Claude Code · Tests', notify: (...notice) => notices.push(notice) });
	let last;
	try {
		const first = await open(true);
		const record = { id: 'tab', agent: 'claude', messages: [] };
		const before = createSession(context, store, record, () => {}, () => {}, host(first));
		void before.send([{ type: 'text', text: 'Fix it' }]);
		await until(() => record.messages.length === 2, 'the first part of the answer');
		const kept = await before.park();
		before.dispose();
		first.dispose();

		const second = await open(false);
		await until(async () => (await second.parked())[0]?.activity === 'waiting', 'the approval');
		const parked = await second.parked();
		// The next window knows the session from its saved record, without the transcript.
		const reopened = { ...JSON.parse(JSON.stringify(record)), messages: [] };
		const states = [];
		const after = createSession(context, store, reopened, state => states.push(state), () => {}, host(second));
		const running = await second.claim('tab');
		after.adopt(running.transport, running.state);
		const busy = after.busy;
		await until(() => states.some(state => state.decision), 'the approval to show');
		after.answer(states.findLast(state => state.decision).decision.key, 'select', 'yes');
		await until(() => !after.busy, 'the turn to end');
		last = second;
		assert.deepEqual({ kept, parked, busy, connected: after.connected, rows: reopened.messages.map(row => [row.role, row.text]), notices }, {
			kept: true, parked: [{ key: 'tab', label: 'Claude Code · Tests', activity: 'waiting' }], busy: true, connected: true,
			rows: [['You', 'Fix it'], ['Claude Code', 'Looking. Found it. '], ['Claude Code', 'Allowed'], ['Claude Code', 'Done.']],
			notices: [['approval', 'Run tests'], ['clear', undefined], ['finished', undefined]],
		});
		after.dispose();
	} finally {
		hooks.deregister();
		delete globalThis.__otrionTestVscode;
		await (last ?? await open(false))?.shutdown('test');
		await fs.rm(storage, { recursive: true, force: true, maxRetries: 6 });
	}
});
