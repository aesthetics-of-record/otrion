/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const extension = path.resolve(process.env.OTRION_CHAT_TEST_EXTENSION ?? path.join(__dirname, '..'));
const script = path.join(extension, 'out', 'agentDaemon.js');
const { DaemonClient } = require(path.join(extension, 'out', 'daemonClient.js'));
const { AcpClient } = require(path.join(extension, 'out', 'acp.js'));
const { daemonEndpoint } = require(script);

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(condition, message, timeout = 8000) {
	for (const end = Date.now() + timeout; Date.now() < end; await wait(20)) {
		if (await condition()) { return; }
	}
	assert.fail('Timed out waiting for ' + message);
}
function alive(pid) {
	try { process.kill(pid, 0); return true; } catch { return false; }
}
async function service(run, timing = {}) {
	const storage = await fs.mkdtemp(path.join(os.tmpdir(), 'otrion-agentd-test-'));
	const clients = [];
	const open = async (start = true) => {
		const client = await DaemonClient.open(storage, start, script, { exitMs: 300, ...timing });
		if (client) { clients.push(client); }
		return client;
	};
	try {
		await run(open, storage);
	} finally {
		const last = await DaemonClient.open(storage, false, script);
		await last?.shutdown('test');
		for (const client of clients) { client.dispose(); }
		await fs.rm(storage, { recursive: true, force: true, maxRetries: 6 });
	}
}

