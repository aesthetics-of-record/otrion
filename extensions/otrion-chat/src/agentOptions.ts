/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import type * as vscode from 'vscode';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { AcpClient } from './acp';
import { agentIds } from './agentCatalog';
import type { AgentId, AgentStore } from './agents';
import { readSessionOptions, type SessionOption } from './sessionOptions';

type Choices = SessionOption['choices'];

/** The models, modes and reasoning levels an agent offers to a new session. */
export interface AgentOptions {
	model?: Choices;
	mode?: Choices;
	reasoning?: Choices;
}

const key = (agent: AgentId) => 'agentOptions.v1.' + agent;

function pick(options: SessionOption[]): AgentOptions {
	const choices = (kind: SessionOption['kind']) => {
		const found = options.find(option => option.kind === kind)?.choices.map(({ value, name }) => ({ value, name }));
		return found?.length ? found : undefined;
	};
	return { model: choices('model'), mode: choices('mode'), reasoning: choices('reasoning') };
}

/** The options an agent offered when a session last connected to it on this host. */
export function knownAgentOptions(context: vscode.ExtensionContext, agent: AgentId) {
	return context.globalState.get<AgentOptions>(key(agent));
}

/** The values a conductor can pass to delegate, keyed by the profile's agent. */
export function knownReasoningLevels(context: vscode.ExtensionContext): Partial<Record<AgentId, string[]>> {
	return Object.fromEntries(agentIds.map(agent => [agent, knownAgentOptions(context, agent)?.reasoning?.map(choice => choice.value)]));
}

/** Keeps what an agent offers, so that team roles can be set up without connecting to it. */
export async function rememberAgentOptions(context: vscode.ExtensionContext, agent: AgentId, options: SessionOption[]) {
	const offered = pick(options);
	const current = offered.model || offered.mode || offered.reasoning ? offered : undefined;
	if (JSON.stringify(current) !== JSON.stringify(knownAgentOptions(context, agent))) {
		await context.globalState.update(key(agent), current);
	}
	return offered;
}

/** Asks an agent what it offers by opening a session that is never used. */
export async function loadAgentOptions(context: vscode.ExtensionContext, store: AgentStore, agent: AgentId) {
	const launch = await store.launch(agent);
	const command = launch && await store.sessionCommand(agent, launch);
	if (!command) { throw new Error('The agent is not installed.'); }
	// A folder of its own keeps the unused session out of the history of the user's projects.
	const cwd = join(context.globalStorageUri.fsPath, 'empty-workspace');
	await mkdir(cwd, { recursive: true });
	let options: SessionOption[] = [];
	const client = new AcpClient(agent, command.command, command.args, cwd, command.env, update => {
		if (update.sessionUpdate === 'config_option_update') { options = readSessionOptions(update.configOptions); }
	});
	try {
		await client.initialize(cwd, context.extension.packageJSON.version);
	} finally {
		client.dispose();
	}
	return rememberAgentOptions(context, agent, options);
}
