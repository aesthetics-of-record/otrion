/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { registerHooks } = require('node:module');

const out = path.join(process.env.OTRION_CHAT_TEST_EXTENSION ?? path.join(__dirname, '..'), 'out');
const { addServer, agentServers, parseAgentServers, toggleServer } = require(path.join(out, 'agentCli.js'));
const { directPlugin, combineInstalled, parsePlugins, listPlugins, changePlugin } = require(path.join(out, 'agentPlugins.js'));

function fixture(script) {
	return { command: process.execPath, args: ['-e', script, '--'], env: process.env };
}

test('MCP lists expose names and status without credentials or command lines', async () => {
	const claude = parseAgentServers('claude', [
		'Checking MCP server health…',
		'plugin:elevenlabs:elevenlabs: https://example.com?key=SECRET (HTTP) - ✔ Connected',
		'work: node server --key SECRET - ⏸ Pending approval',
		'claude.ai Docs: https://example.com - ! Needs authentication',
	].join('\n'));
	assert.deepEqual(claude.map(server => server.status), ['Connected', 'Pending approval', 'Needs auth']);
	assert.equal(claude[0].plugin, 'elevenlabs');
	assert.doesNotMatch(JSON.stringify(claude), /SECRET|example.com/);
	assert.deepEqual(parseAgentServers('antigravity', 'NAME TYPE STATUS COMMAND/URL\nalpha http enabled https://SECRET\nbeta stdio disabled echo SECRET'),
		[{ name: 'alpha', enabled: true }, { name: 'beta', enabled: false }]);
	assert.deepEqual(parseAgentServers('antigravity', 'No MCP servers configured.'), []);
	assert.equal(parseAgentServers('claude', 'unexpected output'), undefined);
	await assert.rejects(toggleServer('grok', fixture(''), process.cwd(), { name: '--all', enabled: true }), /cannot be changed/);
});

test('Installed combines contributed servers with the owning plugin and keeps independent servers separate', async () => {
	const [plugin] = await parsePlugins('claude', 'installed', JSON.stringify([
		{ id: 'audio@demo', enabled: true, mcpServers: { voice: {}, synth: {} } },
	]));
	const entries = combineInstalled('claude', [plugin], [
		{ name: 'plugin:audio:voice', plugin: 'audio', status: 'Connected' },
		{ name: 'docs', status: 'Connected' },
		{ name: 'project', status: 'Pending approval' },
	]);
	assert.equal(entries.length, 3);
	assert.deepEqual(entries[0].servers, [
		{ name: 'plugin:audio:voice', plugin: 'audio', status: 'Connected' },
		{ name: 'synth', status: 'Not checked' },
	]);
	assert.equal(entries[1].kind, 'mcp');
	assert.deepEqual(entries[1].actions, ['removeServer']);
	assert.deepEqual(entries[2].actions, []);
	const [codex] = await parsePlugins('codex', 'installed', '{"installed":[{"name":"audio","marketplaceName":"demo","enabled":true,"mcpServers":{"voice":{}}}]}');
	const merged = combineInstalled('codex', [codex], [{ name: 'voice', enabled: true }]);
	assert.equal(merged.length, 1);
	assert.deepEqual(merged[0].servers, [{ name: 'voice', enabled: true }]);
	const [shared] = combineInstalled('grok', [], [{ name: 'voice', status: 'Detected', plugin: 'audio' }]);
	assert.deepEqual(shared.actions, []);
});

test('Manual server registration is scoped, refuses credentials and cannot replace existing entries', async () => {
	const cwd = process.cwd();
	const url = 'https://example.invalid/mcp';
	const cli = fixture('const args=process.argv.slice(1); if(args.includes("list")) console.log("No MCP servers configured."); else require("node:assert/strict").deepEqual(args,["--cli","mcp","add","--scope","user","--transport","http","docs","https://example.invalid/mcp"])');
	await addServer('claude', cli, cwd, 'docs', url);
	for (const invalid of ['file:///etc/hosts', 'https://user:pass@example.org', url + '?secret=key', url + '#hash']) {
		await assert.rejects(addServer('claude', cli, cwd, 'docs', invalid), /Invalid/);
	}
	await assert.rejects(addServer('codex', cli, cwd, '--switch', url), /Invalid/);
	const existing = fixture('console.log(JSON.stringify([{name:"docs",enabled:true}]))');
	await assert.rejects(addServer('codex', existing, cwd, 'Docs', url), /already exists/);
	const [server] = combineInstalled('claude', [], [{ name: 'docs', status: 'Connected' }]);
	const remove = fixture('require("node:assert/strict").deepEqual(process.argv.slice(1),["--cli","mcp","remove","--scope","user","docs"])');
	await changePlugin('claude', remove, cwd, server, 'removeServer');
});

