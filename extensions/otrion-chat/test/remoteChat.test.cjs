/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { execFile } = require('node:child_process');
const { createServer } = require('node:http');
const { promisify } = require('node:util');
const { registerHooks } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { pathToFileURL } = require('node:url');

const extension = path.resolve(process.env.OTRION_CHAT_TEST_EXTENSION ?? path.join(__dirname, '..'));
const windows = process.platform === 'win32';

test('Managed versions retain prior installations and skip Grok Build releases before 2.0', () => {
	const { agentIds } = require(path.join(extension, 'out', 'agentCatalog.js'));
	const { bundledVersion, parseInstalledVersion, isNewer } = require(path.join(extension, 'out', 'agentUpdates.js'));
	for (const id of agentIds) {
		const release = bundledVersion(id);
		assert.deepEqual(parseInstalledVersion(id, release.version), release);
		assert.equal(parseInstalledVersion(id, 'install-tmp'), undefined);
		assert.equal(isNewer(release, release), false);
	}
	assert.equal(parseInstalledVersion('grok', '1.0.93'), undefined);
	assert.equal(isNewer({ version: '2.0.10' }, { version: '2.0.9' }), true);
});

test('Version selection separates npm feeds and verifies exact native builds', async () => {
	const { components, latestRelease, publishedVersions, exactRelease } = require(path.join(extension, 'out', 'agentUpdates.js'));
	const { agents } = require(path.join(extension, 'out', 'agentCatalog.js'));
	for (const id of ['codex', 'claude']) {
		assert.deepEqual(components(id), ['cli', 'adapter']);
		for (const part of components(id)) {
			const name = agents[id][part === 'cli' ? 'cli' : 'npm'].package;
			const registry = 'https://registry.npmjs.org/' + encodeURIComponent(name);
			const feed = async url => {
				if (url === registry + '/latest') { return Response.json({ name, version: '1.2.10' }); }
				assert.equal(url, registry);
				return Response.json({ versions: { '1.2.9': {}, '1.2.10': {}, '1.2.11-beta': {}, '../bad': {} } });
			};
			assert.deepEqual(await latestRelease(id, feed, part), { version: '1.2.10' });
			assert.deepEqual(await publishedVersions(id, part, feed), ['1.2.10', '1.2.9']);
		}
	}
	for (const id of ['antigravity', 'grok']) {
		assert.deepEqual(components(id), ['cli']);
		await assert.rejects(exactRelease(id, 'adapter', '2.0.1'), /stable version/);
		await assert.rejects(exactRelease(id, 'cli', 'https://example.org/2.0.1'), /stable version/);
	}
	const digest = 'a'.repeat(64);
	const os = windows ? 'windows' : process.platform === 'darwin' ? 'mac' : 'linux';
	const musl = os === 'linux' && !process.report.getReport().header.glibcVersionRuntime;
	const name = 'agy_cli_' + os + '_' + process.arch + (musl ? '_musl' : '') + (windows ? '.zip' : '.tar.gz');
	const url = 'https://github.com/google-antigravity/antigravity-cli/releases/download/1.5.27/' + name;
	const feed = async () => Response.json({ tag_name: '1.5.27', assets: [{ name, digest: 'sha256:' + digest, browser_download_url: url }] });
	const agy = await exactRelease('antigravity', 'cli', '1.5.27', feed);
	assert.deepEqual(agy.archive, { url, digest, algorithm: 'sha256' });
	await assert.rejects(exactRelease('antigravity', 'cli', '1.5.28', feed), /No verified build/);
});

test('Replayed user messages keep mentioned files as parts', () => {
	const { applyTranscriptUpdate } = require(path.join(extension, 'out', 'transcript.js'));
	const rows = [];
	for (const content of [{ type: 'text', text: 'Compare ' }, { type: 'resource_link', uri: 'file:///work/src', name: 'src' }, { type: 'text', text: ' and ' }, { type: 'resource_link', uri: '/work/a.md' }]) {
		applyTranscriptUpdate(rows, 'Agent', { sessionUpdate: 'user_message_chunk', messageId: 'm', content });
	}
	assert.deepEqual(rows, [{
		role: 'You', kind: undefined, messageId: 'm', text: 'Compare @src and @/work/a.md',
		parts: [{ type: 'text', text: 'Compare ' }, { type: 'resource_link', uri: 'file:///work/src', name: 'src' }, { type: 'text', text: ' and ' }, { type: 'resource_link', uri: pathToFileURL('/work/a.md').href, name: 'a.md' }],
	}]);
});

test('Session transcripts are saved per session and read back before writes finish', async () => {
	const { TranscriptStore } = require(path.join(extension, 'out', 'transcriptStore.js'));
	const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'otrion-transcripts-test-'));
	try {
		const store = new TranscriptStore(directory, 60_000);
		const first = [{ role: 'You', text: 'First' }];
		store.update('a', first);
		store.update('b', [{ role: 'You', text: 'Second' }]);
		first.push({ role: 'Agent', text: 'Reply' });
		const written = store.flush();
		const whileWriting = await store.read('a');
		await written;
		store.update('b', []);
		store.update('c', [{ role: 'You', text: 'Third' }]);
		const scheduled = await store.read('c');
		await store.flush();
		const reopened = new TranscriptStore(directory);
		assert.deepEqual({
			whileWriting, scheduled,
			files: (await fs.readdir(directory)).sort(),
			reopened: await Promise.all(['a', 'b', 'c', 'missing'].map(id => reopened.read(id))),
		}, {
			whileWriting: first, scheduled: [{ role: 'You', text: 'Third' }],
			files: ['a.json', 'c.json'],
			reopened: [first, [], [{ role: 'You', text: 'Third' }], []],
		});
	} finally { await fs.rm(directory, { recursive: true, force: true }); }
});

test('Antigravity checks the native download and isolates Gemini key settings', async () => {
	const { configureAntigravityKeyProfile, installAntigravity } = require(path.join(extension, 'out', 'antigravity.js'));
	const home = await fs.mkdtemp(path.join(os.tmpdir(), 'otrion-agy-test-'));
	try {
		const defaultProfile = path.join(home, '.gemini', 'antigravity-cli');
		await fs.mkdir(defaultProfile, { recursive: true });
		await fs.writeFile(path.join(defaultProfile, 'settings.json'), '{"theme":"dark"}');
		const [profile, same] = await Promise.all([configureAntigravityKeyProfile('store', home), configureAntigravityKeyProfile('store', home)]);
		assert.equal(same, profile);
		const settings = path.join(home, '.gemini', profile, 'settings.json');
		assert.deepEqual(JSON.parse(await fs.readFile(settings, 'utf8')), { modelProvider: 'gemini' });
		assert.equal(await fs.readFile(path.join(defaultProfile, 'settings.json'), 'utf8'), '{"theme":"dark"}');
		await assert.rejects(installAntigravity(home, async url => {
			assert.equal(new URL(url).hostname, 'storage.googleapis.com');
			return new Response('incomplete binary');
		}), /SHA-512/);
		assert.equal((await fs.readdir(home)).includes(windows ? 'agy.exe' : 'agy'), false);
	} finally { await fs.rm(home, { recursive: true, force: true }); }
});

