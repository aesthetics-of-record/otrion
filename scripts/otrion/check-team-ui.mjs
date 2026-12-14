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
				'editorWarning-foreground': dark ? '#e5be73' : '#875900', 'tree-indentGuidesStroke': dark ? '#606060' : '#bababa',
				'list-hoverBackground': dark ? '#2a2a2a' : '#eee', 'toolbar-hoverBackground': dark ? '#373737' : '#dedede',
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
			name: 'Feature team', profiles: ['Codex', 'Claude Code'], tokens: 34540, started: Date.now() - 320000,
			members: [
				{ id: '0', role: 'conductor', title: 'Conductor', agent: 'claude', detail: 'Claude Code', state: 'idle', tokens: 4200 },
				{ id: '1', role: 'worker', name: 'worker-1', title: 'Map auth routes', agent: 'codex', detail: 'Codex', profile: 1,
					state: 'done', batch: 1, report: 'batch', readOnly: true, elapsedMs: 52000, tokens: 3800 },
				{ id: '2', role: 'worker', name: 'worker-2', title: 'Build login page', agent: 'claude', detail: 'Claude Code', profile: 2,
					state: 'done', batch: 1, report: 'batch', isolated: true, worktree: '/worktrees/login', files: ['src/login.ts', 'src/login.css'], elapsedMs: 87000, tokens: 7500 },
				{ id: '3', role: 'worker', name: 'worker-3', title: 'Audit cookies', agent: 'codex', detail: 'Codex', profile: 1,
					state: 'failed', report: 'each', canRetry: true, reason: 'Connection closed', elapsedMs: 13000, tokens: 540 },
				{ id: '4', role: 'worker', name: 'worker-4', title: 'Implement sign-in', agent: 'codex', detail: 'Codex', profile: 1,
					state: 'interrupted', attempt: 1, supersededBy: 'worker-6', dependsOn: ['worker-1'], elapsedMs: 34000, tokens: 3300 },
				{ id: '5', role: 'worker', name: 'worker-5', title: 'Implement sign-in', agent: 'codex', detail: 'Codex', profile: 1,
					state: 'failed', attempt: 2, supersededBy: 'worker-6', dependsOn: ['worker-1'], elapsedMs: 18000, tokens: 1700 },
				{ id: '6', role: 'worker', name: 'worker-6', title: 'Implement sign-in', agent: 'claude', detail: 'Claude Code', profile: 2,
					state: 'working', batch: 2, report: 'batch', attempt: 3, dependsOn: ['worker-1'], files: ['src/auth/login.ts'],
					activity: 'Editing src/auth/login.ts', startedAt: Date.now() - 121000, tokens: 9800 },
				{ id: '7', role: 'worker', name: 'worker-7', title: 'Integration tests', agent: 'codex', detail: 'Codex', profile: 1,
					state: 'queued', batch: 2, report: 'batch', reason: 'Waiting for worker-6', unavailable: 'Waiting for worker-6', dependsOn: ['worker-6', 'worker-2'] },
				{ id: '8', role: 'reviewer', name: 'reviewer-1', title: 'Review login page', agent: 'grok', detail: 'Grok', state: 'done',
					batch: 2, report: 'batch', held: true, readOnly: true, dependsOn: ['worker-1', 'worker-2'], reviewOf: 'worker-2', workspaceOf: 'worker-2', elapsedMs: 49000, tokens: 3700 },
			],
		};
		window.updateTeam = (structural = true) => {
			team.members[6].tokens += 100;
			team.tokens += 100;
			if (structural) {
				delete team.members[8].reviewOf;
				team.members[8].title = 'Review login form';
			}
			window.postMessage({ type: 'team', tabId: '0', team });
		};
		const cwd = '/workspace/feature';
		window.updateGit = (git, canInit = true) => {
			window.postMessage({ type: 'team', tabId: '0', team: { ...team, cwd, git } });
			window.postMessage({ type: 'gitState', tabId: '0', cwd, git, canInit });
		};
		window.openSession = tabId => {
			window.postMessage({ type: 'team', tabId, team });
			window.postMessage({
				type: 'state', tabId, cwd, agentName: 'Claude Code', selected: 'claude', allowed: true, trusted: true, options: [],
				rowCount: 1, transcript: { full: true, version: 1, messages: [{ role: 'You', text: 'Build a new authentication flow.' }] },
			});
		};
		openSession('0');
	});
	await page.locator('#team-bar').waitFor();
	const tree = page.locator('#team-members[role=tree]');
	const item = id => tree.locator('[role=treeitem][data-id="' + id + '"]');
	const row = id => item(id).locator(':scope > .task-row');
	const history = item(6).locator(':scope > [role=group] > .task-history[role=treeitem]');
	const parent = id => item(id).evaluate(el => el.parentElement.closest('[role=treeitem]')?.dataset.id);
	const badges = async id => (await row(id).locator('.team-badge').allTextContents()).join(' ');
	assert.equal(await tree.locator(':scope > [role=treeitem]').getAttribute('data-id'), '0');
	assert.deepEqual(await Promise.all([1, 2, 3, 6, 7, 8].map(parent)), ['0', '0', '0', '1', '6', '2']);
	assert.deepEqual(await Promise.all([0, 1, 6, 7].map(id => item(id).getAttribute('aria-level'))), ['1', '2', '3', '4']);
	assert.equal(await history.getAttribute('aria-expanded'), 'false');
	assert.match(await history.textContent(), /2 earlier attempts/i);
	assert.equal(await item(4).isVisible(), false);
	assert.match(await page.locator('#team-summary').textContent(), /3\/6 done/);
	assert.match(await badges(1), /Batch 1/i);
	assert.match(await badges(1), /read.only/i);
	assert.match(await badges(2), /isolated/i);
	assert.match(await badges(3), /each|individually/i);
	assert.match(await badges(6), /Batch 2/i);
	assert.equal(await row(6).locator('.team-batch').getAttribute('title'), 'Batch 2 · reported together · 1/3 done');
	assert.match(await badges(7), /after worker-2/i);
	assert.match(await row(8).locator('.team-state').textContent(), /Done · waiting for batch/);
	assert.equal(await row(3).locator('.team-reason').textContent(), 'Connection closed');
	const files = await row(2).locator('.team-badge').filter({ hasText: '2 files' }).getAttribute('title');
	assert.ok(files.includes('src/login.ts') && files.includes('src/login.css'));
	await check('team', '#team-bar');
	if (screenshots) {
		// Also capture every branch without the sidebar's normal scroll limit.
		await page.setViewportSize({ width: 420, height: 1200 });
		await tree.evaluate(el => el.style.maxHeight = 'none');
		for (const mode of ['light', 'dark']) {
			await theme(mode);
			await page.locator('#team-bar').screenshot({ path: join(screenshots, 'team-tree-' + mode + '.png') });
		}
		await tree.evaluate(el => el.style.removeProperty('max-height'));
		await page.setViewportSize({ width: 340, height: 780 });
	}

	await item(0).focus();
	await page.keyboard.press('ArrowRight');
	assert.equal(await item(1).evaluate(el => el === document.activeElement), true);
	await page.keyboard.press('ArrowDown');
	assert.equal(await item(6).evaluate(el => el === document.activeElement), true);
	const running = await item(6).elementHandle();
	const scroll = await tree.evaluate(el => el.scrollTop = 40);
	await page.evaluate(() => updateTeam(false));
	await page.locator('#team-stats').filter({ hasText: /34\D?640/ }).waitFor();
	assert.equal(await running.evaluate(el => el.isConnected && el === document.activeElement), true);
	assert.equal(await tree.evaluate(el => el.scrollTop), scroll);
	await running.dispose();
	await page.keyboard.press('ArrowLeft');
	assert.equal(await item(7).isVisible(), false);
	await page.evaluate(() => updateTeam());
	await row(8).getByText('Review login form').waitFor();
	assert.equal(await parent(8), '2'); // workspaceOf when reviewOf is absent
	assert.equal(await item(6).evaluate(el => el === document.activeElement && el.ariaExpanded === 'false'), true);
	await page.keyboard.press('ArrowRight');
	assert.equal(await item(7).isVisible(), true);
	await page.keyboard.press('Enter');
	await row(2).locator('.task-open').click();
	assert.deepEqual(await page.evaluate(() => calls.filter(call => call.type === 'openTeamSession').map(call => call.id)), ['6', '2']);
	await history.locator('.task-toggle').first().click();
	assert.deepEqual(await history.locator(':scope > [role=group] > [role=treeitem]:visible').evaluateAll(items => items.map(el => el.dataset.id).sort()), ['4', '5']);
	await history.locator('.task-toggle').first().click();
	await page.locator('#team-toggle').click();
	await page.evaluate(() => openSession('2'));
	await page.locator('#team-name').filter({ hasText: 'Build login page' }).waitFor();
	assert.equal(await page.locator('#team-panel').isVisible(), false);
	await page.locator('#team-toggle').click();
	assert.equal(await page.locator('[aria-current=true].task-open').evaluate(el => el.closest('.task-row').dataset.id), '2');
	await row(6).locator('.task-more').click();
	await page.getByRole('button', { name: 'Stop task' }).click();
	await row(3).locator('.task-more').click();
	await page.getByRole('button', { name: 'Retry' }).click();
	await page.locator('.task-details:visible summary').click();
	await page.getByRole('button', { name: '2 · Claude Code' }).click();
	await row(2).locator('.task-more').click();
	for (const action of ['diff', 'apply', 'open', 'discard']) { await page.locator('[data-action="' + action + '"]:visible').click(); }
	assert.deepEqual(await page.evaluate(() => calls.filter(call => call.type === 'teamAction').map(call => [call.action, call.id, call.profile ?? 0])), [
		['stop', '6', 0], ['retry', '3', 0], ['reassign', '3', 2], ['diff', '2', 0], ['apply', '2', 0], ['open', '2', 0], ['discard', '2', 0],
	]);
	await theme('light');
	await check('team-light', '#team-members');
	await page.keyboard.press('Escape');
	assert.equal(await row(2).locator('.task-details').isVisible(), false);

	await page.evaluate(() => openSession('0'));
	await page.locator('[aria-current=true].task-open').filter({ hasText: 'Conductor' }).waitFor();
	const git = page.locator('#git');
	const tooltip = page.locator('#git-panel');
	const teamGit = page.locator('#team-git');
	const states = [
		[{ kind: 'repo', root: '/workspace/feature', branch: 'main' }, 'Git: main · /workspace/feature'],
		[{ kind: 'no-commit' }, 'Git repository has no commits'],
		[{ kind: 'unavailable', reason: 'Git timed out.' }, 'Git is unavailable'],
		[{ kind: 'none' }, 'Git is off for this folder'],
	];
	const sendBox = await page.locator('#send').boundingBox();
	for (const mode of ['dark', 'light']) {
		await theme(mode);
		for (const [state, title] of states) {
			await page.evaluate(value => updateGit(value), state);
			await page.locator('#git[data-kind="' + state.kind + '"]').waitFor();
			assert.deepEqual(await page.locator('#send').boundingBox(), sendBox);
			assert.equal(await git.getAttribute('aria-label'), title);
			assert.equal(await git.getAttribute('aria-describedby'), 'git-panel');
			assert.equal(await teamGit.isVisible(), state.kind !== 'repo');
			await git.hover();
			await page.locator('#git-panel[role=tooltip]').waitFor();
			const text = await tooltip.textContent();
			assert.ok(text.includes(title) && text.includes('/workspace/feature'));
			if (state.reason) { assert.ok(text.includes(state.reason)); }
			assert.equal(await page.locator('#git-actions').isVisible(), false);
			await check('git-' + state.kind + '-' + mode, '#git-panel');
			if (state.kind !== 'repo') {
				await teamGit.hover();
				await page.locator('#team-git-panel').waitFor();
				assert.equal(await page.locator('#team-git-panel').textContent(), await page.locator('#git-details').textContent());
			}
		}
	}
	await page.mouse.move(0, 0);
	await git.focus();
	await tooltip.waitFor();
	await page.keyboard.press('Enter');
	await page.locator('#git-panel[role=dialog]').waitFor();
	await check('git-actions', '#git-panel');
	await page.locator('#git-refresh').click();
	assert.deepEqual(await page.evaluate(() => calls.at(-1)), { type: 'refreshGit', tabId: '0' });
	await page.keyboard.press('Escape');
	assert.equal(await tooltip.isVisible(), false);
	assert.equal(await git.evaluate(el => el === document.activeElement), true);
	await git.click();
	await page.locator('#git-init').click();
	assert.deepEqual(await page.evaluate(() => calls.at(-1)), { type: 'initGit', tabId: '0' });
	await page.evaluate(() => updateGit({ kind: 'none' }, false));
	await git.click();
	assert.equal(await page.locator('#git-init').isVisible(), false);
	await page.keyboard.press('Escape');
	assert.deepEqual(await page.evaluate(() => {
		const workspace = '\n\n<otrion-team from="workspace">\nWorkspace: /project · Git: not a Git repository\n</otrion-team>';
		const reminder = '\n\n<otrion-team role="conductor" reminder="true">\nRules\n</otrion-team>';
		return [teamPrompt('Question' + workspace).text, ...['', reminder].map(rules =>
			teamPrompt('<otrion-team-report>\nDone' + rules + workspace + '\n</otrion-team-report>').report)];
	}), ['Question', 'Done', 'Done']);
	await page.setViewportSize({ width: 230, height: 520 });
	await theme('high-contrast');
	await git.hover();
	await tooltip.waitFor();
	await check('git-narrow', '.controls');
	const box = await tooltip.boundingBox();
	assert.ok(box.x >= 0 && box.x + box.width <= 230 && box.y >= 0);
	await page.keyboard.press('Escape');
	await page.evaluate(() => {
		window.postMessage({ type: 'gitState', tabId: '0', cwd: '/workspace/feature', git: { kind: 'repo', root: '/workspace/feature', branch: 'main' } });
		window.postMessage({ type: 'gitState', tabId: '2', cwd: '/workspace/feature', git: { kind: 'unavailable' } });
		window.postMessage({ type: 'gitState', tabId: '0', cwd: '/previous', git: { kind: 'none' } });
	});
	await page.locator('#git[data-kind=repo]').waitFor();
	assert.equal(await teamGit.textContent(), 'No Git · shared');
	await teamGit.focus();
	await page.locator('#team-git-panel').waitFor();
	await check('git-team-narrow', '#team-bar');
	await page.keyboard.press('Escape');
	await tree.evaluate(el => el.scrollTop = 0);
	await check('team-narrow', '#team-members');
	await page.evaluate(() => openSession('7'));
	await page.locator('#input[contenteditable=false]').waitFor();
	assert.equal(await page.locator('#input').getAttribute('aria-placeholder'), 'Waiting for worker-6');
	const reportWidth = await page.evaluate(() => {
		const row = document.createElement('div');
		document.body.append(row);
		renderTeamReport(row, '### worker-1 · Build the API — finished · isolated changes await user application\n\nReady.');
		const fits = row.scrollWidth <= row.clientWidth && row.querySelector('small').textContent === 'worker-1 finished';
		row.remove();
		return fits;
	});
	assert.equal(reportWidth, true);

	// A full-length chain without the optional reporting or review fields.
	await page.evaluate(() => {
		const members = [{ id: '7', role: 'conductor', title: 'Conductor', agent: 'claude', detail: 'Claude Code', state: 'idle' }];
		for (let i = 1; i <= 24; i++) {
			members.push({
				id: 'deep-' + i, role: 'worker', name: 'worker-' + i, title: 'Task ' + i, agent: 'codex', detail: 'Codex',
				state: i === 1 ? 'input' : 'blocked', dependsOn: i === 1 ? [] : ['worker-' + (i - 1)],
			});
		}
		window.postMessage({ type: 'team', tabId: '7', team: { name: 'Deep team', members } });
	});
	await item('deep-24').waitFor();
	assert.equal(await item('deep-24').getAttribute('aria-level'), '25');
	assert.equal(await tree.evaluate(el => el.scrollWidth <= el.clientWidth), true);
	await item(7).focus();
	await page.keyboard.press('End');
	assert.equal(await item('deep-24').evaluate(el => el === document.activeElement), true);
	await page.keyboard.press('ArrowLeft');
	assert.equal(await item('deep-23').evaluate(el => el === document.activeElement), true);
	await page.keyboard.press('Home');
	assert.equal(await item(7).evaluate(el => el === document.activeElement), true);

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
	console.log('Otrion team sidebar, Git indicators and profile editor passed.');
} finally {
	await browser.close();
}
