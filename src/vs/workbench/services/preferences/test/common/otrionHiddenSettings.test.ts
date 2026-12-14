/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import assert from 'assert';
import { ensureNoDisposablesAreLeakedInTestSuite } from '../../../../../base/test/common/utils.js';
import { getHiddenSettingPatterns, withoutHiddenSettings } from '../../common/otrionHiddenSettings.js';
import { ISetting, ISettingsGroup } from '../../common/preferences.js';

suite('Otrion hidden settings', () => {
	ensureNoDisposablesAreLeakedInTestSuite();

	const range = { startLineNumber: -1, startColumn: -1, endLineNumber: -1, endColumn: -1 };
	const setting = (key: string): ISetting => ({ range, key, keyRange: range, value: null, valueRange: range, description: [], descriptionRanges: [] });
	const group = (id: string, ...sections: string[][]): ISettingsGroup => ({ id, title: id, range, titleRange: range, sections: sections.map(keys => ({ settings: keys.map(setting) })) });
	const keys = (groups: ISettingsGroup[]) => groups.map(group => [group.id, ...group.sections.map(section => section.settings.map(setting => setting.key))]);

	const groups = [
		group('commonlyUsed', ['chat.agent.maxRequests']),
		group('chat', ['chat.agent.maxRequests', 'chat.disableAIFeatures'], ['mcp', 'mcp.gallery.enabled', 'inlineChat.enableV2']),
		group('application', ['telemetry.telemetryLevel', 'telemetry.feedback.enabled'], ['settingsSync.ignoredSettings'], ['update.mode', 'update.showReleaseNotes', 'http.proxy']),
		group('workbench', ['workbench.enableExperiments', 'workbench.cloudChanges.autoResume', 'workbench.settings.showAISearchToggle', 'workbench.colorTheme', 'mcpx.kept', 'accessibility.signals.chatRequestSent', 'accessibility.signals.save']),
	];

	test('hides the settings of services this product leaves out', () => {
		const patterns = getHiddenSettingPatterns({ defaultChatAgent: { enabled: false }, enableTelemetry: false });
		assert.deepStrictEqual(keys(withoutHiddenSettings(groups, patterns)), [
			['commonlyUsed'],
			['application', ['telemetry.feedback.enabled'], ['update.mode', 'http.proxy']],
			['workbench', ['workbench.colorTheme', 'mcpx.kept', 'accessibility.signals.save']],
		]);
	});

	test('shows the settings of services the product configures', () => {
		const patterns = getHiddenSettingPatterns({
			defaultChatAgent: { enabled: true },
			releaseNotesUrl: 'https://example.com/notes',
			tasConfig: { endpoint: 'https://example.com/tas', telemetryEventName: 'event', assignmentContextTelemetryPropertyName: 'context' },
			'configurationSync.store': { url: 'https://example.com/sync', insidersUrl: '', stableUrl: '', canSwitch: false, authenticationProviders: {} },
			'editSessions.store': { url: 'https://example.com/changes', authenticationProviders: {} },
		});
		assert.deepStrictEqual({ patterns, groups: withoutHiddenSettings(groups, patterns) }, { patterns: [], groups });
	});
});