test('Grok Build installs the unified build after checking its decompressed digest', async () => {
	const { installGrok, latestGrokRelease } = require(path.join(extension, 'out', 'grok.js'));
	const { createHash } = require('node:crypto');
	const { gzipSync } = require('node:zlib');
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'otrion-grok-test-'));
	try {
		const binary = Buffer.from('grok build');
		const digest = createHash('sha256').update(binary).digest('hex');
		const feed = async url => {
			// The primary feed is down, so the release comes from its mirror.
			if (new URL(url).hostname === 'x.ai') { return new Response(null, { status: 503 }); }
			const name = new URL(url).pathname.split('/').pop();
			if (name === 'latest' || name === 'latest-windows') { return new Response('2.0.16\n'); }
			if (name.endsWith('.sha256')) { return new Response(digest + '  ' + name.slice(0, -'.sha256'.length) + '\n'); }
			return new Response(gzipSync(binary));
		};
		const { exactRelease } = require(path.join(extension, 'out', 'agentUpdates.js'));
		const exact = await exactRelease('grok', 'cli', '2.0.12', feed);
		assert.ok(exact.archive.url.includes('agent-host-2.0.12-'));
		const release = await latestGrokRelease(feed);
		assert.equal(release.version, '2.0.16');
		assert.match(release.archive.url, /^https:\/\/storage\.googleapis\.com\/grok-build-public-artifacts\/cli\/unified\/agent-host-2\.0\.16-[a-z]+-[a-z0-9_]+(\.exe)?\.gz$/);
		assert.equal(release.archive.digest, digest);
		const staging = path.join(root, 'install');
		await fs.mkdir(staging);
		await installGrok(staging, feed, release.archive);
		assert.deepEqual(await fs.readFile(path.join(staging, windows ? 'grok.exe' : 'grok')), binary);
		const tampered = path.join(root, 'tampered');
		await fs.mkdir(tampered);
		await assert.rejects(installGrok(tampered, async () => new Response(gzipSync(Buffer.from('tampered')))), /SHA-256/);
		assert.deepEqual(await fs.readdir(tampered), ['download']);
	} finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('Approval decisions are scoped, one-use and never approve a missing or forged option', () => {
	const { AgentRequests } = require(path.join(extension, 'out', 'agentRequests.js'));
	const replies = [];
	const receipts = [];
	const queue = new AgentRequests(response => replies.push(response), receipt => { if (receipt) { receipts.push(receipt); } });
	const params = { sessionId: 'root', toolCall: { title: 'Run', rawInput: { command: 'ls' } },
		options: [{ name: 'Run', optionId: 'yes', kind: 'allow_once' }, { name: 'No', optionId: 'no', kind: 'reject_once' }] };
	queue.add(1, true, params, false);
	queue.add(2, true, params, true);
	queue.add(3, true, params, true);
	queue.add(4, true, params, true);
	const key = queue.current.key;
	assert.match(queue.current.detail, /ls/);
	queue.answer(key, 'select', 'no');
	queue.answer(key, 'select', 'yes');
	queue.answer(queue.current.key, 'select', 'forged');
	queue.cancel();
	assert.deepEqual(receipts, ['Denied', 'Cancelled']);
	assert.deepEqual(replies.map(r => r.result.outcome), [
		{ outcome: 'cancelled' }, { outcome: 'selected', optionId: 'no' }, { outcome: 'cancelled' }, { outcome: 'cancelled' }
	]);
});

test('A withdrawn question cannot answer a later request with the same RPC id', () => {
	const { AgentRequests } = require(path.join(extension, 'out', 'agentRequests.js'));
	const replies = [];
	const requests = new AgentRequests(response => replies.push(response), () => {});
	const form = { mode: 'form', message: 'Continue?', sessionId: 'child', requestedSchema: { properties: {} } };
	requests.add('old', false, form, true);
	const stale = requests.current.key;
	requests.cancel({ id: 'old' });
	requests.add('old', false, form, true);
	requests.answer(stale, 'accept', []);
	assert.ok(requests.current);
	requests.cancel({ sessionId: 'unrelated' });
	assert.ok(requests.current);
	requests.answer(requests.current.key, 'decline');
	assert.deepEqual(replies.map(reply => reply.result.action), ['cancel', 'decline']);
});

test('Form replies preserve typed and optional fields and validate each selection', () => {
	const { AgentRequests } = require(path.join(extension, 'out', 'agentRequests.js'));
	const replies = [];
	const queue = new AgentRequests(response => replies.push(response), () => {});
	const form = { mode: 'form', message: 'Deploy?', requestedSchema: {
		required: ['zone', 'roles', 'enabled', 'count'], properties: {
			zone: { type: 'string', oneOf: [{ const: 'a', title: 'Zone A' }] },
			roles: { type: 'array', items: { enum: ['web', 'test'] }, minItems: 1 },
			enabled: { type: 'boolean' }, count: { type: 'integer', minimum: 1 }, optional: { type: 'string' }
		}
	} };
	queue.add('q', false, form, true);
	const key = queue.current.key;
	queue.answer(key, 'accept', ['invalid', ['web'], false, 1]);
	queue.answer(key, 'accept', ['a', [], false, 1]);
	queue.answer(key, 'accept', ['a', ['web'], false, 0]);
	assert.equal(replies.length, 0);
	queue.answer(key, 'accept', ['a', ['web'], false, 2, null]);
	assert.deepEqual(replies[0], { id: 'q', result: { action: 'accept', content: { zone: 'a', roles: ['web'], enabled: false, count: 2 } } });
	queue.add(2, false, { ...form, mode: 'url' }, true);
	assert.deepEqual(replies[1].result, { action: 'cancel' });
});

