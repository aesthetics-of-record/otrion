/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import './media/otrionChat.css';
import { $, addDisposableListener, append, EventType, getWindow } from '../../../../base/browser/dom.js';
import { RunOnceScheduler } from '../../../../base/common/async.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { KeyCode, KeyMod } from '../../../../base/common/keyCodes.js';
import { Disposable, MutableDisposable } from '../../../../base/common/lifecycle.js';
import { Schemas } from '../../../../base/common/network.js';
import { URI } from '../../../../base/common/uri.js';
import { ContentWidgetPositionPreference, ICodeEditor, IContentWidget, IContentWidgetPosition, MouseTargetType } from '../../../../editor/browser/editorBrowser.js';
import { EditorContributionInstantiation, registerEditorContribution } from '../../../../editor/browser/editorExtensions.js';
import { ICodeEditorService } from '../../../../editor/browser/services/codeEditorService.js';
import { Selection, SelectionDirection } from '../../../../editor/common/core/selection.js';
import { CursorChangeReason } from '../../../../editor/common/cursorEvents.js';
import { IEditorContribution } from '../../../../editor/common/editorCommon.js';
import { EditorContextKeys } from '../../../../editor/common/editorContextKeys.js';
import { ITextModel } from '../../../../editor/common/model.js';
import { localize, localize2 } from '../../../../nls.js';
import { Action2, MenuId, MenuRegistry, registerAction2 } from '../../../../platform/actions/common/actions.js';
import { CommandsRegistry, ICommandService } from '../../../../platform/commands/common/commands.js';
import { ContextKeyExpr } from '../../../../platform/contextkey/common/contextkey.js';
import { IDialogService } from '../../../../platform/dialogs/common/dialogs.js';
import { ServicesAccessor } from '../../../../platform/instantiation/common/instantiation.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { KeybindingWeight } from '../../../../platform/keybinding/common/keybindingsRegistry.js';
import { IProductService } from '../../../../platform/product/common/productService.js';
import { ActiveAuxiliaryContext, ResourceContextKey } from '../../../common/contextkeys.js';
import { registerWorkbenchContribution2, WorkbenchPhase } from '../../../common/contributions.js';
import { IEditorGroupsService } from '../../../services/editor/common/editorGroupsService.js';
import { IViewsService } from '../../../services/views/common/viewsService.js';
import { OtrionChatNotifications } from './otrionChatNotifications.js';
import { confirmStoppingSessions, IRunningSession, validRunningSessions } from './otrionChatSessionsDialog.js';

const chatViewId = 'otrion.chat';
/** Registered by the Otrion Chat extension. Reveals the composer after adding the given line ranges of a file. */
const focusComposerId = '_otrion.chat.focusComposer';
const addSelectionId = 'otrion.chat.addSelection';
const toggleChatId = 'otrion.chat.toggle';
const category = localize2('otrionCategory', "Otrion");

MenuRegistry.appendMenuItem(MenuId.AuxiliaryBarTitle, {
	command: {
		id: 'otrion.chat.toggleSessions',
		title: localize('toggleOtrionSessions', "Toggle Agent Sessions Sidebar"),
		icon: Codicon.layoutSidebarRight,
		toggled: ContextKeyExpr.has('otrion.chat.sessionsSidebarOpen'),
	},
	group: 'navigation',
	order: 2,
	when: ActiveAuxiliaryContext.isEqualTo('workbench.view.extension.otrion-chat')
});

/** The file shown in an editor, if chat agents can read it. Untitled and virtual documents have none. */
function chatFile(editor: ICodeEditor): URI | undefined {
	const uri = editor.getModel()?.uri;
	return !editor.isSimpleWidget && (uri?.scheme === Schemas.file || uri?.scheme === Schemas.vscodeRemote) ? uri : undefined;
}

/** The last line a selection covers. A selection that ends at the start of a line leaves that line out. */
function lastLine(selection: Selection) {
	return selection.endColumn === 1 && selection.endLineNumber > selection.startLineNumber ? selection.endLineNumber - 1 : selection.endLineNumber;
}

/** Whether a selection contains more than whitespace, stopping at the first character found. */
function hasText(model: ITextModel, selection: Selection) {
	for (let line = selection.startLineNumber; line <= selection.endLineNumber; line++) {
		const first = model.getLineFirstNonWhitespaceColumn(line);
		const from = line === selection.startLineNumber ? selection.startColumn : 1;
		const to = line === selection.endLineNumber ? selection.endColumn : Number.MAX_SAFE_INTEGER;
		if (first && first < to && model.getLineLastNonWhitespaceColumn(line) > from) {
			return true;
		}
	}
	return false;
}

