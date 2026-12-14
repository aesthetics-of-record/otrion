/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFile, chmod, lstat, mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';

/*
 * The background agent service. It owns agent processes, so they keep running while a window
 * reloads, changes workspace or closes, and hands them to the window that opens their session next.
 *
 * It relays lines between windows and agents and never interprets a conversation. A window that
 * goes away parks its agents here, together with the state its successor needs to carry on.
 * This file only uses Node built-ins, because it also runs on its own outside the extension host.
 */

/** What a session is doing, as far as someone waiting for it cares. */
export type SessionActivity = 'idle' | 'working' | 'waiting';

/** A session whose agent is running without a window. */
export interface ParkedSession {
	key: string;
	label: string;
	activity: SessionActivity;
}

/** A session the service runs. `own` sessions belong to the window that asked. */
export interface DaemonSession {
	label: string;
	activity: SessionActivity;
	parked: boolean;
	own: boolean;
}

/** What a window asks the service to watch for while an agent is parked. */
export interface ParkedWatch {
	/** The request whose response ends the turn that is running. */
	promptId?: number | string;
	/** Agent requests that wait for a window. The service declines every other request. */
	defer: string[];
	/** Requests of those kinds that the window received and left for the user to answer. */
	waiting?: (number | string)[];
	label: string;
}

export type ClientMessage =
	| { type: 'hello'; nonce: string }
	| { type: 'auth'; proof: string }
	| { type: 'spawn'; process: string; command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }
	| { type: 'write'; process: string; text: string }
	| { type: 'ack'; process: string; seq: number }
	| { type: 'report'; process: string; activity: SessionActivity; label: string }
	| { type: 'kill'; process: string }
	| ({ type: 'park'; request: number; process: string; key: string; seq: number; state: string } & ParkedWatch)
	| { type: 'claim'; request: number; key: string }
	| { type: 'parked'; request: number }
	| { type: 'status'; request: number }
	| { type: 'shutdown'; reason: string };

export type DaemonMessage =
	| { type: 'hello'; nonce: string; proof: string; build: string; pid: number }
	| { type: 'ready' }
	| { type: 'line'; process: string; seq: number; text: string }
	| { type: 'exit'; process: string; code: number | null; error?: string }
	| { type: 'reply'; request: number; result?: unknown }
	| { type: 'shutdown'; reason: string };

/** How long the service keeps things around. Tests shorten these. */
export interface DaemonTiming {
	/** How long a parked agent with nothing to do waits for a window. */
	idleMs: number;
	/** How long a parked agent may keep working or waiting for an approval. */
	busyMs: number;
	/** How long the service stays up with no window and no agent. */
	exitMs: number;
	/** How much unread agent output is kept before the agent is made to wait. */
	backlogBytes: number;
}

const defaultTiming: DaemonTiming = { idleMs: 5 * 60_000, busyMs: 24 * 3_600_000, exitMs: 30_000, backlogBytes: 64 * 1024 * 1024 };
/** One message may carry a whole transcript, or an image an agent read. */
const maximumLine = 256 * 1024 * 1024;
const windows = process.platform === 'win32';

export interface DaemonEndpoint {
	/** A Unix socket path, or a named pipe on Windows. */
	address: string;
	directory: string;
	tokenFile: string;
	logFile: string;
}

/**
 * Where the service of one Otrion profile listens. The name comes from the profile's storage
 * folder, so windows of the same profile find the same service and other profiles get their own.
 */
export function daemonEndpoint(storage: string): DaemonEndpoint {
	const name = 'agentd-' + createHash('sha256').update(storage).digest('hex').slice(0, 16);
	const directory = join(storage, 'daemon');
	let address = '\\\\.\\pipe\\otrion-' + name;
	if (!windows) {
		const runtime = process.env.XDG_RUNTIME_DIR;
		address = join(runtime && isAbsolute(runtime) ? runtime : tmpdir(), 'otrion-' + process.getuid!(), name + '.sock');
		// Socket paths are limited to about 104 bytes on macOS and 108 on Linux.
		if (Buffer.byteLength(address) > 100) { throw new Error('The socket path is too long: ' + address); }
	}
	return { address, directory, tokenFile: join(directory, 'token'), logFile: join(directory, 'daemon.log') };
}

/** Creates a folder only this user can enter, and refuses one that someone else prepared. */
export async function privateDirectory(directory: string) {
	await mkdir(directory, { recursive: true, mode: 0o700 });
	if (windows) { return; }
	const found = await lstat(directory);
	if (!found.isDirectory() || found.uid !== process.getuid!()) { throw new Error('Not a private folder: ' + directory); }
	if (found.mode & 0o077) { await chmod(directory, 0o700); }
}