test('ACP negotiates resources, multiplexes child sessions and releases a fork for another tab', { timeout: 10000 }, async () => {
	const { AcpClient } = require(path.join(extension, 'out', 'acp.js'));
	const { applyTranscriptUpdate } = require(path.join(extension, 'out', 'transcript.js'));
	const fixture = `
		const assert = require('node:assert/strict');
		const emit = message => console.log(JSON.stringify({ jsonrpc: '2.0', ...message }));
		const update = (sessionId, update) => emit({ method: 'session/update', params: { sessionId, update } });
		let pending;
		require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
			const { id, method, params, result } = JSON.parse(line);
			const done = result => emit({ id, result });
			if (method === 'initialize') {
				assert.deepEqual(params.clientCapabilities.subagents, {});
				assert.deepEqual(params.clientCapabilities.elicitation, { form: {} });
				return done({ protocolVersion: 1, agentCapabilities: {
					loadSession: true, mcpCapabilities: { http: true },
					sessionCapabilities: { close: {}, title: {}, fork: {}, delete: {}, additionalDirectories: {} }
				} });
			}
			if (method === 'session/load' || method === 'session/fork') {
				assert.deepEqual(params.additionalDirectories, [process.cwd()]);
				assert.equal(params.mcpServers[0].name, 'docs');
				assert.equal(params.sessionId, 'root');
				if (method === 'session/fork') return done({ sessionId: 'copy' });
				update('root', { sessionUpdate: 'subagent_update', sessionId: 'child', title: 'Reader', state: { state: 'running' } });
				update('child', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'child reply' } });
				update('unrelated', { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'wrong session' } });
				update('root', { sessionUpdate: 'subagent_update', sessionId: 'child', state: { state: 'idle', stopReason: 'end_turn' } });
				return done({});
			}
			if (method === 'session/prompt') {
				pending = id;
				return emit({ id: 'permission', method: 'session/request_permission', params: { sessionId: 'child',
					toolCall: { title: 'Read' }, options: [{ optionId: 'ok', kind: 'allow_once', name: 'Read once' }] } });
			}
			if (id === 'permission') {
				assert.deepEqual(result.outcome, { outcome: 'selected', optionId: 'ok' });
				return emit({ id: pending, result: { stopReason: 'end_turn' } });
			}
			if (method === 'session/set_title') assert.equal(params.title, 'Changed');
			else if (method === 'session/close') assert.equal(params.sessionId, 'copy');
			else assert.equal(method, 'session/delete');
			done({});
		});
	`;
	const rows = [];
	const client = new AcpClient('claude', process.execPath, ['-e', fixture], process.cwd(), process.env,
		update => applyTranscriptUpdate(rows, 'Claude', update), undefined, () => {
			const item = client.requests.current;
			if (item) { assert.equal(item.child, 'Reader'); client.requests.answer(item.key, 'select', 'ok'); }
		});
	try {
		await client.initialize(process.cwd(), 'test', 'root', {
			additionalDirectories: [process.cwd()], mcpServers: [{ type: 'http', name: 'docs', url: 'https://example.org/mcp', headers: [] }]
		});
		assert.equal(rows.length, 1);
		assert.equal(rows[0].status, 'completed');
		assert.equal(rows[0].conversation[0].text, 'child reply');
		assert.equal((await client.prompt([])).stopReason, 'end_turn');
		await client.manage('title', process.cwd(), 'Changed');
		assert.equal(await client.manage('fork', process.cwd()), 'copy');
		await client.manage('delete', process.cwd());
	} finally { client.dispose(); }
});

test('Native cleanup requires an exact UUID and explicit consent, local aliases leave the agent alone', async () => {
	const hooks = registerHooks({
		resolve: (name, context, next) => name === 'vscode' ? { url: 'mock:decisions', shortCircuit: true } : next(name, context),
		load: (url, context, next) => url === 'mock:decisions' ? { shortCircuit: true, format: 'module',
			source: 'export const workspace = { getConfiguration: () => ({ get: () => ({ demo: {command: process.execPath}, invalid: {command: \"relative\"} }) }) }, window = {}, l10n = { t: text => text };' } : next(url, context)
	});
	try {
		const { nativeDeleteArgs, sessionMenuModel, sessionActions, resolveResources } = require(path.join(extension, 'out', 'sessionActions.js'));
		const id = '01234567-1234-4567-aaaa-222222222222';
		for (const bad of ['--all', '*', '', 'deadbeef', '../' + id]) { assert.equal(nativeDeleteArgs('antigravity', bad), undefined); }
		assert.deepEqual(nativeDeleteArgs('antigravity', id), ['conversations', 'clean', '--yes', id]);
		assert.deepEqual(nativeDeleteArgs('grok', id), ['sessions', 'delete', id]);
		assert.deepEqual(resolveResources({ mcpServers: [{ name: 'demo' }, { name: 'invalid' }, { name: 'bad', url: 'https://example.com/?token=s' }] }).mcpServers,
			[{ name: 'demo', command: process.execPath, args: [], env: [] }]);
		const record = { agent: 'grok', remoteId: id, cwd: process.cwd(), messages: [] };
		const client = { features: { http: true } };
		const native = { env: {} };
		const run = item => sessionActions(record, client, native, () => true, () => true, item);
		const { agentServers } = require(path.join(extension, 'out', 'agentCli.js'));
		const list = output => agentServers('codex', {
			command: process.execPath, env: process.env, args: ['-e', `
				require('node:assert/strict').deepEqual(process.argv.slice(1), ['cli', 'mcp', 'list', '--json']);
				console.log(${JSON.stringify(output)});
			`]
		}, record.cwd);
		assert.deepEqual(await list(JSON.stringify([
			{ name: 'elevenlabs', enabled: true, transport: { env: { API_KEY: 'sensitive' } } },
			{ name: 'other', enabled: false, disabled_reason: 'private' }, { name: 'bad' }, null
		])), [{ name: 'elevenlabs', enabled: true }, { name: 'other', enabled: false }]);
		assert.deepEqual(await list('[]'), []);
		assert.equal(await list('not JSON'), undefined);
		const model = sessionMenuModel(record, client, native);
		assert.equal(model.terminal, true);
		assert.equal(model.remove, true);
		assert.equal(model.syncTitle, undefined);
		assert.equal(sessionMenuModel({ ...record, pendingFirstPrompt: true }, client, native).remove, false);
		assert.equal(sessionMenuModel(record, client, { env: { XAI_API_KEY: 'test' } }).terminal, false);
		assert.equal(await run({ action: 'delete' }), undefined);
		assert.equal(await run({ action: 'fork' }), undefined);
		assert.equal(await run({ action: 'stdio', value: 'demo' }), undefined);
		assert.equal(await run({ action: 'stdio', value: 'invalid', confirmed: true }), undefined);
		await assert.rejects(run({ action: 'http', value: 'invalid', url: 'https://example.org/?token=test' }));
		assert.equal(record.resources, undefined);
		assert.deepEqual(await run({ action: 'stdio', value: 'demo', confirmed: true }), { action: 'reconnect' });
		assert.deepEqual(record.resources.mcpServers, [{ name: 'demo' }]);
		assert.deepEqual(await run({ action: 'removeServer', value: 'demo' }), { action: 'reconnect' });
		assert.deepEqual(record.resources.mcpServers, []);
		assert.deepEqual(await run({ action: 'title', value: 'My chat' }), { action: 'title' });
		assert.equal(record.localTitle, 'My chat');
	} finally {
		hooks.deregister();
		delete require.cache[path.join(extension, 'out', 'sessionActions.js')];
		for (const key of Object.keys(require.cache)) {
			if (key.includes('mock:decisions')) { delete require.cache[key]; }
		}
	}
});

test('Settings probes use the authentication signal for each ACP agent', async () => {
	const { AcpClient } = require(path.join(extension, 'out', 'acp.js'));
	const adapter = `
		const replies = JSON.parse(process.argv[1]);
		require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
			const { method, id, params } = JSON.parse(line);
			const reply = JSON.stringify(replies[method] ?? { error: { code: -32601, message: 'Method not found' } });
			console.log(JSON.stringify({ jsonrpc: '2.0', id, ...JSON.parse(reply.replaceAll('$session', params.sessionId ?? '')) }));
		});`;
	async function probe(id, init, list, extraReplies = {}) {
		const replies = { initialize: { result: { protocolVersion: 1, ...init } }, 'session/list': list, ...extraReplies };
		const client = new AcpClient(id, process.execPath, ['-e', adapter, JSON.stringify(replies)], os.tmpdir(), {}, () => {});
		try { return await client.accountStatus('test'); } finally { client.dispose(); }
	}
	const capabilities = { agentCapabilities: { sessionCapabilities: { list: {} } } };
	const success = { result: { sessions: [] } };
	const status = await Promise.all([
		probe('antigravity', capabilities, { error: { code: -32000, message: 'Authentication required' } }),
		probe('antigravity', capabilities, success),
		probe('antigravity', capabilities, { error: { code: -32603, message: 'Service unavailable' } }),
		// Grok can return a session list and advertise interactive login even when signed out.
		...[null, 'cached_token', 'xai.api_key', undefined].map(defaultAuthMethodId =>
			probe('grok', { ...capabilities, authMethods: [{ id: 'grok.com', name: 'Grok' }], _meta: { defaultAuthMethodId } }, success)),
	]);
	assert.deepEqual(status, ['Signed out', 'Signed in', 'Unknown', 'Signed out', 'Signed in', 'CLI API key', 'Unknown']);
});

