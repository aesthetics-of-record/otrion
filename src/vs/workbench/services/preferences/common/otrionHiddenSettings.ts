/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { IProductConfiguration } from '../../../../base/common/product.js';
import { ISettingsGroup } from './preferences.js';

type HiddenSettingsProduct = Pick<IProductConfiguration, 'enableTelemetry' | 'releaseNotesUrl' | 'tasConfig' | 'configurationSync.store' | 'editSessions.store'> & {
	readonly defaultChatAgent?: { readonly enabled?: boolean };
};

/** Settings of the built-in chat, which the product replaces with its own. */
const builtInChatSettings = [
	'chat.*',
	'inlineChat.*',
	'mcp',
	'mcp.*',
	'github.copilot.*',
	'agents.*',
	'accessibility.alert.chat*',
	'accessibility.chat.*',
	'accessibility.openChatEditedFiles',
	'accessibility.signals.chat*',
	'accessibility.signals.voice*',
	'accessibility.verboseChatProgressUpdates',
	'accessibility.verbosity.chat*',
	'accessibility.verbosity.inlineChat',
	'accessibility.verbosity.mcpServerConfiguration',
	'accessibility.verbosity.panelChat',
	'accessibility.verbosity.terminalChat*',
	'notebook.experimental.cellChat',
	'notebook.experimental.generate',
	'search.searchView.keywordSuggestions',
	'search.searchView.semanticSearchBehavior',
	'terminal.integrated.chatAgentTools.*',
	'workbench.browser.enableChatTools',
	'workbench.browser.sendElementsToChat.*',
	'workbench.commandPalette.experimental.askChatLocation',
	'workbench.commandPalette.experimental.enableNaturalLanguageSearch',
	'workbench.commandPalette.showAskInChat',
	'workbench.settings.enableNaturalLanguageSearch',
	'workbench.settings.showAISearchToggle',
];

/**
 * Patterns of the settings that have no effect in this product, so the Settings editor leaves them out.
 * A pattern is a setting key, or a key prefix followed by `*`. The settings stay registered:
 * `settings.json` accepts them and a value there keeps applying.
 */
export function getHiddenSettingPatterns(product: HiddenSettingsProduct): string[] {
	const patterns: string[] = [];
	if (product.defaultChatAgent?.enabled === false) {
		patterns.push(...builtInChatSettings);
	}
	if (product.enableTelemetry === false) {
		patterns.push('telemetry.telemetryLevel', 'telemetry.enableTelemetry', 'telemetry.enableCrashReporter');
	}
	if (!product['configurationSync.store']) {
		patterns.push('settingsSync.*');
	}
	if (!product['editSessions.store']) {
		patterns.push('workbench.cloudChanges.*', 'workbench.experimental.cloudChanges.*');
	}
	if (!product.tasConfig) {
		patterns.push('workbench.enableExperiments');
	}
	if (!product.releaseNotesUrl) {
		patterns.push('update.showReleaseNotes', 'update.showReleaseHighlightsVideo');
	}
	return patterns;
}

/**
 * Returns the groups without the settings that match a pattern, and without the sections and
 * groups this leaves empty. The first group stays even when empty, because the Settings editor
 * takes it to be the commonly used settings.
 */
export function withoutHiddenSettings(groups: ISettingsGroup[], patterns: readonly string[]): ISettingsGroup[] {
	if (!patterns.length) {
		return groups;
	}
	const keys = new Set<string>();
	const prefixes: string[] = [];
	for (const pattern of patterns) {
		if (pattern.endsWith('*')) {
			prefixes.push(pattern.slice(0, -1));
		} else {
			keys.add(pattern);
		}
	}
	const hidden = (key: string) => keys.has(key) || prefixes.some(prefix => key.startsWith(prefix));
	const result: ISettingsGroup[] = [];
	for (const [index, group] of groups.entries()) {
		const sections = group.sections
			.map(section => ({ ...section, settings: section.settings.filter(setting => !hidden(setting.key)) }))
			.filter(section => section.settings.length);
		if (index === 0 || sections.length) {
			result.push({ ...group, sections });
		}
	}
	return result;
}
