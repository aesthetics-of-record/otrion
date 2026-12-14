/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

// After building otrion-chat, run node scripts/otrion/check-team-ui.mjs [screenshot-directory].
// Uses Playwright Chromium by default. Set PLAYWRIGHT_CHANNEL=chrome to use installed Chrome.
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';

const extension = new URL('../../extensions/otrion-chat/', import.meta.url);
const asset = file => readFile(new URL(file, extension), 'utf8');
const screenshots = process.argv[2] && resolve(process.argv[2]);
if (screenshots) { await mkdir(screenshots, { recursive: true }); }

const hooks = registerHooks({
	resolve: (name, context, next) => name === 'vscode' ? { url: 'test:vscode', shortCircuit: true } : next(name, context),
	load: (url, context, next) => url === 'test:vscode'
		? { format: 'module', source: 'export const Uri = { joinPath: (folder, name) => folder + "/" + name };', shortCircuit: true }
		: next(url, context),
});
const { chatHtml } = createRequire(extension)('./out/chatHtml.js');
hooks.deregister();
const origin = 'https://otrion.invalid';
const chat = chatHtml({ cspSource: origin, asWebviewUri: file => origin + '/' + file }, 'media', 'out/webview');
// The settings editor is a static section of a larger template with host-specific interpolations.
const settings = (await asset('src/settings.ts')).split('<div id="orchestrator-overview">')[1].split('<div id="page-plugins"')[0];
const editor = `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/media/settings.css"><body><nav></nav><main>
<div id="page-orchestrators"><div id="orchestrator-overview">${settings}</main>
<script src="/out/webview/orchestrators.js"></script>`;

