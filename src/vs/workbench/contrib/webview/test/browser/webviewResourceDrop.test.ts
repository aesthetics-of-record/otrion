/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { mainWindow } from '../../../../../base/browser/window.js';
import { Emitter } from '../../../../../base/common/event.js';
import { toDisposable } from '../../../../../base/common/lifecycle.js';
import { mock } from '../../../../../base/test/common/mock.js';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { IOverlayWebview } from '../../browser/webview.js';
import { isOtrionChatWebview, registerWebviewResourceDrop } from '../../browser/webviewResourceDrop.js';

suite('WebviewResourceDrop', () => {
	const store = ensureNoDisposablesAreLeakedInTestSuite();

	test('sends resources dropped on the container and files dropped in the iframe', () => {
		const onDidDropFiles = store.add(new Emitter<readonly File[]>());
		const calls: object[] = [];
		let ignored = false;
		const webview = new class extends mock<IOverlayWebview>() {
			override container = document.createElement('div');
			override readonly onDidDropFiles = onDidDropFiles.event;
			override async postMessage(message: object) { calls.push(message); return true; }
			override windowDidDragEnd() { calls.push({ type: 'windowDidDragEnd' }); }
		};
		store.add(registerWebviewResourceDrop(webview, mainWindow, {
			ignoreDrag: () => ignored,
			resolvePath: file => file.name === 'unknown' ? '' : `/finder/${file.name}`
		}));

		// The webview replaces its container when it is first shown
		webview.container = document.createElement('div');
		mainWindow.document.body.append(webview.container);
		store.add(toDisposable(() => webview.container.remove()));

		const drag = (type: string) => {
			const dataTransfer = new DataTransfer();
			dataTransfer.setData('ResourceURLs', JSON.stringify(['file:///explorer/a.txt', 'untitled:b']));
			const event = new DragEvent(type, { dataTransfer, cancelable: true, bubbles: true });
			webview.container.dispatchEvent(event);
			return event.defaultPrevented;
		};
		ignored = true;
		const ignoredHandled = drag('drop');
		ignored = false;
		const handled = [drag('dragenter'), drag('dragover'), drag('drop')];
		drag('dragover');
		onDidDropFiles.fire([new File([], 'c.txt'), new File([], '폴더'), new File([], 'unknown')]);
		onDidDropFiles.fire([new File([], 'unknown')]);

		assert.deepStrictEqual({ ignoredHandled, handled, calls }, {
			ignoredHandled: false,
			handled: [true, true, true],
			calls: [
				{ type: 'resourceDrag', over: true },
				{ type: 'resourceDrag', over: false },
				{ type: 'windowDidDragEnd' },
				{ type: 'droppedResources', uris: ['file:///explorer/a.txt'] },
				{ type: 'resourceDrag', over: true },
				{ type: 'resourceDrag', over: false },
				{ type: 'droppedResources', uris: ['file:///finder/c.txt', 'file:///finder/%ED%8F%B4%EB%8D%94'] },
			]
		});
	});

	test('applies to Otrion chats only', () => {
		assert.deepStrictEqual([
			isOtrionChatWebview('otrion.chat', 'otrion.otrion-chat'),
			isOtrionChatWebview('otrion.chat.session', 'otrion.otrion-chat'),
			isOtrionChatWebview('otrion.settings', 'otrion.otrion-chat'),
			isOtrionChatWebview('otrion.chat', 'other.extension'),
		], [true, true, false, false]);
	});
});
