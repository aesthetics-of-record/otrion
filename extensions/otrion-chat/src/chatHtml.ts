/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { agentIds } from './agentCatalog';

export function chatHtml(web: vscode.Webview, media: vscode.Uri, scripts: vscode.Uri) {
	const nonce = randomBytes(16).toString('base64');
	const resource = (dir: vscode.Uri, file: string) => web.asWebviewUri(vscode.Uri.joinPath(dir, file));
	const mermaid = resource(media, 'mermaid.js');
	const icon = (path: string) => `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="${path}"/></svg>`;
	const placeholder = 'Ask about your code, @ for context, / for commands…';
	const arrow = icon('M12 19V5m-6 6 6-6 6 6');
	const gitIcon = icon('M6 3v12m0 0a3 3 0 1 0 0 6 3 3 0 1 0 0-6 M18 9a3 3 0 1 0 0-6 3 3 0 1 0 0 6c0 5-8 2-10 7');
	const compareIcon = icon('M3 5h7v14H3z M14 5h7v14h-7z');
	const close = icon('M6 6l12 12M18 6 6 18');
	const agentAction = (id: string, label: string, glyph: string) =>
		`<button type="button" data-agent-action="${id}" aria-haspopup="dialog" aria-controls="session-actions" aria-expanded="false">${glyph}<span>${label}</span>${icon('m9 6 6 6-6 6')}</button>`;
	return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${web.cspSource} https: data:; style-src ${web.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; connect-src ${web.cspSource};">
<style>
	${agentIds.map(id => '[data-agent="' + id + '"] .agent-icon { mask-image: url("' + resource(media, id + '.svg') + '"); }').join('\n')}
	body { margin: 0; background: var(--vscode-sideBar-background); }
	#chat-loading:not([hidden]) { position: fixed; inset: 0; display: grid; place-content: center; justify-items: center; gap: 8px; color: var(--vscode-descriptionForeground); font: 12px var(--vscode-font-family, system-ui); opacity: 0; animation: chat-loading-in 160ms ease-out 180ms forwards; }
	@keyframes chat-loading-in { to { opacity: 1; } }
	@media (prefers-reduced-motion: reduce) { #chat-loading:not([hidden]) { animation-duration: 0s; } }
</style>
<link rel="stylesheet" href="${resource(media, 'chat.css')}">
</head><body>
	<template id="mermaid-controls">
		<button type="button" class="mermaid-source" data-diagram="${vscode.l10n.t('Diagram')}">${vscode.l10n.t('Code')}</button>
		<button type="button" class="mermaid-preview" aria-pressed="false" aria-label="${vscode.l10n.t('Zoom Diagram')}"><img alt="${vscode.l10n.t('Mermaid diagram')}"></button>
	</template>
	<template id="copy-action"><button type="button" class="transcript-action">${icon('M10.5 3.5h7a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-7a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2Z M4.5 7.5v11a2 2 0 0 0 2 2h9')}${icon('m4.5 12 4.3 4.3q.7.7 1.4 0l9.3-9.3')}</button></template>
	<div id="chat-loading" role="status"><img src="${resource(media, 'orbit.svg')}" width="32" height="32" alt=""><span>Loading chat…</span></div>
	<div id="chat-column">
	<button type="button" id="compare-answers" aria-controls="comparison" aria-expanded="false" hidden>${compareIcon}<span>Compare answers</span></button>
	<section id="comparison" aria-label="Compare answers" hidden>
		<p id="compare-question"></p>
		<div id="answers"></div>
	</section>
	<main id="thread" hidden>
		<section id="welcome" aria-label="New conversation">
			<img src="${resource(media, 'orbit.svg')}" alt="">
			<h1 id="welcome-title"></h1>
			<div id="home" hidden>
				<div id="home-setup" hidden>
					<p id="home-instruction"></p>
					<button id="home-settings" type="button">Open Otrion Settings <span aria-hidden="true">→</span></button>
				</div>
				<div id="home-sessions" hidden>
					<button id="home-new" aria-controls="session-menu" aria-expanded="false" type="button"><span aria-hidden="true">＋</span> New chat</button>
					<h2>Recent conversations</h2>
					<div id="recent-list"></div>
					<p id="recent-status" role="status"></p>
					<button id="recent-settings" class="agent-settings-link" type="button" hidden>Open agent settings</button>
				</div>
			</div>
		</section>
		<section id="messages" aria-label="Conversation messages">
			<section id="agent-request" tabindex="-1" aria-live="polite" aria-label="Agent request" hidden></section>
		</section>
	</main>
	<section id="session-menu" class="popover" aria-labelledby="session-menu-title" hidden>
		<header><h2 id="session-menu-title"></h2><button type="button" class="icon-button" id="history-close" aria-label="Close sessions" hidden>${icon('M6 6l12 12M18 6 6 18')}</button></header>
		<input id="history-search" type="search" aria-label="Filter session history" placeholder="Find a session…" hidden>
		<div id="session-choices" class="menu-choices"></div>
		<label id="session-location" hidden>
			${gitIcon}
			<select id="isolation" aria-label="Working folder for the new session">
				<option value="shared">Current folder</option>
				<option value="changes">Worktree with local changes</option>
				<option value="head">Worktree from HEAD</option>
			</select>
		</label>
		<p id="history-status" role="status"></p>
		<button id="history-settings" class="agent-settings-link" type="button" hidden>Open agent settings</button>
		<p id="no-matches" hidden>No sessions found.</p>
	</section>
	<div id="agent-drop" hidden><span>Drop to add to agent</span></div>
	<footer hidden>
		<input id="image-picker" type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden>
		<details id="resume-warning" hidden>
			<summary>Session model changed</summary>
			<div id="resume-warning-detail"></div>
		</details>
		<div id="status" role="status" hidden><span></span></div>
		<section id="follow-ups" aria-label="Queued messages" hidden>
			<div id="queue-count"></div>
			<div id="queue-list"></div>
			<div id="queue-error" role="status"></div>
		</section>
		<section id="setup" aria-labelledby="setup-title" hidden>
			<div role="status"><strong id="setup-title"></strong><p id="setup-text"></p></div>
			<div class="setup-actions"><button id="configure" type="button"></button><button type="button" id="retry-connection" hidden>Retry connection</button></div>
		</section>
		<section id="model-panel" tabindex="-1" class="popover" aria-label="Model settings" hidden>
			<h2>Model</h2>
			<div id="model-options"></div>
			<p id="option-note" role="status"></p>
		</section>
		<section id="choice-panel" class="popover menu-choices" aria-label="Option choices" hidden></section>
		<section id="mode-panel" class="popover" aria-label="Agent mode" hidden>
			<h2>Agent mode</h2>
			<div id="mode-options" class="menu-choices"></div>
			<p id="mode-note" role="status"></p>
		</section>
		<section id="suggestions" class="popover menu-choices" role="listbox" aria-label="Composer suggestions" hidden></section>
		<form aria-label="Message composer">
			<div id="compare-draft" class="draft-extra" hidden>
				<button id="recipients" type="button" aria-haspopup="dialog"></button>
				<button type="button" class="icon-button" aria-label="Cancel comparison">${close}</button>
			</div>
			<div id="transfer-draft" class="draft-extra" hidden>
				<details>
					<summary></summary>
					<textarea aria-label="Context to send" spellcheck="false"></textarea>
				</details>
				<button type="button" class="icon-button" aria-label="Remove context">${close}</button>
			</div>
			<div id="attached-images" class="image-strip" role="group" aria-label="Attached images" hidden></div>
			<div class="composer-text">
				<div id="input" contenteditable="plaintext-only" role="textbox" aria-multiline="true" aria-label="Chat message" aria-controls="suggestions" aria-autocomplete="list" aria-placeholder="${placeholder}"></div>
				<span class="composer-placeholder" aria-hidden="true">${placeholder}</span>
			</div>
			<div class="controls">
				<button id="context" type="button" class="icon-button" aria-controls="context-panel" aria-expanded="false" aria-haspopup="true" aria-label="Add context and manage session" title="Add context and manage session">${icon('M12 5v14M5 12h14')}</button>
				<button id="mode" type="button" aria-label="Agent mode" aria-controls="mode-panel" aria-expanded="false" title="Agent mode">Mode</button>
				<button id="model" type="button" aria-controls="model-panel" aria-expanded="false" aria-label="Model settings"><span id="model-name">Model</span></button>
				<button id="folder" type="button" aria-controls="context-panel" aria-haspopup="true" aria-label="Session folder" hidden>${icon('M3 7V5h6l2 2h10v12H3z')}<span id="folder-name"></span></button>
				<span class="controls-spacer"></span>
				<button type="button" id="jump-request" hidden>Review</button>
				<button id="git" type="button" class="icon-button" aria-label="Checking Git status…" aria-describedby="git-panel" aria-controls="git-panel" aria-haspopup="dialog" aria-expanded="false" disabled>${gitIcon}${icon('M5 5l14 14M19 5 5 19')}</button>
				<button id="send" class="primary" type="submit" aria-label="Send message" title="Send message (Enter)" disabled>${arrow}</button>
				<button id="stop" class="primary" type="button" aria-label="Stop response" title="Stop response" hidden><span class="square"></span></button>
			</div>
		</form>
		<section id="git-panel" class="popover git-panel" role="tooltip" hidden>
			<div id="git-details"></div>
			<div id="git-actions" hidden>
				<div id="worktree-actions" class="menu-choices" hidden>
					<button type="button" data-tree="diff">View Changes</button>
					<button type="button" data-tree="open">Open Worktree</button>
					<button type="button" data-tree="apply">Apply Changes</button>
					<button type="button" data-tree="discard">Discard Worktree…</button>
				</div>
				<div class="setup-actions">
					<button type="button" id="git-refresh">Refresh</button>
					<button type="button" id="git-init" hidden>Initialize Repository…</button>
				</div>
			</div>
		</section>
		<section id="context-panel" class="popover menu-choices" aria-labelledby="context-title" hidden>
			<h2 id="context-title">Add context</h2>
			<button type="button" data-add="attach">${icon('M8 13l7-7a3 3 0 0 1 4.2 4.2l-9 9a5 5 0 0 1-7.1-7.1l9.2-9.2m-6.2 12.2a1.4 1.4 0 0 0 2 2l8.4-8.4')}<span>Files</span></button>
			<button type="button" data-add="image">${icon('M3 5h18v14H3z M3 16l5-5 4 4 3-3 6 6 M16 9h.01')}<span>Images</span></button>
			<button type="button" data-add="folder">${icon('M3 7V5h6l2 2h10v12H3z')}<span>Folder</span></button>
			<button type="button" data-add="mention">${icon('M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Zm0 0v1.5a2.5 2.5 0 0 0 5 0V12a9 9 0 1 0-3.5 7.1')}<span>Mentions</span></button>
			<button type="button" data-add="command">${icon('M4 4h16v16H4z M14.5 7.5l-5 9')}<span>Commands</span></button>
			<div class="session-links">
				${agentAction('review', 'Review with', icon('M10 17a7 7 0 1 1 0-14 7 7 0 0 1 0 14Zm5-2 6 6M7 10l2 2 4-4'))}
				${agentAction('continue', 'Continue with', icon('M3 17v-2a6 6 0 0 1 6-6h11m-5-5 5 5-5 5'))}
				${agentAction('compare', 'Compare answers', compareIcon)}
			</div>
			<div class="session-links">
				<button type="button" id="session-tools" aria-haspopup="dialog" aria-controls="session-actions" aria-expanded="false">${icon('M3 7h4m4 0h10M3 17h10m4 0h4M11 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M17 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0')}<span>Session actions</span>${icon('m9 6 6 6-6 6')}</button>
				<button type="button" id="plugin-tools" aria-haspopup="dialog" aria-controls="session-actions" aria-expanded="false">${icon('M3 3h7v7H3zM14 14h7v7h-7zM3 14h7v7H3zM17.5 3v7M14 6.5h7')}<span>Plugins</span>${icon('m9 6 6 6-6 6')}</button>
			</div>
			<section id="workspace-section" aria-labelledby="workspace-title">
				<div class="workspace-heading"><h2 id="workspace-title">Workspace</h2>
					<button id="workspace-add" type="button" aria-label="Add Folder to Workspace" title="Add Folder to Workspace">${icon('M12 5v14M5 12h14')}</button>
				</div>
				<div id="workspace-folders"></div>
				<p id="workspace-status" role="status" hidden></p>
			</section>
		</section>
		<section id="session-actions" class="popover" role="dialog" aria-labelledby="actions-title" tabindex="-1" hidden></section>
	</footer>
	</div>
	<aside id="sessions-sidebar" aria-label="Agent sessions" hidden>
		<h2>Sessions</h2>
		<input type="search" id="sidebar-search" aria-label="Filter agent sessions" placeholder="Find a session…">
		<div id="sidebar-choices" class="menu-choices"></div>
		<p id="sidebar-status" role="status"></p>
		<button id="sidebar-settings" class="agent-settings-link" type="button" hidden>Open agent settings</button>
	</aside>
	<script nonce="${nonce}" src="${resource(media, 'markdown.js')}" data-mermaid="${mermaid}"></script>
	<script nonce="${nonce}" src="${resource(scripts, 'composer.js')}"></script>
	<script nonce="${nonce}" src="${resource(scripts, 'transcriptView.js')}"></script>
	<script nonce="${nonce}" src="${resource(scripts, 'sessionMenu.js')}"></script>
	<script nonce="${nonce}" src="${resource(scripts, 'agents.js')}"></script>
	<script nonce="${nonce}" src="${resource(scripts, 'decisions.js')}"></script>
	<script nonce="${nonce}" src="${resource(scripts, 'chat.js')}"></script>
</body></html>`;
}