/**
 * Reads the secret that windows and the service prove to each other, creating it on first use.
 * The file is in the profile, which other users of the machine cannot read.
 */
export async function daemonToken(file: string): Promise<string> {
	for (let attempt = 0; attempt < 40; attempt++) {
		try {
			const token = await readFile(file, 'utf8');
			if (/^[0-9a-f]{64}$/.test(token)) { return token; }
			// Another process is writing the token, unless the file was left damaged.
			if (attempt === 20) { await unlink(file); }
		} catch (error) {
			if (error.code !== 'ENOENT') { throw error; }
			await privateDirectory(dirname(file));
			try {
				const handle = await open(file, 'wx', 0o600);
				try { await handle.writeFile(randomBytes(32).toString('hex')); } finally { await handle.close(); }
			} catch (error) {
				if (error.code !== 'EEXIST') { throw error; }
			}
			continue;
		}
		await new Promise(resolve => setTimeout(resolve, 25));
	}
	throw new Error('Could not read the background service token.');
}

/** Proves knowledge of the token for one connection, without sending the token. */
export function daemonProof(token: string, role: 'daemon' | 'client', nonce: string) {
	return createHmac('sha256', token).update(role + ':' + nonce).digest('hex');
}

export function sameProof(expected: string, actual: unknown) {
	return typeof actual === 'string' && actual.length === expected.length && timingSafeEqual(Buffer.from(expected), Buffer.from(actual));
}

/** Identifies this build of the service. Windows replace a service from another build. */
export async function daemonBuild(script = __filename) {
	return createHash('sha256').update(await readFile(script)).digest('hex').slice(0, 16);
}

/** Splits a byte stream into lines. A character split across chunks is decoded once its line is complete. */
export class LineReader {
	#chunks: Buffer[] = [];
	#size = 0;

	constructor(private readonly onLine: (line: string) => void, private readonly onOverflow: () => void, private readonly limit = maximumLine) {}

	push(chunk: Buffer) {
		let start = 0;
		for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
			const piece = chunk.subarray(start, end);
			const line = (this.#chunks.length ? Buffer.concat([...this.#chunks, piece]) : piece).toString('utf8');
			this.#chunks = [];
			this.#size = 0;
			start = end + 1;
			this.onLine(line.endsWith('\r') ? line.slice(0, -1) : line);
		}
		if (start < chunk.length) {
			this.#chunks.push(chunk.subarray(start));
			this.#size += chunk.length - start;
			if (this.#size > this.limit) {
				this.#chunks = [];
				this.#size = 0;
				this.onOverflow();
			}
		}
	}
}

interface Client {
	readonly socket: Socket;
	/** The challenge this window has to answer, until it has. */
	challenge?: string;
	ready: boolean;
	send(message: DaemonMessage): void;
}

interface Agent {
	readonly id: string;
	readonly child: ChildProcessWithoutNullStreams;
	owner?: Client;
	label: string;
	activity: SessionActivity;
	/** The number of the last line the agent wrote. */
	seq: number;
	/** Lines that no window has confirmed handling. */
	backlog: { seq: number; text: string }[];
	backlogSize: number;
	/** The agent's output is not being read, because the backlog is full. */
	held: boolean;
	exited: boolean;
	parked?: {
		key: string;
		state: string;
		promptId?: number | string;
		defer: Set<string>;
		/** Requests of the agent that wait for a window. */
		waiting: Set<number | string>;
		since: number;
		idleSince?: number;
	};
}

/** Stops an agent and everything it started. */
function stopProcess(child: ChildProcessWithoutNullStreams) {
	const pid = child.pid;
	// Agents exit by themselves when their input ends. The signals are for those that do not.
	try { child.stdin.end(); } catch { /* The agent never started. */ }
	if (!pid || child.exitCode !== null || child.signalCode !== null) { return; }
	if (windows) {
		const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
		killer.on('error', () => child.kill());
		return;
	}
	// Agents lead their own process group, so the shells and tools they started stop with them.
	const signal = (name: NodeJS.Signals) => {
		try { process.kill(-pid, name); } catch { /* The group is gone. */ }
	};
	signal('SIGTERM');
	const force = setTimeout(() => signal('SIGKILL'), 3000);
	child.once('close', () => clearTimeout(force));
}