test('ACP agents can offer legacy session options after authentication', async () => {
	const { AcpClient, AuthenticationRequired } = require(path.join(extension, 'out', 'acp.js'));
	const adapter = `
		const assert = require('node:assert/strict');
		let attempts = 0;
		require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
			const { id, method, params } = JSON.parse(line);
			let result = {};
			let error;
			if (method === 'initialize') {
				result = { protocolVersion: 1 };
			} else if (method === 'session/new') {
				// The first attempt happens before the user signs in.
				if (attempts++) {
					result = { sessionId: 'legacy', modes: { currentModeId: 'plan', availableModes: [{ id: 'plan', name: 'Plan' }, { id: 'edit', name: 'Edit' }] },
						models: { currentModelId: 'small', availableModels: [{ modelId: 'small', name: 'Small' }, { modelId: 'large', name: 'Large' }] } };
				} else { error = { code: -32000, message: 'Authentication required' }; }
			} else if (method === 'session/set_mode') {
				assert.equal(params.modeId, 'edit');
			} else if (method === 'session/set_model') {
				assert.equal(params.modelId, 'large');
			} else { throw new Error('Unexpected method ' + method); }
			console.log(JSON.stringify({ jsonrpc: '2.0', id, ...(error ? { error } : { result }) }));
		});`;
	const updates = [];
	const client = new AcpClient('grok', process.execPath, ['-e', adapter], os.tmpdir(), {}, update => updates.push(update));
	try {
		await assert.rejects(client.initialize(os.tmpdir(), 'test'), AuthenticationRequired);
		assert.equal(await client.initialize(os.tmpdir(), 'test'), 'legacy');
		for (const option of updates.at(-1).configOptions) {
			await client.setOption(option.id, option.options[1].value);
		}
		assert.deepEqual(updates.at(-1).configOptions.map(o => o.currentValue), ['edit', 'large']);
	} finally { client.dispose(); }
});

test('Agent edits open against the live file or their recorded snapshots', async () => {
	class Uri {
		constructor(scheme, fsPath, query = '') { Object.assign(this, { scheme, fsPath, query }); }
		static file(fsPath) { return new Uri('file', fsPath); }
		with(change) { return new Uri(change.scheme ?? this.scheme, this.fsPath, change.query ?? this.query); }
		toString() { return this.scheme + '://' + this.fsPath + (this.query ? '?' + this.query : ''); }
	}
	const files = new Map([['/work/lib.rs', 'fn a() {}\nfn b() { 2 }\nfn c() {}\n']]);
	const calls = [];
	let provider;
	const mock = {
		Uri,
		Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
		Range: class { constructor(start, end) { Object.assign(this, { start, end }); } },
		l10n: { t: (message, ...args) => message.replace(/\{(\d+)\}/g, (_, index) => args[index]) },
		window: { showWarningMessage: message => calls.push({ warning: message }) },
		workspace: {
			registerTextDocumentContentProvider: (scheme, value) => { provider = value; return { dispose() {} }; },
			openTextDocument: async uri => {
				if (!files.has(uri.fsPath)) { throw new Error('missing'); }
				return { getText: () => files.get(uri.fsPath) };
			},
		},
		commands: { executeCommand: async (command, ...args) => { calls.push({ command, args }); } },
	};
	const hooks = registerHooks({
		resolve: (specifier, context, next) => specifier === 'vscode' ? { url: 'otrion-test:vscode-edit-review', shortCircuit: true } : next(specifier, context),
		load: (url, context, next) => url === 'otrion-test:vscode-edit-review'
			? { format: 'module', source: 'export const { Uri, Position, Range, l10n, window, workspace, commands } = globalThis.__otrionTestVscode;', shortCircuit: true }
			: next(url, context),
	});
	globalThis.__otrionTestVscode = mock;
	const modulePath = path.join(extension, 'out', 'editReview.js');
	try {
		const { registerEditReview, reviewEdit } = require(modulePath);
		registerEditReview({ subscriptions: [] });
		const describe = ({ command, args, warning }) => warning ? { warning } : {
			command,
			sides: args.slice(0, command === 'vscode.diff' ? 2 : 1).map(uri => uri.scheme === 'file' ? uri.fsPath : provider.provideTextDocumentContent(uri)),
			line: args.at(-1).selection?.start.line,
		};
		const file = Uri.file('/work/lib.rs');
		await reviewEdit(file, 'fn b() { 1 }\n', 'fn b() { 2 }\n', true);
		await reviewEdit(file, 'fn b() { 1 }\n', 'fn b() { 2 }\n', false);
		await reviewEdit(file, 'old\n', 'replaced later\n', true);
		await reviewEdit(Uri.file('/work/gone.rs'), '', 'new\n', false);
		assert.deepStrictEqual(calls.map(describe), [
			{ command: 'vscode.diff', sides: ['fn a() {}\nfn b() { 1 }\nfn c() {}\n', '/work/lib.rs'], line: 1 },
			{ command: 'vscode.open', sides: ['/work/lib.rs'], line: 1 },
			{ command: 'vscode.diff', sides: ['old\n', 'replaced later\n'], line: undefined },
			{ warning: 'gone.rs no longer exists.' },
		]);
	} finally {
		// Later tests load these modules through their own vscode mock; Node caches `vscode` per requiring folder.
		for (const key of Object.keys(require.cache)) {
			if (key === modulePath || key.includes('vscode-edit-review')) { delete require.cache[key]; }
		}
		hooks.deregister();
		delete globalThis.__otrionTestVscode;
	}
});

