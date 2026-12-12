/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, open, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { homedir } from 'node:os';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import * as vscode from 'vscode';

import { parseAccountQuota, readClaudeQuota, readLinkedQuota } from './accountQuota';
import { AcpClient } from './acp';
import { configureAntigravityKeyProfile, installAntigravity } from './antigravity';
import { grokEnvironment, installGrok } from './grok';
import { agents, agentIds, retiredAgents, type AgentId } from './agentCatalog';
import { bundledVersion, compareVersions, components, exactRelease, isNewer, latestRelease, parseInstalledVersion, primaryComponent, type AgentComponent, type AgentRelease, type AgentVersion } from './agentUpdates';
export { agents, isAgent, type AgentId } from './agentCatalog';

export function agentLocation() {
	if (vscode.env.remoteName === 'dev-container') { return 'in this container'; }
	return vscode.env.remoteAuthority ? 'on the SSH host' : 'on this computer';
}

function originalAgent(id: AgentId) { return id === 'codex' || id === 'claude'; }

export function supportsKey(id: AgentId) { return originalAgent(id) || !!agents[id].keyEnv; }

export function installIssue(id: AgentId) {
	if (id === 'grok' && process.platform === 'linux') {
		const report = process.report.getReport() as { header: { glibcVersionRuntime?: string } };
		if (!report.header.glibcVersionRuntime) { return 'Grok Build requires a glibc-based Linux host.'; }
	}
	const platforms = agents[id].platforms;
	const host = process.platform + '-' + process.arch;
	return platforms && !platforms.includes(host) ? 'The provider does not publish a binary for ' + host + '.' : undefined;
}

export function allowed(id: AgentId): boolean {
	const config = vscode.workspace.getConfiguration('otrion.chat');
	return originalAgent(id) ? config.get(id + 'Allowed', false) : config.get<string[]>('enabledAgents', []).includes(id);
}

export function configuredPath(id: AgentId) {
	const config = vscode.workspace.getConfiguration('otrion.chat');
	return originalAgent(id) ? config.get<string>(id + 'AcpPath') : config.get<Record<string, string>>('agentPaths', {})[id];
}

export async function setAllowed(id: AgentId, enabled: boolean) {
	const config = vscode.workspace.getConfiguration('otrion.chat');
	if (originalAgent(id)) { return config.update(id + 'Allowed', enabled, vscode.ConfigurationTarget.Global); }
	const ids = new Set(config.get<string[]>('enabledAgents', []));
	if (enabled) { ids.add(id); } else { ids.delete(id); }
	await config.update('enabledAgents', [...ids], vscode.ConfigurationTarget.Global);
}

async function fileExists(file: string, mode = constants.F_OK) {
	try {
		await access(file, mode);
		return (await stat(file)).isFile();
	} catch { return false; }
}

async function executable(name: string) {
	const candidates = path.isAbsolute(name) ? [name] : pathDirectories()
		.map(dir => path.join(dir, process.platform === 'win32' && !path.extname(name) ? name + '.exe' : name));
	for (const file of candidates) {
		if (await fileExists(file, constants.X_OK)) { return file; }
	}
	return undefined;
}

function pathDirectories() {
	return (process.env.PATH ?? '').split(path.delimiter)
		.map(dir => process.platform === 'win32' ? dir.replace(/^"(.*)"$/, '$1') : dir)
		.filter(dir => path.isAbsolute(dir));
}

interface Command {
	command: string;
	args: string[];
}

// The SSH extension host is forked by the copy of Node shipped in the Otrion server.
function remoteRuntimePath(): NodeJS.ProcessEnv {
	const key = process.platform === 'win32' ? Object.keys(process.env).find(name => name.toUpperCase() === 'PATH') ?? 'Path' : 'PATH';
	return { [key]: [path.dirname(process.execPath), process.env[key]].filter(Boolean).join(path.delimiter) };
}