function activityOf(agent: Agent): SessionActivity {
	const parked = agent.parked;
	if (!parked) { return agent.activity; }
	return parked.waiting.size ? 'waiting' : parked.promptId !== undefined ? 'working' : 'idle';
}

function listen(server: Server, address: string) {
	return new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(address, () => {
			server.off('error', reject);
			resolve();
		});
	});
}

/** Whether a service already answers at an address. A socket file can outlive the service that made it. */
function answers(address: string) {
	return new Promise<boolean>(resolve => {
		const socket = connect(address);
		socket.once('connect', () => { socket.destroy(); resolve(true); });
		socket.once('error', () => resolve(false));
	});
}

/** Runs the service until it has had no window and no agent for a while, or is told to stop. */
export async function runDaemon(storage: string, timing: Partial<DaemonTiming> = {}) {
	const { idleMs, busyMs, exitMs, backlogBytes } = { ...defaultTiming, ...timing };
	const endpoint = daemonEndpoint(storage);
	await privateDirectory(endpoint.directory);
	if (!windows) { await privateDirectory(dirname(endpoint.address)); }
	try {
		if ((await stat(endpoint.logFile)).size > 512 * 1024) { await rename(endpoint.logFile, endpoint.logFile + '.1'); }
	} catch { /* There is no log yet. */ }
	// Lines are written one after another, in the order they were logged.
	let written = Promise.resolve();
	// The log never contains commands' arguments, environments or conversation content.
	const log = (message: string) => {
		const line = new Date().toISOString() + ' [' + process.pid + '] ' + message + '\n';
		written = written.then(() => appendFile(endpoint.logFile, line, { mode: 0o600 })).catch(() => { /* Logging is best effort. */ });
	};
	const token = await daemonToken(endpoint.tokenFile);
	const build = await daemonBuild();
	const clients = new Set<Client>();
	const agents = new Map<string, Agent>();
	let stopping = false;
	let exiting = false;
	let emptySince: number | undefined = Date.now();

	const server = createServer(socket => accept(socket));
	try {
		await listen(server, endpoint.address);
	} catch (error) {
		if (error.code !== 'EADDRINUSE' || await answers(endpoint.address)) {
			// Another service started first and serves this profile.
			process.exit(error.code === 'EADDRINUSE' ? 0 : 1);
		}
		if (!windows) { await unlink(endpoint.address); }
		await listen(server, endpoint.address);
	}
	let socketFile: number | undefined;
	if (!windows) {
		await chmod(endpoint.address, 0o600);
		socketFile = (await stat(endpoint.address)).ino;
	}
	log('Started (build ' + build + ').');

	async function exit(code: number) {
		if (exiting) { return; }
		exiting = true;
		for (const client of clients) { client.socket.end(); }
		let owned = windows;
		try { owned ||= (await stat(endpoint.address)).ino === socketFile; } catch { /* The socket file is gone. */ }
		// Closing removes the socket file by name, which must not hit a service that replaced this one.
		if (owned) { server.close(); }
		// Leaves time for the last messages and log lines to be written.
		setTimeout(() => process.exit(code), 200);
	}

	function shutdown(reason: string) {
		if (stopping) { return; }
		stopping = true;
		log('Stopping (' + reason + '), ' + agents.size + ' agents.');
		for (const client of clients) { client.send({ type: 'shutdown', reason }); }
		for (const agent of agents.values()) { stopProcess(agent.child); }
		// Agents that ignore the request are killed after three seconds.
		setTimeout(() => void exit(0), 4000);
		if (!agents.size) { void exit(0); }
	}

	function review() {
		const now = Date.now();
		for (const agent of agents.values()) {
			const parked = agent.parked;
			if (!parked || agent.exited) { continue; }
			const idle = parked.idleSince !== undefined && !parked.waiting.size && now - parked.idleSince > idleMs;
			if (idle || now - parked.since > busyMs) {
				log('Stopping parked agent ' + agent.id + (idle ? ' (idle).' : ' (time limit).'));
				stopProcess(agent.child);
			}
		}
		if (clients.size || agents.size) {
			emptySince = undefined;
		} else if (now - (emptySince ??= now) >= exitMs && !stopping) {
			stopping = true;
			log('Stopping (unused).');
			void exit(0);
		}
	}
	setInterval(review, Math.max(50, Math.min(5000, exitMs / 2, idleMs / 2)));

	function release(agent: Agent) {
		if (agent.held && agent.backlogSize < backlogBytes / 2) {
			agent.held = false;
			agent.child.stdout.resume();
		}
	}

	/** Reads a line of a parked agent. Returns false for a request that was declined here. */
	function observe(agent: Agent, text: string) {
		const parked = agent.parked!;
		let message;
		try { message = JSON.parse(text); } catch { return true; }
		if (typeof message?.method === 'string') {
			if (message.id !== undefined && message.id !== null) {
				if (!parked.defer.has(message.method)) {
					agent.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Client method not supported' } }) + '\n');
					return false;
				}
				parked.waiting.add(message.id);
			} else if (message.method === '$/cancel_request' && message.params?.requestId !== undefined) {
				parked.waiting.delete(message.params.requestId);
			}
		} else if (parked.promptId !== undefined && message?.id === parked.promptId) {
			parked.promptId = undefined;
			parked.waiting.clear();
			parked.idleSince = Date.now();
		}
		return true;
	}

	function receive(agent: Agent, text: string) {
		if (!text.trim()) { return; }
		const seq = ++agent.seq;
		if (agent.parked && !observe(agent, text)) { return; }
		agent.backlog.push({ seq, text });
		agent.backlogSize += text.length;
		agent.owner?.send({ type: 'line', process: agent.id, seq, text });
		if (agent.backlogSize > backlogBytes && !agent.held) {
			// The agent waits, as it would on a full pipe, until a window has read what it wrote.
			agent.held = true;
			agent.child.stdout.pause();
		}
	}

	function start(client: Client, message: Extract<ClientMessage, { type: 'spawn' }>) {
		const { process: id, command, args, cwd, env } = message;
		const fail = (error: string) => client.send({ type: 'exit', process: id, code: null, error });
		if (typeof id !== 'string' || !id || agents.has(id) || typeof command !== 'string' || !Array.isArray(args) || typeof cwd !== 'string' || !env || typeof env !== 'object') {
			fail('EINVAL');
			return;
		}
		let child: ChildProcessWithoutNullStreams;
		try {
			child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: !windows });
		} catch (error) {
			fail(error.code ?? 'EINVAL');
			return;
		}
		const agent: Agent = { id, child, owner: client, label: '', activity: 'idle', seq: 0, backlog: [], backlogSize: 0, held: false, exited: false };
		agents.set(id, agent);
		log('Agent ' + id + ' started (' + basename(command) + ', pid ' + child.pid + ').');
		const finish = (code: number | null, error?: string) => {
			if (agent.exited) { return; }
			agent.exited = true;
			agents.delete(id);
			agent.owner?.send({ type: 'exit', process: id, code, error });
			log('Agent ' + id + ' exited (' + (error ?? code ?? 'terminated') + ').');
			if (stopping && !agents.size) { void exit(0); }
		};
		const reader = new LineReader(line => receive(agent, line), () => stopProcess(child));
		child.stdout.on('data', chunk => reader.push(chunk));
		child.stderr.resume();
		child.stdin.on('error', () => { /* The agent closed its input. Its exit follows. */ });
		child.on('error', (error: NodeJS.ErrnoException) => finish(null, error.code ?? 'EIO'));
		child.on('close', code => finish(code));
	}

	function handle(client: Client, message: ClientMessage) {
		const owned = (id: unknown) => {
			const agent = typeof id === 'string' ? agents.get(id) : undefined;
			return agent?.owner === client ? agent : undefined;
		};
		const reply = (request: number, result?: unknown) => client.send({ type: 'reply', request, result });
		switch (message.type) {
			case 'spawn':
				if (!stopping) { start(client, message); }
				break;
			case 'write': {
				const agent = owned(message.process);
				if (agent && typeof message.text === 'string') { agent.child.stdin.write(message.text + '\n'); }
				break;
			}
			case 'ack': {
				const agent = owned(message.process);
				if (!agent || typeof message.seq !== 'number') { break; }
				const kept = agent.backlog.findIndex(line => line.seq > message.seq);
				for (const line of agent.backlog.splice(0, kept < 0 ? agent.backlog.length : kept)) { agent.backlogSize -= line.text.length; }
				release(agent);
				break;
			}
			case 'report': {
				const agent = owned(message.process);
				if (agent && (message.activity === 'idle' || message.activity === 'working' || message.activity === 'waiting')) {
					agent.activity = message.activity;
					agent.label = String(message.label ?? '').slice(0, 200);
				}
				break;
			}
			case 'kill': {
				const agent = owned(message.process);
				if (agent) { stopProcess(agent.child); }
				break;
			}
			case 'park': {
				const agent = owned(message.process);
				if (!agent || agent.exited || stopping || typeof message.key !== 'string' || !message.key || typeof message.state !== 'string' || typeof message.seq !== 'number') {
					reply(message.request, false);
					break;
				}
				for (const other of agents.values()) {
					if (other.parked?.key === message.key) { stopProcess(other.child); }
				}
				const busy = message.promptId !== undefined && message.promptId !== null;
				agent.owner = undefined;
				agent.label = String(message.label ?? '').slice(0, 200);
				agent.parked = {
					key: message.key, state: message.state, promptId: busy ? message.promptId : undefined,
					defer: new Set(Array.isArray(message.defer) ? message.defer : []),
					waiting: new Set(Array.isArray(message.waiting) ? message.waiting.filter(id => typeof id === 'number' || typeof id === 'string') : []),
					since: Date.now(), idleSince: busy ? undefined : Date.now(),
				};
				// Lines the window received but did not handle are read again by the next one.
				agent.backlog = agent.backlog.filter(line => line.seq > message.seq && observe(agent, line.text));
				agent.backlogSize = agent.backlog.reduce((size, line) => size + line.text.length, 0);
				log('Agent ' + agent.id + ' parked (' + activityOf(agent) + ').');
				reply(message.request, true);
				break;
			}
			case 'claim': {
				const agent = [...agents.values()].find(candidate => candidate.parked?.key === message.key && !candidate.exited);
				if (!agent || stopping) {
					reply(message.request);
					break;
				}
				const { state } = agent.parked!;
				agent.activity = activityOf(agent);
				agent.parked = undefined;
				agent.owner = client;
				log('Agent ' + agent.id + ' resumed.');
				reply(message.request, { process: agent.id, state });
				for (const line of agent.backlog) { client.send({ type: 'line', process: agent.id, seq: line.seq, text: line.text }); }
				break;
			}
			case 'parked':
				reply(message.request, [...agents.values()].flatMap((agent): ParkedSession[] =>
					agent.parked && !agent.exited ? [{ key: agent.parked.key, label: agent.label, activity: activityOf(agent) }] : []));
				break;
			case 'status':
				reply(message.request, [...agents.values()].filter(agent => !agent.exited).map((agent): DaemonSession =>
					({ label: agent.label, activity: activityOf(agent), parked: !!agent.parked, own: agent.owner === client })));
				break;
			case 'shutdown':
				shutdown(String(message.reason ?? 'requested').slice(0, 40));
				break;
		}
	}

	function accept(socket: Socket) {
		const client: Client = {
			socket, ready: false,
			send(message) {
				if (!socket.destroyed) { socket.write(JSON.stringify(message) + '\n'); }
			},
		};
		const greeting = setTimeout(() => socket.destroy(), 10_000);
		const reader = new LineReader(line => {
			let message: ClientMessage;
			try { message = JSON.parse(line); } catch { socket.destroy(); return; }
			try {
				if (client.ready) {
					handle(client, message);
				} else if (message?.type === 'hello' && typeof message.nonce === 'string' && !client.challenge) {
					client.challenge = randomBytes(16).toString('hex');
					client.send({ type: 'hello', nonce: client.challenge, proof: daemonProof(token, 'daemon', message.nonce), build, pid: process.pid });
				} else if (message?.type === 'auth' && client.challenge && sameProof(daemonProof(token, 'client', client.challenge), message.proof)) {
					clearTimeout(greeting);
					client.ready = true;
					clients.add(client);
					emptySince = undefined;
					client.send({ type: 'ready' });
				} else {
					socket.destroy();
				}
			} catch (error) {
				log('Could not handle a message: ' + error.message);
				socket.destroy();
			}
		}, () => socket.destroy());
		socket.on('data', chunk => reader.push(chunk));
		socket.on('error', () => { /* The close event follows. */ });
		socket.on('close', () => {
			clearTimeout(greeting);
			if (!clients.delete(client)) { return; }
			// A window that left without parking its agents crashed or gave up on them.
			for (const agent of agents.values()) {
				if (agent.owner === client) {
					agent.owner = undefined;
					stopProcess(agent.child);
				}
			}
		});
	}

	for (const name of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) { process.on(name, () => shutdown(name)); }
	process.on('uncaughtException', error => {
		log('Unexpected error: ' + (error.stack ?? error.message));
		shutdown('error');
	});
}

if (require.main === module) {
	const [storage, timing] = process.argv.slice(2);
	process.title = 'otrion-agentd';
	runDaemon(storage, timing ? JSON.parse(timing) : undefined).catch(() => process.exit(1));
}
