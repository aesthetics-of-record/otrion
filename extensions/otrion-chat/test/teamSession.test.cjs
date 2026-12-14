/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs/promises');
const { registerHooks } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const extension = path.resolve(process.env.OTRION_CHAT_TEST_EXTENSION ?? path.join(__dirname, '..'));

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(condition, message, timeout = 15000) {
	for (const end = Date.now() + timeout; Date.now() < end; await wait(20)) {
		if (await condition()) { return; }
	}
	assert.fail('Timed out waiting for ' + message);
}

// Only the pro model offers high reasoning, so the model must be selected first.
const agent = `
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const send = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
const say = text => send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
let tools;
let instructions;
let resume;
let mode = 'ask';
let model = 'basic';
let effort = 'medium';
function configOptions() {
	const levels = [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }];
	if (model === 'pro') { levels.push({ value: 'high', name: 'High' }); }
	return [
		{ id: 'model', category: 'model', type: 'select', currentValue: model, options: [{ value: 'basic', name: 'Basic' }, { value: 'pro', name: 'Pro' }] },
		{ id: 'effort', category: 'thought_level', type: 'select', currentValue: effort, options: levels },
	];
}
function start(server) {
	const child = spawn(server.command, server.args, { env: { ...process.env, ...Object.fromEntries(server.env.map(({ name, value }) => [name, value])) }, stdio: ['pipe', 'pipe', 'inherit'] });
	const waiting = new Map();
	let next = 0;
	readline.createInterface({ input: child.stdout }).on('line', line => {
		const message = JSON.parse(line);
		waiting.get(message.id)?.(message.result);
	});
	process.stdin.on('end', () => child.stdin.end());
	return (method, params) => new Promise(resolve => {
		const id = ++next;
		waiting.set(id, resolve);
		child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\\n');
	});
}
readline.createInterface({ input: process.stdin }).on('line', async line => {
	const message = JSON.parse(line);
	const { id, method, params } = message;
	if (method === 'initialize') { send({ id, result: { protocolVersion: 1, agentCapabilities: {}, _meta: { steering: { supported: true } } } }); }
	else if (method === 'session/new') {
		const server = params.mcpServers.find(entry => entry.name === 'otrion-team');
		if (server) {
			const request = start(server);
			const result = await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agent', version: '1' } });
			instructions = result.instructions;
			const names = (await request('tools/list', {})).tools.map(tool => tool.name);
			if (names.includes('delegate')) { tools = request; }
			else if (names.sort().join() !== 'message,status') { throw new Error('Unexpected teammate tools'); }
		}
		send({ id, result: { sessionId: 's1', configOptions: configOptions(), modes: { currentModeId: mode, availableModes: [{ id: 'ask', name: 'Ask' }, { id: 'auto', name: 'Auto' }, { id: 'read', name: 'Read Only' }] } } });
	} else if (method === 'session/set_mode') {
		mode = params.modeId;
		send({ id, result: {} });
	} else if (method === 'session/set_config_option') {
		if (params.configId === 'model') { model = params.value; }
		if (params.configId === 'effort') { effort = params.value; }
		send({ id, result: { configOptions: configOptions() } });
	} else if (method === '_session/steering') {
		send({ id, result: { outcome: 'injected' } });
		resume();
	} else if (method === 'session/prompt') {
		const text = params.prompt.map(part => part.text ?? '').join('');
		if (text.startsWith('Wait for instructions.')) { await new Promise(resolve => { resume = resolve; }); }
		if (!tools && text.includes('complete final report for the conductor')) {
			say('Summary: Built A. Changes: part-a.ts implements A. Verification: node --test passed. Open issues: none.');
		} else if (!tools) {
			const name = instructions.match(/(?:worker|reviewer)-[0-9]+/)?.[0];
			const profile = name.startsWith('worker-') ? 'API specialist' : 'Check accessibility';
			say(instructions.includes(profile) ? name + ' did "' + text.split('\\n')[0] + '" in ' + mode + ' mode with ' + effort + ' reasoning.' : 'Missing profile');
		} else if (text.startsWith('Who are you?')) {
			say(text.includes('role="conductor"') ? 'Inline brief' : 'No inline brief');
		} else if (text.startsWith('Ship part A')) {
			const call = input => tools('tools/call', { name: 'delegate', arguments: input });
			const first = await call({ role: 'worker', title: 'Build A', task: 'Build part A.', files: ['part-a.ts'], reasoning: 'high' });
			const second = await call({ role: 'reviewer', title: 'Review A', task: 'Review part A.', reasoning: 'high' });
			const briefed = instructions.includes('Feature team') && instructions.includes('Worker profile 1 (Codex, pro, reasoning levels: low, high): API specialist') && !text.includes('role="conductor"');
			say(!briefed ? 'Unexpected brief' : first.isError || second.isError ? 'Could not delegate' : 'Delegated.');
		} else {
			say('Heard from ' + text.match(/^### .*$/gm).join(' and '));
		}
		send({ method: 'session/update', params: { sessionId: 's1', update: { sessionUpdate: 'usage_update', used: 120, size: 1000 } } });
		send({ id, result: { stopReason: 'end_turn', usage: { totalTokens: 20 } } });
	}
});`;

