/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import type { ParkedWatch, SessionActivity } from './agentDaemon';

/** A line-based connection to an agent process, wherever that process runs. */
export interface AgentTransport {
	/** Starts delivering what the agent writes. Neither callback runs before this returns. */
	open(onLine: (line: string) => void, onClose: (error: Error) => void): void;
	write(line: string): void;
	/** Stops the agent. */
	kill(): void;
	/** Settles once the agent process has ended. */
	readonly exited: Promise<unknown>;
	/**
	 * Leaves the agent running without this window, for the window that opens `key` next.
	 * `state` is what that window needs to carry on. Resolves to whether the agent was kept.
	 */
	park?(key: string, state: string, watch: ParkedWatch): Promise<boolean>;
	/** Tells other windows what the session is doing. */
	report?(activity: SessionActivity, label: string): void;
}

export type AgentLauncher = (command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv) => AgentTransport;

/** The error an agent's exit is reported with. */
export function exitError(code: number | null, error?: string) {
	return new Error(error === 'ENOENT' ? 'Agent executable not found. Open Otrion Settings to install it.'
		: error ? 'Could not start the ACP agent (' + error + ').' : `ACP agent disconnected (${code ?? 'terminated'}).`);
}

/** Runs an agent as a child of this process. It stops when this process does. */
export function spawnAgent(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): AgentTransport {
	const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
	const lines = createInterface({ input: child.stdout });
	child.stderr.resume();
	let closed = false;
	return {
		exited: once(child, 'close').catch(() => undefined),
		open(onLine, onClose) {
			const close = (error: Error) => {
				if (!closed) {
					closed = true;
					onClose(error);
				}
			};
			lines.on('line', onLine);
			child.on('error', (error: NodeJS.ErrnoException) => close(exitError(null, error.code ?? error.message)));
			child.stdin.on('error', () => close(new Error('The ACP agent connection closed.')));
			child.on('close', code => close(exitError(code)));
		},
		write(line) {
			child.stdin.write(line + '\n');
		},
		kill() {
			closed = true;
			lines.close();
			child.stdin.end();
			child.kill();
		},
	};
}
