/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { raceTimeout } from '../../../../base/common/async.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { isLinux, isMacintosh } from '../../../../base/common/platform.js';
import { localize } from '../../../../nls.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { ILogService } from '../../../../platform/log/common/log.js';
import { INativeHostService } from '../../../../platform/native/common/native.js';
import { IProductService } from '../../../../platform/product/common/productService.js';
import { IUpdateService, StateType } from '../../../../platform/update/common/update.js';
import { IWorkbenchContribution, registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { ILifecycleService, ShutdownReason } from '../../../services/lifecycle/common/lifecycle.js';
import { IUnattendedRestartService } from '../../../services/lifecycle/common/unattendedRestart.js';
import { confirmStoppingSessions, IRunningSession, validRunningSessions } from '../browser/otrionChatSessionsDialog.js';

/** Registered by the Otrion Chat extension. Lists the agent sessions that are working or waiting for the user, in every window. */
const runningSessionsId = '_otrion.chat.runningSessions';
/** Registered by the Otrion Chat extension. Stops its background agent service and every agent in it. */
const stopForUpdateId = '_otrion.chat.stopForUpdate';

/**
 * Agent sessions of the Otrion Chat extension keep running in a background service while windows
 * reload and close. An update replaces the files that service runs from, so every session stops
 * before an update is installed. When a session is still running, the user is asked first.
 */
class OtrionChatUpdateGuard extends Disposable implements IWorkbenchContribution {

	static readonly ID = 'workbench.contrib.otrionChatUpdateGuard';

	constructor(
		@ILifecycleService lifecycleService: ILifecycleService,
		@IUnattendedRestartService unattendedRestartService: IUnattendedRestartService,
		@IUpdateService private readonly updateService: IUpdateService,
		@INativeHostService private readonly nativeHostService: INativeHostService,
		@IDialogService private readonly dialogService: IDialogService,
		@ICommandService private readonly commandService: ICommandService,
		@IProductService private readonly productService: IProductService,
		@ILogService private readonly logService: ILogService,
	) {
		super();
		this._register(lifecycleService.onBeforeShutdown(e => e.veto(this.vetoUpdate(e.reason), 'veto.otrionChat.update')));
		// Nobody is there to confirm an unattended restart, so a running session postpones it.
		this._register(unattendedRestartService.registerParticipant({
			check: async () => (await this.runningSessions()).length ? 'otrionChat.sessionInProgress' : undefined
		}));
	}

	/** Whether this shutdown ends with an update being installed. */
	private async installsUpdate(reason: ShutdownReason): Promise<boolean> {
		const state = this.updateService.state.type;
		if (state === StateType.Restarting) {
			return true;
		}
		// Windows and macOS install a prepared update as the application quits. Linux discards it.
		if (isLinux || (state !== StateType.Ready && state !== StateType.Updating && state !== StateType.Overwriting)) {
			return false;
		}
		return reason === ShutdownReason.QUIT
			|| (reason === ShutdownReason.CLOSE && !isMacintosh && await this.nativeHostService.getWindowCount() === 1);
	}

	private async runningSessions(): Promise<IRunningSession[]> {
		if (!CommandsRegistry.getCommand(runningSessionsId)) {
			return []; // The extension is not running in this window.
		}
		try {
			return validRunningSessions(await raceTimeout(this.commandService.executeCommand<IRunningSession[]>(runningSessionsId), 3000));
		} catch (error) {
			this.logService.warn('[OtrionChat] Could not list the running agent sessions', error);
			return [];
		}
	}

	/** Stops every agent session before an update, unless the user wants to keep a running one for now. */
	private async vetoUpdate(reason: ShutdownReason): Promise<boolean> {
		if (!await this.installsUpdate(reason) || !CommandsRegistry.getCommand(stopForUpdateId)) {
			return false;
		}
		const sessions = await this.runningSessions();
		if (sessions.length && !await this.confirm(sessions)) {
			return true;
		}
		try {
			await raceTimeout(this.commandService.executeCommand(stopForUpdateId), 8000);
		} catch (error) {
			this.logService.warn('[OtrionChat] Could not stop the background agent service', error);
		}
		return false;
	}

	private confirm(sessions: readonly IRunningSession[]): Promise<boolean> {
		const product = this.productService.nameShort;
		const restarting = this.updateService.state.type === StateType.Restarting;
		return confirmStoppingSessions(this.dialogService, sessions, {
			message: restarting ? localize('otrionChat.update.restartMessage', "Restart {0} to install the update?", product)
				: isMacintosh ? localize('otrionChat.update.quitMessage', "Quit {0} and install the update?", product)
					: localize('otrionChat.update.exitMessage', "Exit {0} and install the update?", product),
			detail: sessions.length === 1
				? localize('otrionChat.update.oneSession', "An agent session is still running and will be stopped:")
				: localize('otrionChat.update.manySessions', "{0} agent sessions are still running and will be stopped:", sessions.length),
			note: localize('otrionChat.update.consequence', "Responses in progress are lost. Your conversations are saved, and you can continue them after the update."),
			primaryButton: restarting ? localize({ key: 'otrionChat.update.restart', comment: ['&& denotes a mnemonic'] }, "&&Update and Restart")
				: isMacintosh ? localize({ key: 'otrionChat.update.quit', comment: ['&& denotes a mnemonic'] }, "&&Quit and Update")
					: localize({ key: 'otrionChat.update.exit', comment: ['&& denotes a mnemonic'] }, "&&Exit and Update"),
		});
	}
}

// Participants of unattended restarts have to register by this phase.
registerWorkbenchContribution2(OtrionChatUpdateGuard.ID, OtrionChatUpdateGuard, WorkbenchPhase.AfterRestored);