async function resolveCommand(name: string, npmPackage?: string, entryPoint?: string): Promise<Command | undefined> {
	const extension = path.extname(name).toLowerCase();
	if (path.isAbsolute(name) && ['.js', '.cjs', '.mjs'].includes(extension) && await fileExists(name)) {
		return packageCommand(name, !!vscode.env.remoteAuthority);
	}
	if (process.platform !== 'win32' || !extension || extension === '.exe') {
		const command = await executable(name);
		if (command) { return { command, args: [] }; }
	}
	if (process.platform !== 'win32') { return undefined; }

	if (npmPackage && entryPoint && (!extension || extension === '.cmd')) {
		// npm's Windows launchers are shell scripts. Run the installed package entry directly.
		const shim = await executable(extension ? name : name + '.cmd');
		if (shim) {
			const entry = path.join(path.dirname(shim), 'node_modules', npmPackage, entryPoint);
			if (await fileExists(entry)) { return packageCommand(entry, !!vscode.env.remoteAuthority); }
		}
	}
	return undefined;
}

// npm bins can be JS entry points, platform executables, or POSIX launch scripts.
async function packageCommand(entry: string, remote: boolean): Promise<Command | undefined> {
	let js = /\.[cm]?js$/i.test(entry);
	if (!js) {
		const file = await open(entry, 'r');
		try {
			const header = Buffer.alloc(256);
			await file.read(header);
			js = /^#![^\n]*\bnode\b/.test(header.toString());
		} finally { await file.close(); }
	}
	if (!js) { return { command: entry, args: [] }; }
	const node = remote ? process.execPath : await executable('node');
	return node ? { command: node, args: [entry] } : undefined;
}

async function localNpmCommand(node: string): Promise<Command | undefined> {
	if (process.platform !== 'win32') {
		const command = await executable('npm');
		return command ? { command, args: [] } : undefined;
	}
	// The npm installation can be on a different PATH entry from node.exe.
	for (const dir of new Set([path.dirname(node), ...pathDirectories()])) {
		const cli = path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
		if (await fileExists(cli)) { return { command: node, args: [cli] }; }
	}
	return undefined;
}

/** A managed install directory of an agent Otrion no longer offers, or of Grok Build before 2.0. */
function retiredInstall(name: string) {
	if (Object.keys(retiredAgents).some(id => name.startsWith(id + '-'))) { return true; }
	return /^grok-\d/.test(name) && !parseInstalledVersion('grok', name.slice('grok-'.length));
}

export class AgentStore {
	constructor(private readonly root: string, private readonly secrets: vscode.SecretStorage, private readonly lookupRelease = (id: AgentId, part: AgentComponent) => latestRelease(id, fetch, part)) {}

	private authKey(id: string) {
		// SecretStorage belongs to the client even when the adapter runs on a remote host.
		const authority = vscode.env.remoteAuthority;
		return authority ? 'agent-auth.remote.' + authority + '.' + id : 'agent-auth.' + id;
	}

	onAuthChange(listener: (id: AgentId) => void) {
		return this.secrets.onDidChange(({ key }) => {
			for (const id of agentIds) {
				if (key === this.authKey(id)) { listener(id); }
			}
		});
	}

	private async credentials(id: AgentId): Promise<{ mode: 'cli' | 'key'; key?: string }> {
		if (!supportsKey(id)) { return { mode: 'cli' }; }
		const saved = await this.secrets.get(this.authKey(id));
		return saved ? JSON.parse(saved) : { mode: 'cli' };
	}

	async authChoice(id: AgentId) {
		const { mode, key } = await this.credentials(id);
		return { mode, hasKey: !!key };
	}

	async changeAuth(id: AgentId, action: 'cli' | 'key' | 'replaceKey' | 'removeKey') {
		if (!supportsKey(id)) { return; }
		const auth = await this.credentials(id);
		if (action === 'cli') {
			auth.mode = 'cli';
		} else if (action === 'removeKey') {
			delete auth.key;
		} else {
			if (!auth.key || action === 'replaceKey') {
				const provider = id === 'codex' ? 'OpenAI' : id === 'claude' ? 'Anthropic' : agents[id].name;
				const key = await vscode.window.showInputBox({
					title: provider + ' API key', password: true, ignoreFocusOut: true,
					prompt: 'Store your key in Otrion’s protected credential storage.',
					validateInput: value => /^\S+$/.test(value.trim()) ? undefined : 'Enter an API key without spaces.'
				});
				if (!key?.trim()) { return; }
				auth.key = key.trim();
			}
			auth.mode = 'key';
		}
		await this.secrets.store(this.authKey(id), JSON.stringify(auth));
	}

