/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { execFile } from 'node:child_process';
import { lstat, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import type { PluginEntry } from './agentPlugins';

export const cursorRepository = 'https://github.com/cursor/plugins.git';
export const cursorMarket = 'Cursor';
export const googleMarket = 'antigravity-plugins-official';
export const partnerMarket = 'antigravity-plugins-partners';
export const antigravityCatalog = 'https://antigravity.google/docs/marketplace/';
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/;

function description(text: unknown) {
	return typeof text === 'string' ? text.replace(/\s+/g, ' ').trim().slice(0, 250) : undefined;
}

// Google's discovery page publishes one card per plugin. Take only plain
// text and a validated name from it. Never use links or commands from HTML.
export function parseGoogleCatalog(html: string) {
	const entries = new Map<string, PluginEntry>();
	for (const card of html.split('<article ').slice(1)) {
		const head = card.slice(0, card.indexOf('>'));
		if (!/\bdata-mp-card\b/.test(head)) { continue; }
		const market = /\sdata-marketplace="([^"]+)"/.exec(head)?.[1];
		const name = /\sdata-plugin-id="([^"]+)"/.exec(head)?.[1];
		if (!name || !identifier.test(name) || market !== googleMarket && market !== partnerMarket) { continue; }
		const text = /<p class="mp-card-desc\b[^>]*>([^<]*)</.exec(card)?.[1]?.replaceAll('&amp;', '&').replaceAll('&#39;', '\'').replaceAll('&quot;', '"');
		entries.set(market + '/' + name, { name, market, description: description(text), components: [], actions: ['install'] });
	}
	if (!entries.size) { throw new Error('Missing plugin catalog.'); }
	return [...entries.values()];
}

async function googlePlugins() {
	const response = await fetch(antigravityCatalog, { signal: AbortSignal.timeout(12000), redirect: 'error' });
	if (!response.ok || !response.body) { throw new Error('Marketplace unavailable.'); }
	let size = 0;
	const chunks: Uint8Array[] = [];
	for await (const chunk of response.body) {
		size += chunk.length;
		if (size > 8 * 1024 * 1024) { throw new Error('Marketplace too large.'); }
		chunks.push(chunk);
	}
	return parseGoogleCatalog(Buffer.concat(chunks).toString('utf8'));
}

async function json(file: string) {
	const stat = await lstat(file);
	if (!stat.isFile() || stat.size > 512 * 1024) { throw new Error('Invalid catalog file.'); }
	return JSON.parse(await readFile(file, 'utf8'));
}

// Grok accepts individual Cursor subdirectories even when its marketplace
// command can only see the repository's much smaller Claude index.
export async function readCursorCatalog(root: string, revision: string) {
	if (!/^[a-f0-9]{40}$/.test(revision)) { throw new Error('Invalid revision.'); }
	const data = await json(path.join(root, '.cursor-plugin', 'marketplace.json'));
	if (!Array.isArray(data.plugins) || !data.plugins.length) { throw new Error('Missing plugin catalog.'); }
	const entries = new Map<string, PluginEntry>();
	for (const row of data.plugins) {
		const name = row?.name;
		const source = row?.source;
		if (typeof name !== 'string' || !identifier.test(name) || entries.has(name) || typeof source !== 'string'
			|| source.length > 240 || !source.split('/').every(part => identifier.test(part))) { continue; }
		const dir = path.join(root, source);
		const entry: PluginEntry = { name, market: cursorMarket, description: description(row.description), components: [], actions: [] };
		entries.set(name, entry);
		try {
			const manifest = await json(path.join(dir, '.cursor-plugin', 'plugin.json'));
			if (manifest.name !== name) { throw new Error('Name mismatch.'); }
			entry.description ??= description(manifest.description);
			if (typeof manifest.version === 'string') { entry.version = manifest.version.slice(0, 64); }
			if (manifest.skills) {
				const folder = path.join(dir, 'skills');
				const skills = [];
				for (const skill of await readdir(folder, { withFileTypes: true })) {
					if (skill.isDirectory() && identifier.test(skill.name) && (await lstat(path.join(folder, skill.name, 'SKILL.md')).catch(() => undefined))?.isFile()) {
						skills.push(skill.name);
					}
				}
				entry.skills = skills;
				if (skills.length) { entry.components.push(skills.length + ' skills'); }
			}
			if (manifest.mcpServers) {
				const config = await json(path.join(dir, 'mcp.json'));
				const servers = Object.entries<Record<string, unknown>>(config.mcpServers);
				entry.components.push('MCP');
				entry.servers = servers.map(([name]) => ({ name }));
				if (!servers.length || servers.some(([key, server]) => !identifier.test(key) || server.type !== 'http'
					|| typeof server.url !== 'string' || !/^https:\/\/[^$\s]+$/.test(server.url)
					|| Object.keys(server).some(field => field !== 'url' && field !== 'type'))) {
					entry.issue = 'Requires Cursor configuration';
				}
			}
			if (manifest.hooks || manifest.agents || manifest.rules || manifest.variables || manifest.commands || !entry.components.length) {
				entry.issue = 'Requires Cursor features';
			}
			if (!entry.issue) {
				entry.cursorTarget = cursorRepository + '@' + revision + '#' + source;
				entry.actions = ['install'];
			}
		} catch { entry.issue = 'Unsupported format'; }
	}
	return [...entries.values()];
}

async function cursorPlugins() {
	const root = await mkdtemp(path.join(tmpdir(), 'otrion-cursor-index-'));
	try {
		// Only read files in a fresh checkout of the official catalog. Git
		// materializes symbolic links as ordinary files and skips submodules.
		const git = (args: string[]) => promisify(execFile)('git', args, {
			cwd: root, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, windowsHide: true, timeout: 30000,
		});
		await git(['clone', '--quiet', '--depth=1', '--no-tags', '--config', 'core.symlinks=false', cursorRepository, '.']);
		const { stdout } = await git(['rev-parse', 'HEAD']);
		return await readCursorCatalog(root, stdout.trim());
	} finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }); }
}

// Cache public metadata only. Profile-specific install state is applied to copies.
const catalogs = new Map<string, { until: number; pending: Promise<PluginEntry[]> }>();
export function publicPlugins(id: 'grok' | 'antigravity', refresh: boolean) {
	const cached = catalogs.get(id);
	if (cached && !refresh && cached.until > Date.now()) { return cached.pending; }
	const pending = id === 'grok' ? cursorPlugins() : googlePlugins();
	const entry = { pending, until: Date.now() + 600_000 };
	catalogs.set(id, entry);
	void pending.catch(() => { if (catalogs.get(id) === entry) { catalogs.delete(id); } });
	return pending;
}