test('Members apply per-task reasoning after the model and fall back without changing chat preferences', { timeout: 30000 }, async () => {
	const storage = await fs.mkdtemp(path.join(os.tmpdir(), 'otrion-team-session-test-'));
	globalThis.__otrionTestVscode = {
		env: {},
		workspace: { isTrusted: true, workspaceFolders: [{ uri: { scheme: 'file', fsPath: storage }, name: 'work' }], getConfiguration: () => ({ get: (key, fallback) => key.endsWith('Allowed') || (key === 'enabledAgents' ? ['grok', 'antigravity'] : fallback) }) },
		window: {}, commands: {}, Uri: { file: fsPath => ({ scheme: 'file', fsPath }) },
	};
	const hooks = registerHooks({
		resolve: (specifier, context, next) => specifier === 'vscode' ? { url: 'otrion-test:vscode', shortCircuit: true } : next(specifier, context),
		load: (url, context, next) => url === 'otrion-test:vscode'
			? { format: 'module', source: 'export const { env, workspace, Uri, window, commands } = globalThis.__otrionTestVscode; export const l10n = { t: text => text };', shortCircuit: true }
			: next(url, context),
	});
	const { createSession } = require(path.join(extension, 'out', 'chatSession.js'));
	const { knownReasoningLevels } = require(path.join(extension, 'out', 'agentOptions.js'));
	const { spawnAgent } = require(path.join(extension, 'out', 'agentTransport.js'));
	const { gitEnvironment } = require(path.join(extension, 'out', 'gitState.js'));
	const { TeamHub, memberRoles, plainPrompt } = require(path.join(extension, 'out', 'orchestration.js'));
	const { TeamServer } = require(path.join(extension, 'out', 'teamServer.js'));
	const { TeamWorkspace } = require(path.join(extension, 'out', 'teamWorkspace.js'));
	// The reviewer has no cached choices and its default model cannot apply the requested high level.
	const remembered = new Map([
		['agentOptions.v1.codex', { reasoning: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] }],
		['sessionOptions.v1.codex', { effort: 'low' }],
		['sessionOptions.v1.grok', { effort: 'low' }],
	]);
	const context = { extension: { packageJSON: { version: '0.1.0' } }, globalState: { get: (key, fallback) => remembered.get(key) ?? fallback, update: async (key, value) => { remembered.set(key, value); } } };
	const command = { command: process.execPath, args: ['-e', agent], env: process.env };
	const store = { launch: async () => ({ ...command, baseArgs: [], env: {} }), sessionCommand: async () => command };
	const records = new Map();
	const tabs = new Map();
	const prompts = new Map();
	const membersOf = id => [...records.values()].filter(record => record.member?.parent === id);
	const workspaces = new TeamWorkspace(records, membersOf, id => tabs.get(id)?.busy, () => {});
	// The wiring a window gives its sessions.
	const hub = new TeamHub({
		reasoningLevels: () => knownReasoningLevels(context),
		team: id => records.get(id)?.team,
		member: id => records.get(id)?.member,
		members: id => membersOf(id).map(record => ({ id: record.id, title: record.localTitle, member: record.member })),
		gitState: id => workspaces.gitState(id),
		changes: (id, includeDiff) => workspaces.changes(id, includeDiff),
		add(conductor, member, setup, title) {
			mount({ id: member.name, agent: setup.agent, pendingFirstPrompt: true, messages: [], member, localTitle: title,
				setup: { model: setup.model, mode: setup.mode, reasoning: member.reasoning }, cwd: records.get(conductor).cwd });
			return member.name;
		},
		async prompt(id, text) {
			await workspaces.prepare(records.get(id));
			void tabs.get(id).send([{ type: 'text', text }]);
			if (id === 'worker-1' && text.startsWith('Build part A.')) {
				void tabs.get(id).send([{ type: 'text', text: 'Check A.' }]);
			}
			return undefined;
		},
		stop: id => tabs.get(id).stop(),
		busy: id => tabs.get(id).busy,
		waiting: id => tabs.get(id).awaitingInput,
		changed() {},
	});
	const server = new TeamServer(path.join(storage, 'team'), (session, tool, input) => hub.call(session, tool, input));
	function mount(record) {
		records.set(record.id, record);
		const sent = [];
		prompts.set(record.id, sent);
		tabs.set(record.id, createSession(context, store, record, () => {}, () => {}, {
			// Inspect what actually reaches ACP, including steering and queued turns.
			launcher: async () => (...args) => {
				const transport = spawnAgent(...args);
				return { ...transport, write(line) {
					const { method, params } = JSON.parse(line);
					if (method === 'session/prompt' || method === '_session/steering') {
						sent.push(params.prompt.map(part => part.text ?? '').join(''));
					}
					transport.write(line);
				} };
			},
			tools: async () => [await server.tools(record.id, record.team ? memberRoles(record.team) : [], hub.instructions(record.id))],
			turnEnded: end => hub.turnEnded(record.id, end),
			continueMember: reply => hub.continueMember(record.id, reply),
		}));
	}
	try {
		const team = {
			name: 'Feature team', conductor: { agent: 'claude' }, isolation: 'isolated',
			worker: { agent: 'codex', mode: 'auto', model: 'pro', description: 'API specialist' },
			reviewer: { agent: 'grok', mode: 'read', description: 'Check accessibility' },
		};
		mount({ id: 'conductor', agent: 'claude', pendingFirstPrompt: true, messages: [], team });
		void tabs.get('conductor').send([{ type: 'text', text: 'Ship part A' }]);
		await until(() => membersOf('conductor').length === 2 && membersOf('conductor').every(row => row.member.reported)
			&& !tabs.get('conductor').busy && records.get('conductor').messages.some(row => row.text.includes('### reviewer-1')), 'the conductor to hear from its team');
		const rows = id => records.get(id).messages.map(row => [row.role, plainPrompt(row.text)]);
		const conversation = rows('conductor');
		const reports = conversation.slice(2).filter(([role]) => role === 'Claude Code').map(([, text]) => text).join('\n');
		assert.match(reports, /### worker-1 · Build A — finished/);
		assert.match(reports, /### reviewer-1 · Review A — finished/);
		const delivery = records.get('conductor').messages.find(row => row.text.startsWith('<otrion-team-report>')).text;
		for (const [id, sent] of prompts) {
			assert.equal(sent.length, rows(id).length / 2);
			for (const text of sent) {
				assert.ok(text.includes('Workspace: ' + storage + ' · Git: not a Git repository'));
				assert.doesNotMatch(plainPrompt(text), /Workspace:|<otrion-team/);
			}
		}
		assert.equal(plainPrompt(prompts.get('conductor')[1]), 'Team report');
		assert.match(prompts.get('conductor')[0], /Isolation is unavailable/);
		assert.doesNotMatch(prompts.get('conductor')[1], /Isolation is unavailable/);
		assert.match(prompts.get('conductor')[1], /Shared folder only/);
		assert.match(delivery, /Isolation unavailable[\s\S]*worker-1 did "Build part A."[\s\S]*worker-1 did "Check A."[\s\S]*Summary: Built A[\s\S]*Changes detected by Otrion[\s\S]*Line counts unavailable/);
		assert.equal(workspaces.canDiff(records.get('worker-1')), false);
		assert.match(records.get('worker-1').messages[2].text, /whole assignment/);
		assert.match(rows('worker-1')[4][1], /complete final report/);
		assert.match(records.get('worker-1').messages[0].text, /part-a\.ts/);
		assert.match(records.get('worker-1').messages[0].text, /You are worker-1[\s\S]*API specialist/);
		assert.match(records.get('reviewer-1').messages[0].text, /You are reviewer-1[\s\S]*Check accessibility/);
		assert.equal(records.get('conductor').tokens, conversation.length / 2 * 20);
		assert.equal(records.get('worker-1').contextTokens, 120);
		assert.deepStrictEqual({
			conductor: conversation.slice(0, 3), worker: rows('worker-1').slice(0, 4), workerRows: rows('worker-1').length, reviewer: rows('reviewer-1'),
			turns: team.batch,
			states: membersOf('conductor').map(record => [record.member.name, record.member.batch, record.member.state, record.member.reported]),
			// What a role is set up with stays out of how the user's own chats start.
			reasoning: membersOf('conductor').map(record => [record.setup.reasoning, record.options.effort]),
			preferences: [...remembered].filter(([key]) => key.startsWith('sessionOptions.')),
			offered: remembered.get('agentOptions.v1.codex'),
		}, {
			conductor: [['You', 'Ship part A'], ['Claude Code', 'Delegated.'], ['You', 'Team report']],
			worker: [['You', 'Build part A.'], ['Codex', 'worker-1 did "Build part A." in auto mode with high reasoning.'],
				['You', 'Check A.'], ['Codex', 'worker-1 did "Check A." in auto mode with high reasoning.']], workerRows: 6,
			reviewer: [['You', 'Review part A.'], ['Grok Build', 'reviewer-1 did "Review part A." in read mode with low reasoning.']],
			turns: 2,
			states: [['worker-1', 1, 'done', true], ['reviewer-1', 1, 'done', true]],
			reasoning: [['high', 'high'], ['high', 'low']],
			preferences: [['sessionOptions.v1.codex', { effort: 'low' }], ['sessionOptions.v1.grok', { effort: 'low' }]],
			offered: {
				model: [{ value: 'basic', name: 'Basic' }, { value: 'pro', name: 'Pro' }],
				mode: [{ value: 'ask', name: 'Ask' }, { value: 'auto', name: 'Auto' }, { value: 'read', name: 'Read Only' }],
				reasoning: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }],
			},
		});

		// A client without verified instruction support receives a folded brief only on its first prompt.
		const fallback = { name: 'Fallback team', conductor: { agent: 'antigravity' }, worker: team.worker };
		mount({ id: 'fallback', agent: 'antigravity', pendingFirstPrompt: true, messages: [], team: fallback });
		for (let i = 0; i < 2; i++) { await tabs.get('fallback').send([{ type: 'text', text: 'Who are you?' }]); }
		assert.match(prompts.get('fallback')[0], /Worker profile 1 \(Codex, pro, reasoning levels: low, medium\)/);
		assert.deepEqual(rows('fallback'), [
			['You', 'Who are you?'], ['Antigravity', 'Inline brief'],
			['You', 'Who are you?'], ['Antigravity', 'No inline brief'],
		]);

		// Change the same folder between delegations without waiting for the Git cache to expire.
		const git = (...args) => execFileSync('git', ['-c', 'core.hooksPath=', '-c', 'user.name=Test', '-c', 'user.email=test@otrion.invalid',
			'-c', 'commit.gpgSign=false', ...args], { cwd: storage, env: gitEnvironment(), windowsHide: true });
		git('init', '--quiet', '--initial-branch=main');
		await tabs.get('conductor').send([{ type: 'text', text: 'Who are you?' }]);
		assert.ok(prompts.get('conductor').at(-1).includes('Workspace: ' + storage + ' · Git: no commits'));
		assert.match(prompts.get('conductor').at(-1), /Ask the user before committing/);
		const result = await hub.call('conductor', 'delegate', { task: 'Wait for instructions.', files: ['part-b.ts'] });
		const shared = records.get('worker-2');
		assert.match(result, /no commits.*shared folder/);
		assert.match(shared.member.reason, /no commits.*shared folder/);
		await until(() => prompts.get(shared.id).length > 0, 'the shared prompt');
		assert.ok(prompts.get(shared.id)[0].includes('Workspace: ' + storage + ' · Git: no commits'));

		// The running worker stays shared. Its next message sees the new HEAD, while a new task gets a worktree.
		git('commit', '--quiet', '--allow-empty', '-m', 'initial');
		await hub.call('conductor', 'delegate', { task: 'Wait for instructions.', files: ['part-c.ts'] });
		const worker = records.get('worker-3');
		assert.ok(worker.member.worktree);
		assert.notEqual(worker.cwd, storage);
		assert.equal(worker.cwd, worker.member.worktree.cwd);
		await until(() => prompts.get(worker.id).length > 0, 'the worktree prompt');
		assert.equal(shared.member.isolated, false);
		assert.equal(shared.cwd, storage);
		assert.equal(await tabs.get(shared.id).steerTeam('Check B.'), true);
		assert.ok(prompts.get(shared.id)[1].includes('Workspace: ' + storage + ' · Git: repo (main)'));
		assert.equal(await tabs.get(worker.id).steerTeam('Check C.'), true);
		await until(() => shared.member.reported && worker.member.reported && !tabs.get('conductor').busy, 'the worktree report');
		assert.equal(plainPrompt(prompts.get(worker.id)[1]), 'Check C.');
		for (const text of prompts.get(worker.id)) {
			assert.ok(text.includes('Workspace: ' + worker.cwd + ' · Git: repo (worktree)'));
		}
		const report = prompts.get('conductor').at(-1);
		assert.equal(plainPrompt(report), 'Team report');
		assert.ok(report.includes('Workspace: ' + storage + ' · Git: repo (main)'));
	} finally {
		hub.dispose();
		for (const tab of tabs.values()) { tab.dispose(); }
		server.dispose();
		hooks.deregister();
		delete globalThis.__otrionTestVscode;
		await fs.rm(storage, { recursive: true, force: true, maxRetries: 6 });
	}
});