test('Remote SSH agents use the host runtime, credentials and file paths', async () => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'otrion remote chat '));
	const workspace = path.join(root, 'Workspace #1');
	const attached = path.join(workspace, 'notes #1.md');
	const bin = path.join(root, 'bin');
	const managed = path.join(root, 'managed');
	const envPath = process.env.PATH;
	const uri = { scheme: 'file', fsPath: workspace };
	let terminal;
	let opened;
	const mock = {
		env: { remoteAuthority: 'ssh-remote+test', remoteName: 'ssh-remote' },
		workspace: {
			isTrusted: true,
			workspaceFolders: [{ uri }],
			getConfiguration: () => ({ get: (_, fallback) => fallback }),
			openTextDocument: async () => ({ lineCount: 1, lineAt: () => ({ range: { end: { line: 0, character: 7 } } }), getText: () => 'fixture' }),
		},
		Uri: {
			parse: () => ({ scheme: 'file', fsPath: attached, with() { return this; } }),
			file: fsPath => ({ scheme: 'file', fsPath }),
		},
		Position: class { constructor(line, character) { Object.assign(this, { line, character }); } },
		Range: class { constructor(start, end) { Object.assign(this, { start, end }); } },
		commands: { executeCommand: (command, uri, options) => { opened = { command, uri, ...options }; } },
		window: {
			createTerminal: options => { terminal = options; return { show() {} }; },
			showOpenDialog: () => [mock.Uri.file(root)],
		},
	};
	const hooks = registerHooks({
		resolve(specifier, context, next) {
			return specifier === 'vscode'
				? { url: 'otrion-test:vscode', shortCircuit: true }
				: next(specifier, context);
		},
		load(url, context, next) {
			return url === 'otrion-test:vscode'
				? { format: 'module', source: 'export const { env, workspace, Uri, window, commands, Position, Range } = globalThis.__otrionTestVscode; export const l10n = { t: text => text };', shortCircuit: true }
				: next(url, context);
		},
	});
	globalThis.__otrionTestVscode = mock;
	try {
		await fs.mkdir(workspace);
		await fs.mkdir(bin);
		process.env.PATH = [windows ? '"' + bin + '"' : bin, path.dirname(process.execPath), ...(windows ? [] : ['/usr/bin', '/bin'])].join(path.delimiter);
		await fs.writeFile(attached, 'fixture');
		const { AgentStore, agents, isAgent, allowed, installIssue, supportsKey } = require(path.join(extension, 'out', 'agents.js'));
		const { createSession } = require(path.join(extension, 'out', 'chatSession.js'));
		const credentials = new Map();
		const store = new AgentStore(managed, { get: async key => {
			assert.match(key, /^agent-auth\.remote\.ssh-remote\+test\./);
			return credentials.get(key);
		} }, async () => { throw new Error('Offline.'); });
		assert.equal(isAgent('toString'), false);
		assert.equal(isAgent('gemini'), false);
		assert.equal(allowed('grok'), false);
		assert.deepEqual(Object.keys(agents).filter(supportsKey).sort(), ['antigravity', 'claude', 'codex', 'grok']);
		const versionProbe = path.join(bin, 'versions.cjs');
		await fs.writeFile(versionProbe, `const versions = {
			'cli -V': 'codex-cli 0.177.1-alpha.1', '--cli --version': '2.1.341 (Claude Code)',
			'--version': process.env.TEST_VERSION_OUTPUT
		}; console.log(versions[process.argv.slice(2).join(' ')]);`);
		const probe = output => ({ command: process.execPath, baseArgs: [versionProbe], env: { TEST_VERSION_OUTPUT: output } });
		assert.deepEqual(await Promise.all([
			store.installedVersions('codex', probe('@agentclientprotocol/codex-acp 2.14.0')),
			store.installedVersions('claude', { ...probe(), release: { version: '0.117.1' } }),
			store.installedVersions('grok', probe('grok 2.0.15 (build metadata)')),
			store.installedVersions('antigravity', { ...probe(), release: { version: '1.5.27' } }),
			store.installedVersions('antigravity', probe('unknown')),
		]), [
			{ cli: '0.177.1-alpha.1', adapter: '2.14.0' }, { cli: '2.1.341', adapter: '0.117.1' },
			{ cli: '2.0.15' }, { cli: '1.5.27' }, { cli: undefined },
		]);
		const retiring = path.join(root, 'retiring');
		const installs = ['cursor-2026.11.19-f005e9d', 'cline-3.0.74', 'pi-0.0.34-1.6.0', 'grok-1.0.93', 'grok-2.0.15', 'grok-api-key', 'grok-install-a1', 'codex-2.7.0', 'claude-0.108.0'];
		await Promise.all(installs.map(name => fs.mkdir(path.join(retiring, name), { recursive: true })));
		const forgotten = [];
		await new AgentStore(retiring, { delete: async key => { forgotten.push(key); } }).removeRetired();
		assert.deepEqual({ installs: (await fs.readdir(retiring)).sort(), forgotten: forgotten.includes('agent-auth.remote.ssh-remote+test.cursor') && !forgotten.some(key => key.endsWith('.grok')) },
			{ installs: ['claude-0.108.0', 'codex-2.7.0', 'grok-2.0.15', 'grok-api-key', 'grok-install-a1'], forgotten: true });
		const executable = `
			const assert = require('node:assert/strict');
			const fs = require('node:fs');
			const { fileURLToPath } = require('node:url');
			let held;
			const finishHeld = reason => {
				console.log(JSON.stringify({ jsonrpc: '2.0', id: held, result: { stopReason: reason } }));
				held = undefined;
			};
			const values = { model: 'sol', effort: 'medium', fast: false, mode: 'read-only' };
			const choices = { model: ['sol', 'astra'], effort: ['medium', 'high'], mode: ['read-only', 'plan'] };
			const configOptions = () => Object.entries(values).map(([id, currentValue]) => ({
				id, currentValue, category: id === 'effort' ? 'thought_level' : id,
				type: id === 'fast' ? 'boolean' : 'select',
				options: choices[id]?.map(value => ({ value, name: value }))
			}));
			require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
				const { id, method, params } = JSON.parse(line);
				let result = { stopReason: 'end_turn' };
				if (method === 'initialize') result = { protocolVersion: 1, _meta: { steering: { supported: true } }, agentCapabilities: { loadSession: true, sessionCapabilities: { additionalDirectories: {} }, promptCapabilities: { image: true, embeddedContext: true } } };
				if (method === 'session/new') {
					assert.equal(fs.realpathSync(params.cwd), fs.realpathSync(process.cwd()));
					result = { sessionId: 'fixture' };
				}
				if (method === 'session/load') {
					if (params.sessionId === 'codex-history') {
						const title = ${JSON.stringify('This session was recorded with model `astra` but is resuming with `sol`.')};
						for (const message of [title, 'Unrelated warning']) {
							console.log(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: params.sessionId,
								update: { sessionUpdate: 'notice', severity: 'warning', title: message } } }));
						}
					}
					result = { configOptions: configOptions() };
				}
				if (method === 'session/set_config_option') {
					values[params.configId] = params.value;
					if (params.configId === 'model') { values.effort = 'medium'; values.fast = false; }
					result = { configOptions: configOptions() };
				}
				if (method === 'session/prompt' && params.prompt[0]?.text === 'review') {
					held = id;
					console.log(JSON.stringify({ jsonrpc: '2.0', id: 'permission', method: 'session/request_permission', params: {
						sessionId: 'fixture', toolCall: { kind: 'execute', title: 'Review', rawInput: { command: 'example-command' } },
						options: [{ kind: 'allow_once', optionId: 'ok', name: 'Yes' }, { kind: 'reject_once', optionId: 'no', name: 'No' }]
					} }));
					return;
				}
				if (id === 'permission') {
					assert.equal(JSON.parse(line).result.outcome.optionId, 'no');
					finishHeld('end_turn');
					return;
				}
				if (method === 'session/prompt' && params.prompt[0]?.text === 'hold') {
					held = id;
					return;
				}
				if (method === 'session/cancel') { finishHeld('cancelled'); return; }
				if (method === '_session/steering') {
					assert.equal(params._meta.steering.idleBehavior, 'promptRequired');
					assert.equal(params.prompt[0].text, 'inject');
					result = { outcome: 'injected' };
					finishHeld('end_turn');
				}
				if (method === 'session/prompt' && params.prompt[1]?.type === 'resource') {
					const [file, lines] = params.prompt[1].resource.uri.split('#L');
					assert.deepEqual({ file: fs.realpathSync(fileURLToPath(file)), lines, text: params.prompt[1].resource.text },
						{ file: fs.realpathSync('notes #1.md'), lines: '1', text: 'fixture' });
				}
				if (method === 'session/prompt' && params.prompt[0]?.type === 'resource_link') {
					assert.deepEqual(params.prompt[1], { type: 'image', mimeType: 'image/png', data: 'aW1n' });
					assert.equal(fs.realpathSync(fileURLToPath(params.prompt[0].uri)), fs.realpathSync('notes #1.md'));
					assert.equal(params.prompt[0].name, 'notes #1.md');
				}
				process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n');
			});`;

		// On Windows, exercise the npm-installed .cmd layout. On POSIX, exercise the PATH entry directly.
		// Grok Build ships only a native executable, so Windows cannot stand in a script for it.
		for (const agent of ['codex', 'claude', ...(windows ? [] : ['grok'])]) {
			const profile = agents[agent];
			const binary = profile.binary;
			const script = '#!/usr/bin/env node\n' +
				'const { deepEqual } = require("node:assert/strict");\n' +
				'deepEqual(process.argv.slice(2), ' + JSON.stringify(profile.args ?? []) + ');\n' +
				Object.entries(profile.env ?? {}).map(([key, value]) =>
					'deepEqual(process.env[' + JSON.stringify(key) + '], ' + JSON.stringify(value) + ');').join('\n') +
				executable;
			if (windows) {
				const entry = path.join(bin, 'node_modules', profile.npm.package, profile.npm.entry);
				await fs.mkdir(path.dirname(entry), { recursive: true });
				const commonJs = path.join(path.dirname(entry), 'fixture.cjs');
				await fs.writeFile(commonJs, script);
				await fs.writeFile(entry, '#!/usr/bin/env node\nimport("./fixture.cjs")');
				await fs.writeFile(path.join(bin, binary + '.cmd'), '@exit /b 1');
			} else {
				await fs.writeFile(path.join(bin, binary), script, { mode: 0o755 });
			}
			const context = { extension: { packageJSON: { version: '0.1.0' } }, globalState: { get: (_, fallback) => fallback, update: async () => {} } };
			const record = { id: agent, agent, messages: [] };
			const runtime = { launch: id => store.launch(id), sessionCommand: (id, launch) => store.sessionCommand(id, launch) };
			mock.workspace.getConfiguration = () => ({ get: (key, fallback) => key === 'enabledAgents' ? Object.keys(agents) : key.endsWith('Allowed') || fallback });
			let available = false;
			const states = [];
			const session = createSession(context, { ...runtime, launch: id => available ? runtime.launch(id) : undefined }, record, msg => {
				states.push(msg);
				if (msg.decision) { session.answer(msg.decision.key, 'select', 'no'); }
			}, () => {});
			try {
				for (const [href, line, character] of [
					[path.join(workspace, 'server.ts') + ':11', 10, 0],
					['server.ts%3A11%3A3', 10, 2],
					['server.ts#L7-L10', 6, 0],
				]) {
					await session.openLink(href, false);
					assert.equal(opened.uri.fsPath, path.join(workspace, 'server.ts'));
					assert.equal(opened.selection.start.line, line);
					assert.equal(opened.selection.start.character, character);
				}
				for (const name of ['fault-draw.wav', 'clip.mp4', 'image.png']) {
					await session.openLink(name, false);
					assert.deepEqual(opened, { command: 'vscode.open', uri: mock.Uri.file(path.join(workspace, name)), preview: true });
				}
				await session.configure();
				assert.equal(states.at(-1).connectionIssue, 'setup');
				assert.match(states.at(-1).status, /SSH host/);
				available = true;
				await session.retrySetup();
				assert.equal(states.at(-1).connectionIssue, undefined);
				assert.equal(states.at(-1).connected, true);
				const place = () => ({ cwd: states.at(-1).cwd, canMove: states.at(-1).canMove, connected: states.at(-1).connected, record: record.cwd });
				if (agent === 'codex') {
					// Until its first prompt, a session can move to another folder of the workspace, and only there.
					mock.workspace.workspaceFolders.push({ uri: mock.Uri.file(root), name: 'root' });
					await session.setFolder(root);
					assert.deepEqual(place(), { cwd: root, canMove: true, connected: true, record: root });
					await session.setFolder(path.dirname(root));
					await session.setFolder(workspace);
					assert.deepEqual(place(), { cwd: workspace, canMove: true, connected: true, record: workspace });
				}
				// VS Code may encode the Windows drive colon. The ACP agent expects a standard file URL.
				const resource = pathToFileURL(attached).href.replace(/^file:\/\/\/([a-z]):/i, 'file:///$1%3A');
				await session.send([{ type: 'resource_link', uri: resource }, { type: 'image', mimeType: 'image/png', data: 'aW1n' }]);
				assert.deepEqual(record.messages, [{
					role: 'You', text: '@notes #1.md', artifacts: [{ label: 'Image', image: 'data:image/png;base64,aW1n' }],
					parts: [{ type: 'resource_link', uri: pathToFileURL(attached).href, name: 'notes #1.md', folder: false }],
				}]);
				assert.equal(record.remoteId, 'fixture');
				const changes = [];
				const manage = async item => {
					await session.manage('menu', item, () => true, change => changes.push(change));
					return states.findLast(message => message.type === 'sessionActionResult');
				};
				const menu = await manage();
				assert.equal(menu.model.saved, true);
				const rename = { key: menu.key, action: 'title', value: 'Local name' };
				assert.equal((await manage(rename)).done, true);
				assert.equal(record.localTitle, 'Local name');
				assert.match((await manage({ ...rename, value: 'Stale' })).error, /session changed/);
				assert.deepEqual(changes, [{ action: 'title' }]);
				const text = value => [{ type: 'text', text: value }];
				const live = session.send(text('hold'));
				await new Promise(resolve => setImmediate(resolve));
				for (const value of ['first', 'remove', 'inject', 'last']) { await session.send(text(value)); }
				assert.deepEqual(record.queue.map(item => item.label), ['first', 'remove', 'inject', 'last']);
				session.discardQueued(record.queue[1].id);
				await session.sendQueued(record.queue[1].id);
				await live;
				assert.deepEqual(record.messages.slice(1).map(row => row.text), ['hold', 'inject', 'first', 'last']);
				assert.deepEqual(record.queue, []);

				const stopped = session.send(text('hold'));
				await new Promise(resolve => setImmediate(resolve));
				await session.send(text('keep'));
				session.stop();
				await stopped;
				assert.equal(record.queue[0].label, 'keep');
				await session.sendQueued(record.queue[0].id);
				assert.equal(record.messages.at(-1).text, 'keep');
				// Selected lines show as a chip and reach the agent as the text they cover.
				await session.send([{ type: 'text', text: 'Explain ' }, { type: 'resource_link', uri: resource + '#L1' }]);
				assert.deepEqual(record.messages.at(-1), { role: 'You', text: 'Explain @notes #1.md (1)', parts: [
					{ type: 'text', text: 'Explain ' }, { type: 'resource_link', uri: pathToFileURL(attached).href + '#L1', name: 'notes #1.md (1)', folder: false }
				] });
				await session.send(text('review'));
				assert.equal(states.findLast(state => state.decision).decision.toolKind, 'execute');
				assert.equal(states.at(-1).decision, undefined);
				assert.deepEqual(record.messages.at(-1), { kind: 'decision', role: agents[agent].name, text: 'Denied' });
				assert.ok(!JSON.stringify(record.messages).includes('example-command'));
				// After the first full copy, the webview only receives changed rows.
				assert.deepEqual({ rows: replayTranscript(states), diffs: states.some(state => state.transcript?.full === false) }, { rows: record.messages, diffs: true });
				if (agent === 'codex') {
					// The conversation now belongs to its folder.
					await session.setFolder(root);
					session.snapshot();
					assert.deepEqual({ ...place(), folders: states.at(-1).folders.map(folder => folder.path) },
						{ cwd: workspace, canMove: false, connected: true, record: workspace, folders: [workspace, root] });
					mock.workspace.workspaceFolders.pop();
				}
			} finally {
				session.dispose();
			}
			const resumed = { id: agent, agent, remoteId: agent + '-history', messages: [],
				options: agent === 'codex' ? { effort: 'high', fast: true, mode: 'plan' } : { model: 'astra', effort: 'high' } };
			const resume = () => createSession(context, runtime, resumed, msg => states.push(msg), () => {});
			let reopened = resume();
			try {
				await reopened.configure();
				assert.equal(states.at(-1).connectionIssue, undefined);
				assert.deepEqual(Object.fromEntries(states.at(-1).options.map(o => [o.id, o.current])), {
					model: 'astra', effort: 'high', fast: agent === 'codex', mode: agent === 'codex' ? 'plan' : 'read-only'
				});
				if (agent === 'codex') {
					assert.equal(states.at(-1).recordedModel, 'astra');
					assert.deepEqual(resumed.messages.map(m => m.title), ['Unrelated warning']);
				}
				await reopened.configure({ id: 'model', value: 'sol' });
				reopened.dispose();
				reopened = resume();
				await reopened.configure();
				assert.equal(states.at(-1).options.find(o => o.kind === 'model').current, 'sol');
				await reopened.configure({ id: 'model', value: 'astra' });
				assert.equal(states.at(-1).options.find(o => o.kind === 'model').current, 'astra');
				// Quick successive choices apply in order instead of dropping the later one.
				await Promise.all([reopened.configure({ id: 'model', value: 'sol', request: 1 }), reopened.configure({ id: 'model', value: 'astra', request: 2 })]);
				assert.deepEqual({ model: states.at(-1).options.find(o => o.kind === 'model').current, request: states.at(-1).optionRequest, configuring: states.at(-1).configuring },
					{ model: 'astra', request: 2, configuring: false });
			} finally {
				reopened.dispose();
			}
		}

		if (windows) {
			const codex = path.join(bin, 'node_modules', '@openai', 'codex', 'bin');
			await fs.mkdir(codex, { recursive: true });
			await fs.writeFile(path.join(codex, 'codex.js'), '');
			await fs.writeFile(path.join(bin, 'codex.cmd'), '@exit /b 1');
		} else {
			await fs.writeFile(path.join(bin, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
		}
		const agy = path.join(bin, windows ? 'agy.exe' : 'agy');
		await fs.writeFile(agy, '', { mode: 0o755 });
		assert.equal(await store.isInstalled('antigravity'), false);
		const external = await store.launch('antigravity');
		assert.equal(external.command, agy);
		assert.deepEqual(external.args, ['acp']);
		await store.signIn('antigravity');
		assert.deepEqual(terminal.shellArgs, ['acp', '--login']);
		await store.signIn('codex');
		assert.deepEqual(terminal.shellArgs.slice(-2), ['login', '--device-auth']);
		assert.equal(terminal.cwd.fsPath, os.homedir());

		if (!windows) {
			await store.signIn('grok');
			assert.deepEqual(terminal.shellArgs, ['login', '--device-auth']);
			const isolated = path.join(managed, 'grok-home');
			const profile = process.env.GROK_HOME || path.join(os.homedir(), '.grok');
			const plugins = await store.pluginCommand('grok');
			const chat = await store.sessionCommand('grok', await store.launch('grok'));
			for (const env of [terminal.env, plugins.env, chat.env]) {
				assert.equal(env.HOME, isolated);
				assert.equal(env.GROK_HOME, profile);
				assert.equal(env.GROK_CLAUDE_MCPS_ENABLED, '0');
				assert.equal(env.GROK_CURSOR_SKILLS_ENABLED, '0');
			}
			assert.ok((await fs.stat(isolated)).isDirectory());
			assert.equal((await store.pluginCommand('antigravity')).env.HOME, process.env.HOME);
			credentials.set('agent-auth.remote.ssh-remote+test.grok', JSON.stringify({ mode: 'key', key: 'fixture-grok-key' }));
			const grokLaunch = await store.launch('grok');
			const { env } = await store.sessionCommand('grok', grokLaunch);
			assert.equal(env.XAI_API_KEY, 'fixture-grok-key');
			assert.equal(env.GROK_HOME, path.join(managed, 'grok-api-key'));
			assert.equal(env.HOME, isolated);
			const keyPlugins = await store.pluginCommand('grok');
			assert.equal(keyPlugins.env.GROK_HOME, env.GROK_HOME);
			assert.equal(keyPlugins.env.HOME, isolated);
			assert.notEqual(keyPlugins.env.XAI_API_KEY, 'fixture-grok-key');
			assert.notEqual((await store.sessionCommand('codex', grokLaunch)).env.XAI_API_KEY, 'fixture-grok-key');
		}
		await testManagedInstall(root, store, agents, mock, installIssue);
	} finally {
		hooks.deregister();
		delete globalThis.__otrionTestVscode;
		if (envPath === undefined) { delete process.env.PATH; } else { process.env.PATH = envPath; }
		await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
	}
});

