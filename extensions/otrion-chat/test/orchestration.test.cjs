/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { test } = require('node:test');

const extension = path.resolve(process.env.OTRION_CHAT_TEST_EXTENSION ?? path.join(__dirname, '..'));
const { TeamHub, readOrchestrators, plainPrompt, conductorBrief } = require(path.join(extension, 'out', 'orchestration.js'));
const { TeamServer } = require(path.join(extension, 'out', 'teamServer.js'));

const settle = () => new Promise(resolve => setImmediate(resolve));

/** A window with one conductor. Sessions are busy from a prompt until the test ends their turn. */
function team(setup = {}) {
	const conductor = { team: { name: 'Feature team', conductor: { agent: 'claude' }, worker: { agent: 'codex' }, reviewer: { agent: 'claude' }, ...setup }, busy: false, prompts: [], sent: [] };
	const sessions = new Map([['conductor', conductor]]);
	const hub = new TeamHub({
		team: id => sessions.get(id)?.team,
		member: id => sessions.get(id)?.member,
		members: id => [...sessions].flatMap(([key, session]) => session.member?.parent === id ? [{ id: key, title: session.title, member: session.member }] : []),
		add(parent, member, role, title) {
			sessions.set(member.name, { member, title, agent: role.agent, busy: false, prompts: [], sent: [], broken: setup.broken });
			return member.name;
		},
		async prompt(id, text) {
			const session = sessions.get(id);
			if (session.broken) { return session.broken; }
			session.busy = true;
			session.prompts.push(plainPrompt(text));
			session.sent.push(text);
			return undefined;
		},
		stop: id => { sessions.get(id).stopped = true; },
		busy: id => sessions.get(id).busy,
		waiting: () => false,
		changed() {},
	});
	const end = async (id, turn) => {
		sessions.get(id).busy = false;
		hub.turnEnded(id, { cancelled: false, finished: true, ...turn });
		await settle();
	};
	const call = (tool, input = {}) => hub.call('conductor', tool, input).catch(error => 'Error: ' + error.message);
	return { hub, sessions, conductor, end, call };
}

test('A conductor gets the reports of its team in one message once every member has finished', async () => {
	const { sessions, conductor, end, call } = team();
	conductor.busy = true;
	const started = [
		await call('delegate', { role: 'worker', title: 'Add the form', task: 'Build the login form.' }),
		await call('delegate', { role: 'reviewer', title: 'Check the API', task: 'Review api.ts.' }),
		await call('message', { member: 'worker-1', text: 'Also add tests.' }),
		await call('delegate', { role: 'designer', title: 'Draw', task: 'Draw it.' }),
	];
	await end('worker-1', { reply: 'Added the form in login.ts.' });
	await end('conductor', { reply: 'Two members are working.' });
	const early = conductor.prompts.length;
	await end('reviewer-1', { finished: false, note: 'The agent lost its connection.' });
	const report = conductor.sent.at(-1);
	await end('conductor', { reply: 'One member failed.' });
	const followUp = await call('message', { member: 'worker-1', text: 'Also add tests.' });
	assert.deepStrictEqual({ started, early, report, reportedOnce: conductor.prompts.length, followUp, worker: sessions.get('worker-1').prompts, agents: [sessions.get('worker-1').agent, sessions.get('reviewer-1').agent] }, {
		started: [
			'Started worker-1 on "Add the form". Working now: worker-1. Their reports arrive in one message when all of them have finished. End your turn unless you have more to hand out.',
			'Started reviewer-1 on "Check the API". Working now: worker-1, reviewer-1. Their reports arrive in one message when all of them have finished. End your turn unless you have more to hand out.',
			'Error: worker-1 is still working. Its report arrives when it has finished.',
			'Error: This team has no designer. Roles: worker, reviewer.',
		],
		early: 0,
		report: '<otrion-team-report>\n### worker-1 · Add the form — finished\n\nAdded the form in login.ts.\n\n### reviewer-1 · Check the API — failed\n\nThe agent lost its connection.\n</otrion-team-report>',
		reportedOnce: 1,
		followUp: 'Sent to worker-1. Working now: worker-1. Their reports arrive in one message when all of them have finished. End your turn unless you have more to hand out.',
		worker: ['Build the login form.', 'Also add tests.'],
		agents: ['codex', 'claude'],
	});
});

test('Stopping is the user taking over: a stopped team sends its conductor nothing by itself', async () => {
	const { hub, sessions, conductor, end, call } = team({ reviewer: undefined });
	await call('delegate', { role: 'worker', title: 'First', task: 'Do the first part.' });
	await call('delegate', { role: 'worker', title: 'Second', task: 'Do the second part.' });
	hub.stopTeam('conductor');
	const stopped = [sessions.get('worker-1').stopped, sessions.get('worker-2').stopped];
	await end('worker-1', { cancelled: true });
	await end('worker-2', { cancelled: true });
	const afterStop = conductor.prompts.length;
	// The next news tells the conductor about the stopped members as well.
	await call('delegate', { role: 'worker', title: 'Third', task: 'Do the third part.' });
	await end('worker-3', { reply: 'Did the third part.' });
	const status = await call('status');
	// A member whose session cannot start is not waited for.
	const unstarted = await team({ broken: 'Codex is not enabled.' }).call('delegate', { role: 'worker', title: 'Fourth', task: 'Do the fourth part.' });
	assert.deepStrictEqual({ stopped, afterStop, reports: conductor.prompts, status, unstarted }, {
		stopped: [true, true],
		afterStop: 0,
		reports: ['Team report'],
		status: '- worker-1 · First — stopped by the user\n- worker-2 · Second — stopped by the user\n- worker-3 · Third — finished\n  Did the third part.',
		unstarted: 'Error: Could not start worker-1: Codex is not enabled.',
	});
});