	/**
	 * Forgets the saved keys and deletes the managed installs of agents Otrion no longer offers.
	 * A Cursor API key does not work with Grok Build, so it is not carried over.
	 */
	async removeRetired() {
		await Promise.all(Object.keys(retiredAgents).map(id => this.secrets.delete(this.authKey(id))));
		let dirs;
		try { dirs = await readdir(this.root, { withFileTypes: true }); }
		catch (error) { if (error.code === 'ENOENT') { return; } throw error; }
		await Promise.all(dirs.filter(dir => dir.isDirectory() && retiredInstall(dir.name))
			.map(dir => rm(path.join(this.root, dir.name), { recursive: true, force: true, maxRetries: 5 })));
	}

	/** Run plugin management with the selected CLI and profile, without copying any saved API key. */
	async pluginCommand(id: AgentId) {
		const launch = await this.launch(id);
		if (!launch) { return; }
		const env = { ...process.env, ...launch.env };
		const key = (await this.authChoice(id)).mode === 'key';
		if (key && id === 'grok') { env.GROK_HOME = path.join(this.root, 'grok-api-key'); }
		const terminalEnv = id === 'grok' ? { ...launch.env, GROK_HOME: env.GROK_HOME } : launch.env;
		return { command: launch.command, args: launch.baseArgs, env, terminalEnv, key };
	}

	async sessionCommand(id: AgentId, launch: Command & { env?: NodeJS.ProcessEnv }) {
		const { mode, key } = await this.credentials(id);
		const env = { ...process.env, ...launch.env };
		const args = [...launch.args];
		const command = { command: launch.command, args, env };
		if (mode === 'cli') { return command; }
		if (!key) { throw new Error('Add an API key or choose CLI account in Otrion Settings.'); }
		const keyEnv = agents[id].keyEnv;
		if (keyEnv) {
			env[keyEnv] = key;
			if (id === 'antigravity') {
				args.push('--app-data-dir', await configureAntigravityKeyProfile(this.root));
				delete env.GOOGLE_GEMINI_BASE_URL;
				delete env.AGY_ADC_AUTH;
			} else if (id === 'grok') {
				env.GROK_HOME = path.join(this.root, 'grok-api-key');
			}
			return command;
		}
		if (id === 'claude') {
			for (const name of ['ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY']) { delete env[name]; }
			env.ANTHROPIC_BASE_URL = 'https://api.anthropic.com';
			env.ANTHROPIC_API_KEY = key;
		} else if (id === 'codex') {
			// Use the adapter's session provider override to preserve the CLI's saved account.
			const provider = 'otrion_openai';
			let config;
			try { config = env.CODEX_CONFIG ? JSON.parse(env.CODEX_CONFIG) : {}; }
			catch { throw new Error('CODEX_CONFIG must contain a valid JSON object.'); }
			if (!config || typeof config !== 'object' || Array.isArray(config)) { throw new Error('CODEX_CONFIG must contain a JSON object.'); }
			delete env.DEFAULT_AUTH_REQUEST;
			env.MODEL_PROVIDER = provider;
			env.OTRION_OPENAI_API_KEY = key;
			env.CODEX_CONFIG = JSON.stringify({ ...config, model_provider: provider, model_providers: {
				...config.model_providers, [provider]: { name: 'OpenAI', base_url: 'https://api.openai.com/v1', wire_api: 'responses', env_key: 'OTRION_OPENAI_API_KEY' }
			} });
		}
		return command;
	}

