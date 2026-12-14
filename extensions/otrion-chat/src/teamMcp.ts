/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

/**
 * The MCP server that gives a conductor its team tools. The conductor's agent starts it and talks
 * to it over stdio. Each tool call goes to the Otrion window that holds the session. That window
 * can change while this process runs, so its address is read from a file for every call.
 */

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { createInterface } from 'node:readline';

const [addressFile, session, roleList = 'worker'] = process.argv.slice(2);
const roles = roleList.split(',');
const reviewed = roles.includes('reviewer');

const tools = [
	{
		name: 'delegate',
		description: 'Hands a task to a new team member' + (reviewed ? ': a worker that carries it out, or the reviewer that checks finished work' : ', a worker that carries it out')
			+ '. The member works in this folder in its own session and does not see your conversation, so the task must say everything it needs. Returns at once. '
			+ 'The reports of all working members arrive together in a later message, so end your turn after delegating instead of waiting.',
		inputSchema: {
			type: 'object',
			properties: {
				role: { type: 'string', enum: roles, description: 'Who gets the task.' },
				title: { type: 'string', description: 'A few words that name the task, shown to the user.' },
				task: { type: 'string', description: 'The complete instructions: the goal, the files or area, constraints, and what to report back.' },
			},
			required: ['role', 'title', 'task'],
		},
	},
	{
		name: 'message',
		description: 'Sends a follow-up to a team member that has finished, such as a correction or the next step. The member still knows its earlier work. Returns at once, and its report arrives in a later message.',
		inputSchema: {
			type: 'object',
			properties: {
				member: { type: 'string', description: 'The member\'s name, such as worker-1.' },
				text: { type: 'string', description: 'What the member should do next.' },
			},
			required: ['member', 'text'],
		},
	},
	{
		name: 'status',
		description: 'Lists the team members with what each is doing and the last report of each. Reports arrive on their own, so use this only to look something up.',
		inputSchema: { type: 'object', properties: {} },
	},
	{
		name: 'stop',
		description: 'Stops a team member that is working.',
		inputSchema: {
			type: 'object',
			properties: { member: { type: 'string', description: 'The member\'s name, such as worker-1.' } },
			required: ['member'],
		},
	},
];

interface Answer {
	text: string;
	failed?: boolean;
}

/** Asks the window once. Rejects when no window answers at the address on file. */
function ask(id: string, tool: string, input: unknown) {
	return new Promise<Answer>((resolve, reject) => {
		readFile(addressFile, 'utf8').then(file => {
			const { address, token } = JSON.parse(file);
			const socket = connect(address);
			let reply = '';
			socket.setEncoding('utf8');
			socket.setTimeout(120_000, () => socket.destroy(new Error('No answer.')));
			socket.once('connect', () => socket.write(JSON.stringify({ token, id, session, tool, input }) + '\n'));
			socket.on('data', chunk => { reply += chunk; });
			socket.once('error', reject);
			socket.once('close', () => {
				try { resolve(JSON.parse(reply)); } catch { reject(new Error('No answer.')); }
			});
		}).catch(reject);
	});
}

/** Runs a tool in the window. A window that reloads is back within seconds, so the call is tried for a while. */
async function call(tool: string, input: unknown): Promise<Answer> {
	const id = randomUUID();
	const deadline = Date.now() + 20_000;
	for (;;) {
		try {
			return await ask(id, tool, input);
		} catch {
			if (Date.now() > deadline) {
				return { text: 'Otrion did not answer. The window of this session may be closed. Try again later.', failed: true };
			}
			await new Promise(resolve => setTimeout(resolve, 500));
		}
	}
}

interface Message {
	id?: number | string;
	method?: string;
	params?: { protocolVersion?: unknown; name?: unknown; arguments?: unknown };
}

function send(message: object) {
	process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
}

async function receive(line: string) {
	let message: Message;
	try { message = JSON.parse(line); } catch { return; }
	const { id, method, params } = message;
	// Notifications need no answer.
	if (id === undefined || typeof method !== 'string') { return; }
	switch (method) {
		case 'initialize':
			send({ id, result: {
				protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
				capabilities: { tools: {} },
				serverInfo: { name: 'otrion-team', title: 'Otrion Team', version: '1.0.0' },
				instructions: 'Tools of a conductor in Otrion. `delegate` hands a task to a team member and returns at once. The reports of the members arrive in a later message.',
			} });
			break;
		case 'ping':
			send({ id, result: {} });
			break;
		case 'tools/list':
			send({ id, result: { tools } });
			break;
		case 'tools/call': {
			const known = tools.some(tool => tool.name === params?.name);
			const answer = known ? await call(String(params!.name), params!.arguments ?? {}) : { text: 'Unknown tool.', failed: true };
			send({ id, result: { content: [{ type: 'text', text: answer.text }], isError: answer.failed === true } });
			break;
		}
		default:
			send({ id, error: { code: -32601, message: 'Method not found: ' + method } });
	}
}

if (!addressFile || !session) {
	process.stderr.write('Otrion starts this program for a conductor session.\n');
	process.exit(2);
}
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', line => { void receive(line); });
// The agent closed the connection.
lines.on('close', () => process.exit(0));