test('Grok isolates plugins and MCP by origin even when another agent has the same plugin name', async () => {
	const cwd = await fs.realpath(process.cwd());
	const home = path.join(cwd, 'grok-profile');
	const own = path.join(home, 'installed-plugins', 'voice');
	const local = path.join(cwd, '.grok', 'plugins', 'local');
	const claude = path.join(cwd, '.claude', 'plugins', 'voice');
	const foreign = path.join(home + '-other', 'plugins', 'shared');
	const cli = fixture('const cmd = process.argv[2]; console.log(JSON.stringify(cmd === "inspect" ? ' + JSON.stringify({
		plugins: [
			{ name: 'voice', enabled: false, path: own },
			{ name: 'voice', enabled: true, path: claude },
			{ name: 'shared', enabled: true, path: foreign },
			{ name: 'local', enabled: true, path: local },
		],
		mcpServers: [
			{ name: 'own' },
			{ name: 'inherited', target: 'SECRET', source: { type: 'plugin', plugin_name: 'voice', path: claude } },
			{ name: 'unknown', source: { type: 'plugin', plugin_name: 'voice' } },
			{ name: 'shared', source: { type: 'plugin', plugin_name: 'shared', path: foreign } },
			{ name: 'local', source: { type: 'plugin', plugin_name: 'local', path: local } },
			{ name: 'project', source: { type: 'mcpJson', path: path.join(cwd, '.mcp.json') } },
			{ name: 'other', source: { type: 'mcpJson', path: path.join(cwd, '.claude', '.mcp.json') } },
		],
	}) + ' : cmd === "mcp" ? [{name:"own", enabled:true}] : [{status:"installed",name:"voice"}]))');
	cli.args.push('grok');
	cli.env = { ...process.env, GROK_HOME: home };
	const plugins = await listPlugins('grok', cli, cwd, 'installed');
	assert.deepEqual(plugins.map(plugin => plugin.name), ['voice', 'local']);
	assert.deepEqual(plugins[0].actions, ['enable', 'update', 'uninstall']);
	assert.deepEqual(plugins[1].actions, []);
	const servers = await agentServers('grok', cli, cwd);
	assert.deepEqual(servers.map(server => server.name), ['own', 'local', 'project']);
	assert.equal(servers[1].plugin, 'local');
	assert.equal(servers[1].status, 'Detected');
	assert.doesNotMatch(JSON.stringify(servers), /SECRET/);
	await assert.rejects(toggleServer('grok', cli, cwd, servers[1]), /cannot be changed/);
});

