/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { execFile, spawn } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { promisify } from 'node:util';
import type { AccountQuota, QuotaWindow } from './acp';

type AgentCommand = { command: string; baseArgs: string[]; env: NodeJS.ProcessEnv };

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function numeric(value: unknown) {
	const n = typeof value === 'string' && value.trim() ? Number(value) : value;
	return typeof n === 'number' && Number.isFinite(n) ? n : undefined;
}

function windowOf(used: unknown, reset: unknown, period?: number, label?: string): QuotaWindow[] {
	const percent = numeric(used);
	if (percent === undefined || percent < 0) { return []; }
	const ms = typeof reset === 'number' ? reset : typeof reset === 'string' ? Date.parse(reset) : NaN;
	return [{ usedPercent: Math.min(100, percent), resetsAt: Number.isFinite(ms) ? ms / 1000 : undefined, windowDurationMins: period, label }];
}

function money(value: unknown, currency: unknown, divisor = 1) {
	const amount = numeric(value);
	if (amount !== undefined && typeof currency === 'string' && /^[A-Z]{3}$/.test(currency)) {
		return { amount: amount / divisor, currency };
	}
	return undefined;
}

export function parseAccountQuota(id: 'claude' | 'grok', payload: unknown): AccountQuota | undefined {
	const result = record(payload);
	const quota: AccountQuota = { windows: [] };
	switch (id) {
		case 'claude': {
			if (result.rate_limits_available !== true) { return; }
			const limits = record(result.rate_limits);
			for (const [key, label] of Object.entries({ five_hour: undefined, seven_day: undefined, seven_day_opus: 'Opus · 7d', seven_day_sonnet: 'Sonnet · 7d', seven_day_oauth_apps: 'OAuth apps · 7d' })) {
				const w = record(limits[key]);
				quota.windows.push(...windowOf(w.utilization, w.resets_at, key === 'five_hour' ? 300 : 10080, label));
			}
			for (const model of Array.isArray(limits.model_scoped) ? limits.model_scoped : []) {
				const w = record(model);
				if (typeof w.display_name === 'string') { quota.windows.push(...windowOf(w.utilization, w.resets_at, 10080, w.display_name + ' · 7d')); }
			}
			const extra = record(limits.extra_usage);
			if (extra.is_enabled === true) { quota.windows.push(...windowOf(extra.utilization, undefined, undefined, 'Extra usage')); }
			if (typeof result.subscription_type === 'string') { quota.plan = result.subscription_type; }
			break;
		}
		case 'grok': {
			const config = record(result.config ?? result.billing);
			const cap = numeric(record(config.monthlyLimit ?? result.monthlyLimit).val);
			const spent = numeric(record(config.used ?? record(result.usage).totalUsed).val);
			quota.windows = windowOf(config.creditUsagePercent ?? (cap && cap > 0 && spent !== undefined ? spent / cap * 100 : undefined),
				record(config.currentPeriod).end ?? config.billingPeriodEnd ?? record(result.billingCycle).billingPeriodEnd, undefined, 'Credits');
			quota.balance = money(record(config.prepaidBalance).val, 'USD', 100);
			if (typeof result.subscription_tier === 'string') { quota.plan = result.subscription_tier; }
			break;
		}
	}
	return quota.windows.length || quota.unmetered?.length || quota.balance ? quota : undefined;
}

// Claude Code answers a single read-only stream-json control message without opening a chat.
export async function readClaudeQuota(cli: AgentCommand, signal: AbortSignal) {
	const args = ['--cli', '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence', '--strict-mcp-config', '--settings', '{"disableAllHooks":true}', '--tools', ''];
	const request = JSON.stringify({ type: 'control_request', request_id: 'usage', request: { subtype: 'get_usage', skip_behaviors: true } });
	signal.throwIfAborted();
	const child = spawn(cli.command, [...cli.baseArgs, ...args], { cwd: tmpdir(), env: cli.env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
	const stop = () => { child.stdin.end(); child.stdout.destroy(); child.kill(); };
	signal.addEventListener('abort', stop, { once: true });
	child.stdin.on('error', () => child.kill());
	child.once('error', error => child.stdout.destroy(error));
	try {
		child.stdin.write(request + '\n');
		let buffer: Buffer = Buffer.alloc(0);
		for await (const chunk of child.stdout) {
			buffer = Buffer.concat([buffer, chunk]);
			if (buffer.length > 2 * 1024 * 1024) { return undefined; }
			let split;
			while ((split = buffer.indexOf('\n')) >= 0) {
				const message = record(JSON.parse(buffer.subarray(0, split).toString()));
				buffer = buffer.subarray(split + 1);
				const reply = record(message.response);
				if (message.type === 'control_response' && reply.request_id === 'usage') { return parseAccountQuota('claude', reply.response); }
			}
		}
		return undefined;
	} finally { signal.removeEventListener('abort', stop); stop(); }
}

// For agents that can bill through different services, only query the provider the
// user explicitly linked. CodexBar handles that provider's configured account.
export async function readLinkedQuota(provider: string, signal: AbortSignal) {
	if (!/^[a-z0-9][a-z0-9-]{0,60}$/.test(provider) || provider === 'all' || provider === 'both') { return; }
	const { stdout } = await promisify(execFile)('codexbar', ['usage', '--provider', provider, '--format', 'json'], {
		cwd: homedir(), signal, windowsHide: true, maxBuffer: 2 * 1024 * 1024,
		env: { ...process.env, CODEXBAR_ALLOW_BROWSER_COOKIE_IMPORT: '0' },
	});
	const data: unknown = JSON.parse(stdout);
	const entry = (Array.isArray(data) ? data : [data]).map(record).find(e => e.provider === provider && !e.error);
	const usage = record(entry?.usage);
	if (!entry || usage.dataConfidence === 'estimated' || entry.dataConfidence === 'estimated') { return; }
	const quota: AccountQuota = { windows: [], plan: 'CodexBar · ' + provider };
	for (const key of ['primary', 'secondary', 'tertiary']) {
		const w = record(usage[key]);
		quota.windows.push(...windowOf(w.usedPercent, w.resetsAt, numeric(w.windowMinutes), typeof w.title === 'string' ? w.title : undefined));
	}
	const credits = numeric(record(entry.credits).remaining);
	if (credits !== undefined) { quota.credits = String(credits); }
	const cost = record(usage.providerCost);
	quota.balance = money(cost.balance, cost.currencyCode);
	return quota.windows.length || quota.credits !== undefined || quota.balance ? quota : undefined;
}