// Answers a prompt in three parts. The second part follows a request no window can answer, the third an approval.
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
		say('one ');
		setTimeout(() => send({ id: 'file', method: 'fs/read_text_file', params: { sessionId: 's1', path: '/tmp/x' } }), 250);
	} else if (message.id === 'file') {
		say(message.error.code === -32601 ? 'two ' : 'unexpected ');
		send({ id: 'approval', method: 'session/request_permission', params: { sessionId: 's1', toolCall: { title: 'Run tests' },
			options: [{ optionId: 'yes', name: 'Allow', kind: 'allow_once' }, { optionId: 'no', name: 'Deny', kind: 'reject_once' }] } });
	} else if (message.id === 'approval') {
		say(message.result.outcome.optionId === 'yes' ? 'three' : 'denied');
		send({ id: prompt, result: { stopReason: 'end_turn' } });
	}
});`;

test('A parked agent keeps working and later windows resume its turn', { timeout: 30000 }, () => service(async open => {
	const first = await open();
	const seen = [];
	const text = list => update => { if (update.sessionUpdate === 'agent_message_chunk') { list.push(update.content.text); } };
	const before = new AcpClient('claude', process.execPath, ['-e', agent], os.tmpdir(), process.env, text(seen), undefined, () => {},
		(...launch) => first.spawn(...launch));
	await before.initialize(os.tmpdir(), '0.1.0');
	void before.prompt([{ type: 'text', text: 'Go' }]);
	await until(() => seen.length === 1, 'the first part');
	assert.equal(await before.park('session', { note: 'kept' }, 'Fix the build'), true);
	first.dispose();

	// The window is gone. The agent goes on and stops at the approval.
	const second = await open(false);
	await until(async () => (await second.parked())[0]?.activity === 'waiting', 'the approval');
	const parked = await second.parked();
	const claimed = await second.claim('session');
	const saved = JSON.parse(claimed.state);
	const later = [];
	let asked = 0;
	const after = AcpClient.resume('claude', claimed.transport, saved.agent, text(later), undefined, () => { asked++; });
	await until(() => after.requests.current, 'the replayed approval');

	// That window leaves before the user answered. The next one finds the approval still open.
	await after.park('session', saved.session, 'Fix the build');
	second.dispose();
	const third = await open(false);
	const handed = await third.parked();
	const reclaimed = await third.claim('session');
	const last = AcpClient.resume('claude', reclaimed.transport, JSON.parse(reclaimed.state).agent, text(later), undefined, () => { asked++; });
	await until(() => last.requests.current, 'the approval that was handed on');
	const request = last.requests.current;
	last.requests.answer(request.key, 'select', 'yes');
	const result = await last.resumedPrompt;
	const other = await open(false);
	const sessions = await other.sessions();
	last.dispose();
	await until(async () => !(await other.sessions()).length, 'the agent to stop');
	assert.deepEqual({ seen, parked, handed, session: saved.session, title: request.title, later, result, sessions, again: await other.claim('session'), asked: asked > 0 }, {
		seen: ['one '], parked: [{ key: 'session', label: 'Fix the build', activity: 'waiting' }], handed: parked, session: { note: 'kept' }, title: 'Run tests',
		later: ['two ', 'three'], result: { stopReason: 'end_turn' },
		sessions: [{ label: 'Fix the build', activity: 'waiting', parked: false, own: false }], again: undefined, asked: true,
	});
}));

// Starts a process that reports its id and then stays around like an agent that is thinking.
async function start(client, pids) {
	const transport = client.spawn(process.execPath, ['-e', `process.stdout.write(process.pid + '\\n'); setInterval(() => {}, 1000);`], os.tmpdir(), process.env);
	const closed = new Promise(resolve => transport.open(line => pids.push(Number(line)), error => resolve(error.message)));
	const count = pids.length;
	await until(() => pids.length > count, 'an agent to start');
	return { transport, closed };
}

test('Agents stop with a window that did not park them, with an update, and when nobody returns', { timeout: 30000 }, () => service(async (open, storage) => {
	const pids = [];
	// A window that goes away without parking takes its agent with it.
	const crashed = await open();
	await start(crashed, pids);
	crashed.dispose();
	await until(() => !alive(pids[0]), 'the abandoned agent to stop');

	// A parked agent with nothing to do stops after the idle time.
	const leaving = await open();
	const idle = await start(leaving, pids);
	assert.equal(await idle.transport.park('idle', '{}', { defer: [], label: 'Idle' }), true);
	leaving.dispose();
	await until(() => !alive(pids[1]), 'the idle agent to stop');

	// An update stops every agent and tells every window why.
	const window = await open();
	const other = await open();
	const reasons = [];
	other.onShutdown = reason => reasons.push(reason);
	const { closed } = await start(other, pids);
	await window.shutdown('update');
	const message = await closed;
	await until(() => !alive(pids[2]), 'the updated agent to stop');
	await until(async () => !await open(false), 'the service to stop');

	// A window that cannot prove the profile's token is turned away.
	const fresh = await open();
	await fs.writeFile(daemonEndpoint(storage).tokenFile, 'f'.repeat(64));
	assert.deepEqual({ reasons, message, fresh: !!fresh, stranger: await open(false) }, {
		reasons: ['update'], message: 'Otrion stopped this session to install an update.', fresh: true, stranger: undefined,
	});
	await fs.writeFile(daemonEndpoint(storage).tokenFile, 'f'.repeat(64));
}, { idleMs: 400 }));

test('A service that another version left running is replaced once its sessions may stop', { timeout: 30000 }, () => service(async (open, storage) => {
	const pids = [];
	const first = await open();
	const busy = await start(first, pids);
	await busy.transport.park('busy', '{}', { defer: [], label: 'Fix the build', promptId: 1 });
	first.dispose();

	// The next version of Otrion comes with another build of the service.
	const next = path.join(storage, 'agentDaemon.js');
	await fs.writeFile(next, await fs.readFile(script, 'utf8') + '\n// The next version\n');
	const asked = [];
	const update = stop => DaemonClient.open(storage, true, next, { exitMs: 300 }, async sessions => { asked.push(sessions); return stop; });
	const declined = await update(false);
	const kept = alive(pids[0]);
	const replaced = await update(true);
	const sessions = await replaced.sessions();
	replaced.dispose();
	assert.deepEqual({ declined, kept, asked, stopped: !alive(pids[0]), sessions }, {
		declined: undefined, kept: true, stopped: true, sessions: [],
		asked: Array(2).fill([{ label: 'Fix the build', activity: 'working', parked: true, own: false }]),
	});
}));