	private installation(id: AgentId, release: AgentVersion) {
		const npm = agents[id].npm;
		const directory = path.join(this.root, id + '-' + release.version);
		const entry = npm ? path.join('node_modules', npm.package, npm.entry) : agents[id].binary + (process.platform === 'win32' ? '.exe' : '');
		return { directory, entry, release };
	}

	private cliDirectory(id: AgentId, version: string) {
		return path.join(this.root, 'cli', id + '-' + version);
	}

	private async cliExecutable(id: AgentId, directory: string) {
		const pkg = path.join(directory, 'node_modules', agents[id].cli!.package);
		if (id === 'claude') {
			// Current packages install a native executable on every OS. Earlier ones shipped cli.js.
			return await executable(path.join(pkg, 'bin', 'claude.exe')) ?? await executable(path.join(pkg, 'cli.js'));
		}
		// Prefer the native binary so the adapter can spawn it directly, including on Windows.
		const binary = process.platform === 'win32' ? 'codex.exe' : 'codex';
		for (const base of [pkg + '-' + process.platform + '-' + process.arch, pkg]) {
			const vendor = path.join(base, 'vendor');
			for (const target of await readdir(vendor).catch(() => [])) {
				for (const folder of ['bin', 'codex']) {
					const file = await executable(path.join(vendor, target, folder, binary));
					if (file) { return file; }
				}
			}
		}
		return executable(path.join(pkg, 'bin', 'codex.js'));
	}

	async cachedVersions(id: AgentId, part: AgentComponent) {
		const separate = part === 'cli' && !!agents[id].cli;
		let dirs;
		try { dirs = await readdir(separate ? path.join(this.root, 'cli') : this.root, { withFileTypes: true }); }
		catch (error) { if (error.code === 'ENOENT') { return []; } throw error; }
		const prefix = id + '-';
		const candidates = await Promise.all(dirs.map(async dir => {
			if (!dir.isDirectory() || !dir.name.startsWith(prefix)) { return undefined; }
			const release = parseInstalledVersion(id, dir.name.slice(prefix.length));
			if (!release) { return undefined; }
			if (separate) { return await this.cliExecutable(id, this.cliDirectory(id, release.version)) ? release : undefined; }
			const install = this.installation(id, release);
			return await fileExists(path.join(install.directory, install.entry)) ? release : undefined;
		}));
		return candidates.filter(item => !!item).sort((a, b) => compareVersions(b, a)).map(item => item.version);
	}

	private selectionFile(id: AgentId) { return path.join(this.root, 'active-' + id + '.json'); }

	private async installed(id: AgentId) {
		let selection: { version: string; cli?: string } | undefined;
		try { selection = JSON.parse(await readFile(this.selectionFile(id), 'utf8')); }
		catch (error) {
			if (error instanceof SyntaxError) { return undefined; }
			if (error.code !== 'ENOENT') { throw error; }
		}
		// Pre-selection installs used the highest available adapter or native CLI.
		const version = selection ? selection.version : (await this.cachedVersions(id, primaryComponent(id)))[0];
		if (!version) { return undefined; }
		const release = typeof version === 'string' && parseInstalledVersion(id, version);
		if (!release) { return undefined; }
		const install = this.installation(id, release);
		if (!await fileExists(path.join(install.directory, install.entry))) { return undefined; }
		const cliVersion = selection?.cli;
		if (cliVersion === undefined) { return { ...install, cliVersion, cliPath: undefined }; }
		if (!agents[id].cli || typeof cliVersion !== 'string' || !parseInstalledVersion(id, cliVersion)) { return undefined; }
		const cliPath = await this.cliExecutable(id, this.cliDirectory(id, cliVersion));
		return cliPath ? { ...install, cliVersion, cliPath } : undefined;
	}

	async isInstalled(id: AgentId) { return !!await this.installed(id); }

	private readonly releases = new Map<string, { until: number; result: Promise<AgentRelease> }>();

	async latest(id: AgentId, part: AgentComponent, force = false) {
		const key = id + '.' + part;
		let cached = this.releases.get(key);
		if (force || !cached || cached.until <= Date.now()) {
			const result = this.lookupRelease(id, part);
			cached = { result, until: Date.now() + 3_600_000 };
			this.releases.set(key, cached);
			const entry = cached;
			void result.catch(() => { entry.until = Date.now() + 60_000; });
		}
		return cached.result;
	}