test('Plugin inventory and marketplace entries keep provider scope and filter unsafe targets', async () => {
	assert.throws(() => directPlugin('marketplace', '--all@demo'));
	assert.throws(() => directPlugin('marketplace', 'name@../../other'));
	assert.throws(() => directPlugin('sources', 'owner/../repo'));
	const claude = await parsePlugins('claude', 'installed', JSON.stringify([
		{ id: 'x@demo', scope: 'project', enabled: true, mcpServers: { docs: { headers: { key: 'SECRET' } } } },
		{ id: 'sample@builtin', enabled: false }, { id: 'bad@demo', scope: 'managed' },
	]));
	assert.deepEqual(claude[0].servers, [{ name: 'docs', status: 'Not checked' }]);
	assert.deepEqual(claude[1].actions, ['enable']);
	assert.deepEqual(claude[2].actions, []);
	assert.doesNotMatch(JSON.stringify(claude), /SECRET/);
	const verify = args => fixture('if (process.argv.includes("list")) console.log("[]"); else if(process.argv.includes("inspect")) console.log("{}"); else require("node:assert/strict").deepEqual(process.argv.slice(1),' + JSON.stringify(args) + ')');
	await changePlugin('claude', verify(['--cli', 'plugin', 'uninstall', 'x@demo', '--scope', 'project', '--json', '--keep-data']), process.cwd(), claude[0], 'uninstall');
	await changePlugin('grok', verify(['plugin', 'install', 'demo@xAI Official', '--trust']), process.cwd(), directPlugin('marketplace', 'demo@xAI Official'), 'install');
	const entries = await parsePlugins('antigravity', 'installed', '[{"name":"demo","enabled":true}]');
	assert.deepEqual(entries[0].actions, ['disable', 'uninstall']);
	await assert.rejects(changePlugin('antigravity', fixture(''), process.cwd(), entries[0], 'update'), /Unsupported/);
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'otrion-test-inventory-'));
	try {
		await fs.mkdir(path.join(dir, '.codex-plugin'));
		await fs.mkdir(path.join(dir, 'skills', 'group', 'notes'), { recursive: true });
		await fs.mkdir(path.join(dir, 'extra', 'skills', 'search'), { recursive: true });
		await fs.writeFile(path.join(dir, 'skills', 'group', 'notes', 'SKILL.md'), '');
		await fs.writeFile(path.join(dir, 'extra', 'skills', 'search', 'SKILL.md'), '');
		await fs.writeFile(path.join(dir, '.codex-plugin', 'mcp.json'), '{"mcpServers":{"external":{"url":"SECRET"}}}');
		const data = { installed: [{ name: 'example', marketplaceName: 'demo', enabled: true, source: { path: dir } }] };
		const [entry] = await parsePlugins('codex', 'installed', JSON.stringify(data));
		assert.deepEqual(entry.components, ['Skills']);
		assert.deepEqual(entry.skills, ['notes', 'search']);
		assert.deepEqual(entry.servers, [{ name: 'external', status: 'Not checked' }]);
		assert.doesNotMatch(JSON.stringify(entry), /SECRET|otrion-test-inventory/);
	} finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('Plugin actions require workspace trust, a current catalog, and explicit confirmation', async () => {
	const hooks = registerHooks({
		resolve: (s, context, next) => s === 'vscode' ? { url: 'test-plugins:vscode', shortCircuit: true } : next(s, context),
		load: (url, context, next) => url === 'test-plugins:vscode' ? { format: 'module', shortCircuit: true,
			source: 'export const workspace = globalThis.otrionPluginWorkspace, env = {};' } : next(url, context),
	});
	globalThis.otrionPluginWorkspace = { isTrusted: true, getConfiguration: () => ({ get: () => ['antigravity'] }) };
	try {
		const { PluginManager } = require(path.join(out, 'pluginManager.js'));
		const cli = fixture('if(process.argv[1]==="mcp") console.log("No MCP servers configured."); else if(process.argv[2]==="list") console.log(JSON.stringify(Array.from({length:45},(_,i)=>({name:"item"+i,enabled:true,mcpServers:["server"+i]})))); else require("node:assert/strict").deepEqual(process.argv.slice(1),["plugin","disable","item1"])');
		cli.env = { ...process.env, HOME: path.join(out, 'empty-profile') };
		let last;
		const manager = new PluginManager({ pluginCommand: async () => cli }, { postMessage: data => { last = data.plugins; } });
		const send = value => manager.handle('antigravity', { request: 'test', page: 'installed', ...value });
		await send({});
		assert.equal(last.entries.length, 40);
		const key = last.key;
		await send({ key, offset: 40 });
		assert.equal(last.entries.length, 5);
		await send({ key, query: 'item12' });
		assert.equal(last.entries[0].index, 12);
		await send({ key, filter: 'mcp', query: 'server12' });
		assert.equal(last.count, 1);
		assert.equal(last.entries[0].owner, 'item12');
		assert.deepEqual(last.entries[0].actions, []);
		await send({ key, filter: 'mcp', offset: 40 });
		assert.equal(last.entries.length, 5);
		await send({ key, filter: 'skill', query: 'item12' });
		assert.equal(last.count, 0);
		const change = { key, operation: 'disable', index: 1, confirmed: true };
		await send({ ...change, confirmed: false });
		assert.ok(last.error);
		await send({ ...change, key: 'expired' });
		assert.ok(last.error);
		await send(change);
		assert.ok(last.changed);
		await send(change);
		assert.ok(last.error);
		globalThis.otrionPluginWorkspace.isTrusted = false;
		await send({});
		assert.ok(last.setup);
	} finally {
		hooks.deregister();
		delete globalThis.otrionPluginWorkspace;
	}
});

