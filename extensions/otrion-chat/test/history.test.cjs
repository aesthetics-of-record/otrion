/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const { registerHooks } = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');

const extension = path.resolve(process.env.OTRION_CHAT_TEST_EXTENSION ?? path.join(__dirname, '..'));

test('Session history follows workspace folders across pages, adapter errors and empty windows', async t => {
	const root = await fs.mkdtemp(path.join(os.tmpdir(), 'otrion-history-'));
	t.after(() => fs.rm(root, { recursive: true, force: true }));
	const project = path.join(root, 'project');
	const other = path.join(root, 'other');
	const empty = path.join(root, 'empty-workspace');
	await fs.mkdir(project);
	const file = fsPath => ({ scheme: 'file', fsPath });
	const workspace = {
		isTrusted: true,
		workspaceFolders: [{ uri: file(project) }, { uri: file(other) }],
		getWorkspaceFolder: ({ fsPath }) => workspace.workspaceFolders.find(({ uri }) => fsPath === uri.fsPath || fsPath.startsWith(uri.fsPath + path.sep)),
		getConfiguration: () => ({ get: (key, fallback) => key === 'codexAllowed' || fallback }),
		fs: { createDirectory: uri => fs.mkdir(uri.fsPath, { recursive: true }) },
	};
	globalThis.__otrionTestVscode = { workspace, window: {}, Uri: { file, joinPath: (uri, name) => file(path.join(uri.fsPath, name)) } };
	const hooks = registerHooks({
		resolve: (specifier, context, next) => specifier === 'vscode' ? { url: 'otrion-test:vscode', shortCircuit: true } : next(specifier, context),
		load: (url, context, next) => url === 'otrion-test:vscode'
			? { format: 'module', source: 'export const { workspace, window, Uri } = globalThis.__otrionTestVscode;', shortCircuit: true }
			: next(url, context),
	});
	t.after(() => { hooks.deregister(); delete globalThis.__otrionTestVscode; });
	const { SessionHistory } = require(path.join(extension, 'out', 'history.js'));
	const pages = [
		{ sessions: [{ sessionId: 'root', cwd: project }, { sessionId: 'sibling', cwd: project + '-copy' },
			{ sessionId: 'parent', cwd: root }, { sessionId: 'empty', cwd: empty }], nextCursor: '1' },
		{ sessions: [{ sessionId: 'nested', cwd: path.join(project, 'src') }, { sessionId: 'other', cwd: other },
			{ sessionId: 'worktree', cwd: path.join(project, '.git', 'otrion-worktrees', 'one') },
			{ sessionId: 'escaped', cwd: project + path.sep + '..' + path.sep + 'outside' }] },
	];
	const adapter = `
		const pages = JSON.parse(process.argv[1]);
		require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
			const { id, method, params } = JSON.parse(line);
			const result = method === 'initialize' ? { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {} } } } : pages[params.cursor ?? 0];
			console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
		});`;
	const command = { command: process.execPath, args: ['-e', adapter, JSON.stringify(pages)], env: process.env };
	let available = true;
	const history = new SessionHistory({ globalStorageUri: file(root), extension: { packageJSON: { version: 'test' } } },
		{ launch: async () => available && command, sessionCommand: async () => command });
	t.after(() => history.dispose());
	async function sessions() {
		await history.refresh(status => assert.equal(!!status, !available, status));
		return [...history.entries.keys()];
	}
	assert.deepEqual(await sessions(), ['codex/root', 'codex/nested', 'codex/other']);
	workspace.workspaceFolders.pop();
	available = false;
	assert.deepEqual(await sessions(), ['codex/root', 'codex/nested']);
	workspace.workspaceFolders = undefined;
	available = true;
	assert.deepEqual(await sessions(), ['codex/empty']);
});