	async availableUpdate(id: AgentId, current: AgentVersion, force = false, part = primaryComponent(id)) {
		const next = await this.latest(id, part, force);
		return isNewer(next, current) ? next : undefined;
	}

	async launch(id: AgentId) {
		const setting = configuredPath(id) || agents[id].binary;
		const install = setting === agents[id].binary ? await this.installed(id) : undefined;
		return this.resolveLaunch(id, setting, install);
	}

	private async resolveLaunch(id: AgentId, setting: string, install?: { directory: string; entry: string; release: AgentVersion; cliVersion?: string; cliPath?: string }) {
		const agent = agents[id];
		const remote = !!vscode.env.remoteAuthority;
		const env: NodeJS.ProcessEnv = { ...(remote ? remoteRuntimePath() : {}), ...agent.env };
		let base: Command | undefined;
		const cliVersion = install?.cliVersion;
		let cliPath: string | undefined;
		if (install) {
			if (cliVersion && agent.cli) {
				cliPath = install.cliPath ?? await this.cliExecutable(id, this.cliDirectory(id, cliVersion));
				if (!cliPath) { return undefined; }
				env[agent.cli.variable] = cliPath;
				if (id === 'claude') { env.DISABLE_AUTOUPDATER = '1'; }
			}
			base = await this.managedCommand(id, install.directory, install.entry, remote, env);
		} else {
			base = await resolveCommand(setting, agent.npm?.package, agent.npm?.entry);
			// The official installers keep these CLIs outside the default GUI PATH.
			if (!base && id === 'antigravity' && setting === agent.binary) {
				const installedPath = process.platform === 'win32'
					? path.join(process.env.LOCALAPPDATA || path.join(homedir(), 'AppData', 'Local'), 'agy', 'bin', 'agy.exe')
					: path.join(homedir(), '.local', 'bin', 'agy');
				base = await resolveCommand(installedPath);
			}
			if (!base && id === 'grok' && setting === agent.binary) {
				base = await resolveCommand(path.join(homedir(), '.grok', 'bin', process.platform === 'win32' ? 'grok.exe' : 'grok'));
			}
		}
		if (!base) { return undefined; }
		if (id === 'grok') { Object.assign(env, await grokEnvironment(this.root)); }
		return { ...base, baseArgs: base.args, args: [...base.args, ...(agent.args ?? [])], env,
			cliPath, cliVersion, release: install?.release, directory: install?.directory, source: install ? 'Installed by Otrion' : 'External installation' };
	}

	private async managedCommand(id: AgentId, directory: string, relativeEntry: string, remote: boolean, env: NodeJS.ProcessEnv) {
		const base = await packageCommand(path.join(directory, relativeEntry), remote);
		// Otrion updates the agents it installs. Their own updaters would replace the pinned release mid-session.
		if (id === 'grok' && base) { base.args.push('--no-auto-update'); }
		if (id === 'antigravity') { env.AGY_CLI_DISABLE_AUTO_UPDATE = '1'; }
		return base;
	}

	async installedVersions(id: AgentId, launch: NonNullable<Awaited<ReturnType<AgentStore['launch']>>>) {
		const readVersion = async (...args: string[]) => {
			if (!vscode.workspace.isTrusted) { return undefined; }
			try {
				const { stdout } = await promisify(execFile)(launch.command, [...launch.baseArgs, ...args], {
					cwd: homedir(), env: { ...process.env, ...launch.env }, timeout: 5000, maxBuffer: 65536, windowsHide: true,
				});
				return stdout.trim().match(/^(?:[^\s]+\s+)?v?(?<version>\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?)(?=\s|$)/)?.groups?.version;
			} catch { return undefined; }
		};
		const installed = launch.release?.version;
		if (!originalAgent(id)) { return { cli: installed ?? await readVersion('--version') }; }
		// codex-acp handles --version itself, even after "cli". -V reaches the selected Codex binary.
		const [cli, adapter] = await Promise.all([
			id === 'codex' ? readVersion('cli', '-V') : readVersion('--cli', '--version'),
			installed ?? readVersion('--version'),
		]);
		return { cli, adapter };
	}

