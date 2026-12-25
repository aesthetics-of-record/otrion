/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { addDisposableListener, EventType } from '../../../../base/browser/dom.js';
import { DataTransfers } from '../../../../base/browser/dnd.js';
import { CodeWindow } from '../../../../base/browser/window.js';
import { DisposableStore, IDisposable } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import { URI } from '../../../../base/common/uri.js';
import { CodeDataTransfers, containsDragType, extractEditorsDropData, getPathForFile } from '../../../../platform/dnd/browser/dnd.js';
import { IOverlayWebview } from './webview.js';

const otrionChatExtensionId = 'otrion.otrion-chat';
const otrionChatViewTypes = ['otrion.chat', 'otrion.chat.session'];

/** Whether the webview shows an Otrion chat, in the sidebar or as an editor. */
export function isOtrionChatWebview(viewType: string | undefined, extensionId: string | undefined): boolean {
	return extensionId === otrionChatExtensionId && viewType !== undefined && otrionChatViewTypes.includes(viewType);
}

interface IWebviewResourceDropOptions {
	/** Whether the current drag is not for the chat, such as an editor that splits the group of a chat editor. */
	readonly ignoreDrag?: () => boolean;
	readonly resolvePath?: (file: File) => string | undefined;
}

/**
 * Sends the files and folders dropped onto a chat webview to the chat. Paths of desktop files are only available in the
 * workbench, outside the sandboxed iframe.
 *
 * The drop usually reaches the webview's container, as the iframe ignores pointer events during a drag. A mouse move
 * without a pressed button ends that, which can happen while another application, such as Finder, owns the drag. The
 * iframe then takes the drop and hands its files over through {@link IOverlayWebview.onDidDropFiles}.
 *
 * Listens on the window, as the webview replaces its container when it is first shown.
 */
export function registerWebviewResourceDrop(webview: IOverlayWebview, targetWindow: CodeWindow, options?: IWebviewResourceDropOptions): IDisposable {
	const store = new DisposableStore();
	const resolvePath = options?.resolvePath ?? getPathForFile;
	const accepts = (e: DragEvent) => e.composedPath().includes(webview.container) && !options?.ignoreDrag?.() && containsDragType(e, DataTransfers.FILES, CodeDataTransfers.FILES, CodeDataTransfers.EDITORS, DataTransfers.RESOURCES);

	let over = false;
	const setOver = (value: boolean) => {
		if (over !== value) {
			over = value;
			void webview.postMessage({ type: 'resourceDrag', over });
		}
	};
	const drop = (resources: readonly URI[]) => {
		const uris = resources.filter(({ scheme }) => scheme === Schemas.file || scheme === Schemas.vscodeRemote).map(resource => resource.toString());
		if (uris.length) {
			void webview.postMessage({ type: 'droppedResources', uris });
		}
	};

	store.add(addDisposableListener(targetWindow, EventType.DRAG_LEAVE, e => {
		if (over && !(e.relatedTarget instanceof targetWindow.Node && webview.container.contains(e.relatedTarget))) {
			setOver(false);
		}
	}, true));
	store.add(addDisposableListener(targetWindow, EventType.DRAG_END, () => setOver(false), true));
	store.add(addDisposableListener(targetWindow, EventType.BLUR, () => setOver(false)));
	// Accepts on enter too: the target can change right before the drop, which then comes without a dragover
	for (const type of [EventType.DRAG_ENTER, EventType.DRAG_OVER]) {
		store.add(addDisposableListener(targetWindow, type, (e: DragEvent) => {
			setOver(accepts(e));
			if (over && e.dataTransfer) {
				e.preventDefault();
				e.dataTransfer.dropEffect = 'copy';
			}
		}, true));
	}
	store.add(addDisposableListener(targetWindow, EventType.DROP, e => {
		setOver(false);
		if (!accepts(e)) {
			return;
		}
		e.preventDefault();
		e.stopPropagation();
		webview.windowDidDragEnd();
		drop(extractEditorsDropData(e).flatMap(({ resource }) => resource ? [resource] : []));
	}, true));
	store.add(webview.onDidDropFiles(files => {
		setOver(false);
		drop(files.flatMap(file => {
			const path = resolvePath(file);
			return path ? [URI.file(path)] : [];
		}));
	}));

	return store;
}
