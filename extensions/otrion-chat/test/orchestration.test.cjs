/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { test } = require('node:test');

const extension = path.resolve(process.env.OTRION_CHAT_TEST_EXTENSION ?? path.join(__dirname, '..'));
const { agents } = require(path.join(extension, 'out', 'agentCatalog.js'));
const { knownReasoningLevels, rememberAgentOptions } = require(path.join(extension, 'out', 'agentOptions.js'));
const { TeamHub, readOrchestrators, plainPrompt, workspaceBrief, conductorBrief, reportState, memberFiles, inlineBrief } = require(path.join(extension, 'out', 'orchestration.js'));
const { TeamServer } = require(path.join(extension, 'out', 'teamServer.js'));

const settle = () => new Promise(resolve => setImmediate(resolve));

/** Normal completion. Pass a raw reply instead when testing a thin report. */
function report(summary = 'Completed the task.') {
	return { reply: 'Summary: ' + summary + '\nChanges: Reviewed the assigned files.\nVerification: node --test passed.\nOpen issues: None.' };
}

function reportClock(t) {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	return async (ms = 2000) => {
		t.mock.timers.tick(ms);
		await settle();
	};
}

/** A window with one conductor. Sessions are busy from a prompt until the test ends their turn. */
function team(setup = {}, levels = {}) {
	const conductor = { team: { name: 'Feature team', conductor: { agent: 'claude' }, worker: { agent: 'codex' }, reviewer: { agent: 'claude' }, ...setup }, busy: false, prompts: [], sent: [] };
	const sessions = new Map([['conductor', conductor]]);
	const hub = new TeamHub({
		reasoningLevels: () => levels,
		team: id => sessions.get(id)?.team,
		member: id => sessions.get(id)?.member,
		members: id => [...sessions].flatMap(([key, session]) => session.member?.parent === id ? [{ id: key, title: session.title, member: session.member }] : []),
		add(parent, member, role, title) {
			sessions.set(member.name, { member, title, agent: role.agent, busy: false, prompts: [], sent: [], broken: setup.broken });
			return member.name;
		},
		async prompt(id, text, shouldStart) {
			if (setup.beforeSend) {
				await setup.beforeSend(id);
				if (!shouldStart()) { return 'Stopped.'; }
			}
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
		steer: setup.steer,
		needsApply: setup.needsApply,
		gitState: async () => setup.git === false ? { kind: 'none' } : { kind: 'repo', branch: 'main' },
		changes: setup.changes ?? (async () => ''),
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

test('Older agent options need no migration and reasoning choices alone are remembered until withdrawn', async () => {
	const updates = [];
	const stored = new Map([['agentOptions.v1.codex', { model: [{ value: 'pro', name: 'Pro' }] }]]);
	const context = { globalState: { get: key => stored.get(key), update: async (key, value) => {
		stored.set(key, value);
		updates.push(value);
	} } };
	const before = knownReasoningLevels(context).codex;
	const choices = [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }];
	const option = { id: 'effort', kind: 'reasoning', current: 'low', choices };
	await rememberAgentOptions(context, 'codex', [option]);
	const offered = knownReasoningLevels(context).codex;
	await rememberAgentOptions(context, 'codex', [{ ...option, current: 'high' }]);
	await rememberAgentOptions(context, 'codex', []);
	assert.deepStrictEqual({ before, offered, updates }, {
		before: undefined, offered: ['low', 'high'], updates: [{ model: undefined, mode: undefined, reasoning: choices }, undefined],
	});
});

test('Conductor instructions list known reasoning values for each profile and reviewer', () => {
	const workers = [{ agent: 'codex', model: 'pro', description: 'Build' }, { agent: 'grok', description: 'Research' }, { agent: 'antigravity', description: 'Document' }];
	const { hub } = team({ workers }, { codex: ['low', 'high'], grok: ['medium'], claude: ['max'] });
	const brief = hub.instructions('conductor');
	assert.deepStrictEqual(brief.split('\n').filter(line => /^- (Worker profile|reviewer|Pass `reasoning`)/.test(line)), [
		'- Worker profile 1 (Codex, pro, reasoning levels: low, high): Build',
		'- Worker profile 2 (Grok Build, reasoning levels: medium): Research',
		'- Worker profile 3 (Antigravity): Document',
		'- reviewer (Claude Code, reasoning levels: max), read-only: Check finished work and report problems.',
		'- Pass `reasoning` to `delegate` per task (higher for hard work, lower for simple work), or omit it to keep the agent\'s default.',
	]);
});

test('Delegation checks the chosen agent before assigning a number and keeps reasoning local to the task', async () => {
	const workers = [{ agent: 'grok' }, { agent: 'codex' }];
	const { call, sessions } = team({ workers }, { codex: ['low', 'high'], claude: ['max'] });
	const worker = await call('delegate', { task: 'Invalid', profile: 2, reasoning: 'max' });
	const nonString = await call('delegate', { task: 'Invalid', profile: 2, reasoning: 1 });
	const reviewer = await call('delegate', { task: 'Invalid', role: 'reviewer', reasoning: 'high' });
	const invalidType = await call('delegate', { task: 'Invalid', reasoning: 1 });
	await call('delegate', { task: 'Build', profile: 2, reasoning: 'high' });
	await call('delegate', { task: 'Document', profile: 2 });
	await call('delegate', { task: 'Research', reasoning: 'unknown' });
	await call('delegate', { task: 'Review', role: 'reviewer', reasoning: 'max' });
	const members = [...sessions.values()].filter(session => session.member).map(({ member, agent }) => [member.name, agent, member.reasoning]);
	assert.deepStrictEqual({ worker, nonString, reviewer, invalidType, members }, {
		worker: 'Error: Invalid reasoning level for worker profile 2. Valid values: low, high.',
		nonString: 'Error: Invalid reasoning level for worker profile 2. Valid values: low, high.',
		reviewer: 'Error: Invalid reasoning level for reviewer. Valid values: max.',
		invalidType: 'Error: The reasoning level must be a string.',
		members: [['worker-1', 'codex', 'high'], ['worker-2', 'codex', undefined], ['worker-3', 'grok', 'unknown'], ['reviewer-1', 'claude', 'max']],
	});
});

test('Retry keeps reasoning unless a replacement profile is known to lack the level', async t => {
	const workers = [{ agent: 'codex' }, { agent: 'grok' }, { agent: 'antigravity' }, { agent: 'claude' }];
	const levels = { codex: ['high'], antigravity: ['low', 'high'], claude: ['low'] };
	const { call, sessions, end, hub } = team({ workers }, levels);
	t.after(() => hub.dispose());
	await call('delegate', { task: 'Build', reasoning: 'high' });
	// A later connection can change the cache. Retry on the original profile still uses the task's choice.
	levels.codex = ['low'];
	await end('worker-1', { finished: false });
	await call('retry', { member: 'worker-1' });
	await end('worker-2', { cancelled: true });
	await call('retry', { member: 'worker-2', profile: 2 });
	await end('worker-3', { finished: false });
	await call('retry', { member: 'worker-3', profile: 3 });
	await end('worker-4', { finished: false });
	await call('retry', { member: 'worker-4', profile: 4 });
	assert.deepStrictEqual([...sessions.values()].filter(session => session.member).map(({ agent, member }) => [agent, member.reasoning]), [
		['codex', 'high'], ['codex', 'high'], ['grok', 'high'], ['antigravity', 'high'], ['claude', undefined],
	]);
});

test('Team prompts fold the current workspace and repeat full conductor guidance only on first use or change', () => {
	const conductor = {};
	const folder = '/tmp/Team project';
	for (const [git, expected] of [
		[{ kind: 'none' }, 'not a Git repository'],
		[{ kind: 'no-commit' }, 'no commits'],
		[{ kind: 'repo', branch: 'main' }, 'repo (main)'],
		[{ kind: 'repo', branch: 'c001deed', detached: true }, 'repo (c001deed)'],
		[{ kind: 'unavailable', reason: 'Git timed out.' }, 'unavailable: Git timed out.'],
		[{ kind: 'none' }, 'not a Git repository'],
	]) {
		const status = 'Workspace: ' + folder + ' · Git: ' + expected;
		const first = workspaceBrief(folder, git, conductor);
		assert.equal(first.status, status);
		conductor.lastGitStatus = first.status;
		const next = workspaceBrief(folder, git, conductor);
		const member = workspaceBrief(folder, git);
		for (const { brief } of [first, next, member]) {
			assert.equal(brief.split('\n')[3], status);
			assert.equal(plainPrompt('Do this' + brief), 'Do this');
			assert.equal(plainPrompt('<otrion-team-report>\nResults' + brief + '\n</otrion-team-report>'), 'Team report');
		}
		if (git.kind === 'repo') {
			assert.equal(first.brief, next.brief);
			assert.equal(member.brief, first.brief);
			assert.equal(first.brief.trim().split('\n').length, 3);
			continue;
		}
		assert.match(first.brief, /Isolation is unavailable.*shared folder.*overlapping or undeclared files run one at a time/);
		assert.match(first.brief, /precise files.*files: \[\] for read-only/);
		assert.match(first.brief, /changes tool returns file lists without diffs or line counts/);
		assert.match(first.brief, /Do not ask workers to commit, branch or use worktrees.*git init or create commits unless the user asks/);
		assert.equal(first.brief.includes('Ask the user before committing'), git.kind === 'no-commit');
		assert.match(next.brief, /Shared folder only/);
		assert.equal(next.brief.trim().split('\n').length, 4);
		assert.match(member.brief, /Do not use Git commands.*Do not run git init or commit/);
		assert.match(member.brief, /Others may edit.*only your declared files/);
		assert.match(member.brief, /cannot compute diffs.*List every file you changed precisely/);
	}
	assert.match(workspaceBrief(folder, { kind: 'repo', branch: 'main' }, undefined, true).brief, /Git: repo \(worktree\)/);
});

test('Unknown scope stays exclusive after observed edits. Read-only tasks run alongside it until they edit', async () => {
	const { sessions, hub, call, end } = team();
	await call('delegate', { task: 'Unknown' });
	hub.observeEdit('worker-1', 'first.ts');
	await call('delegate', { task: 'Other', files: ['other.ts'] });
	await call('delegate', { task: 'Inspect', files: [] });
	const reader = sessions.get('worker-3');
	assert.equal(sessions.get('worker-2').member.reason, 'Files in use by worker-1');
	assert.equal(reader.busy, true);
	assert.match(reader.sent[0], /Read-only task/);
	hub.observeEdit('worker-3', 'unexpected.ts');
	assert.match(reader.member.conflict, /Edited unexpected.ts .*read-only/);
	assert.deepEqual(reader.member.files, []);
	assert.deepEqual(memberFiles(reader.member), ['unexpected.ts']);
	await call('delegate', { task: 'Wait', files: ['unexpected.ts'] });
	await end('worker-1', report());
	assert.equal(sessions.get('worker-2').busy, true);
	assert.equal(sessions.get('worker-4').member.reason, 'Files in use by worker-3');
	await end('worker-3', report());
	assert.equal(sessions.get('worker-4').busy, true);
});

test('Auto isolates an undeclared worker but allows a concurrent shared read-only assignment', async () => {
	const { sessions, call } = team({ isolation: 'auto' });
	await call('delegate', { task: 'Write', files: ['src/**'] });
	await call('delegate', { task: 'Unknown' });
	await call('delegate', { task: 'Read', files: [] });
	assert.deepEqual([1, 2, 3].map(n => sessions.get('worker-' + n).member.isolated), [false, true, false]);
});

test('Without Git, auto serializes overlapping and unknown scopes while disjoint tasks still run together', async () => {
	const { sessions, call, end } = team({ isolation: 'auto', git: false });
	const worker = n => sessions.get('worker-' + n);
	const results = await Promise.all([['a.ts'], ['a.ts'], undefined, ['b.ts']].map((files, i) => call('delegate', { task: 'Task ' + i, files })));
	assert.match(results[1], /Files in use by worker-1.*Isolation unavailable.*not a Git repository.*shared folder/);
	assert.ok(results[1].includes(worker(2).member.reason));
	assert.deepEqual([1, 2, 3, 4].map(n => worker(n).member.isolated), [false, false, false, false]);
	assert.deepEqual([1, 2, 3, 4].map(n => worker(n).busy), [true, false, false, true]);
	await end('worker-1', report());
	assert.equal(worker(2).busy, true);
	await end('worker-2', report());
	assert.equal(worker(3).busy, false);
	await end('worker-4', report());
	assert.equal(worker(3).busy, true);
});

test('Without Git, isolated workers use the shared folder one at a time and disclose the fallback', async t => {
	const flush = reportClock(t);
	const { sessions, conductor, hub, call, end } = team({ isolation: 'isolated', git: false, worker: { agent: 'antigravity' } });
	await call('delegate', { task: 'First', files: ['a.ts'] });
	await call('delegate', { task: 'Second', files: ['b.ts'] });
	const first = sessions.get('worker-1');
	const second = sessions.get('worker-2');
	assert.deepEqual([first.busy, second.busy, first.member.isolated, second.member.isolated], [true, false, false, false]);
	assert.doesNotMatch(first.sent[0], /inside this Git worktree/);
	second.member = structuredClone(second.member);
	hub.resume('conductor');
	await end('worker-1', report('Edited a.ts'));
	assert.equal(second.busy, true);
	await end('worker-2', report('Edited b.ts'));
	await flush();
	const reason = 'Isolation unavailable (Git: not a Git repository). Using the shared folder one task at a time.';
	assert.equal(second.member.reason, reason);
	assert.ok(conductor.sent[0].includes(reason));
	assert.match(conductor.sent[0], /Edited a.ts[\s\S]*Edited b.ts/);
});

test('ACP records declared and isolated edits once without widening declarations or causing conflicts', async () => {
	const { sessions, hub, call } = team({ isolation: 'auto' });
	await call('delegate', { task: 'A', files: ['a.ts'] });
	await call('delegate', { task: 'B', files: ['a.ts'] });
	for (const id of ['worker-1', 'worker-2']) {
		hub.observeEdit(id, 'a.ts');
		hub.observeEdit(id, 'a.ts');
		const member = sessions.get(id).member;
		assert.deepEqual(member.observedFiles, ['a.ts']);
		assert.deepEqual(memberFiles(member), ['a.ts']);
		assert.equal(member.conflict, undefined);
	}
	hub.observeEdit('worker-2', 'extra.ts');
	assert.deepEqual(sessions.get('worker-2').member.files, ['a.ts']);
	assert.deepEqual(sessions.get('worker-2').member.observedFiles, ['a.ts', 'extra.ts']);
	await call('delegate', { task: 'C', files: ['extra.ts'] });
	assert.equal(sessions.get('worker-3').member.isolated, false);
});

test('ACP edits reserve unannounced files and warn both active workers of a possible overlap', async () => {
	const { sessions, hub, call } = team();
	await call('delegate', { task: 'Build API', files: ['src/api/**'] });
	await call('delegate', { task: 'Build UI', files: ['view.ts'] });
	hub.observeEdit('worker-2', 'src/api/login.ts');
	assert.match(sessions.get('worker-1').member.conflict, /worker-2/);
	assert.match(sessions.get('worker-2').member.conflict, /worker-1/);
	hub.observeEdit('worker-2', 'ui.ts');
	await call('delegate', { task: 'Refine UI', files: ['ui.ts'] });
	assert.equal(sessions.get('worker-3').member.state, 'queued');
});

test('Only the conductor can request a diff, and worker reports include just the detected summary', async t => {
	const flush = reportClock(t);
	const summary = 'Changes detected by Otrion\nfile.ts | 1 +';
	const diff = '\ndiff --git a/file.ts b/file.ts\n@@ -0,0 +1 @@\n+added';
	const { conductor, call, hub, end } = team({ changes: async (id, includeDiff) => {
		assert.equal(id, 'worker-1');
		return summary + (includeDiff ? diff : '');
	} });
	await call('delegate', { task: 'Update', files: ['file.ts'] });
	await call('delegate', { role: 'reviewer', task: 'Check' });
	const input = { member: 'worker-1' };
	await assert.rejects(hub.call('worker-1', 'changes', input), /Only the conductor/);
	await assert.rejects(hub.call('reviewer-1', 'changes', input), /Only the conductor/);
	assert.match(await call('changes', { member: 'worker-2' }), /existing member/);
	assert.match(await call('changes', { member: 'reviewer-1' }), /choose a worker/i);
	await end('worker-1', report('Updated file.ts'));
	await end('reviewer-1', { reply: 'No findings.' });
	await flush();
	assert.match(conductor.sent[0], /Updated file.ts[\s\S]*Changes detected by Otrion\nfile.ts \| 1 \+[\s\S]*No findings/);
	assert.doesNotMatch(conductor.sent[0], /diff --git/);
	assert.equal(await call('changes', input), summary + diff);
});

test('While Git is summarizing, a new follow-up cannot erase the first report and stopping cancels delivery', async t => {
	const flush = reportClock(t);
	for (const stop of [false, true]) {
		const summary = Promise.withResolvers();
		let started = false;
		const { conductor, call, hub, end } = team({ changes: async () => {
			started = true;
			return summary.promise;
		} });
		await call('delegate', { task: 'Build' });
		await end('worker-1', report('First report'));
		await flush();
		assert.equal(started, true);
		assert.deepEqual(conductor.sent, []);
		await call('message', { member: 'worker-1', text: 'Verify' });
		await end('worker-1', report('Second report'));
		if (stop) { hub.stopTeam('conductor'); }
		summary.resolve('Changes detected by Otrion');
		await settle();
		if (conductor.busy) { await end('conductor', {}); }
		await flush();
		if (stop) {
			assert.deepEqual(conductor.sent, []);
		} else {
			assert.match(conductor.sent.join('\n'), /First report[\s\S]*Second report/);
		}
		hub.dispose();
	}
});

test('A queued teammate follow-up preserves the unreported result across reloads, but not after delivery', async t => {
	const flush = reportClock(t);
	const { sessions, conductor, hub, call, end } = team();
	await call('delegate', { task: 'Build', files: ['app.ts'] });
	await call('delegate', { task: 'Check', files: [] });
	const worker = sessions.get('worker-1');
	await hub.call('worker-2', 'message', { member: 'worker-1', text: 'Verify the build' });
	await end('worker-1', report('Implemented feature'));
	assert.equal(worker.prompts[1], 'Message from worker-2\n\nVerify the build');
	worker.member = structuredClone(worker.member);
	await end('worker-1', report('Build passed'));
	await end('worker-2', report('Checked the result'));
	await flush();
	assert.match(conductor.sent[0], /Implemented feature[\s\S]*Build passed[\s\S]*Checked the result/);
	await end('conductor', {});
	await call('message', { member: 'worker-1', text: 'Run tests' });
	await end('worker-1', report('Tests passed'));
	await flush();
	assert.match(conductor.sent[1], /Tests passed/);
	assert.doesNotMatch(conductor.sent[1], /Implemented feature|Build passed/);
});

test('A long chain of reports trims the oldest material first and keeps the latest reply intact', async () => {
	const { sessions, call, end } = team();
	await call('delegate', { task: 'Work' });
	const latest = report('Latest ' + 'c'.repeat(9000));
	await end('worker-1', report('Oldest ' + 'a'.repeat(9000)));
	await call('message', { member: 'worker-1', text: 'Continue' });
	await end('worker-1', report('Middle ' + 'b'.repeat(5000)));
	await call('message', { member: 'worker-1', text: 'Finish' });
	await end('worker-1', latest);
	const result = sessions.get('worker-1').member.result;
	assert.ok(result.length <= 16_000);
	assert.ok(result.includes(latest.reply));
	assert.ok(result.includes('b'.repeat(5000)));
	assert.ok(!result.includes('a'.repeat(9000)));
});

test('Thin worker replies trigger one request for a complete report per turn, surviving reload', async t => {
	const flush = reportClock(t);
	const { sessions, conductor, call, end } = team();
	await call('delegate', { task: 'Work' });
	const worker = sessions.get('worker-1');
	for (const [index, reply] of ['', 'All tests passed.' + ' \n'.repeat(100)].entries()) {
		if (index) { await call('message', { member: 'worker-1', text: 'Another change' }); }
		await end('worker-1', { reply });
		await flush();
		assert.equal(conductor.sent.length, index);
		assert.match(worker.sent.at(-1), /Summary[\s\S]*Changes[\s\S]*Verification[\s\S]*Open issues/i);
		worker.member = structuredClone(worker.member);
		await end('worker-1', { reply: 'Still short.' });
		await flush();
		assert.equal(worker.sent.length, (index + 1) * 2);
		assert.match(conductor.sent[index], /Still short/);
		await end('conductor', {});
	}
});

test('Short review verdicts, cancelled, failed and stopped turns never trigger a report request', async () => {
	const { sessions, call, end, hub } = team();
	await call('delegate', { task: 'Check', role: 'reviewer' });
	await end('reviewer-1', { reply: 'No issues.' });
	await call('delegate', { task: 'Cancelled' });
	await end('worker-1', { cancelled: true });
	await call('delegate', { task: 'Failed' });
	await end('worker-2', { finished: false });
	await call('delegate', { task: 'Stopped' });
	hub.stopMember('worker-3');
	await end('worker-3', { reply: 'Late response' });
	await call('delegate', { task: 'Review', files: [] });
	await end('worker-4', { reply: 'OTRION_REVIEW: PASS' });
	assert.deepEqual(['reviewer-1', 'worker-1', 'worker-2', 'worker-3', 'worker-4'].map(id => sessions.get(id).sent.length), [1, 1, 1, 1, 1]);
});

test('A batch holds finished results across a reload, then debounces multiple complete batches together', async t => {
	const flush = reportClock(t);
	const { sessions, conductor, end, call } = team();
	assert.match(await call('delegate', { task: 'Bad', report: 'never' }), /batch or each/);
	await call('delegate', { task: 'A', files: [] });
	await call('delegate', { task: 'B', files: [] });
	await end('worker-1', report('First'));
	await flush();
	assert.deepEqual(conductor.sent, []);
	for (const session of sessions.values()) {
		if (session.member) { session.member = structuredClone(session.member); }
	}
	conductor.team = structuredClone(conductor.team);
	const members = [...sessions.values()].flatMap(session => session.member ?? []);
	assert.deepEqual([...reportState(members).held].map(m => m.name), ['worker-1']);
	conductor.team.batch++;
	await call('delegate', { task: 'C', files: [] });
	await end('worker-2', report('Second'));
	await flush(700);
	assert.deepEqual(conductor.sent, []);
	await end('worker-3', report('Third'));
	await flush();
	assert.equal(conductor.sent.length, 1);
	assert.match(conductor.sent[0], /Batch 1 complete[\s\S]*Batch 2 complete[\s\S]*First[\s\S]*Second[\s\S]*Third/);
	assert.doesNotMatch(conductor.sent[0], /Outstanding/);
	assert.equal(reportState(members).held.size, 0);
});

test('Failures, interruptions and messages are delivered together without releasing held results', async t => {
	const flush = reportClock(t);
	const { hub, sessions, conductor, end, call } = team();
	for (const task of ['A', 'B', 'C', 'D']) { await call('delegate', { task, files: [] }); }
	await end('worker-1', report('Keep this'));
	await end('worker-2', { finished: false, note: 'Lost connection' });
	sessions.get('worker-3').busy = false;
	hub.interrupt('worker-3');
	hub.resume('conductor');
	await hub.call('worker-4', 'message', { member: 'conductor', text: 'Which version?' });
	await flush();
	assert.equal(conductor.sent.length, 1);
	assert.match(conductor.sent[0], /Which version\?[\s\S]*Lost connection[\s\S]*interrupted[\s\S]*Outstanding: worker-4/);
	assert.doesNotMatch(conductor.sent[0], /Keep this|complete/);
	await end('conductor', {});
	await end('worker-4', report('Last'));
	await flush();
	assert.match(conductor.sent[1], /Batch 1 complete[\s\S]*Keep this[\s\S]*Last/);
	assert.doesNotMatch(conductor.sent[1], /Which version|Lost connection|interrupted/);
});

test('An undelivered report restores messages and results until a successful conductor turn', async t => {
	const flush = reportClock(t);
	const { hub, sessions, conductor, end, call } = team();
	await call('delegate', { task: 'A' });
	await hub.call('worker-1', 'message', { member: 'conductor', text: 'Check version' });
	await end('worker-1', report('Task result'));
	conductor.broken = 'Could not start';
	await flush();
	assert.equal(sessions.get('worker-1').member.reported, false);
	conductor.broken = undefined;
	await end('conductor', {});
	await flush();
	await end('conductor', { finished: false });
	await flush();
	assert.equal(conductor.sent.length, 1);
	await end('conductor', {});
	await flush();
	assert.match(conductor.sent[0], /Check version[\s\S]*Task result/);
	assert.equal(conductor.sent[1], conductor.sent[0]);
});

test('A failed conductor turn restores the original report alongside work completed during delivery', async t => {
	const flush = reportClock(t);
	const { conductor, sessions, call, end } = team();
	await call('delegate', { task: 'Work' });
	await end('worker-1', report('Original work'));
	await flush();
	assert.equal(conductor.busy, true);
	await call('message', { member: 'worker-1', text: 'Run tests' });
	await end('worker-1', report('Tests passed'));
	conductor.team = structuredClone(conductor.team);
	sessions.get('worker-1').member = structuredClone(sessions.get('worker-1').member);
	await end('conductor', { finished: false });
	await end('conductor', {});
	await flush();
	assert.match(conductor.sent[1], /Original work[\s\S]*Tests passed/);
});

test('A reload retries a lost conductor delivery once, including queued questions', async t => {
	const flush = reportClock(t);
	const { conductor, sessions, call, end, hub } = team();
	await call('delegate', { task: 'Work' });
	await hub.call('worker-1', 'message', { member: 'conductor', text: 'Which release?' });
	await end('worker-1', report('Ready to ship'));
	await flush();
	assert.equal(conductor.busy, true);
	conductor.team = structuredClone(conductor.team);
	sessions.get('worker-1').member = structuredClone(sessions.get('worker-1').member);
	conductor.busy = false;
	hub.resume('conductor');
	await flush();
	assert.match(conductor.sent[1], /Which release\?[\s\S]*Ready to ship/);
	await end('conductor', {});
	hub.resume('conductor');
	await flush();
	assert.equal(conductor.sent.length, 2);
});

test('Each reports early while a busy conductor coalesces news until its turn ends', async t => {
	const flush = reportClock(t);
	const { sessions, conductor, end, call } = team();
	conductor.busy = true;
	assert.match(await call('delegate', { title: 'Add the form', task: 'Build the login form.', report: 'each' }), /^Started worker-1/);
	assert.match(await call('delegate', { role: 'reviewer', title: 'Check the API', task: 'Review api.ts.' }), /^Started reviewer-1/);
	assert.match(await call('delegate', { role: 'designer', task: 'Draw it.' }), /no designer/);
	await end('worker-1', report('Added the form in login.ts.'));
	await flush();
	assert.equal(conductor.prompts.length, 0);
	await end('conductor', { reply: 'Tasks assigned.' });
	await flush();
	assert.match(conductor.sent[0], /worker-1 · Add the form — finished[\s\S]*Added the form[\s\S]*Outstanding: reviewer-1/);
	await end('reviewer-1', { finished: false, note: 'The agent lost its connection.' });
	assert.equal(conductor.prompts.length, 1);
	await end('conductor', { reply: 'Received the first report.' });
	await flush();
	assert.match(conductor.sent[1], /reviewer-1 · Check the API — failed[\s\S]*The agent lost its connection/);
	assert.doesNotMatch(conductor.sent[1], /Added the form/);
	await end('conductor', { reply: 'One member failed.' });
	await flush();
	assert.equal(conductor.prompts.length, 2);
	assert.match(await call('message', { member: 'worker-1', text: 'Also add tests.' }), /^Sent/);
	assert.deepEqual(sessions.get('worker-1').prompts, ['Build the login form.', 'Also add tests.']);
});

test('Tasks wait for a slot and independent tasks can overtake blocked work', async () => {
	const { sessions, end, call } = team({ parallel: 2, workers: [{ agent: 'codex' }, { agent: 'claude' }] });
	const worker = n => sessions.get('worker-' + n);
	assert.match(await call('delegate', { task: 'bad', profile: 3 }), /Choose a worker profile/);
	assert.match(await call('delegate', { task: 'bad', files: ['../project'] }), /workspace-relative/);
	assert.match(await call('delegate', { task: 'bad', dependsOn: ['worker-1'] }), /existing member/);
	await Promise.all([
		call('delegate', { task: 'A', files: ['src/auth/**'] }),
		call('delegate', { task: 'B', profile: 2, files: ['.\\src\\AUTH\\tokens.ts'] }),
		call('delegate', { task: 'C', files: ['src/authentication.ts'] }),
		call('delegate', { task: 'D', files: [] }),
	]);
	assert.equal(worker(2).agent, 'claude');
	assert.equal(worker(2).member.reason, 'Files in use by worker-1');
	assert.equal(worker(4).member.reason, 'Waiting for a free slot');
	assert.deepEqual([1, 2, 3, 4].map(n => worker(n).busy), [true, false, true, false]);
	await end('worker-3', report());
	assert.equal(worker(4).busy, true);
	assert.equal(worker(2).busy, false);
	await end('worker-1', report());
	assert.equal(worker(2).busy, true);
	assert.equal(typeof worker(1).member.elapsedMs, 'number');
});

test('Failed prerequisites block dependents. Reassignment keeps history and redirects the wait to a new attempt', async t => {
	const flush = reportClock(t);
	const { sessions, end, call, hub, conductor } = team({ workers: [{ agent: 'codex' }, { agent: 'claude' }] });
	await call('delegate', { task: 'A' });
	await call('delegate', { task: 'B', dependsOn: ['worker-1'] });
	await end('worker-1', { finished: false, note: 'failed' });
	assert.equal(sessions.get('worker-2').member.state, 'blocked');
	await flush();
	assert.match(conductor.sent[0], /worker-1 · A — failed[\s\S]*worker-2 · B — blocked/);
	assert.doesNotMatch(conductor.sent[0], /Batch 1 complete/);
	conductor.team.batch++;
	await hub.retry('worker-1', 2);
	assert.equal(sessions.get('worker-3').member.batch, 1);
	assert.equal(sessions.get('worker-1').member.supersededBy, 'worker-3');
	assert.equal(sessions.get('worker-3').agent, 'claude');
	assert.equal(sessions.get('worker-3').member.attempt, 2);
	assert.equal(sessions.get('worker-2').member.state, 'queued');
	assert.match(await call('message', { member: 'worker-1', text: 'try' }), /worker-3 instead/);
	await end('worker-3', report('Recovered'));
	assert.equal(sessions.get('worker-2').busy, true);
	await end('conductor', {});
	await flush();
	assert.equal(conductor.sent.length, 1);
	await end('worker-2', report('Dependent finished'));
	await flush();
	assert.match(conductor.sent[1], /Batch 1 complete[\s\S]*Dependent finished[\s\S]*Recovered/);
	await assert.rejects(hub.retry('worker-3'), /failed, interrupted or stopped/);
});

test('Auto isolates overlapping edits and keeps cross-workspace dependents blocked until Apply', async t => {
	const flush = reportClock(t);
	let applied = false;
	const { sessions, call, end, hub, conductor } = team({ isolation: 'auto', needsApply: id => id === 'worker-2' && !applied });
	await call('delegate', { task: 'A', files: ['file'] });
	await call('delegate', { task: 'B', files: ['file'] });
	await call('delegate', { task: 'C', files: ['other'], dependsOn: ['worker-2'] });
	await call('delegate', { role: 'reviewer', task: 'review B', workspaceOf: 'worker-2' });
	assert.equal(sessions.get('worker-1').member.isolated, false);
	assert.equal(sessions.get('worker-2').member.isolated, true);
	assert.match(hub.instructions('worker-2'), /inside this Git worktree/);
	assert.match(hub.instructions('reviewer-1'), /inside this Git worktree/);
	assert.equal(sessions.get('reviewer-1').member.state, 'queued');
	await end('worker-2', report());
	assert.equal(sessions.get('reviewer-1').busy, true);
	assert.equal(sessions.get('worker-3').member.reason, 'Apply changes from worker-2');
	await flush();
	assert.match(conductor.sent[0], /worker-3 · C — blocked[\s\S]*Apply changes from worker-2/);
	applied = true;
	hub.resume('conductor');
	assert.equal(sessions.get('worker-3').busy, true);
});

test('Members can queue, steer and contact their conductor, but cannot assign or cancel work', async t => {
	const flush = reportClock(t);
	const steered = [];
	const { hub, sessions, conductor, call, end } = team({ steer: async (id, text) => { steered.push([id, text]); return true; } });
	await call('delegate', { task: 'A' });
	await call('delegate', { task: 'B', files: [] });
	const send = (member, text, behavior) => hub.call('worker-1', 'message', { member, text, behavior });
	await assert.rejects(hub.call('worker-1', 'stop', { member: 'worker-2' }), /Only the conductor/);
	await assert.rejects(hub.call('worker-1', 'delegate', { task: 'C' }), /Only the conductor/);
	await assert.rejects(send('worker-1', 'hello'), /teammate/);
	assert.match(await send('worker-2', 'New schema', 'steer'), /^Steered/);
	assert.deepEqual(steered, [['worker-2', 'Message from worker-1\n\nNew schema']]);
	assert.match(await send('worker-2', 'Extra test'), /^Queued/);
	assert.equal(sessions.get('worker-2').prompts.length, 1);
	await end('worker-2', report());
	assert.equal(sessions.get('worker-2').prompts[1], 'Message from worker-1\n\nExtra test');
	await send('conductor', 'Which schema?');
	await flush();
	assert.match(conductor.sent[0], /Message from worker-1\n\nWhich schema/);
});

test('Auto review holds claimed files, reuses sessions for fixes and releases dependents only after PASS', async () => {
	const { call, end, sessions } = team({ autoFix: true });
	await call('delegate', { task: 'A', files: ['foo'] });
	await call('delegate', { task: 'B', files: ['foo'] });
	await call('delegate', { task: 'C', files: [], dependsOn: ['worker-1'] });
	await end('worker-1', report('Done'));
	assert.equal(sessions.get('reviewer-1').member.workspaceOf, 'worker-1');
	assert.equal(sessions.get('reviewer-1').busy, true);
	assert.equal(sessions.get('worker-2').busy, false);
	assert.equal(sessions.get('worker-3').busy, false);
	await end('reviewer-1', { reply: 'OTRION_REVIEW: FIX\nAdd tests' });
	assert.match(sessions.get('worker-1').prompts.at(-1), /Add tests/);
	await end('worker-1', report('Added tests.'));
	assert.equal(sessions.get('reviewer-1').prompts.length, 2);
	assert.equal(sessions.get('worker-2').busy, false);
	await end('reviewer-1', { reply: 'OTRION_REVIEW: PASS' });
	assert.equal(sessions.get('worker-2').busy, true);
	assert.equal(sessions.get('worker-3').busy, true);
});

test('Automatic review holds even an each report through fixes and shares the original batch', async t => {
	const flush = reportClock(t);
	const { call, end, sessions, conductor, hub } = team({ autoFix: true });
	await call('delegate', { task: 'A', files: ['a.ts'], report: 'each' });
	await call('delegate', { task: 'B', files: [] });
	conductor.team.batch++;
	await end('worker-1', report('Initial'));
	await flush();
	assert.equal(sessions.get('reviewer-1').member.batch, 1);
	assert.match(hub.instructions('reviewer-1'), /OTRION_REVIEW: PASS/);
	assert.doesNotMatch(sessions.get('reviewer-1').sent[0], /OTRION_REVIEW: PASS/);
	await end('reviewer-1', { reply: 'OTRION_REVIEW: FIX\nMissing tests' });
	await flush();
	await end('worker-1', report('Repaired'));
	await flush();
	assert.equal(conductor.sent.length, 0);
	await end('reviewer-1', { reply: 'OTRION_REVIEW: PASS' });
	await flush();
	assert.match(conductor.sent[0], /Initial[\s\S]*Repaired[\s\S]*PASS[\s\S]*Outstanding: worker-2/);
	assert.doesNotMatch(conductor.sent[0], /Batch 1 complete/);
});

test('The default batch preserves the work and repair reports and gives the latest verdict first', async t => {
	const flush = reportClock(t);
	const { call, end, conductor } = team({ autoFix: true });
	await call('delegate', { task: 'A' });
	await end('worker-1', report('Draft'));
	await flush();
	await end('reviewer-1', { reply: 'OTRION_REVIEW: FIX\nRefine' });
	await flush();
	await end('worker-1', report('Final'));
	await flush();
	assert.deepEqual(conductor.sent, []);
	await end('reviewer-1', { reply: 'OTRION_REVIEW: PASS' });
	await flush();
	assert.match(conductor.sent[0], /Batch 1 complete[\s\S]*Draft[\s\S]*Final[\s\S]*OTRION_REVIEW: PASS[\s\S]*OTRION_REVIEW: FIX[\s\S]*Refine/);
});

test('An exhausted review is surfaced without an unbounded loop', async () => {
	const { call, end, sessions } = team({ autoFix: true, reviewCycles: 1 });
	await call('delegate', { task: 'A' });
	for (let i = 0; i < 2; i++) {
		await end('worker-1', report('Updated'));
		await end('reviewer-1', { reply: 'OTRION_REVIEW: FIX\nNeeds tests' });
	}
	assert.equal(sessions.get('worker-1').prompts.length, 2);
	assert.equal(sessions.get('reviewer-1').member.state, 'failed');
	assert.match(sessions.get('reviewer-1').member.result, /needs attention/);
});

test('Stopping the team during host setup prevents a late assignment or report from reopening it', async t => {
	const flush = reportClock(t);
	for (const delayed of ['worker-1', 'conductor']) {
		const { resolve, promise } = Promise.withResolvers();
		const { sessions, call, hub, end } = team({ beforeSend: id => id === delayed ? promise : undefined });
		const first = call('delegate', { task: 'A' });
		if (delayed === 'conductor') {
			await first;
			await end('worker-1', report('Done'));
			await flush();
		}
		hub.stopTeam('conductor');
		resolve();
		await first;
		await settle();
		assert.equal(sessions.get(delayed).prompts.length, 0);
	}
});

test('A queued peer message remains ordered behind prior messages and cannot bypass task prerequisites', async () => {
	const { call, hub, sessions, end } = team();
	await call('delegate', { task: 'A' });
	await call('delegate', { task: 'B', dependsOn: ['worker-1'] });
	for (const text of ['Schema v1', 'Use v2 instead']) {
		assert.match(await hub.call('worker-1', 'message', { member: 'worker-2', text }), /Queued/);
	}
	assert.equal(sessions.get('worker-2').busy, false);
	await end('worker-1', report('Schema v2'));
	assert.match(sessions.get('worker-2').prompts[0], /Schema v1[\s\S]*Use v2 instead/);
	assert.match(sessions.get('worker-2').sent[0], /worker-1: Summary: Schema v2/);
	assert.doesNotMatch(sessions.get('worker-2').prompts[0], /worker-1: Summary: Schema v2/);
});

test('Only Claude Code relies on MCP instructions, up to 3000 characters', () => {
	const ids = ['claude', 'codex', 'antigravity', 'grok'];
	assert.deepEqual(ids.map(id => agents[id].mcpInstructions), [true, false, false, false]);
	assert.equal(agents.claude.mcpInstructionsLimit, 3000);
	const brief = 'x'.repeat(3000);
	assert.deepEqual(ids.map(id => inlineBrief(id, brief)), ['', brief, brief, brief]);
	assert.equal(inlineBrief('claude', brief + 'x'), brief + 'x');
});

test('MCP role summaries fit on one short line and stay out of inline prompts', async () => {
	const { call, hub } = team();
	await call('delegate', { task: 'Implement' });
	await call('delegate', { task: 'Review', role: 'reviewer' });
	for (const id of ['conductor', 'worker-1', 'reviewer-1']) {
		const role = id.split('-')[0];
		const brief = hub.instructions(id);
		const inline = inlineBrief('codex', brief);
		const summary = brief.slice(0, brief.indexOf('\n\n<otrion-team '));
		assert.ok(summary.startsWith('Otrion team ' + role));
		assert.ok(summary.length <= 240);
		assert.doesNotMatch(summary, /[\r\n]/);
		assert.ok(inline.startsWith('\n\n<otrion-team role="' + role + '"'));
		assert.equal(brief, summary + inline);
		assert.equal(plainPrompt('Task' + inline), 'Task');
	}
});

test('Briefs require complete final reports and follow-ups still cover the whole assignment', async () => {
	const { call, end, sessions, hub } = team({ worker: { agent: 'claude' } });
	await call('delegate', { task: 'Implement' });
	await call('delegate', { task: 'Review', role: 'reviewer' });
	const brief = hub.instructions('worker-1');
	assert.match(brief, /Summary[\s\S]*Changes[\s\S]*file[\s\S]*Verification[\s\S]*command[\s\S]*result[\s\S]*Open issues[\s\S]*not verified/i);
	assert.match(brief, /only[\s\S]*final message|final message[\s\S]*only/i);
	assert.doesNotMatch(brief, /briefly report/i);
	assert.match(hub.instructions('reviewer-1'), /verdict[\s\S]*severity[\s\S]*file:line[\s\S]*impact/i);
	assert.match(hub.instructions('conductor'), /\bchanges\b/);
	await end('worker-1', report());
	await call('message', { member: 'worker-1', text: 'Continue' });
	const followUp = sessions.get('worker-1').sent[1];
	assert.match(followUp, /complete[\s\S]*(?:whole|entire) assignment/i);
	assert.doesNotMatch(followUp, /reminder="true"/);
});

test('Only workers without usable MCP instructions get a folded brief and follow-up reminders', async () => {
	for (const agent of ['codex', 'antigravity', 'grok', 'claude']) {
		const { call, end, sessions, hub } = team({ worker: { agent, description: 'Investigate' } });
		await call('delegate', { task: 'Read', files: ['src/a.ts'] });
		const worker = sessions.get('worker-1');
		assert.equal(/<otrion-team role="worker"[\s\S]*Investigate[\s\S]*src\/a.ts/.test(worker.sent[0]), agent !== 'claude');
		assert.doesNotMatch(hub.instructions('worker-1'), /src\/a.ts/);
		await end('worker-1', report());
		await call('message', { member: 'worker-1', text: 'Continue' });
		assert.match(worker.sent[1], /Follow-up[\s\S]*src\/a.ts/);
		assert.equal(/<otrion-team role="worker"[^>]*reminder="true"[\s\S]*Verification/.test(worker.sent[1]), agent !== 'claude');
		assert.doesNotMatch(worker.sent[1], /Investigate/);
		assert.deepEqual(worker.prompts, ['Read', 'Continue']);
	}
});

test('Only conductors without usable MCP instructions receive a folded reminder on every report', async t => {
	const flush = reportClock(t);
	for (const agent of ['codex', 'antigravity', 'grok', 'claude']) {
		const { call, end, conductor } = team({ conductor: { agent } });
		for (let i = 1; i <= 2; i++) {
			await call('delegate', { task: 'Task ' + i });
			await end('worker-' + i, report());
			await flush();
			const prompt = conductor.sent.at(-1);
			assert.equal(plainPrompt(prompt), 'Team report');
			const reminder = /<otrion-team role="conductor" reminder="true">([\s\S]*?)<\/otrion-team>/.exec(prompt);
			assert.equal(!!reminder, agent !== 'claude');
			if (reminder) {
				assert.match(reminder[1], /changes/);
				assert.ok(reminder[1].trim().split('\n').length <= 8);
			}
			await end('conductor', {});
		}
	}
});

test('Worker roster and review policy survive storage, retaining legacy first profile and bounded options', () => {
	const roster = {
		id: 'a', name: 'Feature team', conductor: { agent: 'claude' }, reviewer: { agent: 'claude' },
		workers: [{ agent: 'codex', description: '  Build   UI ' }, { agent: 'claude', mode: 'ask', description: 'Research' }],
		isolation: 'auto', parallel: 20, autoFix: true, reviewCycles: 5,
	};
	const [preset] = readOrchestrators([roster]);
	assert.equal(preset.worker.description, 'Build UI');
	assert.equal(preset.workers[1].mode, 'ask');
	assert.equal(preset.isolation, 'auto');
	assert.equal(preset.parallel, 8);
	assert.equal(preset.autoFix, true);
	assert.equal(preset.reviewCycles, 3);
	assert.match(conductorBrief(preset), /Worker profile 2 \(Claude Code\): Research/);
	assert.deepEqual(readOrchestrators([{ ...roster, workers: [...roster.workers, { agent: 'unknown' }] }]), []);
});

test('Interrupted work does not orphan queued tasks or start work after stop', async () => {
	const { hub, sessions, call, end } = team({ parallel: 1 });
	await call('delegate', { task: 'A' });
	await call('delegate', { task: 'B' });
	await call('delegate', { task: 'C' });
	hub.stopMember('worker-1');
	assert.equal(sessions.get('worker-2').busy, false);
	await end('worker-1', { cancelled: true });
	assert.equal(sessions.get('worker-2').busy, true);
	sessions.get('worker-2').busy = false;
	hub.interrupt('worker-2');
	hub.resume('conductor');
	assert.equal(sessions.get('worker-2').member.state, 'interrupted');
	assert.equal(sessions.get('worker-3').busy, true);
	await call('delegate', { task: 'D' });
	hub.stopTeam('conductor');
	await end('worker-3', { cancelled: true });
	assert.equal(sessions.get('worker-4').member.state, 'stopped');
	assert.equal(sessions.get('worker-4').busy, false);
});

test('Stopping a prerequisite alone never wakes the conductor through its blocked dependents', async t => {
	const flush = reportClock(t);
	const { hub, conductor, call, end } = team();
	await call('delegate', { task: 'A' });
	await call('delegate', { task: 'B', dependsOn: ['worker-1'] });
	await call('delegate', { task: 'C', dependsOn: ['worker-2'] });
	hub.stopMember('worker-1');
	await end('worker-1', { cancelled: true });
	await flush();
	assert.deepEqual(conductor.sent, []);
});

test('Stopping is the user taking over: a stopped team sends its conductor nothing by itself', async t => {
	const flush = reportClock(t);
	const { hub, sessions, conductor, end, call } = team({ reviewer: undefined });
	await call('delegate', { role: 'worker', title: 'First', task: 'Do the first part.' });
	await call('delegate', { role: 'worker', title: 'Second', task: 'Do the second part.', files: [] });
	hub.stopTeam('conductor');
	const stopped = [sessions.get('worker-1').stopped, sessions.get('worker-2').stopped];
	await end('worker-1', { cancelled: true });
	await end('worker-2', { cancelled: true });
	await flush();
	const afterStop = conductor.prompts.length;
	// The next news tells the conductor about the stopped members as well.
	await call('delegate', { role: 'worker', title: 'Third', task: 'Do the third part.' });
	await end('worker-3', report('Did the third part.'));
	await flush();
	const status = await call('status');
	// A member whose session cannot start is not waited for.
	const unstarted = await team({ broken: 'Codex is not enabled.' }).call('delegate', { role: 'worker', title: 'Fourth', task: 'Do the fourth part.' });
	assert.deepStrictEqual({ stopped, afterStop, reports: conductor.prompts, status, unstarted }, {
		stopped: [true, true],
		afterStop: 0,
		reports: ['Team report'],
		status: '- worker-1 · First — stopped by the user\n- worker-2 · Second — stopped by the user\n- worker-3 · Third — finished\n' + report('Did the third part.').reply.replace(/^/gm, '  '),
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
	const brief = inlineBrief('codex', conductorBrief({ name: 'Feature team', conductor: { agent: 'codex' }, worker: { agent: 'codex' } }));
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
		const delegated = await program.request('tools/call', { name: 'delegate', arguments: { role: 'worker', title: 'A', task: 'Do A.', reasoning: 'low' } });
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
			reasoning: listed.tools.filter(tool => tool.inputSchema.properties.reasoning).map(tool => [tool.name, tool.inputSchema.properties.reasoning.type, tool.inputSchema.required]),
			command: [tools.name, path.basename(tools.args[0]), tools.env],
		}, {
			server: ['2025-06-18', 'otrion-team', { tools: {} }], tools: ['delegate', 'message', 'status', 'stop', 'retry', 'changes'],
			roles: ['worker', 'reviewer'],
			reasoning: [['delegate', 'string', ['role', 'title', 'task']]],
			delegated: { content: [{ type: 'text', text: 'first ran delegate' }], isError: false },
			refused: { content: [{ type: 'text', text: 'Nobody is working.' }], isError: true },
			afterReload: { content: [{ type: 'text', text: 'second ran status' }], isError: false },
			unknown: -32601,
			calls: [
				['first', 'session-1', 'delegate', { role: 'worker', title: 'A', task: 'Do A.', reasoning: 'low' }],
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