	private async authCommand(id: AgentId, launch: NonNullable<Awaited<ReturnType<AgentStore['launch']>>>) {
		if (id === 'claude') { return { command: launch.command, args: [...launch.args, '--cli', 'auth'] }; }
		if (launch.cliPath) {
			const cli = await packageCommand(launch.cliPath, !!vscode.env.remoteAuthority);
			if (!cli) { throw new Error('Cannot launch the selected Codex CLI.'); }
			return { command: cli.command, args: [...cli.args, 'login'] };
		}
		if (launch.args.length) {
			try {
				const cli = createRequire(launch.args[0]).resolve('@openai/codex/bin/codex.js');
				return { command: launch.command, args: [cli, 'login'] };
			} catch (error) {
				if (error.code !== 'MODULE_NOT_FOUND') { throw error; }
			}
		}
		const cli = await resolveCommand('codex', '@openai/codex', 'bin/codex.js');
		if (!cli) { throw new Error('Install the Codex CLI or the Otrion-managed adapter.'); }
		return { command: cli.command, args: [...cli.args, 'login'] };
	}

	async accountQuota(id: AgentId, signal: AbortSignal) {
		if (!vscode.workspace.isTrusted || !allowed(id)) { return; }
		const linked = vscode.workspace.getConfiguration('otrion.chat').get<Record<string, string>>('usageProviders')?.[id];
		if (linked) { return readLinkedQuota(linked, signal); }
		if (id === 'antigravity') { return; }
		const launch = await this.launch(id);
		if (!launch || signal.aborted) { return; }
		if ((await this.credentials(id)).mode === 'key') { return; }
		const env = { ...process.env, ...launch.env };
		signal.throwIfAborted();
		if (id === 'claude') { return readClaudeQuota({ ...launch, env }, signal); }
		const args = id === 'codex' ? [...launch.baseArgs, 'cli', 'app-server'] : launch.args;
		const probe = new AcpClient(id, launch.command, args, homedir(), env, () => {});
		const close = () => probe.dispose();
		signal.addEventListener('abort', close, { once: true });
		try {
			return id === 'codex' ? await probe.readCodexQuota(vscode.version) : parseAccountQuota('grok', await probe.readGrokBilling(vscode.version));
		} finally { signal.removeEventListener('abort', close); close(); }
	}

	async authStatus(id: AgentId, launch: NonNullable<Awaited<ReturnType<AgentStore['launch']>>>) {
		if (!vscode.workspace.isTrusted) { return 'Unknown'; }
		if (!originalAgent(id)) {
			const client = new AcpClient(id, launch.command, launch.args, homedir(), { ...process.env, ...launch.env }, () => {});
			try { return await client.accountStatus(vscode.version); } finally { client.dispose(); }
		}
		let output: string;
		try {
			const cli = await this.authCommand(id, launch);
			const args = [...cli.args, 'status'];
			if (id === 'claude') { args.push('--json'); }
			const result = await promisify(execFile)(cli.command, args, { cwd: homedir(), env: { ...process.env, ...launch.env }, timeout: 5000, maxBuffer: 65536, windowsHide: true });
			output = id === 'claude' ? result.stdout : result.stdout + result.stderr;
		} catch (error) {
			if (error.code !== 1) { return 'Unknown'; }
			output = id === 'claude' ? error.stdout ?? '' : (error.stdout ?? '') + (error.stderr ?? '');
		}
		if (id === 'codex') {
			if (/not logged in/i.test(output)) { return 'Signed out'; }
			return /logged in/i.test(output) ? 'Signed in' : 'Unknown';
		}
		try {
			const { loggedIn } = JSON.parse(output);
			return loggedIn === true ? 'Signed in' : loggedIn === false ? 'Signed out' : 'Unknown';
		} catch { return 'Unknown'; }
	}

