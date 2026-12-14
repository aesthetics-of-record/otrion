/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import {
	daemonBuild, daemonEndpoint, daemonProof, daemonToken, LineReader, sameProof,
	type ClientMessage, type DaemonEndpoint, type DaemonMessage, type DaemonSession, type DaemonTiming, type ParkedSession, type ParkedWatch, type SessionActivity,
} from './agentDaemon';
import { exitError, type AgentTransport } from './agentTransport';

/**
 * Decides what happens to a service that another build of Otrion left running, given the sessions
 * in it that are working or waiting for the user. Resolves to whether the service may be stopped.
 */
export type ReplaceService = (sessions: DaemonSession[]) => Promise<boolean>;

/** A request to the service, before it has the number that pairs it with its reply. */
type Unnumbered<T> = T extends { request: number } ? Omit<T, 'request'> : never;

/** Why the service stopped an agent, in words for the conversation. */
function stopError(reason?: string) {
	return new Error(reason === 'update' ? 'Otrion stopped this session to install an update.' : 'The background agent service stopped.');
}

/** An agent that runs in the background service. */
class ServiceAgent implements AgentTransport {
	readonly exited: Promise<void>;
	#exit!: () => void;
	#onLine?: (line: string) => void;
	#onClose?: (error: Error) => void;
	/** Lines that arrived before the agent had a listener. */
	#early: { seq: number; text: string }[] = [];
	#draining = false;
	#ended?: Error;
	/** The number of the last line handed to the listener. */
	#handled = 0;
	#acknowledge?: NodeJS.Timeout;
	#detached = false;
	#reported = '';