test('Marketplace catalogs validate origins and pin supported Cursor packages to one subdirectory', async () => {
	const { parseGoogleCatalog, readCursorCatalog, googleMarket, partnerMarket, cursorRepository } = require(path.join(out, 'pluginCatalog.js'));
	const card = (name, market) => '<article class="mp-card" data-mp-card data-plugin-id="' + name + '" data-marketplace="' + market + '"><p class="mp-card-desc">Notes &amp; docs</p></article>';
	const official = card('firebase', googleMarket);
	const google = parseGoogleCatalog(official + official + card('stripe', partnerMarket) + card('', '') + card('x', 'spoof') + card('../bad', googleMarket));
	assert.deepEqual(google.map(e => e.name), ['firebase', 'stripe']);
	assert.equal(google[1].description, 'Notes & docs');
	assert.throws(() => parseGoogleCatalog('<html></html>'));
	const cli = fixture('const args=process.argv.slice(1);if(args.includes("list")) console.log(args[0]==="mcp"?"No MCP servers configured.":"[]");else require("node:assert/strict").deepEqual(args,["plugin","install","stripe@antigravity-plugins-partners"])');
	await changePlugin('antigravity', cli, process.cwd(), google[1], 'install');
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'otrion-catalog-'));
	const rev = 'a'.repeat(40);
	try {
		const write = async (target, data) => {
			const file = path.join(dir, target);
			await fs.mkdir(path.dirname(file), { recursive: true });
			await fs.writeFile(file, JSON.stringify(data));
		};
		const plugins = ['docs', 'private', 'empty'].map(name => ({ name, source: 'third_party/' + name }));
		await write('.cursor-plugin/marketplace.json', { plugins: [...plugins, { name: 'bad', source: '../docs' }] });
		for (const { name, source } of plugins) {
			await write(source + '/.cursor-plugin/plugin.json', { name, mcpServers: name === 'empty' ? undefined : './mcp.json' });
			await write(source + '/mcp.json', { mcpServers: { docs: { type: 'http', url: 'https://example.invalid/', headers: name === 'private' ? { Authorization: 'SECRET' } : undefined } } });
		}
		const rows = await readCursorCatalog(dir, rev);
		assert.deepEqual(rows.map(row => row.actions), [['install'], [], []]);
		assert.equal(rows[0].cursorTarget, cursorRepository + '@' + rev + '#third_party/docs');
		assert.doesNotMatch(JSON.stringify(rows), /SECRET/);
		await assert.rejects(readCursorCatalog(dir, 'main'));
		await assert.rejects(changePlugin('claude', cli, process.cwd(), rows[0], 'install'), /Invalid Cursor/);
		const conflict = fixture('console.log(JSON.stringify([{name:"docs",enabled:true}]))');
		await assert.rejects(changePlugin('grok', conflict, process.cwd(), rows[0], 'install'), /conflict/);
	} finally { await fs.rm(dir, { recursive: true, force: true }); }
});

test('Independent skills are created in a single profile and existing skills are preserved', async () => {
	const { createSkill, standaloneSkills } = require(path.join(out, 'agentSkills.js'));
	const home = await fs.mkdtemp(path.join(os.tmpdir(), 'otrion-skills-'));
	const env = { HOME: home, GROK_HOME: path.join(home, 'custom-grok') };
	const cwd = path.join(home, 'workspace');
	try {
		const file = await createSkill('grok', env, 'code-review');
		assert.equal(file, path.join(env.GROK_HOME, 'skills', 'code-review', 'SKILL.md'));
		await fs.writeFile(file, 'Do not overwrite');
		await assert.rejects(createSkill('grok', env, 'code-review'));
		await assert.rejects(createSkill('grok', env, '../escape'));
		assert.equal(await fs.readFile(file, 'utf8'), 'Do not overwrite');
		assert.deepEqual((await standaloneSkills('grok', env, cwd)).map(entry => entry.name), ['code-review']);
		for (const id of ['codex', 'claude', 'antigravity']) {
			assert.deepEqual(await standaloneSkills(id, env, cwd), []);
			assert.notEqual(await createSkill(id, env, 'code-review'), file);
		}
	} finally { await fs.rm(home, { recursive: true, force: true }); }
});