	async signIn(id: AgentId) {
		const launch = await this.launch(id);
		if (!launch || !allowed(id)) { throw new Error('Install and allow this agent first.'); }
		let shellPath = launch.command;
		let args: string[];
		if (originalAgent(id)) {
			const cli = await this.authCommand(id, launch);
			shellPath = cli.command;
			args = [...cli.args];
			if (id === 'claude') { args.push('login'); }
			else if (vscode.env.remoteName) { args.push('--device-auth'); }
		} else {
			if (!vscode.workspace.isTrusted) { throw new Error('Enable the agent in a trusted workspace to sign in.'); }
			args = [...launch.baseArgs, ...agents[id].loginArgs!];
			if (id === 'grok' && vscode.env.remoteAuthority) { args.push('--device-auth'); }
		}
		const terminal = vscode.window.createTerminal({ name: agents[id].name + ' Sign In', shellPath, shellArgs: args, env: launch.env, cwd: vscode.Uri.file(homedir()) });
		terminal.show();
		return terminal;
	}

	private async installNpm(packageName: string, staging: string, release: AgentVersion) {
		const remote = !!vscode.env.remoteAuthority;
		let npm: Command | undefined;
		if (remote) {
			const cli = path.join(vscode.env.appRoot, 'agent-tools', 'npm', 'bin', 'npm-cli.js');
			if (!await fileExists(cli)) {
				throw new Error('The agent installer is missing from the Otrion server. Update Otrion and reconnect to this host.');
			}
			npm = { command: process.execPath, args: [cli] };
		} else {
			const node = await executable('node');
			npm = node ? await localNpmCommand(node) : undefined;
			if (!npm) { throw new Error('Install Node.js and npm, then restart Otrion.'); }
		}
		const args = [...npm.args, 'install', '--prefix', staging, '--global=false', '--include=optional', '--no-save', '--no-package-lock', '--no-audit', '--no-fund'];
		if (remote) { args.push('--cache', path.join(this.root, 'npm-cache')); }
		args.push(packageName + '@' + release.version);
		const env = { ...process.env, ...(remote ? remoteRuntimePath() : {}) };
		try {
			await promisify(execFile)(npm.command, args, { cwd: staging, env, timeout: 300_000, windowsHide: true });
		} catch (error) {
			const reason = String(error.stderr).match(/(?:error|ERR!) code (\w+)/i)?.[1];
			if (reason === 'ETARGET' || reason === 'E404') { throw new Error(packageName + ' ' + release.version + ' is unavailable from this npm registry.'); }
			throw new Error('Could not install ' + packageName + ' ' + release.version + (reason ? ' (' + reason + ')' : '') + '. Check npm and try again.', { cause: error });
		}
	}

	async install(id: AgentId, progress?: (percent: number) => void, requested: Partial<Record<AgentComponent, string>> = {}) {
		if (await this.isInstalled(id)) { return; }
		await this.activate(id, requested, progress);
	}

	async update(id: AgentId, target: string, progress?: (percent: number) => void, part = primaryComponent(id)) {
		if (!components(id).includes(part) || !parseInstalledVersion(id, target)) { throw new Error('Enter a supported stable version such as 1.2.3.'); }
		const launch = await this.launch(id);
		if (!vscode.workspace.isTrusted || !launch?.release) { throw new Error('Updates require an Otrion-managed agent in a trusted workspace.'); }
		const primary = primaryComponent(id);
		if ((part === primary ? launch.release.version : launch.cliVersion) === target) { return; }
		const requested = { [primary]: launch.release.version, [part]: target };
		if (part === 'adapter') {
			// Split legacy installs without silently changing their CLI on an adapter update.
			const version = launch.cliVersion ?? (await this.installedVersions(id, launch)).cli;
			if (!version || !parseInstalledVersion(id, version)) { throw new Error('Choose a separate CLI version first.'); }
			requested.cli = version;
		}
		await this.activate(id, requested, progress);
	}

