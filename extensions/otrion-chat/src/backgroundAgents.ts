/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import * as vscode from 'vscode';
import type { DaemonSession } from './agentDaemon';
import { DaemonClient, type ReplaceService } from './daemonClient';
import type { AgentLauncher } from './agentTransport';

/**
 * How long after the service stopped for an update agents stay out of it. Otrion closes well within
 * this time. If something else kept it open, sessions go back to running in the background.
 */
const updateGraceMs = 120_000;

/** What to do with a service that another version of Otrion left running sessions in. */
const enum Outdated {
	/** Ask the user, once for this window. */
	Ask,
	/** Leave it alone. */
	Keep,
	/** Stop it. */
	Stop,
}

/**
 * This window's link to the background agent service, which keeps agents running while the
 * window reloads or closes. Without the service, agents run in the window and stop with it.
 */
export class BackgroundAgents {
	#client?: DaemonClient;
	#queue: Promise<unknown> = Promise.resolve();
	/** Until when Otrion is expected to close for an update. Agents started before then stay in this window. */
	#updatingUntil = 0;
	#retryAfter = 0;
	/** The user's answer to stopping the sessions of another version, once they were asked. */
	#stopOutdated?: Promise<boolean>;

	constructor(private readonly storage: string) {}

	/** Whether new agents start in the service, and running ones are left there when the window goes away. */
	get enabled() {
		return Date.now() >= this.#updatingUntil && vscode.workspace.getConfiguration('otrion.chat').get('backgroundSessions', true);
	}

	#connect(start: boolean, outdated = Outdated.Ask): Promise<DaemonClient | undefined> {
		const replace: ReplaceService = outdated === Outdated.Ask ? sessions => this.#stopOutdated ??= this.#confirm(sessions) : async () => outdated === Outdated.Stop;
		const attempt = this.#queue.then(async () => {
			if (this.#client && !this.#client.closed) { return this.#client; }
			if (start && Date.now() < this.#retryAfter) { return undefined; }
			const client = await DaemonClient.open(this.storage, start, undefined, undefined, replace).catch(() => undefined);
			if (client) {
				client.onShutdown = reason => { if (reason === 'update') { this.#updatingUntil = Date.now() + updateGraceMs; } };
				this.#client = client;
			} else if (start) {
				// Agents run in the window meanwhile. Starting the service is tried again later.
				this.#retryAfter = Date.now() + 30_000;
			}
			return client;
		});
		this.#queue = attempt.catch(() => undefined);
		return attempt;
	}

	/**
	 * Asks whether the sessions a previous version of Otrion left running may be stopped. Without an
	 * answer they go on, and agents of this window run in it until those sessions are over.
	 */
	async #confirm(sessions: DaemonSession[]) {
		try {
			return await vscode.commands.executeCommand<boolean>('_otrion.chat.confirmOutdatedService',
				sessions.map(session => ({ label: session.label, waiting: session.activity === 'waiting' }))) === true;
		} catch {
			return false; // This workbench cannot ask.
		}
	}

	/** How to start an agent that outlives this window, or nothing when agents have to run in it. */
	async launcher(): Promise<AgentLauncher | undefined> {
		const client = this.enabled ? await this.#connect(true) : undefined;
		return client && ((command, args, cwd, env) => client.spawn(command, args, cwd, env));
	}

	/** The sessions whose agents the service kept running without a window. */
	async parked() {
		return await (await this.#connect(false))?.parked() ?? [];
	}

	/** Takes over the agent that was kept running for a session. */
	async claim(key: string) {
		return (await this.#connect(false))?.claim(key);
	}

	/** Sessions of other windows, and sessions that run without one. */
	async others() {
		return (await (await this.#connect(false, Outdated.Keep))?.sessions() ?? []).filter(session => !session.own);
	}

	/** Stops the service and every agent in it, for every window. Otrion does this before it updates. */
	async stopForUpdate() {
		this.#updatingUntil = Date.now() + updateGraceMs;
		await (await this.#connect(false, Outdated.Stop))?.shutdown('update');
	}

	dispose() {
		this.#client?.dispose();
	}
}
