/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { mainWindow } from '../../../../base/browser/window.js';
import { raceTimeout } from '../../../../base/common/async.js';
import { CancellationTokenSource } from '../../../../base/common/cancellation.js';
import { Disposable, DisposableMap, toDisposable } from '../../../../base/common/lifecycle.js';
import { isLinux, isMacintosh, isWeb, isWindows } from '../../../../base/common/platform.js';
import { URI } from '../../../../base/common/uri.js';
import { localize } from '../../../../nls.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { FocusMode } from '../../../../platform/native/common/native.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { IWorkbenchContribution } from '../../../common/contributions.js';
import { IHostService } from '../../../services/host/browser/host.js';

/** Registered by the Otrion Chat extension. Shows a session in the chat view or in its editor. */
const revealSessionId = '_otrion.chat.reveal';

/** What the Otrion Chat extension wants the user to know about a session. */
interface ISessionNotification {
	/** The session to show when the notification is clicked. */
	readonly session: string;
	/** `clear` withdraws the session's notification. `test` shows one whatever the user's setting is. */
	readonly notice: 'approval' | 'question' | 'finished' | 'failed' | 'clear' | 'test';
	/** The session's title. */
	readonly title: string;
	readonly agent: string;
	/** What the agent asks for, or why it stopped. */
	readonly detail?: string;
}

/** Makes text an agent or a user wrote fit a notification: one line, no control characters. */
function singleLine(text: string, length: number): string {
	const line = text.replace(/[\u0000-\u001f\u007f\s]+/g, ' ').trim();
	return line.length > length ? line.slice(0, length - 1) + '…' : line;
}

/** The system whose notification settings apply to this window, if it has any. */
function notificationSystem(): 'macos' | 'windows' | 'linux' | undefined {
	if (isWeb) {
		return undefined;
	}
	return isMacintosh ? 'macos' : isWindows ? 'windows' : isLinux ? 'linux' : undefined;
}

/**
 * Shows system notifications for the agent sessions of the Otrion Chat extension, so that a request
 * for approval or a finished response reaches a user who is working in another application.
 */
export class OtrionChatNotifications extends Disposable implements IWorkbenchContribution {

	static readonly ID = 'workbench.contrib.otrionChatNotifications';

	/** The notification on screen for each session. A session has one at a time. */
	private readonly active = this._register(new DisposableMap<string>());

	constructor(
		@IHostService private readonly hostService: IHostService,
		@IConfigurationService private readonly configurationService: IConfigurationService,
		@ICommandService private readonly commandService: ICommandService,
		@IOpenerService private readonly openerService: IOpenerService,
	) {
		super();
		this._register(CommandsRegistry.registerCommand('_otrion.chat.notify', (_accessor, notification: ISessionNotification) => this.notify(notification)));
		this._register(CommandsRegistry.registerCommand('_otrion.chat.notificationSystem', () => notificationSystem()));
		this._register(CommandsRegistry.registerCommand('_otrion.chat.openNotificationSettings', () => this.openSystemSettings()));
	}

	/** Resolves to whether the system accepted a notification. Whether the user allowed it to appear is not known. */
	private async notify(notification: ISessionNotification): Promise<{ shown: boolean }> {
		if (typeof notification?.session !== 'string' || typeof notification.title !== 'string' || typeof notification.agent !== 'string') {
			return { shown: false };
		}
		const { session, notice } = notification;
		this.active.deleteAndDispose(session);
		const body = this.body(notification);
		const mode = this.configurationService.getValue<string>('otrion.chat.notifications');
		// A session may be open in an auxiliary window of this window.
		const focused = this.hostService.hasFocus;
		if (!body || !notificationSystem() || (notice !== 'test' && (mode === 'off' || (mode !== 'always' && focused)))) {
			return { shown: false };
		}

		const source = new CancellationTokenSource();
		const toast = toDisposable(() => source.dispose(true));
		this.active.set(session, toast);
		if (!focused) {
			// Bounces the dock icon or flashes the taskbar button.
			await this.hostService.focus(mainWindow, { mode: FocusMode.Notify });
		}
		const result = this.hostService.showToast({
			title: singleLine(notification.title, 80),
			body,
			actions: notice === 'test' ? undefined : [localize('otrionChat.notification.open', "Open Session")],
		}, source.token);
		void result.then(async ({ clicked, actionIndex }) => {
			if (this.active.get(session) === toast) {
				this.active.deleteAndDispose(session);
			}
			if (notice !== 'test' && (clicked || typeof actionIndex === 'number')) {
				await this.hostService.focus(mainWindow, { mode: FocusMode.Force });
				await this.commandService.executeCommand(revealSessionId, session);
			}
		}).then(undefined, () => { /* The session or the window is gone. */ });
		// The toast stays until the user acts on it. Only a system without notifications answers at once.
		const first = await raceTimeout(result, 500).then(undefined, () => undefined);
		return { shown: first?.supported !== false };
	}

	private body({ notice, agent, detail }: ISessionNotification): string | undefined {
		const subject = typeof detail === 'string' ? singleLine(detail, 160) : '';
		switch (notice) {
			case 'approval':
				return subject ? localize('otrionChat.notification.approvalFor', "{0} needs your approval: {1}", agent, subject)
					: localize('otrionChat.notification.approval', "{0} needs your approval.", agent);
			case 'question':
				return subject ? localize('otrionChat.notification.questionAbout', "{0} asks: {1}", agent, subject)
					: localize('otrionChat.notification.question', "{0} has a question for you.", agent);
			case 'finished':
				return localize('otrionChat.notification.finished', "{0} finished its response.", agent);
			case 'failed':
				return subject ? localize('otrionChat.notification.failedWith', "{0} stopped: {1}", agent, subject)
					: localize('otrionChat.notification.failed', "{0} stopped unexpectedly.", agent);
			case 'test':
				return localize('otrionChat.notification.test', "Notifications work. You will hear from your agents here when they need you or finish.");
			default:
				return undefined;
		}
	}

	private async openSystemSettings(): Promise<void> {
		const system = notificationSystem();
		const settings = system === 'macos' ? 'x-apple.systempreferences:com.apple.Notifications-Settings.extension'
			: system === 'windows' ? 'ms-settings:notifications' : undefined;
		if (settings) {
			await this.openerService.open(URI.parse(settings), { openExternal: true });
		}
	}
}