const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
try {
	const page = await browser.newPage({ viewport: { width: 340, height: 780 } });
	page.setDefaultTimeout(5000);
	const errors = [];
	page.on('pageerror', error => errors.push(error.message));
	await page.route('**/*', async route => {
		const url = new URL(route.request().url());
		if (url.origin !== origin) { return route.abort(); }
		const path = url.pathname.slice(1);
		if (path === 'chat' || path === 'settings') {
			return route.fulfill({ contentType: 'text/html', body: path === 'chat' ? chat : editor });
		}
		if (!/^(media|out\/webview)\/[\w.-]+\.(js|css|svg)$/.test(path)) { return route.abort(); }
		return route.fulfill({ contentType: path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'image/svg+xml', body: await asset(path) });
	});
	await page.addInitScript(() => {
		window.calls = [];
		window.acquireVsCodeApi = () => ({ getState: () => ({}), setState() {}, postMessage: message => calls.push(message) });
	});
	async function check(label, selector) {
		assert.deepEqual(errors, []);
		assert.equal(await page.locator(selector).evaluate(element => element.scrollWidth <= element.clientWidth), true, label);
		if (screenshots) { await page.screenshot({ path: join(screenshots, label + '.png') }); }
	}
	async function theme(name) {
		await page.evaluate(themeName => {
			const dark = ['dark', 'high-contrast'].includes(themeName);
			const fg = dark ? '#ddd' : '#242424';
			const bg = dark ? '#181818' : '#fafafa';
			document.body.className = 'vscode-' + themeName;
			for (const [key, value] of Object.entries({
				'font-family': 'system-ui', 'font-size': '13px', foreground: fg, 'sideBar-background': bg,
				'editor-background': dark ? '#222' : '#fff', descriptionForeground: dark ? '#aaa' : '#666',
				'textLink-foreground': dark ? '#65b9ff' : '#0063b1', 'testing-iconPassed': dark ? '#70cc93' : '#0c7543',
				'list-inactiveSelectionBackground': dark ? '#333' : '#e2e4e7', errorForeground: dark ? '#faa' : '#ab1026',
				'button-secondaryBackground': dark ? '#393939' : '#ddd', 'button-secondaryForeground': fg,
				'button-background': '#0078d4', 'button-foreground': '#fff', 'input-background': bg, 'dropdown-background': bg,
				'input-foreground': fg, 'dropdown-foreground': fg, 'focusBorder': '#0078d4', contrastBorder: themeName.includes('contrast') ? fg : '',
			})) { document.body.style.setProperty('--vscode-' + key, value); }
			document.body.style.fontSize = '13px';
		}, name);
	}
	await page.goto(origin + '/chat');
	await theme('dark');
	await page.evaluate(() => {
		const team = {
			name: 'Feature team', profiles: ['Codex', 'Claude Code'], tokens: 34540, started: Date.now() - 220000,
			members: [
				{ id: '0', role: 'conductor', title: 'Conductor', agent: 'claude', detail: 'Claude Code', state: 'idle' },
				{ id: '1', role: 'worker', name: 'worker-1', title: 'Audit authentication', agent: 'codex', detail: 'Codex', profile: 1, state: 'failed', canRetry: true, reason: 'Connection closed' },
				{ id: '2', role: 'worker', name: 'worker-2', title: 'Implement authentication API', agent: 'claude', detail: 'Claude Code', state: 'working', activity: 'Editing src/auth/login.ts', startedAt: Date.now() - 121000 },
				{ id: '3', role: 'worker', name: 'worker-3', title: 'Build the login page', agent: 'grok', detail: 'Grok', state: 'done', isolated: true, worktree: '/worktrees/login' },
				{ id: '4', role: 'reviewer', name: 'reviewer-1', title: 'Integration tests', agent: 'codex', detail: 'Codex', state: 'queued', reason: 'Waiting for worker-2', unavailable: 'Waiting for worker-2', dependsOn: ['worker-2'] },
			],
		};
		window.openSession = tabId => {
			window.postMessage({ type: 'team', tabId, team });
			window.postMessage({
				type: 'state', tabId, agentName: 'Claude Code', selected: 'claude', allowed: true, trusted: true, options: [],
				rowCount: 1, transcript: { full: true, version: 1, messages: [{ role: 'You', text: 'Build a new authentication flow.' }] },
			});
		};
		openSession('0');
	});
	await page.locator('#team-bar').waitFor();
	await check('team', '#team-bar');
	await page.locator('[data-id="2"] .task-open').click();
	assert.equal(await page.evaluate(() => calls.at(-1).type), 'openTeamSession');
	await page.locator('#team-toggle').click();
	await page.evaluate(() => openSession('2'));
	await page.getByText('Implement authentication API', { exact: true }).first().waitFor();
	assert.equal(await page.locator('#team-panel').isVisible(), false);
	await page.locator('#team-toggle').click();
	assert.equal(await page.locator('[aria-current=true].task-open').evaluate(el => el.closest('.task-row').dataset.id), '2');
	await page.locator('[data-id="2"] .task-more').click();
	await page.getByRole('button', { name: 'Stop task' }).click();
	await page.locator('[data-id="1"] .task-more').click();
	await page.getByRole('button', { name: 'Retry' }).click();
	await page.locator('.task-details:visible summary').click();
	await page.getByRole('button', { name: '2 · Claude Code' }).click();
	await page.locator('[data-id="3"] .task-more').click();
	for (const action of ['diff', 'apply', 'open', 'discard']) { await page.locator('[data-action="' + action + '"]:visible').click(); }
	assert.deepEqual(await page.evaluate(() => calls.filter(call => call.type === 'teamAction').map(call => [call.action, call.id, call.profile ?? 0])), [
		['stop', '2', 0], ['retry', '1', 0], ['reassign', '1', 2], ['diff', '3', 0], ['apply', '3', 0], ['open', '3', 0], ['discard', '3', 0],
	]);
	await theme('light');
	await check('team-light', '#team-members');
	await page.setViewportSize({ width: 230, height: 520 });
	await theme('high-contrast');
	await check('team-narrow', '#team-members');
	await page.evaluate(() => openSession('4'));
	await page.locator('#input[contenteditable=false]').waitFor();
	assert.equal(await page.locator('#input').getAttribute('aria-placeholder'), 'Waiting for worker-2');
	const reportWidth = await page.evaluate(() => {
		const row = document.createElement('div');
		document.body.append(row);
		renderTeamReport(row, '### worker-1 · Build the API — finished · isolated changes await user application\n\nReady.');
		return row.scrollWidth <= row.clientWidth && row.querySelector('small').textContent === 'worker-1 finished';
	});
	assert.equal(reportWidth, true);

	await page.goto(origin + '/settings');
	await page.setViewportSize({ width: 990, height: 840 });
	await theme('dark');
	await page.evaluate(() => {
		createOrchestratorPage(acquireVsCodeApi(), () => {})();
		const agents = ['claude', 'codex', 'grok'].map((id, index) => ({ id, name: ['Claude Code', 'Codex', 'Grok'][index], available: true }));
		const options = Object.fromEntries(agents.map(({ id }) => [id, { model: [{ value: 'test', name: 'Test' }], mode: [] }]));
		window.postMessage({ orchestrators: { items: [], agents, trusted: true, options } });
	});
	await page.locator('#orchestrator-new').click();
	await page.locator('#orchestrator-name').fill('Feature team');
	await page.locator('#add-worker').click();
	await page.locator('#worker-profiles [data-field=agent]').nth(1).selectOption('codex');
	await page.locator('#worker-profiles [data-field=model]').nth(1).selectOption('test');
	await page.locator('#worker-profiles input').nth(1).fill('Implement APIs');
	await page.locator('[data-role=reviewer] [data-field=agent]').selectOption('grok');
	await page.locator('#auto-fix').check();
	await page.locator('#team-isolation').selectOption('auto');
	await page.locator('main').evaluate(m => m.scrollTop = 0);
	await check('profiles', 'main');
	await page.getByRole('button', { name: 'Remove Worker 1' }).click();
	await page.setViewportSize({ width: 365, height: 768 });
	await check('profiles-narrow', 'main');
	await page.locator('button[type=submit]').click();
	const saved = await page.evaluate(() => JSON.parse(JSON.stringify(calls.at(-1).value)));
	assert.deepEqual(saved.worker, { agent: 'codex', model: 'test', description: 'Implement APIs' });
	assert.deepEqual(saved.workers, [saved.worker]);
	assert.equal(saved.autoFix, true);
	assert.equal(saved.isolation, 'auto');
	assert.deepEqual(errors, []);
	console.log('Otrion team sidebar and profile editor passed.');
} finally {
	await browser.close();
}
