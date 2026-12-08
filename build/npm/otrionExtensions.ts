/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

export const otrionExtensionDirectories = [
	'extensions/otrion-chat',
	'extensions/otrion-dev-containers',
	'extensions/otrion-remote-ssh',
];

export const otrionExtensionMedia = [
	{ script: 'otrion-chat/esbuild.webview.mts', tsconfig: 'otrion-chat/preview-src/tsconfig.json' },
];
