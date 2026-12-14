/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

/**
 * The MCP server that gives a session its team tools. The session's agent starts it and talks
 * to it over stdio. Each tool call goes to the Otrion window that holds the session. That window
 * can change while this process runs, so its address is read from a file for every call.
 */

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { connect } from 'node:net';
import { createInterface } from 'node:readline';

const [addressFile, session, roleList = ''] = process.argv.slice(2);
const roles = roleList.split(',').filter(Boolean);
const reviewed = roles.includes('reviewer');

const catalog = [
	{
		name: 'delegate',
		description: 'Assign a task to a new ' + (reviewed ? 'worker or read-only reviewer' : 'worker') + ' and get the member name.'
			+ ' Members cannot see this chat. Give complete instructions including the goal, constraints and expected report.'
			+ ' Declare files to edit as relative paths or globs, or pass files: [] for read-only work.'
			+ ' End your turn after delegating. Reports arrive in a batch when all tasks assigned this turn settle. Set report: "each" for earlier results.'
			+ ' Use changes to verify the work.',
		inputSchema: {
			type: 'object',
			properties: {
				role: { type: 'string', enum: roles, description: 'Who gets the task.' },
				title: { type: 'string', description: 'A few words that name the task, shown to the user.' },
				task: { type: 'string', description: 'The complete instructions: the goal, the files or area, constraints, and what to report back.' },
				profile: { type: 'integer', minimum: 1, maximum: 8, description: 'Worker profile number from the team brief. Defaults to 1.' },
				reasoning: { type: 'string', description: 'Reasoning level for this task. Use a value listed for the chosen worker profile or reviewer in the team brief.' },
				files: { type: 'array', items: { type: 'string' }, maxItems: 100, description: 'Declare workspace-relative paths or globs the worker will edit. Pass [] for read-only work. Omitting files claims the whole workspace, so the worker runs alone or in isolation.' },
				report: { type: 'string', enum: ['batch', 'each'], default: 'batch', description: 'By default, receive results together once all tasks delegated this turn settle. Choose each to receive this result as soon as the task settles if you need it before the rest finish.' },
				dependsOn: { type: 'array', items: { type: 'string' }, description: 'Earlier member names that must complete first.' },
				workspaceOf: { type: 'string', description: 'For review, wait for this worker and inspect its workspace.' },
				isolated: { type: 'boolean', description: 'In auto mode only, request a new Git worktree or explicitly use the shared workspace.' },
			},
			required: ['role', 'title', 'task'],
		},
	},
	{
		name: 'message',
		description: 'Coordinate directly with a teammate or ask the conductor a question. Returns without waiting for a response.',
		inputSchema: {
			type: 'object',
			properties: {
				member: { type: 'string', description: 'The recipient, such as worker-1 or conductor.' },
				behavior: { type: 'string', enum: ['queue', 'steer'], description: 'Queue after the current turn (default), or steer now if supported.' },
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
		description: 'Stops a running, queued or blocked assignment.',
		inputSchema: {
			type: 'object',
			properties: { member: { type: 'string', description: 'The member\'s name, such as worker-1.' } },
			required: ['member'],
		},
	},
	{
		name: 'retry',
		description: 'Retry a failed, stopped or interrupted task in a fresh session, optionally assigning another worker profile.',
		inputSchema: {
			type: 'object',
			properties: {
				member: { type: 'string', description: 'The member whose task to retry.' },
				profile: { type: 'integer', minimum: 1, maximum: 8, description: 'Optional replacement worker profile number.' },
			},
			required: ['member'],
		},
	},
	{
		name: 'changes',
		description: 'Verify a worker’s edits with Otrion’s change summary and a bounded unified diff. Without a Git commit, only observed files are available.',
		inputSchema: {
			type: 'object',
			properties: { member: { type: 'string', description: 'The worker’s name, such as worker-1.' } },
			required: ['member'],
		},
	},
];

const tools = roles.length ? catalog : catalog.filter(tool => tool.name === 'status' || tool.name === 'message');

/** Read the session brief once at initialization. Older windows only write connection details. */
async function sessionInstructions(): Promise<string> {
	try {
		const { instructions } = JSON.parse(await readFile(addressFile, 'utf8'));
		if (typeof instructions === 'string' && instructions.trim()) { return instructions; }
	} catch { /* The window may be reloading. */ }
	return roles.length
		? 'Delegate implementation to workers, even for small changes. End your turn after delegating. Results arrive in batches. Do not poll.'
		: 'Use status and message to coordinate with teammates. Do not poll.';
}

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
				instructions: await sessionInstructions(),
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
	process.stderr.write('Otrion starts this program for a team session.\n');
	process.exit(2);
}
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', line => { void receive(line); });
// The agent closed the connection.
lines.on('close', () => process.exit(0));