test('Orchestrators that cannot run are dropped, and team instructions stay out of what the user reads', () => {
	const stored = readOrchestrators([
		{ id: 'a', name: '  Feature   team ', conductor: { agent: 'claude', model: 'opus', mode: '' }, worker: { agent: 'codex' }, reviewer: { agent: 'nobody' } },
		{ id: 'b', name: 'No worker', conductor: { agent: 'claude' } },
		{ id: 'a', name: 'Same id', conductor: { agent: 'claude' }, worker: { agent: 'claude' } },
		'nonsense',
	]);
	const brief = conductorBrief({ name: 'Feature team', conductor: { agent: 'claude' }, worker: { agent: 'codex' } });
	assert.deepStrictEqual({ stored, prompt: plainPrompt('Add a login form' + brief), report: plainPrompt('<otrion-team-report>\n### worker-1 · A — finished\n\nDone.\n</otrion-team-report>'), reviewer: /reviewer/.test(brief) }, {
		stored: [{ id: 'a', name: 'Feature team', conductor: { agent: 'claude', model: 'opus', mode: undefined }, worker: { agent: 'codex', model: undefined, mode: undefined }, reviewer: undefined }],
		prompt: 'Add a login form',
		report: 'Team report',
		reviewer: false,
	});
});

/** Starts the tools program of a conductor the way its agent would, and speaks MCP to it. */
function toolsProgram(tools) {
	const child = spawn(process.execPath, tools.args, { env: { ...process.env, ...Object.fromEntries(tools.env.map(({ name, value }) => [name, value])) }, stdio: ['pipe', 'pipe', 'inherit'] });
	const waiting = new Map();
	readline.createInterface({ input: child.stdout }).on('line', line => {
		const message = JSON.parse(line);
		waiting.get(message.id)?.(message.result ?? message.error);
		waiting.delete(message.id);
	});
	let next = 0;
	const request = (method, params) => new Promise(resolve => {
		const id = ++next;
		waiting.set(id, resolve);
		child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
	});
	return { request, close: () => new Promise(resolve => { child.once('exit', resolve); child.stdin.end(); }) };
}

test('The tools of a conductor reach the window that holds its session, also after that window was replaced', async () => {
	const storage = await fs.mkdtemp(path.join(os.tmpdir(), 'otrion-team-test-'));
	const calls = [];
	const window = name => new TeamServer(storage, async (session, tool, input) => {
		calls.push([name, session, tool, input]);
		if (tool === 'stop') { throw new Error('Nobody is working.'); }
		return name + ' ran ' + tool;
	});
	const first = window('first');
	const tools = await first.tools('session-1', ['worker', 'reviewer']);
	const program = toolsProgram(tools);
	try {
		const started = await program.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
		const listed = await program.request('tools/list', {});
		const delegated = await program.request('tools/call', { name: 'delegate', arguments: { role: 'worker', title: 'A', task: 'Do A.' } });
		const refused = await program.request('tools/call', { name: 'stop', arguments: { member: 'worker-1' } });
		// The window reloads: another server takes over the session and its address file.
		first.dispose();
		const second = window('second');
		await second.tools('session-1', ['worker', 'reviewer']);
		const afterReload = await program.request('tools/call', { name: 'status', arguments: {} });
		const unknown = await program.request('resources/list', {});
		second.dispose();
		assert.deepStrictEqual({
			server: [started.protocolVersion, started.serverInfo.name, started.capabilities], tools: listed.tools.map(tool => tool.name),
			roles: listed.tools[0].inputSchema.properties.role.enum, delegated, refused, afterReload, unknown: unknown.code, calls,
			command: [tools.name, path.basename(tools.args[0]), tools.env],
		}, {
			server: ['2025-06-18', 'otrion-team', { tools: {} }], tools: ['delegate', 'message', 'status', 'stop'],
			roles: ['worker', 'reviewer'],
			delegated: { content: [{ type: 'text', text: 'first ran delegate' }], isError: false },
			refused: { content: [{ type: 'text', text: 'Nobody is working.' }], isError: true },
			afterReload: { content: [{ type: 'text', text: 'second ran status' }], isError: false },
			unknown: -32601,
			calls: [
				['first', 'session-1', 'delegate', { role: 'worker', title: 'A', task: 'Do A.' }],
				['first', 'session-1', 'stop', { member: 'worker-1' }],
				['second', 'session-1', 'status', {}],
			],
			command: ['otrion-team', 'teamMcp.js', [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }]],
		});
	} finally {
		await program.close();
		await fs.rm(storage, { recursive: true, force: true });
	}
});