/** The line ranges an editor's selections cover, without duplicates or blank selections. */
function selectedLines(editor: ICodeEditor): [number, number][] {
	const model = editor.getModel();
	const ranges = new Map<string, [number, number]>();
	for (const selection of model ? editor.getSelections() ?? [] : []) {
		if (!selection.isEmpty() && hasText(model!, selection)) {
			const range: [number, number] = [selection.startLineNumber, lastLine(selection)];
			ranges.set(range.join(':'), range);
		}
	}
	return [...ranges.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
}

/** Shows the chat and focuses its composer, or hides the chat when it is visible. */
async function toggleChat(accessor: ServicesAccessor) {
	const views = accessor.get(IViewsService);
	const commands = accessor.get(ICommandService);
	const groups = accessor.get(IEditorGroupsService);
	if (views.isViewVisible(chatViewId)) {
		views.closeView(chatViewId);
		groups.activeGroup.focus();
	} else if (CommandsRegistry.getCommand(focusComposerId)) {
		await commands.executeCommand(focusComposerId);
	}
}

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: addSelectionId,
			title: localize2('otrionAddSelectionToChat', "Add Selection to Chat"),
			category,
			f1: true,
			precondition: EditorContextKeys.hasNonEmptySelection,
			keybinding: {
				primary: KeyMod.CtrlCmd | KeyCode.KeyL,
				when: ContextKeyExpr.and(EditorContextKeys.editorTextFocus, EditorContextKeys.hasNonEmptySelection),
				weight: KeybindingWeight.WorkbenchContrib
			},
			menu: {
				id: MenuId.EditorContext,
				group: '1_chat',
				order: 0,
				when: ContextKeyExpr.and(EditorContextKeys.hasNonEmptySelection, ContextKeyExpr.or(
					ResourceContextKey.Scheme.isEqualTo(Schemas.file),
					ResourceContextKey.Scheme.isEqualTo(Schemas.vscodeRemote)
				))
			}
		});
	}

	async run(accessor: ServicesAccessor) {
		const editors = accessor.get(ICodeEditorService);
		const commands = accessor.get(ICommandService);
		const editor = editors.getFocusedCodeEditor() ?? editors.getActiveCodeEditor();
		const file = editor && chatFile(editor);
		const lines = editor ? selectedLines(editor) : [];
		if (file && lines.length && CommandsRegistry.getCommand(focusComposerId)) {
			await commands.executeCommand(focusComposerId, file, lines);
		} else {
			// Text the agents cannot read, such as an untitled file, toggles the chat like an empty selection.
			await toggleChat(accessor);
		}
	}
});

registerAction2(class extends Action2 {
	constructor() {
		super({
			id: toggleChatId,
			title: localize2('otrionToggleChat', "Toggle Agent Chat"),
			category,
			f1: true,
			keybinding: {
				primary: KeyMod.CtrlCmd | KeyCode.KeyL,
				// The chat webview handles the same keys itself, because its overlay is outside the view's focus context.
				when: ContextKeyExpr.and(EditorContextKeys.editorTextFocus, EditorContextKeys.hasNonEmptySelection.negate()),
				weight: KeybindingWeight.WorkbenchContrib
			}
		});
	}

	run(accessor: ServicesAccessor) {
		return toggleChat(accessor);
	}
});

/** A button beside a selection that adds it to the chat, labeled with the keyboard shortcut that does the same. */
class AddToChatWidget extends Disposable implements IContentWidget {
	static readonly ID = 'otrion.addToChatHint';
	readonly allowEditorOverflow = true;
	/** Keeps the editor focused, so the command reads its selection. */
	readonly suppressMouseDown = true;
	private readonly domNode = $('.otrion-add-to-chat');
	private readonly shortcut = $('span.otrion-add-to-chat-keybinding');
	private position: IContentWidgetPosition | null = null;
	private visible = false;

	get isVisible() {
		return this.visible;
	}

	constructor(
		private readonly editor: ICodeEditor,
		private readonly keybindingService: IKeybindingService,
		run: () => void
	) {
		super();
		// The hint is a pointer shortcut for the keybinding it shows, so screen readers skip it.
		this.domNode.setAttribute('aria-hidden', 'true');
		append(this.domNode, $('span', undefined, localize('otrionAddToChat', "Add to Chat")), this.shortcut);
		this.updateShortcut();
		this._register(addDisposableListener(this.domNode, EventType.CLICK, e => {
			e.preventDefault();
			this.hide();
			run();
		}));
		this._register(keybindingService.onDidUpdateKeybindings(() => this.updateShortcut()));
	}

	private updateShortcut() {
		const label = this.keybindingService.lookupKeybinding(addSelectionId)?.getLabel();
		this.shortcut.textContent = label ?? '';
		this.shortcut.hidden = !label;
	}