	private async resolveRelease(id: AgentId, part: AgentComponent, version?: string): Promise<AgentRelease> {
		if (version === undefined) { return this.latest(id, part).catch(() => bundledVersion(id, part)); }
		if (!parseInstalledVersion(id, version)) { throw new Error('Enter a supported stable version such as 1.2.3.'); }
		if (agents[id].npm || (await this.cachedVersions(id, part)).includes(version)) { return { version }; }
		const latest = await this.latest(id, part).catch(() => undefined);
		return latest?.version === version ? latest : exactRelease(id, part, version);
	}

	private async stage(directory: string, prepare: (staging: string) => Promise<void>, ready: () => Promise<boolean>) {
		if (await ready()) { return false; }
		await mkdir(path.dirname(directory), { recursive: true });
		const staging = await mkdtemp(directory + '-install-');
		try {
			await prepare(staging);
			try { await rename(staging, directory); return true; }
			catch (error) {
				// Another window can finish the same install first.
				if (!await ready()) { throw error; }
				return false;
			}
		} finally {
			await rm(staging, { recursive: true, force: true, maxRetries: 5 });
		}
	}

	private async activate(id: AgentId, requested: Partial<Record<AgentComponent, string>>, progress?: (percent: number) => void) {
		const agent = agents[id];
		const issue = installIssue(id);
		if (issue) { throw new Error(issue); }
		if (!vscode.workspace.isTrusted) { throw new Error('Trust this workspace to install agents.'); }
		const setting = configuredPath(id);
		if (setting && setting !== agent.binary) { throw new Error('Clear the external executable setting to manage versions in Otrion.'); }
		const part = primaryComponent(id);
		const [release, cli] = await Promise.all([
			this.resolveRelease(id, part, requested[part]),
			agent.cli ? this.resolveRelease(id, 'cli', requested.cli) : undefined,
		]);
		progress?.(10);
		if (cli && agent.cli) {
			const directory = this.cliDirectory(id, cli.version);
			const pkg = agent.cli.package;
			await this.stage(directory, async staging => {
				await this.installNpm(pkg, staging, cli);
				if (!await this.cliExecutable(id, staging)) { throw new Error('The selected CLI has no executable for this host.'); }
			}, async () => !!await this.cliExecutable(id, directory));
		}
		const install = this.installation(id, release);
		const verify = async (directory: string) => {
			progress?.(80);
			const launch = await this.resolveLaunch(id, agent.binary, { ...install, directory, cliVersion: cli?.version });
			if (!launch) { throw new Error('The selected agent could not be launched.'); }
			if (cli) {
				const actual = (await this.installedVersions(id, launch)).cli;
				if (actual !== cli.version) {
					throw new Error('ACP adapter ' + release.version + ' could not start CLI ' + cli.version + (actual ? ' (reported ' + actual + ')' : '') + '. Choose another version.');
				}
			}
			const client = new AcpClient(id, launch.command, launch.args, homedir(), { ...process.env, ...launch.env }, () => {});
			await client.checkProtocol(vscode.version);
		};
		progress?.(cli ? 50 : 20);
		const verified = await this.stage(install.directory, async staging => {
			const downloaded = (fraction: number) => progress?.(20 + Math.floor(fraction * 55));
			if (agent.npm) { await this.installNpm(agent.npm.package, staging, release); }
			else if (id === 'grok') { await installGrok(staging, fetch, release.archive, downloaded); }
			else { await installAntigravity(staging, fetch, release.archive, downloaded); }
			if (!await fileExists(path.join(staging, install.entry))) { throw new Error('The selected release has no ACP entry point.'); }
			await verify(staging);
		}, () => fileExists(path.join(install.directory, install.entry)));
		if (!verified) { await verify(install.directory); }

		// Publish the pair in one rename. Running sessions retain their original executable paths.
		const active = this.selectionFile(id);
		const temp = active + '.' + randomUUID();
		try {
			await writeFile(temp, JSON.stringify({ version: release.version, cli: cli?.version }));
			await rename(temp, active);
		} finally { await rm(temp, { force: true }); }
		progress?.(100);
	}
}
