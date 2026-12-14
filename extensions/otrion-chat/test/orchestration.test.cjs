/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { test } = require('node:test');

const extension = path.resolve(process.env.OTRION_CHAT_TEST_EXTENSION ?? path.join(__dirname, '..'));
const { TeamHub, readOrchestrators, plainPrompt, conductorBrief, reportState, memberFiles, inlineBrief } = require(path.join(extension, 'out', 'orchestration.js'));
const { TeamServer } = require(path.join(extension, 'out', 'teamServer.js'));

const settle = () => new Promise(resolve => setImmediate(resolve));

function reportClock(t) {
	t.mock.timers.enable({ apis: ['setTimeout'] });
	return async (ms = 2000) => {
		t.mock.timers.tick(ms);
		await settle();
	};
}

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
	await end('worker-1', {});
	assert.equal(sessions.get('worker-2').busy, true);
	assert.equal(sessions.get('worker-4').member.reason, 'Files in use by worker-3');
	await end('worker-3', {});
	assert.equal(sessions.get('worker-4').busy, true);
});

test('Auto isolates an undeclared worker but allows a concurrent shared read-only assignment', async () => {
	const { sessions, call } = team({ isolation: 'auto' });
	await call('delegate', { task: 'Write', files: ['src/**'] });
	await call('delegate', { task: 'Unknown' });
	await call('delegate', { task: 'Read', files: [] });
	assert.deepEqual([1, 2, 3].map(n => sessions.get('worker-' + n).member.isolated), [false, true, false]);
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

test('A batch holds finished results across a reload, then debounces multiple complete batches together', async t => {
	const flush = reportClock(t);
	const { sessions, conductor, end, call } = team();
	assert.match(await call('delegate', { task: 'Bad', report: 'never' }), /batch or each/);
	await call('delegate', { task: 'A', files: [] });
	await call('delegate', { task: 'B', files: [] });
	await end('worker-1', { reply: 'First' });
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
	await end('worker-2', { reply: 'Second' });
	await flush(700);
	assert.deepEqual(conductor.sent, []);
	await end('worker-3', { reply: 'Third' });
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
	await end('worker-1', { reply: 'Keep this' });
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
	await end('worker-4', { reply: 'Last' });
	await flush();
	assert.match(conductor.sent[1], /Batch 1 complete[\s\S]*Keep this[\s\S]*Last/);
	assert.doesNotMatch(conductor.sent[1], /Which version|Lost connection|interrupted/);
});

test('An undelivered report restores messages and results until a successful conductor turn', async t => {
	const flush = reportClock(t);
	const { hub, sessions, conductor, end, call } = team();
	await call('delegate', { task: 'A' });
	await hub.call('worker-1', 'message', { member: 'conductor', text: 'Check version' });
	await end('worker-1', { reply: 'Task result' });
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

test('Each reports early while a busy conductor coalesces news until its turn ends', async t => {
	const flush = reportClock(t);
	const { sessions, conductor, end, call } = team();
	conductor.busy = true;
	assert.match(await call('delegate', { title: 'Add the form', task: 'Build the login form.', report: 'each' }), /^Started worker-1/);
	assert.match(await call('delegate', { role: 'reviewer', title: 'Check the API', task: 'Review api.ts.' }), /^Started reviewer-1/);
	assert.match(await call('delegate', { role: 'designer', task: 'Draw it.' }), /no designer/);
	await end('worker-1', { reply: 'Added the form in login.ts.' });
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
	await end('worker-3', {});
	assert.equal(worker(4).busy, true);
	assert.equal(worker(2).busy, false);
	await end('worker-1', {});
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
	await end('worker-3', { reply: 'Recovered' });
	assert.equal(sessions.get('worker-2').busy, true);
	await end('conductor', {});
	await flush();
	assert.equal(conductor.sent.length, 1);
	await end('worker-2', { reply: 'Dependent finished' });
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
	await end('worker-2', {});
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
	await end('worker-2', {});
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
	await end('worker-1', { reply: 'Done' });
	assert.equal(sessions.get('reviewer-1').member.workspaceOf, 'worker-1');
	assert.equal(sessions.get('reviewer-1').busy, true);
	assert.equal(sessions.get('worker-2').busy, false);
	assert.equal(sessions.get('worker-3').busy, false);
	await end('reviewer-1', { reply: 'OTRION_REVIEW: FIX\nAdd tests' });
	assert.match(sessions.get('worker-1').prompts.at(-1), /Add tests/);
	await end('worker-1', { reply: 'Added tests.' });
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
	await end('worker-1', { reply: 'Initial' });
	await flush();
	assert.equal(sessions.get('reviewer-1').member.batch, 1);
	assert.match(hub.instructions('reviewer-1'), /OTRION_REVIEW: PASS/);
	assert.doesNotMatch(sessions.get('reviewer-1').sent[0], /OTRION_REVIEW: PASS/);
	await end('reviewer-1', { reply: 'OTRION_REVIEW: FIX\nMissing tests' });
	await flush();
	await end('worker-1', { reply: 'Repaired' });
	await flush();
	assert.equal(conductor.sent.length, 0);
	await end('reviewer-1', { reply: 'OTRION_REVIEW: PASS' });
	await flush();
	assert.match(conductor.sent[0], /Repaired[\s\S]*PASS[\s\S]*Outstanding: worker-2/);
	assert.doesNotMatch(conductor.sent[0], /Initial|Missing tests|Batch 1 complete/);
});

test('The default batch includes the final automatic review and suppresses intermediate verdicts', async t => {
	const flush = reportClock(t);
	const { call, end, conductor } = team({ autoFix: true });
	await call('delegate', { task: 'A' });
	await end('worker-1', { reply: 'Draft' });
	await flush();
	await end('reviewer-1', { reply: 'OTRION_REVIEW: FIX\nRefine' });
	await flush();
	await end('worker-1', { reply: 'Final' });
	await flush();
	assert.deepEqual(conductor.sent, []);
	await end('reviewer-1', { reply: 'OTRION_REVIEW: PASS' });
	await flush();
	assert.match(conductor.sent[0], /Batch 1 complete[\s\S]*Final[\s\S]*PASS/);
	assert.doesNotMatch(conductor.sent[0], /Draft|FIX/);
});

test('An exhausted review is surfaced without an unbounded loop', async () => {
	const { call, end, sessions } = team({ autoFix: true, reviewCycles: 1 });
	await call('delegate', { task: 'A' });
	for (let i = 0; i < 2; i++) {
		await end('worker-1', { reply: 'Updated' });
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
			await end('worker-1', { reply: 'Done' });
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
	await end('worker-1', { reply: 'Schema v2' });
	assert.match(sessions.get('worker-2').prompts[0], /Schema v1[\s\S]*Use v2 instead/);
	assert.match(sessions.get('worker-2').sent[0], /worker-1: Schema v2/);
	assert.doesNotMatch(sessions.get('worker-2').prompts[0], /worker-1: Schema v2/);
});

test('Unverified members get a folded initial brief and only task context on follow-ups', async () => {
	const { call, end, sessions, hub } = team({ worker: { agent: 'antigravity', description: 'Investigate' } });
	await call('delegate', { task: 'Read', files: ['src/a.ts'] });
	const worker = sessions.get('worker-1');
	assert.match(worker.sent[0], /<otrion-team role="worker"[\s\S]*Investigate[\s\S]*src\/a.ts/);
	assert.doesNotMatch(hub.instructions('worker-1'), /src\/a.ts/);
	await end('worker-1', {});
	await call('message', { member: 'worker-1', text: 'Continue' });
	assert.match(worker.sent[1], /Follow-up[\s\S]*src\/a.ts/);
	assert.doesNotMatch(worker.sent[1], /Investigate/);
	assert.deepEqual(worker.prompts, ['Read', 'Continue']);
	const long = 'x'.repeat(2049);
	assert.deepEqual(['grok', 'claude', 'codex'].map(id => inlineBrief(id, long)), [long, '', '']);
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
	await end('worker-3', { reply: 'Did the third part.' });
	await flush();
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
			server: ['2025-06-18', 'otrion-team', { tools: {} }], tools: ['delegate', 'message', 'status', 'stop', 'retry'],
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
