/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { test } = require('node:test');

const extension = path.resolve(process.env.OTRION_CHAT_TEST_EXTENSION ?? path.join(__dirname, '..'));
const { TeamServer } = require(path.join(extension, 'out', 'teamServer.js'));

async function initialize(spec) {
	const child = spawn(spec.command, spec.args, {
		env: { ...process.env, ...Object.fromEntries(spec.env.map(({ name, value }) => [name, value])) },
		timeout: 10_000,
	});
	const closed = once(child, 'close');
	let stderr = '';
	child.stderr.on('data', chunk => { stderr += chunk; });
	const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	async function request(id, method) {
		child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: {} }) + '\n');
		const { value, done } = await replies.next();
		assert.ok(!done, `MCP server closed before replying to ${method}`);
		return JSON.parse(value).result;
	}
	try {
		const { instructions } = await request(0, 'initialize');
		const { tools } = await request(1, 'tools/list');
		return { instructions, tools };
	} finally {
		child.stdin.end();
		const [status] = await closed;
		assert.equal(status, 0, stderr);
	}
}

async function createServer(t) {
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'otrion-team-mcp-'));
	const server = new TeamServer(directory, async () => '');
	t.after(async () => {
		server.dispose();
		await fs.rm(directory, { recursive: true, force: true });
	});
	return server;
}

test('MCP initialization gives each session its own instructions and advertises optional reporting and scope', async t => {
	const server = await createServer(t);
	const conductor = await server.tools('conductor', ['worker'], 'Run team Alpha.\nDelegate small changes.');
	const worker = await server.tools('worker-1', [], 'You are worker-1.');
	const { instructions, tools } = await initialize(conductor);
	const delegate = tools.find(tool => tool.name === 'delegate').inputSchema;
	assert.deepEqual([instructions, (await initialize(worker)).instructions], ['Run team Alpha.\nDelegate small changes.', 'You are worker-1.']);
	assert.deepEqual(delegate.properties.report.enum, ['batch', 'each']);
	assert.equal(delegate.properties.report.default, 'batch');
	assert.ok(!delegate.required.includes('report') && !delegate.required.includes('files'));
	assert.match(delegate.properties.files.description, /\[\].*read-only.*whole workspace/);

	// Old address files provide no brief. The same launch spec should still work after a reload.
	await server.tools('worker-1', []);
	assert.match((await initialize(worker)).instructions, /coordinate with teammates/);
});

test('The private session file remains bounded even when instructions expand during JSON encoding', async t => {
	const server = await createServer(t);
	const spec = await server.tools('session', [], 'Worker\n' + '\0'.repeat(100_000));
	const file = spec.args[1];
	const { mode, size } = await fs.stat(file);
	assert.ok(size <= 64 * 1024);
	if (process.platform !== 'win32') { assert.equal(mode & 0o777, 0o600); }
	assert.match(JSON.parse(await fs.readFile(file, 'utf8')).instructions, /^Worker\n/);
});