/** Rebuilds the transcript a webview shows from the session updates it received. */
function replayTranscript(messages) {
	let rows = [];
	let version;
	for (const { transcript } of messages) {
		if (!transcript) { continue; }
		if (transcript.full) {
			rows = [...transcript.messages];
		} else {
			assert.equal(transcript.base, version);
			rows.length = transcript.length;
			for (const { index, message } of transcript.rows) { rows[index] = message; }
		}
		version = transcript.version;
	}
	return rows;
}

// Use the real packaged npm against a loopback registry. Each fixture's install script
// spawns "node" by name, just like dependencies that need the host runtime during setup.
async function testManagedInstall(root, store, agents, mock, installIssue) {
	const appRoot = process.env.OTRION_CHAT_TEST_EXTENSION ? path.resolve(extension, '../..') : path.join(root, 'server');
	const npmDir = path.join(appRoot, 'agent-tools', 'npm');
	if (!process.env.OTRION_CHAT_TEST_EXTENSION) {
		await fs.cp(await fs.realpath(path.join(extension, '../../build/node_modules/otrion-npm-cli')), npmDir, { recursive: true, dereference: true });
	}
	mock.env.appRoot = appRoot;
	const npm = path.join(npmDir, 'bin', 'npm-cli.js');
	const files = new Map();
	async function pack(name, version, binary, entry, script) {
		const pkg = path.join(root, binary);
		await fs.mkdir(path.dirname(path.join(pkg, entry)), { recursive: true });
		await fs.writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name, version, bin: { [binary]: entry },
			scripts: { postinstall: 'node record-runtime.js' } }));
		await fs.writeFile(path.join(pkg, 'record-runtime.js'), "require('node:fs').writeFileSync('install-runtime', process.execPath)");
		await fs.writeFile(path.join(pkg, entry), '#!/usr/bin/env node\n' + script, { mode: 0o755 });
		const { stdout } = await promisify(execFile)(process.execPath, [npm, 'pack', '--json', '--ignore-scripts', '--cache', path.join(root, 'cache')], { cwd: pkg });
		const [{ filename, integrity }] = JSON.parse(stdout);
		files.set(name, { version, integrity, tar: await fs.readFile(path.join(pkg, filename)) });
	}
	for (const [id, agent] of Object.entries(agents)) {
		if (!agent.npm) { continue; }
		await pack(agent.cli.package, agent.cli.version, id, id === 'codex' ? 'bin/codex.js' : 'bin/claude.exe', "console.log(require('../package.json').version)");
		await pack(agent.npm.package, agent.npm.version, agent.binary, agent.npm.entry, `
			const cli = process.env.${agent.cli.variable};
			if (process.argv.length > 2) {
				require('node:child_process').execFileSync(process.execPath, [cli], { stdio: 'inherit' });
			} else if (process.env.OTRION_TEST_FAIL_PROTOCOL) {
				console.log('invalid');
			} else {
				require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
					const { id } = JSON.parse(line);
					console.log(JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: 1 } }));
				});
			}`);
	}
	const registry = createServer((req, res) => {
		const name = decodeURIComponent(req.url.slice(1)).replace(/\.tgz$/, '');
		const entry = files.get(name);
		if (!entry) { res.writeHead(404).end(); return; }
		if (req.url.endsWith('.tgz')) { res.end(entry.tar); return; }
		const { version, integrity } = entry;
		res.setHeader('Content-Type', 'application/json');
		res.end(JSON.stringify({ name, 'dist-tags': { latest: version }, versions: { [version]: {
			name, version, hasInstallScript: true, dist: { tarball: registryUrl + encodeURIComponent(name) + '.tgz', integrity }
		} } }));
	});
	await new Promise((resolve, reject) => registry.once('error', reject).listen(0, '127.0.0.1', resolve));
	const registryUrl = 'http://127.0.0.1:' + registry.address().port + '/';
	const oldRegistry = process.env.npm_config_registry;
	try {
		process.env.npm_config_registry = registryUrl;
		const shellDir = path.join(root, 'shell-only');
		await fs.mkdir(shellDir);
		if (!windows) { await fs.symlink('/bin/sh', path.join(shellDir, 'sh')); }
		process.env.PATH = windows ? path.dirname(process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe') : shellDir;
		for (const id of Object.keys(agents)) {
			if (!agents[id].npm) { continue; }
			if (installIssue(id)) {
				await assert.rejects(store.install(id), { message: installIssue(id) });
				continue;
			}
			await store.install(id);
			const launch = await store.launch(id);
			assert.equal(launch.source, 'Installed by Otrion');
			assert.equal(launch.command, process.execPath);
			const profile = agents[id];
			assert.deepEqual(launch.args.slice(1), profile.args ?? []);
			const pkg = path.join(root, 'managed', id + '-' + profile.npm.version, 'node_modules', profile.npm.package);
			assert.equal(await fs.readFile(path.join(pkg, 'install-runtime'), 'utf8'), process.execPath);
			const { env } = await store.sessionCommand(id, launch);
			assert.equal(env[profile.cli.variable], launch.cliPath);
			assert.ok(launch.cliPath.startsWith(path.join(root, 'managed', 'cli', id + '-' + profile.cli.version)));
			assert.deepEqual(await store.installedVersions(id, launch), { cli: profile.cli.version, adapter: profile.npm.version });
			await store.install(id); // already installed
		}
		const { AgentStore } = require(path.join(extension, 'out', 'agents.js'));
		const managed = path.join(root, 'managed');
		const version = agents.codex.npm.version;
		const current = path.join(managed, 'codex-' + version);
		const old = path.join(managed, 'codex-0.0.1');
		await fs.rename(current, old);
		const selection = path.join(managed, 'active-codex.json');
		const versionCLI = agents.codex.cli.version;
		await fs.writeFile(selection, JSON.stringify({ version: '0.0.1', cli: versionCLI }));
		const updates = new AgentStore(managed, {}, async () => ({ version }));
		const before = await updates.launch('codex');
		assert.deepEqual(await updates.availableUpdate('codex', before.release), { version });
		await assert.rejects(fs.access(current), { code: 'ENOENT' });
		const originalProbe = process.env.OTRION_TEST_FAIL_PROTOCOL;
		try {
			process.env.OTRION_TEST_FAIL_PROTOCOL = '1';
			await assert.rejects(updates.update('codex', version), /invalid JSON/);
			assert.equal((await updates.launch('codex')).directory, old);
		} finally {
			if (originalProbe === undefined) { delete process.env.OTRION_TEST_FAIL_PROTOCOL; }
			else { process.env.OTRION_TEST_FAIL_PROTOCOL = originalProbe; }
		}
		await Promise.all([updates.update('codex', version), updates.update('codex', version)]);
		assert.equal((await store.launch('codex')).cliPath, before.cliPath);
		await store.update('codex', '0.0.1');
		assert.equal((await updates.launch('codex')).directory, old);
		const cli = path.join(managed, 'cli', 'codex-' + versionCLI);
		const prior = path.join(managed, 'cli', 'codex-0.0.2');
		await fs.cp(cli, prior, { recursive: true });
		await assert.rejects(store.update('codex', '0.0.2', undefined, 'cli'), /could not start CLI/);
		assert.equal((await store.launch('codex')).cliPath, before.cliPath);
		await fs.writeFile(path.join(prior, 'node_modules', agents.codex.cli.package, 'package.json'), JSON.stringify({ version: '0.0.2' }));
		await store.update('codex', '0.0.2', undefined, 'cli');
		const changed = await updates.launch('codex');
		assert.equal(changed.directory, old);
		assert.equal(changed.cliVersion, '0.0.2');
		await assert.rejects(store.update('codex', '../0.0.2', undefined, 'cli'), /stable version/);
		await fs.unlink(selection);
		assert.equal((await store.launch('codex')).cliPath, undefined);
		await store.update('codex', versionCLI, undefined, 'cli');
		assert.equal((await store.launch('codex')).cliPath, before.cliPath);
		assert.equal((await store.launch('codex')).directory, current);
		await fs.access(before.args[0]);
	} finally {
		if (oldRegistry === undefined) { delete process.env.npm_config_registry; } else { process.env.npm_config_registry = oldRegistry; }
		await new Promise(resolve => registry.close(resolve));
	}
}
