/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

// After building otrion-chat, run node extensions/otrion-chat/test/checkChatUi.ts [screenshot-directory].
// Uses Playwright Chromium by default. Set PLAYWRIGHT_CHANNEL=chrome to use installed Chrome.
import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import type { GitState } from '../src/gitState';

interface WebviewMessage {
	type: string;
	tabId?: string;
	action?: string;
	id?: string;
	target?: string;
	open?: boolean;
	request?: string;
	text?: string;
	parts: { text?: string }[];
}

declare global {
	interface Window {
		calls: WebviewMessage[];
		acquireVsCodeApi: () => { getState(): object; setState(): void; postMessage(message: WebviewMessage): void };
	}
}

const extension = new URL('../', import.meta.url);
const asset = (file: string) => readFile(new URL(file, extension), 'utf8');
const screenshots = process.argv[2] && resolve(process.argv[2]);
if (screenshots) { await mkdir(screenshots, { recursive: true }); }

const hooks = registerHooks({
	resolve: (name, context, next) => name === 'vscode' ? { url: 'test:vscode', shortCircuit: true } : next(name, context),
	load: (url, context, next) => url === 'test:vscode'
		? { format: 'module', source: 'export const Uri = { joinPath: (folder, name) => folder + "/" + name }; export const l10n = { t: message => message };', shortCircuit: true }
		: next(url, context),
});
const { chatHtml } = createRequire(extension)('./out/chatHtml.js');
hooks.deregister();
const origin = 'https://otrion.invalid';
const resourceOrigin = 'https://file+.vscode-resource.vscode-cdn.net';
const chat = chatHtml({ cspSource: 'https://*.vscode-cdn.net', asWebviewUri: (file: string) => resourceOrigin + '/' + file }, 'media', 'out/webview');
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
try {
	const page = await browser.newPage({ viewport: { width: 340, height: 780 } });
	page.setDefaultTimeout(5000);
	const errors: string[] = [];
	page.on('pageerror', error => errors.push(error.message));
	await page.route('**/*', async route => {
		const url = new URL(route.request().url());
		if (url.origin !== origin && url.origin !== resourceOrigin) { errors.push(url.origin); return route.abort(); }
		const path = url.pathname.slice(1);
		if (path === 'chat') {
			return route.fulfill({ contentType: 'text/html', body: chat });
		}
		if (!/^(media|out\/webview)\/[\w.-]+\.(js|css|svg)$/.test(path)) { return route.abort(); }
		return route.fulfill({ headers: { 'Access-Control-Allow-Origin': '*' }, contentType: path.endsWith('.js') ? 'text/javascript' : path.endsWith('.css') ? 'text/css' : 'image/svg+xml', body: await asset(path) });
	});
	await page.addInitScript(() => {
		window.calls = [];
		window.acquireVsCodeApi = () => ({ getState: () => ({}), setState() {}, postMessage: message => window.calls.push(message) });
	});
	async function check(label: string, selector: string) {
		assert.deepEqual(errors, []);
		assert.equal(await page.locator(selector).evaluate(element => element.scrollWidth <= element.clientWidth), true, label);
		if (screenshots) { await page.screenshot({ path: join(screenshots, label + '.png') }); }
	}
	async function theme(name: string) {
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
				'input-placeholderForeground': dark ? '#aaa' : '#555', 'input-foreground': fg, 'dropdown-foreground': fg, 'focusBorder': '#0078d4', contrastBorder: themeName.includes('contrast') ? fg : '',
			})) { document.body.style.setProperty('--vscode-' + key, value); }
			document.body.style.fontSize = '13px';
		}, name);
	}
	await page.goto(origin + '/chat');
	await theme('dark');
	const deliver = async (data: object) => page.evaluate(message => window.dispatchEvent(new MessageEvent('message', { data: message, origin: window.origin })), data);
	const call = (type: string) => page.evaluate(value => window.calls.findLast(entry => entry.type === value)!, type);
	const items = [{ id: 'claude', label: 'Claude Code' }, { id: 'codex', label: 'Codex' }, { id: 'grok', label: 'Grok Build' }];
	const cwd = '/workspace/feature';
	const state = (tabId: string, messages: object[], fields = {}) => deliver({
		type: 'state', tabId, cwd, agentName: 'Codex', selected: 'codex', allowed: true, trusted: true, connected: true,
		options: [{ kind: 'mode', current: 'Default', choices: [] }, { kind: 'model', current: 'GPT-5', choices: [] }],
		rowCount: messages.length, transcript: { full: true, version: 1, messages }, ...fields,
	});
	const updateGit = (git: GitState, canInit = false, tabId = 'a') => deliver({
		type: 'gitState', tabId, cwd, git, canInit, canIsolate: git.kind === 'repo',
	});
	const rows = [
		{ role: 'You', text: 'Keep my filters when I go back to the list.' },
		{ role: 'Codex', kind: 'subagent', title: 'Search history', childId: 'reader', status: 'completed', text: 'Check routing', conversation: [
			{ role: 'Search history', kind: 'subagent', title: 'Inspect tests', childId: 'tests', status: 'in_progress', text: '', conversation: [
				{ role: 'Inspect tests', kind: 'tool', toolKind: 'read', title: 'Read router.test.ts', status: 'completed' },
				{ role: 'Inspect tests', text: 'Missing a test' },
			] },
			{ role: 'Search history', text: 'The list reads its filters from the query string.' },
		] },
		{ role: 'Codex', text: 'Filters now survive back navigation. I added a regression test for the empty query.' },
	];
	await state('a', rows);
	await page.locator('#input').waitFor();
	const flow = 'flowchart LR\n  A[시작] --> B{승인?}\n  B -->|예| C[완료]\n';
	const mermaid = (text: string) => ({ role: 'Codex', text: '```mermaid\n' + text });
	await state('diagrams', [mermaid(flow)]);
	assert.equal(await page.locator('pre code.language-mermaid').textContent(), flow);
	assert.equal(await page.locator('.mermaid-renderer').count(), 0);
	const diagramRows = [
		mermaid(flow + '```'),
		{ role: 'You', text: '~~~Mermaid\nsequenceDiagram\n  Alice->>Bob: Hello!\n~~~' },
		mermaid('not a diagram\n```'),
		{ role: 'Codex', text: '```js\nconst a = 1;\n```' },
	];
	await state('diagrams', diagramRows);
	const diagrams = page.locator('.mermaid-preview');
	await diagrams.nth(1).waitFor();
	assert.equal(await diagrams.count(), 2);
	assert.deepEqual(await page.locator('pre:visible code').allTextContents(), ['not a diagram\n', 'const a = 1;\n']);
	assert.equal(await page.locator('.mermaid-renderer').getAttribute('sandbox'), 'allow-scripts');
	await check('mermaid-dark', '#messages');
	const darkImage = await diagrams.first().locator('img').getAttribute('src');
	await theme('light');
	await page.waitForFunction(dark => document.querySelector<HTMLImageElement>('.mermaid-preview img')!.src !== dark, darkImage);
	await check('mermaid-light', '#messages');
	await diagrams.first().click();
	assert.equal(await diagrams.first().getAttribute('aria-pressed'), 'true');
	await check('mermaid-zoom', '#messages');
	await page.locator('.mermaid-source').first().click();
	assert.equal(await page.locator('pre:visible').first().innerText(), flow);
	await page.locator('.code-bar .transcript-action').first().click();
	assert.equal((await call('copyCode')).text, flow);
	await page.locator('.mermaid-source').first().click();
	await diagrams.first().waitFor();
	await theme('dark');
	await state('a', rows);
	const git = page.locator('#git');
	const tooltip = page.locator('#git-panel');
	const repo: GitState = { kind: 'repo', root: cwd, branch: 'main' };
	const sendBox = await page.locator('#send').boundingBox();
	const review = page.locator('[data-agent-action=review]');
	const compare = page.locator('[data-agent-action=compare]');
	const handoff = page.locator('[data-agent-action=continue]');
	assert.ok(await review.isDisabled() && await compare.isDisabled());
	const states: GitState[] = [repo, { kind: 'no-commit' }, { kind: 'unavailable', reason: 'Git timed out.' }, { kind: 'none' }];
	for (const mode of ['dark', 'light']) {
		await theme(mode);
		for (const info of states) {
			await updateGit(info, true);
			assert.equal(await compare.isDisabled(), info.kind !== 'repo');
			assert.equal(await review.isDisabled(), info.kind !== 'repo');
			assert.ok(await handoff.isEnabled());
			assert.deepEqual(await page.locator('#send').boundingBox(), sendBox);
			await git.hover();
			await page.locator('#git-panel[role=tooltip]').waitFor();
			assert.ok((await tooltip.innerText()).includes(cwd));
			if (info.reason) { assert.ok((await tooltip.innerText()).includes(info.reason)); }
			assert.equal(await page.locator('#git-actions').isVisible(), false);
		}
	}
	await git.click();
	await page.locator('#git-init').click();
	assert.equal((await call('initGit')).tabId, 'a');
	await deliver({ type: 'sessionMenu', menu: 'new', items, gitKind: 'none' });
	assert.ok(await page.locator('#isolation').isDisabled());
	await deliver({ type: 'sessionLocation', gitKind: 'repo', project: cwd });
	assert.ok(await page.locator('#isolation').isEnabled());
	await deliver({ type: 'sessionLocation', gitKind: 'no-commit' });
	assert.ok(await page.locator('#isolation').isDisabled());
	await page.click('[data-choice=codex]');
	assert.deepEqual(await call('newSession'), { type: 'newSession', tabId: 'a', id: 'codex', isolation: 'shared' });
	await page.click('#context');
	await check('without-git', '#context-panel');
	await page.keyboard.press('Escape');
	await updateGit(repo);
	await deliver({ type: 'sessionMenu', menu: 'new', items, project: cwd, parallel: true });
	assert.equal(await page.locator('#isolation').inputValue(), 'changes');
	await deliver({ type: 'sessionLocation', gitKind: 'none' });
	assert.ok(await page.locator('#session-menu').isHidden());
	await deliver({ type: 'sessionMenu', menu: 'new', items, project: cwd });
	assert.equal(await page.locator('#isolation').inputValue(), 'shared');
	await page.selectOption('#isolation', 'changes');
	await check('new-session', '#session-menu');
	await page.click('[data-choice="claude"]');
	assert.deepEqual(await call('newSession'), { type: 'newSession', tabId: 'a', id: 'claude', isolation: 'changes' });
	const checkout = { worktree: 'active', workspace: 'example', folders: [{ name: 'example', path: '/workspace' }] };
	await state('a', rows, checkout);
	await updateGit({ kind: 'unavailable' });
	await page.fill('#input', 'Keep this draft');
	assert.ok(await page.locator('#send').isDisabled());
	assert.ok(await handoff.isDisabled());
	assert.ok(await page.locator('[data-tree=apply]').isDisabled());
	await page.fill('#input', '');
	await updateGit({ ...repo, branch: 'cd12ab34', detached: true });
	await state('a', rows, { ...checkout, activeChildren: true });
	assert.ok(await compare.isDisabled());
	assert.ok(await page.locator('[data-tree=discard]').isDisabled());
	await state('a', rows, checkout);
	assert.ok(await compare.isEnabled());
	assert.equal(await page.locator('#folder').isVisible(), false);
	assert.equal(await page.locator('#git-title').innerText(), 'Worktree · example · cd12ab34');
	await git.click();
	await check('worktree', '#git-panel');
	await page.click('[data-tree=diff]');
	assert.equal((await call('worktree')).action, 'diff');
	await theme('dark');
	await page.click('.subagent summary');
	await page.click('.subagent .subagent summary');
	await page.locator('.subagent .subagent .tool').waitFor();
	const child = rows[1].conversation![0];
	child.status = 'completed';
	child.conversation![1].text += ' for empty filters.';
	await deliver({ type: 'transcript', tabId: 'a', transcript: { full: false, base: 1, version: 2, length: rows.length, rows: [{ index: 1, message: rows[1] }] } });
	assert.ok((await page.locator('.subagent .subagent > details[open]').innerText()).includes('for empty filters.'));
	assert.equal(await page.locator('.subagent .subagent summary').first().evaluate(node => node === document.activeElement), true);
	await check('subagent', '#messages');
	const choose = async (action: string) => {
		await page.click('#context');
		await check('context', '#context-panel');
		await page.click('[data-agent-action=' + action + ']');
		await deliver({ type: 'agents', tabId: 'a', request: (await call('listAgents')).request, items });
	};
	await choose('review');
	assert.equal(await page.locator('.agent-choice[data-agent=codex]').count(), 0);
	await check('review', '#session-actions');
	await page.keyboard.press('Enter');
	assert.deepEqual(await call('startChats'), { type: 'startChats', action: 'review', agents: 'claude', tabId: 'a' });
	await deliver({ type: 'startChatsDone', tabId: 'a' });
	await state('b', [], { agentName: 'Claude Code', selected: 'claude' });
	const context = { type: 'context', label: 'Changes from Codex', text: 'Edited files\nsrc/router.ts\n\n+ persistFilters(query)' };
	await deliver({ type: 'restoreDraft', tabId: 'b', parts: [context, { type: 'text', text: 'Review these changes without editing files.' }], focus: true });
	await check('draft', 'footer');
	await page.click('#transfer-draft summary');
	await page.fill('#transfer-draft textarea', 'Updated context');
	await check('preview', '#transfer-draft');
	await state('a', rows);
	await state('b', []);
	await page.click('#send');
	assert.equal((await call('send')).parts[0].text, 'Updated context');
	await state('a', rows);
	await updateGit(repo);
	await choose('continue');
	await page.keyboard.press('Escape');
	assert.equal(await page.locator('#context-panel').isVisible(), true);
	await page.keyboard.press('Escape');
	await page.fill('#input', 'How should filters survive navigation?');
	await choose('compare');
	assert.ok(await page.locator('.session-submit .affirm').isEnabled());
	await page.click('.agent-choice[data-agent=claude]');
	assert.equal(await page.locator('.session-submit .affirm').isDisabled(), true);
	await page.click('.agent-choice[data-agent=claude]');
	await check('compare-select', '#session-actions');
	await page.click('.session-submit .affirm');
	assert.equal(await page.locator('#model').isVisible(), false);
	await check('compare-draft', 'footer');
	await updateGit({ kind: 'none' });
	assert.ok(await page.locator('#send').isDisabled());
	assert.ok(await page.locator('#recipients').isDisabled());
	await page.keyboard.press('Enter');
	assert.equal((await call('startChats')).action, 'review');
	await updateGit(repo);
	await page.keyboard.press('Enter');
	assert.deepEqual(await call('startChats'), { type: 'startChats', action: 'compare', agents: ['claude', 'codex'], tabId: 'a',
		parts: [{ type: 'text', text: 'How should filters survive navigation?' }] });
	await deliver({ type: 'comparisonSent', tabId: 'a' });
	await deliver({ type: 'startChatsDone', tabId: 'a' });
	await state('c', [], { comparison: true, ...checkout });
	await updateGit(repo, false, 'c');
	await deliver({ type: 'showComparison', tabId: 'c' });
	assert.equal((await call('comparison')).open, true);
	await page.keyboard.press('Escape');
	assert.equal((await call('comparison')).open, false);
	await page.click('#compare-answers');
	const answers = [
		{ ...items[0], id: 'c', agent: 'claude', worktree: 'active', changes: { summary: { files: 2, additions: 13, deletions: 5 } },
			question: 'How should filters survive navigation?', text: 'Put **shareable filters** in the URL. Preserve the search parameters when navigating back.' },
		{ ...items[1], id: 'd', agent: 'codex', text: 'Use the router to update the query string.\n\n1. Parse filters on load.\n2. Test back navigation.', waiting: true },
	];
	await deliver({ type: 'answers', tabId: 'c', answers });
	assert.equal(await page.locator('#answers > section').count(), 2);
	assert.equal(await page.locator('footer').isVisible(), false);
	for (const [name, width] of [['dark', 320], ['light', 800], ['high-contrast', 240]] as const) {
		await theme(name);
		await page.setViewportSize({ width, height: 680 });
		await check('answers-' + name, '#comparison');
		const [first, second] = await page.locator('#answers > section').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().x));
		assert.equal(first === second, width < 600);
	}
	await updateGit({ kind: 'no-commit' }, false, 'c');
	assert.ok(await page.locator('.answer-apply').first().isDisabled());
	await updateGit(repo, false, 'c');
	for (const [selector, action] of [['.answer-diff', 'diff'], ['.answer-apply', 'apply'], ['.discard-answer', 'discard']]) {
		await page.locator(selector).first().click();
		assert.deepEqual(await call('worktree'), { type: 'worktree', action, tabId: 'c', id: 'c' });
	}
	await page.click('#answers [data-agent=codex]');
	assert.equal((await call('openAnswer')).id, 'd');
	assert.equal(await page.locator('footer').isVisible(), true);
	await state('a', rows, { worktree: 'applied', locked: 'Changes applied. This chat is read-only.' });
	await updateGit(repo);
	assert.equal(await page.locator('#send').isDisabled(), true);
	assert.equal(await page.locator('#input').getAttribute('contenteditable'), 'false');
	await git.click();
	assert.equal(await page.locator('[data-tree=apply]').isVisible(), false);
	assert.equal(await page.locator('[data-tree=discard]').isVisible(), true);
	await page.keyboard.press('Escape');
	await state('a', rows, { worktree: 'discarded', locked: 'Worktree discarded.' });
	assert.equal(await git.isVisible(), false);
	await state('a', rows);
	await page.click('#context');
	await page.click('[data-agent-action=continue]');
	await deliver({ type: 'agents', tabId: 'a', request: (await call('listAgents')).request, items: [items[1]] });
	await page.locator('#session-actions').getByText('Open Agent Settings', { exact: true }).click();
	assert.equal((await call('settings')).target, 'agents');
	assert.deepEqual(errors, []);
} finally { await browser.close(); }
