/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import './media/otrionChat.css';
import { escapeMarkdownSyntaxTokens, MarkdownString } from '../../../../base/common/htmlContent.js';
import { localize } from '../../../../nls.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';

/** An agent session of the Otrion Chat extension that is working or waiting for the user. */
export interface IRunningSession {
	readonly label: string;
	/** The session waits for an approval or an answer instead of working. */
	readonly waiting: boolean;
}

/** The words of a dialog that asks before running agent sessions are stopped. */
export interface IStopSessionsPrompt {
	readonly message: string;
	/** Introduces the list of sessions. */
	readonly detail: string;
	/** What stopping the sessions means for the user. */
	readonly note: string;
	readonly primaryButton: string;
}

/** The most sessions the dialog names before it counts the rest. */
const listedSessions = 5;

/** Keeps the entries that describe a session. The Otrion Chat extension passes them as a command argument. */
export function validRunningSessions(sessions: readonly IRunningSession[] | undefined): IRunningSession[] {
	return Array.isArray(sessions) ? sessions.filter(session => typeof session?.label === 'string') : [];
}

/** Names the sessions that would stop and asks the user whether they may. Resolves to whether they may. */
export async function confirmStoppingSessions(dialogService: IDialogService, sessions: readonly IRunningSession[], prompt: IStopSessionsPrompt): Promise<boolean> {
	const names = sessions.slice(0, listedSessions).map(session => {
		const label = escapeMarkdownSyntaxTokens(session.label.length > 80 ? session.label.slice(0, 79) + '…' : session.label);
		return '- ' + (session.waiting ? localize('otrionChat.sessions.waiting', "{0} (waiting for you)", label) : label);
	});
	if (sessions.length > listedSessions) {
		names.push('- ' + localize('otrionChat.sessions.more', "and {0} more", sessions.length - listedSessions));
	}
	const { confirmed } = await dialogService.confirm({
		type: 'warning',
		message: prompt.message,
		detail: prompt.detail,
		primaryButton: prompt.primaryButton,
		cancelButton: localize('otrionChat.sessions.later', "Not Now"),
		custom: {
			markdownDetails: [
				{ markdown: new MarkdownString(names.join('\n')), classes: ['otrion-chat-sessions-list'] },
				{ markdown: new MarkdownString().appendText(prompt.note), classes: ['otrion-chat-sessions-note'] },
			],
		},
	});
	return confirmed;
}
