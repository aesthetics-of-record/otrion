/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import './media/otrionSessionTabs.css';
import { $, addDisposableListener, getWindow } from '../../../../base/browser/dom.js';
import { StandardMouseEvent } from '../../../../base/browser/mouseEvent.js';
import { URI } from '../../../../base/common/uri.js';
import { CodeDataTransfers } from '../../../../platform/dnd/browser/dnd.js';
import { renderIcon } from '../../../../base/browser/ui/iconLabel/iconLabels.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { ThemeIcon } from '../../../../base/common/themables.js';
import { toAction } from '../../../../base/common/actions.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { localize } from '../../../../nls.js';
import { ICommandService } from '../../../../platform/commands/common/commands.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from '../../../../platform/contextview/browser/contextView.js';
import { IWorkbenchLayoutService, Parts } from '../../../services/layout/browser/layoutService.js';

interface SessionTab {
	id: string;
	title: string;
	agent: string;
	logo?: string;
	active: boolean;
	saved: boolean;
	busy?: boolean;
}

/** Native title-area tabs for sessions published by the Otrion Chat extension. */
export class OtrionSessionTabs extends Disposable {
	constructor(
		area: HTMLElement,
		minimumWidth: number,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IContextMenuService contextMenuService: IContextMenuService,
		@ICommandService commandService: ICommandService,
		@IWorkbenchLayoutService layoutService: IWorkbenchLayoutService,
	) {
		super();
		const strip = $('.otrion-session-tabs');
		strip.setAttribute('aria-label', localize('otrionSessionTabs', "Chat sessions"));
		area.prepend(strip);
		const key = 'otrion.chat.tabs';
		const keys = new Set([key]);
		const getTabs = () => contextKeyService.getContextKeyValue<SessionTab[]>(key) ?? [];
		let selected: string | undefined;
		const render = () => {
			const tabs = getTabs();
			const offset = strip.scrollLeft;
			const focused = (strip.ownerDocument.activeElement as HTMLElement | null)?.dataset.session;
			strip.replaceChildren();
			for (const tab of tabs) {
				const item = $('.otrion-session-tab');
				item.classList.toggle('selected', tab.active);
				const button = document.createElement('button');
				const label = $('span.otrion-session-title');
				label.textContent = tab.title;
				if (tab.busy) {
					const spinner = renderIcon(ThemeIcon.modify(Codicon.loading, 'spin'));
					spinner.classList.add('otrion-session-busy');
					spinner.setAttribute('aria-hidden', 'true');
					button.append(spinner);
				} else if (tab.logo && /^[a-zA-Z0-9+/]+=*$/.test(tab.logo)) {
					const logo = $('i.otrion-agent-icon');
					logo.setAttribute('aria-hidden', 'true');
					logo.style.maskImage = 'url(data:image/svg+xml;base64,' + tab.logo + ')';
					button.append(logo);
				}
				button.setAttribute('aria-label', tab.busy
					? localize('otrionSessionTabBusy', "{0} · {1}, working", tab.agent, tab.title)
					: tab.agent + ' · ' + tab.title);
				button.append(label);
				button.draggable = true;
				button.title = tab.agent + ' · ' + tab.title;
				button.dataset.session = tab.id;
				button.setAttribute('aria-pressed', String(tab.active));
				item.append(button);
				strip.append(item);
			}
			strip.scrollLeft = offset;
			if (focused) { strip.querySelector<HTMLElement>(`[data-session="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true }); }
			const next = tabs.find(tab => tab.active)?.id;
			if (selected !== next) { strip.querySelector('.selected')?.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }
			selected = next;
		};
		const sessionButton = (event: Event) => (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-session]');
		this._register(addDisposableListener(strip, 'click', event => {
			const id = sessionButton(event)?.dataset.session;
			if (id) { void commandService.executeCommand('otrion.chat.activateTab', id); }
		}));
		this._register(addDisposableListener(strip, 'auxclick', event => {
			const id = sessionButton(event)?.dataset.session;
			if (event.button === 1 && id) { event.preventDefault(); void commandService.executeCommand('otrion.chat.closeTab', id); }
		}));
		this._register(addDisposableListener(strip, 'wheel', (event: WheelEvent) => {
			if (event.ctrlKey || event.deltaX || !event.deltaY || strip.scrollWidth <= strip.clientWidth) { return; }
			event.preventDefault();
			const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? strip.clientWidth : 1;
			strip.scrollLeft += event.deltaY * scale;
		}, { passive: false }));
		this._register(addDisposableListener(strip, 'dragstart', event => {
			const id = sessionButton(event)?.dataset.session;
			if (!id || !event.dataTransfer) { return; }
			const resource = URI.from({ scheme: 'otrion-session', path: '/' + id });
			event.dataTransfer.effectAllowed = 'copyMove';
			event.dataTransfer.setData(CodeDataTransfers.EDITORS, JSON.stringify([{ resource, options: { override: 'otrion.chat.session', pinned: true } }]));
			event.stopPropagation();
		}));
		const showTabMenu = (button: HTMLButtonElement, anchor: StandardMouseEvent | HTMLElement) => {
			const tabs = getTabs();
			const id = button.dataset.session!;
			const index = tabs.findIndex(tab => tab.id === id);
			if (index < 0) { return; }
			const action = (mode: string, label: string, enabled = true) => toAction({
				id: 'otrion.chat.close.' + mode, label, enabled, run: () => commandService.executeCommand('otrion.chat.closeTab', id, mode)
			});
			contextMenuService.showContextMenu({ getAnchor: () => anchor, getActions: () => [
				action('one', localize('otrionCloseTab', "Close")),
				action('others', localize('otrionCloseOthers', "Close Others"), tabs.length > 1),
				action('right', localize('otrionCloseRight', "Close to the Right"), index < tabs.length - 1),
				action('saved', localize('otrionCloseSaved', "Close Saved"), tabs.some(tab => tab.saved)),
				action('all', localize('otrionCloseAll', "Close All")),
			] });
		};
		this._register(addDisposableListener(strip, 'contextmenu', event => {
			const button = sessionButton(event);
			if (!button) { return; }
			event.preventDefault();
			event.stopPropagation();
			showTabMenu(button, new StandardMouseEvent(getWindow(strip), event));
		}));
		this._register(addDisposableListener(strip, 'keydown', event => {
			const button = sessionButton(event);
			if (button && (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10'))) {
				event.preventDefault();
				event.stopPropagation();
				showTabMenu(button, button);
			}
		}));
		const sidebarKey = 'otrion.chat.sessionsSidebarOpen';
		const sidebarKeys = new Set([sidebarKey]);
		let addedWidth = 0;
		this._register(contextKeyService.onDidChangeContext(event => {
			if (!event.affectsSome(sidebarKeys)) { return; }
			const part = Parts.AUXILIARYBAR_PART;
			if (layoutService.isAuxiliaryBarMaximized() || !layoutService.isVisible(part)) { addedWidth = 0; return; }
			const size = layoutService.getSize(part);
			if (contextKeyService.getContextKeyValue<boolean>(sidebarKey)) {
				layoutService.setSize(part, { ...size, width: size.width + 220 });
				addedWidth = layoutService.getSize(part).width - size.width;
			} else if (addedWidth > 0) {
				layoutService.setSize(part, { ...size, width: Math.max(minimumWidth, size.width - addedWidth) });
				addedWidth = 0;
			}
		}));
		this._register(contextKeyService.onDidChangeContext(e => { if (e.affectsSome(keys)) { render(); } }));
		render();
	}
}