	show(selection: Selection) {
		const model = this.editor.getModel();
		if (!model) { return; }
		// Sit beside the end of the selection the cursor is on: above a selection made upward, below one made downward.
		const upward = selection.getDirection() === SelectionDirection.RTL;
		const lineNumber = upward ? selection.startLineNumber : lastLine(selection);
		const lineEnd = { lineNumber, column: model.getLineMaxColumn(lineNumber) };
		// Long lines would put the hint out of view, so fall back to the cursor.
		const layout = this.editor.getLayoutInfo();
		const left = this.editor.getScrolledVisiblePosition(lineEnd)?.left;
		const fits = left !== undefined && left < layout.contentLeft + layout.contentWidth - this.domNode.offsetWidth;
		const preference = upward ? ContentWidgetPositionPreference.ABOVE : ContentWidgetPositionPreference.BELOW;
		this.position = {
			position: fits ? lineEnd : selection.getPosition(),
			preference: [preference, upward ? ContentWidgetPositionPreference.BELOW : ContentWidgetPositionPreference.ABOVE]
		};
		if (this.visible) {
			this.editor.layoutContentWidget(this);
		} else {
			this.visible = true;
			this.editor.addContentWidget(this);
		}
	}

	hide() {
		if (this.visible) {
			this.visible = false;
			this.editor.removeContentWidget(this);
		}
	}

	getId() {
		return AddToChatWidget.ID;
	}

	getDomNode() {
		return this.domNode;
	}

	getPosition() {
		return this.position;
	}

	override dispose() {
		this.hide();
		super.dispose();
	}
}

/** Offers to add a selection made with the mouse or keyboard to the chat, as Cmd+L or Ctrl+L does. */
class AddToChatHint extends Disposable implements IEditorContribution {
	static readonly ID = 'editor.contrib.otrionAddToChatHint';

	private readonly widget: AddToChatWidget;
	private readonly scheduler = this._register(new RunOnceScheduler(() => this.refresh(), 150));
	private readonly pointer = this._register(new MutableDisposable());
	private explicit = false;

	constructor(
		private readonly editor: ICodeEditor,
		@IKeybindingService keybindingService: IKeybindingService,
		@ICommandService commandService: ICommandService
	) {
		super();
		this.widget = this._register(new AddToChatWidget(editor, keybindingService, () => void commandService.executeCommand(addSelectionId)));
		this._register(editor.onDidChangeCursorSelection(e => {
			// Find results, navigation and edits also select text. Only offer selections the user made.
			this.explicit = e.reason === CursorChangeReason.Explicit;
			this.update();
		}));
		// Wait for a mouse selection to finish, wherever the button is released.
		this._register(editor.onMouseDown(e => {
			if (e.target.type === MouseTargetType.CONTENT_WIDGET && e.target.detail === AddToChatWidget.ID) { return; }
			this.widget.hide();
			this.pointer.value = addDisposableListener(getWindow(editor.getDomNode()), EventType.POINTER_UP, () => {
				this.pointer.clear();
				this.update();
			}, true);
		}));
		this._register(editor.onDidBlurEditorText(() => this.hide()));
		this._register(editor.onDidChangeModel(() => this.hide()));
		this._register(editor.onContextMenu(() => this.hide()));
	}

	private update() {
		if (this.pointer.value) { return; }
		if (this.widget.isVisible) {
			// Follow a keyboard selection right away once the hint shows.
			this.refresh();
		} else if (this.addableSelection()) {
			this.scheduler.schedule();
		} else {
			this.hide();
		}
	}

	private addableSelection() {
		const selection = this.editor.getSelection();
		return this.explicit && this.editor.hasTextFocus() && selection && !selection.isEmpty() && chatFile(this.editor)
			&& CommandsRegistry.getCommand(focusComposerId) && selectedLines(this.editor).length ? selection : undefined;
	}

	private refresh() {
		const selection = this.addableSelection();
		if (selection) { this.widget.show(selection); } else { this.widget.hide(); }
	}

	private hide() {
		this.scheduler.cancel();
		this.widget.hide();
	}
}

registerEditorContribution(AddToChatHint.ID, AddToChatHint, EditorContributionInstantiation.AfterFirstRender);
registerWorkbenchContribution2(OtrionChatNotifications.ID, OtrionChatNotifications, WorkbenchPhase.AfterRestored);

// The Otrion Chat extension asks this when the background service of another version of the product
// still runs sessions. That service cannot be used by this version, so it has to stop first.
CommandsRegistry.registerCommand('_otrion.chat.confirmOutdatedService', (accessor: ServicesAccessor, sessions: IRunningSession[]) => {
	const running = validRunningSessions(sessions);
	const product = accessor.get(IProductService).nameShort;
	return confirmStoppingSessions(accessor.get(IDialogService), running, {
		message: localize('otrionChat.outdated.message', "Stop the agent sessions from another version of {0}?", product),
		detail: running.length === 1
			? localize('otrionChat.outdated.oneSession', "{0} was updated while an agent session was running in the background. It has to stop before this version can keep sessions running in the background:", product)
			: localize('otrionChat.outdated.manySessions', "{0} was updated while {1} agent sessions were running in the background. They have to stop before this version can keep sessions running in the background:", product, running.length),
		note: localize('otrionChat.outdated.consequence', "Responses in progress are lost. Your conversations are saved, and you can continue them here."),
		primaryButton: localize({ key: 'otrionChat.outdated.stop', comment: ['&& denotes a mnemonic'] }, "&&Stop Sessions"),
	});
});