	constructor(readonly id: string, private readonly send: (message: ClientMessage) => void,
		private readonly request: (message: Unnumbered<ClientMessage>) => Promise<unknown>) {
		this.exited = new Promise(resolve => { this.#exit = resolve; });
	}

	open(onLine: (line: string) => void, onClose: (error: Error) => void) {
		this.#onLine = onLine;
		this.#onClose = onClose;
		if (this.#early.length || this.#ended) {
			this.#draining = true;
			setImmediate(() => {
				this.#draining = false;
				for (const line of this.#early.splice(0)) { this.#deliver(line.seq, line.text); }
				if (this.#ended) { this.#close(this.#ended); }
			});
		}
	}

	receive(seq: number, text: string) {
		if (this.#detached) { return; }
		if (!this.#onLine || this.#draining) { this.#early.push({ seq, text }); }
		else { this.#deliver(seq, text); }
	}

	#deliver(seq: number, text: string) {
		if (this.#detached) { return; }
		this.#handled = seq;
		this.#onLine!(text);
		// The service keeps every line until a window has handled it.
		this.#acknowledge ??= setTimeout(() => {
			this.#acknowledge = undefined;
			if (!this.#detached) { this.send({ type: 'ack', process: this.id, seq: this.#handled }); }
		}, 200);
	}

	end(error: Error) {
		this.#exit();
		if (this.#onLine && !this.#draining) { this.#close(error); }
		else { this.#ended ??= error; }
	}

	#close(error: Error) {
		if (this.#detached) { return; }
		this.#detached = true;
		clearTimeout(this.#acknowledge);
		this.#onClose?.(error);
	}

	write(line: string) {
		if (!this.#detached) { this.send({ type: 'write', process: this.id, text: line }); }
	}

	kill() {
		if (this.#detached) { return; }
		this.#detached = true;
		clearTimeout(this.#acknowledge);
		this.send({ type: 'kill', process: this.id });
	}

	report(activity: SessionActivity, label: string) {
		const report = activity + '\n' + label;
		if (this.#detached || report === this.#reported) { return; }
		this.#reported = report;
		this.send({ type: 'report', process: this.id, activity, label });
	}

	async park(key: string, state: string, watch: ParkedWatch) {
		if (this.#detached) { return false; }
		// From here on the next window handles what the agent writes.
		this.#detached = true;
		clearTimeout(this.#acknowledge);
		const kept = await this.request({ type: 'park', process: this.id, key, seq: this.#handled, state, ...watch });
		if (kept !== true) { this.send({ type: 'kill', process: this.id }); }
		return kept === true;
	}
}

/** A socket to the service that hands each line it receives to whoever handles the connection now. */
class Connection {
	handler: (line: string) => void = () => { };
	readonly closed: Promise<void>;

	constructor(readonly socket: Socket) {
		const reader = new LineReader(line => this.handler(line), () => socket.destroy());
		socket.on('data', chunk => reader.push(chunk));
		socket.on('error', () => { /* The close event follows. */ });
		this.closed = new Promise(resolve => socket.once('close', () => resolve()));
	}

	send(message: ClientMessage) {
		if (!this.socket.destroyed) { this.socket.write(JSON.stringify(message) + '\n'); }
	}
}

function dial(address: string) {
	return new Promise<Connection | undefined>(resolve => {
		const socket = connect(address);
		socket.once('connect', () => {
			socket.removeAllListeners('error');
			resolve(new Connection(socket));
		});
		socket.once('error', () => resolve(undefined));
	});
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Waits for a promise, but no longer than `ms`. */
async function settled(promise: Promise<unknown>, ms: number) {
	let timer: NodeJS.Timeout | undefined;
	await Promise.race([promise, new Promise(resolve => { timer = setTimeout(resolve, ms); })]);
	clearTimeout(timer);
}

/**
 * Checks that the other end knows the profile's token, and proves that this end does.
 * Resolves to the build of the service and the lines it sent after its greeting.
 */
function greet(connection: Connection, token: string) {
	return new Promise<{ build: string; early: string[] } | undefined>(resolve => {
		const nonce = randomBytes(16).toString('hex');
		let build: string | undefined;
		const finish = (result?: { build: string; early: string[] }) => {
			clearTimeout(timer);
			resolve(result);
		};
		const timer = setTimeout(() => finish(), 5000);
		void connection.closed.then(() => finish());
		connection.handler = line => {
			let message: DaemonMessage;
			try { message = JSON.parse(line); } catch { finish(); return; }
			if (build === undefined && message?.type === 'hello' && typeof message.nonce === 'string' && typeof message.build === 'string'
				&& sameProof(daemonProof(token, 'daemon', nonce), message.proof)) {
				build = message.build;
				connection.send({ type: 'auth', proof: daemonProof(token, 'client', message.nonce) });
			} else if (build !== undefined && message?.type === 'ready') {
				const early: string[] = [];
				connection.handler = line => early.push(line);
				finish({ build, early });
			} else {
				finish();
			}
		};
		connection.send({ type: 'hello', nonce });
	});
}

/** A window's connection to the background agent service of its profile. */
export class DaemonClient {
	readonly #agents = new Map<string, ServiceAgent>();
	readonly #replies = new Map<number, (result: unknown) => void>();
	#requests = 0;
	#closed = false;
	#reason?: string;
	/** Runs when the service says it is stopping every agent, before their connections end. */
	onShutdown?: (reason: string) => void;

	get closed() { return this.#closed; }

	private constructor(private readonly connection: Connection, early: string[]) {
		connection.handler = line => this.#receive(line);
		for (const line of early) { this.#receive(line); }
		void connection.closed.then(() => {
			this.#closed = true;
			for (const agent of this.#agents.values()) { agent.end(stopError(this.#reason)); }
			this.#agents.clear();
			for (const resolve of [...this.#replies.values()]) { resolve(undefined); }
		});
	}

	/**
	 * Connects to the service, starting it when `start` is set and it is not running.
	 * A service left by another build of Otrion cannot be used. It is stopped first, with the agents
	 * it runs, unless it has sessions in progress and `replace` decides to let them finish.
	 */
	static async open(storage: string, start: boolean, script = join(__dirname, 'agentDaemon.js'), timing?: Partial<DaemonTiming>, replace?: ReplaceService): Promise<DaemonClient | undefined> {
		let endpoint: DaemonEndpoint;
		let token: string;
		let build: string;
		try {
			endpoint = daemonEndpoint(storage);
			token = await daemonToken(endpoint.tokenFile);
			build = await daemonBuild(script);
		} catch {
			return undefined;
		}
		let launched = false;
		for (let attempt = 0; attempt < 60; attempt++) {
			const connection = await dial(endpoint.address);
			if (!connection) {
				if (!start) { return undefined; }
				if (!launched) {
					launched = true;
					const daemon = spawn(process.execPath, [script, storage, ...(timing ? [JSON.stringify(timing)] : [])], {
						// The service must not keep a workspace folder busy, or stop with this window.
						cwd: endpoint.directory, detached: true, stdio: 'ignore', windowsHide: true,
						env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
					});
					daemon.on('error', () => { /* Connecting fails below. */ });
					daemon.unref();
				}
				await wait(100);
				continue;
			}
			const greeted = await greet(connection, token);
			if (!greeted) {
				connection.socket.destroy();
				return undefined;
			}
			if (greeted.build === build) { return new DaemonClient(connection, greeted.early); }
			// Otrion was updated while that service was running.
			const outdated = new DaemonClient(connection, greeted.early);
			const running = replace ? (await outdated.sessions()).filter(session => session.activity !== 'idle') : [];
			const stop = !running.length || await replace!(running).catch(() => false);
			if (stop) { await outdated.shutdown('update'); }
			outdated.dispose();
			if (!stop || !start) { return undefined; }
			launched = false;
		}
		return undefined;
	}

	#send(message: ClientMessage) {
		if (!this.#closed) { this.connection.send(message); }
	}

	/** Asks the service something. `onReply` runs as the reply is read, before any line that follows it. */
	#request<T>(message: Unnumbered<ClientMessage>, timeout = 5000, onReply?: (result: unknown) => void) {
		if (this.#closed) { return Promise.resolve(undefined); }
		return new Promise<T | undefined>(resolve => {
			const request = ++this.#requests;
			const finish = (result: unknown) => {
				clearTimeout(timer);
				this.#replies.delete(request);
				onReply?.(result);
				resolve(result as T | undefined);
			};
			const timer = setTimeout(() => finish(undefined), timeout);
			this.#replies.set(request, finish);
			this.#send({ ...message, request });
		});
	}

	#receive(line: string) {
		let message: DaemonMessage;
		try { message = JSON.parse(line); } catch { this.connection.socket.destroy(); return; }
		switch (message?.type) {
			case 'line': this.#agents.get(message.process)?.receive(message.seq, message.text); break;
			case 'exit': {
				const agent = this.#agents.get(message.process);
				this.#agents.delete(message.process);
				agent?.end(this.#reason ? stopError(this.#reason) : exitError(message.code, message.error));
				break;
			}
			case 'reply': this.#replies.get(message.request)?.(message.result); break;
			case 'shutdown':
				this.#reason = message.reason;
				this.onShutdown?.(message.reason);
				break;
		}
	}

	#agent(id: string) {
		const agent = new ServiceAgent(id, message => this.#send(message), message => this.#request(message, 3000));
		this.#agents.set(id, agent);
		if (this.#closed) { agent.end(stopError(this.#reason)); }
		return agent;
	}

	/** Starts an agent in the service. */
	spawn(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): AgentTransport {
		const agent = this.#agent(randomUUID());
		this.#send({ type: 'spawn', process: agent.id, command, args, cwd, env });
		return agent;
	}

	/** The sessions whose agents wait for a window. */
	async parked() {
		return await this.#request<ParkedSession[]>({ type: 'parked' }) ?? [];
	}

	/** Takes over the agent that was parked for a session, with the state its last window left. */
	async claim(key: string): Promise<{ state: string; transport: AgentTransport } | undefined> {
		// The agent is registered before the reply is handled, so the lines that follow it are not lost.
		let transport: AgentTransport | undefined;
		const claimed = await this.#request<{ process: string; state: string }>({ type: 'claim', key }, 5000, result => {
			const process = (result as { process?: unknown } | undefined)?.process;
			if (typeof process === 'string') { transport = this.#agent(process); }
		});
		return claimed && transport ? { state: claimed.state, transport } : undefined;
	}

	/** Every session the service runs, for any window. */
	async sessions() {
		return await this.#request<DaemonSession[]>({ type: 'status' }) ?? [];
	}

	/** Stops the service and every agent it runs, for every window. */
	async shutdown(reason: string) {
		this.#reason ??= reason;
		this.#send({ type: 'shutdown', reason });
		await settled(this.connection.closed, 6000);
	}

	dispose() {
		this.connection.socket.destroy();
	}
}
