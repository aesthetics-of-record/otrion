/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

interface AgentProfile {
	name: string;
	binary: string;
	description: string;
	website: string;
	npm?: { package: string; version: string; entry: string };
	cli?: { package: string; version: string; variable: string };
	args?: string[];
	env?: Record<string, string>;
	loginArgs?: string[];
	keyEnv?: string;
	platforms?: readonly string[];
	/** The agent exposes multiline MCP initialize instructions to the model. Otherwise include an inline brief. */
	mcpInstructions: boolean;
	mcpInstructionsLimit?: number;
}

const nativePlatforms = ['darwin-x64', 'darwin-arm64', 'linux-x64', 'linux-arm64', 'win32-x64', 'win32-arm64'];

// These IDs also identify saved chat sessions. Keep them stable across display-name changes.
const catalog = {
	antigravity: {
		name: 'Antigravity', binary: 'agy',
		mcpInstructions: false,
		description: 'Google’s coding agent, available through the agy CLI.',
		website: 'https://antigravity.google/docs/getting-started?tab=cli',
		args: ['acp'],
		loginArgs: ['acp', '--login'],
		keyEnv: 'GEMINI_API_KEY',
		platforms: nativePlatforms,
	},
	claude: {
		name: 'Claude Code', binary: 'claude-agent-acp',
		mcpInstructions: true,
		mcpInstructionsLimit: 3000,
		cli: { package: '@anthropic-ai/claude-code', version: '2.1.341', variable: 'CLAUDE_CODE_EXECUTABLE' },
		description: 'Anthropic’s coding agent for Claude.',
		website: 'https://github.com/agentclientprotocol/claude-agent-acp',
		npm: { package: '@agentclientprotocol/claude-agent-acp', version: '0.108.0', entry: 'dist/index.js' },
	},
	codex: {
		name: 'Codex', binary: 'codex-acp',
		mcpInstructions: false, // Only about 247 characters of the first line reach the model.
		cli: { package: '@openai/codex', version: '0.176.1', variable: 'CODEX_PATH' },
		description: 'OpenAI’s coding agent for your workspace.',
		website: 'https://github.com/agentclientprotocol/codex-acp',
		npm: { package: '@agentclientprotocol/codex-acp', version: '2.7.0', entry: 'dist/index.js' },
	},
	grok: {
		name: 'Grok Build', binary: 'grok',
		mcpInstructions: false, // Unverified because the probe could not authenticate.
		description: 'xAI’s coding agent for Grok and third-party models.',
		website: 'https://docs.grok.com/build/overview',
		platforms: nativePlatforms,
		args: ['agent', 'stdio'],
		loginArgs: ['login'],
		keyEnv: 'XAI_API_KEY',
	},
} satisfies Record<string, AgentProfile>;

export type AgentId = keyof typeof catalog;
export const agents: Record<AgentId, AgentProfile> = catalog;
export const agentIds = Object.keys(agents) as AgentId[];
export function isAgent(id: unknown): id is AgentId {
	return typeof id === 'string' && Object.hasOwn(agents, id);
}

/** Agents that Otrion no longer offers. Cursor became Grok Build, so its sessions and settings move there. */
export const retiredAgents: Readonly<Record<string, AgentId | undefined>> = {
	cursor: 'grok',
	cline: undefined,
	'github-copilot-cli': undefined,
	goose: undefined,
	kilo: undefined,
	'kimi-code': undefined,
	opencode: undefined,
	pi: undefined,
	'qwen-code': undefined,
};
