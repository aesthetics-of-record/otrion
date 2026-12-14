/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readdir, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { LineReader, privateDirectory } from './agentDaemon';
import type { MemberRole } from './orchestration';

/** An MCP server that an agent starts for a session, as ACP describes it. */
export interface TeamTools {
	name: string;
	command: string;
	args: string[];
	env: { name: string; value: string }[];
}

/** One tool call of a conductor, as its tools process sends it to the window. */
interface ToolRequest {
	token?: unknown;
	id?: unknown;
	session?: unknown;
	tool?: unknown;
	input?: unknown;
}

type ToolHandler = (session: string, tool: string, input: Record<string, unknown>) => Promise<string>;

const windows = process.platform === 'win32';
const maximumRequest = 4 * 1024 * 1024;

/**
 * Where conductors reach this window. A conductor's agent starts a small tools process that
 * outlives the window, so the process looks up the current address in a file for each call:
 * whichever window holds the session keeps that file up to date.
 */
export class TeamServer {
	readonly #token = randomBytes(24).toString('hex');
	#listening?: Promise<string>;
	#server?: Server;
	/** Answers of recent calls, for a tools process that asks again after losing its connection. */
	readonly #answers = new Map<string, Promise<string>>();

	/** `directory` holds one address file per conductor session. */
	constructor(private readonly directory: string, private readonly handle: ToolHandler, private readonly script = join(__dirname, 'teamMcp.js')) {}

	async #listen() {
		let address = '\\\\.\\pipe\\otrion-team-' + randomBytes(12).toString('hex');
		if (!windows) {
			const runtime = process.env.XDG_RUNTIME_DIR;
			const folder = join(runtime && isAbsolute(runtime) ? runtime : tmpdir(), 'otrion-' + process.getuid!());
			await privateDirectory(folder);
			// A window that crashed leaves its socket file behind.
			for (const name of await readdir(folder)) {
				const owner = /^team-(?<pid>\d+)-[0-9a-f]+\.sock$/.exec(name)?.groups?.pid;
				if (owner && !alive(Number(owner))) { await rm(join(folder, name), { force: true }); }
			}
			address = join(folder, 'team-' + process.pid + '-' + randomBytes(4).toString('hex') + '.sock');
			// Socket paths are limited to about 104 bytes on macOS and 108 on Linux.
			if (Buffer.byteLength(address) > 100) { throw new Error('The socket path is too long: ' + address); }
		}
		await privateDirectory(this.directory);
		const server = createServer(socket => this.#accept(socket));
		await new Promise<void>((resolve, reject) => {
			server.once('error', reject);
			server.listen(address, () => { server.off('error', reject); resolve(); });
		});
		server.on('error', () => { /* Calls fail until the window reloads. */ });
		this.#server = server;
		return address;
	}

	#accept(socket: Socket) {
		const reply = (answer: { text: string; failed?: boolean }) => {
			if (!socket.destroyed) { socket.end(JSON.stringify(answer) + '\n'); }
		};
		let received = false;
		const reader = new LineReader(line => {
			if (received) { return; }
			received = true;
			let request: ToolRequest;
			try { request = JSON.parse(line); } catch { socket.destroy(); return; }
			const { token, id, session, tool, input } = request;
			const proof = Buffer.from(typeof token === 'string' ? token : '');
			const expected = Buffer.from(this.#token);
			if (proof.length !== expected.length || !timingSafeEqual(proof, expected) || typeof session !== 'string' || typeof tool !== 'string' || typeof id !== 'string') {
				socket.destroy();
				return;
			}
			let answer = this.#answers.get(id);
			if (!answer) {
				answer = this.handle(session, tool, typeof input === 'object' && input !== null ? input as Record<string, unknown> : {});
				this.#answers.set(id, answer);
				if (this.#answers.size > 64) { this.#answers.delete(this.#answers.keys().next().value!); }
			}
			answer.then(text => reply({ text }), error => reply({ text: error.message, failed: true }));
		}, () => socket.destroy(), maximumRequest);
		socket.on('data', chunk => reader.push(chunk));
		socket.on('error', () => socket.destroy());
	}

	/** The tools of a conductor's session, for its agent to start. Also points the session's running tools process here. */
	async tools(session: string, roles: MemberRole[]): Promise<TeamTools> {
		const address = await (this.#listening ??= this.#listen());
		const file = join(this.directory, session + '.json');
		// The tools process must never read half a file.
		const draft = file + '.' + randomBytes(4).toString('hex');
		await writeFile(draft, JSON.stringify({ address, token: this.#token }), { mode: 0o600 });
		await rename(draft, file);
		// Otrion's own runtime runs the script. The variable makes Electron behave as Node.js.
		return { name: 'otrion-team', command: process.execPath, args: [this.script, file, session, roles.join(',')], env: [{ name: 'ELECTRON_RUN_AS_NODE', value: '1' }] };
	}

	/** Forgets a session that is gone. */
	forget(session: string) {
		void rm(join(this.directory, session + '.json'), { force: true }).catch(() => undefined);
	}

	dispose() {
		this.#server?.close();
		this.#server = undefined;
	}
}

function alive(pid: number) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === 'EPERM';
	}
}
