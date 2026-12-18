/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { isAbsolute, relative, sep } from 'node:path';
import * as vscode from 'vscode';
import { agents } from './agentCatalog';
import type { createSession, SessionRecord } from './chatSession';
import { reviewPatch } from './editReview';
import { gitState } from './gitState';
import { applyWorktree, createWorktrees, discardWorktree, validateWorktree, worktreeDiff, type Worktree } from './worktrees';

/** Related chats can inspect the same checkout. Its history belongs to the original project. */
export interface SessionWorktree {
	project: string;
	tree: Worktree;
	state?: 'applied' | 'discarded';
}

type Session = Pick<ReturnType<typeof createSession>, 'busy' | 'activeChildren' | 'awaitingInput' | 'configuring' | 'snapshot' | 'suspend'>;

/** Manage checkout lifetime independently of tabs, including chats reopened from history. */
export class SessionWorktrees {
	private readonly updating = new Set<string>();

	constructor(
		private readonly inWorkspace: (project: string) => boolean,
		private readonly records: ReadonlyMap<string, SessionRecord>,
		private readonly session: (id: string) => Session | undefined,
		private readonly hasDraft: (id: string) => boolean,
	) {}

	unavailable(record: SessionRecord) {
		const checkout = record.worktree;
		if (!checkout) { return undefined; }
		if (this.updating.has(checkout.tree.path)) { return vscode.l10n.t('Updating worktree…'); }
		if (checkout.state === 'discarded') { return vscode.l10n.t('Worktree discarded.'); }
		if (checkout.state === 'applied') { return vscode.l10n.t('Changes applied. This chat is read-only.'); }
		return undefined;
	}

	async validate(record: SessionRecord) {
		const checkout = record.worktree;
		if (!checkout) { return; }
		if (!vscode.workspace.isTrusted || !this.inWorkspace(checkout.project) || record.cwd !== checkout.tree.cwd) {
			throw new Error(vscode.l10n.t('Open the original project to use this worktree.'));
		}
		await validateWorktree(checkout.tree, checkout.project);
	}

	/** Check the host again at dispatch time. Never fall back to running in the source folder. */
	async prepare(project: string, options: { count: number; includeChanges: boolean; parent?: Worktree }, current: () => boolean) {
		const cwd = options.parent?.cwd ?? project;
		const valid = () => vscode.workspace.isTrusted && this.inWorkspace(project) && current();
		if (!valid()) { return; }
		if ((await gitState(project, true)).kind !== 'repo' || (cwd !== project && (await gitState(cwd, true)).kind !== 'repo')) {
			throw new Error(vscode.l10n.t('Worktrees require a Git repository with a commit.'));
		}
		if (!valid()) { return; }
		const source = new vscode.CancellationTokenSource();
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const creating = createWorktrees(cwd, { ...options, token: source.token });
			// Avoid flashing a notification over the composer for fast local checkouts.
			const delay = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 700); });
			const trees = await Promise.race([creating, delay]) ?? await vscode.window.withProgress({
				location: vscode.ProgressLocation.Notification, cancellable: true,
				title: options.count === 1 ? vscode.l10n.t('Creating worktree…') : vscode.l10n.t('Preparing isolated chats…'),
			}, async (_, token) => {
				const listener = token.onCancellationRequested(() => source.cancel());
				try { return await creating; } finally { listener.dispose(); }
			});
			if (source.token.isCancellationRequested || !valid()) {
				await Promise.all(trees.map(discardWorktree));
				return;
			}
			return trees.map(tree => ({ tree, project }));
		} catch (error) {
			if (source.token.isCancellationRequested) { return; }
			throw error;
		} finally {
			clearTimeout(timer);
			source.dispose();
		}
	}

	private ready(tree: Worktree, apply: boolean) {
		const related = [...this.records.values()].filter(other => other.worktree?.tree.path === tree.path);
		const sessions = related.flatMap(other => this.session(other.id) ?? []);
		if (sessions.some(tab => tab.busy || tab.activeChildren || tab.awaitingInput || tab.configuring)) {
			throw new Error(vscode.l10n.t('Wait for chats using this worktree to finish.'));
		}
		if (related.some(other => this.hasDraft(other.id) || other.queue?.length)) {
			throw new Error(vscode.l10n.t('Send or clear drafts and queued messages in chats using this worktree first.'));
		}
		const parents = apply && tree.parent ? [...this.records.values()].filter(other => other.worktree?.tree.path === tree.parent) : [];
		if (apply && tree.parent) {
			if (!parents.length || parents.some(other => this.unavailable(other))) {
				throw new Error(vscode.l10n.t('The source worktree is no longer editable. You can still view these changes.'));
			}
			if (parents.some(other => {
				const session = this.session(other.id);
				return session?.busy || session?.activeChildren || session?.awaitingInput || session?.configuring;
			})) {
				throw new Error(vscode.l10n.t('Wait for the source worktree to finish.'));
			}
		}
		const dirty = vscode.workspace.textDocuments.some(doc => doc.isDirty && doc.uri.scheme === 'file' &&
			[tree.path, ...(apply ? [tree.parent ?? tree.root] : [])].some(root => {
				const path = relative(root, doc.uri.fsPath);
				return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
			}));
		if (dirty) { throw new Error(vscode.l10n.t('Save unsaved changes in this workspace first.')); }
		return { related, sessions, parents };
	}

	async action(record: SessionRecord, action: string, current = () => !!this.session(record.id)) {
		const checkout = record.worktree;
		if (!current() || !checkout || checkout.state === 'discarded' || this.updating.has(checkout.tree.path) || !vscode.workspace.isTrusted) { return; }
		const { tree, state } = checkout;
		const name = agents[record.agent].name;
		await this.validate(record);
		if (!current() || this.updating.has(tree.path) || checkout.state !== state) { return; }
		if (action === 'open') {
			await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(tree.cwd), { forceNewWindow: true });
			return;
		}
		if (action === 'diff') {
			const patch = await worktreeDiff(tree);
			if (patch) { await reviewPatch(name, patch); }
			else { void vscode.window.showInformationMessage(vscode.l10n.t('No changes to show.')); }
			return;
		}
		if (action !== 'apply' && action !== 'discard') { return; }
		const apply = action === 'apply';
		if (apply && state) { return; }
		this.ready(tree, apply);
		const label = apply ? vscode.l10n.t('Apply Changes') : vscode.l10n.t('Discard Worktree');
		const question = !apply ? vscode.l10n.t('Permanently delete the {0} worktree?', name)
			: tree.parent ? vscode.l10n.t('Apply changes from {0} to the source worktree?', name)
				: vscode.l10n.t('Apply changes from {0} to the original project?', name);
		const detail = apply
			? vscode.l10n.t('Changes will be unstaged in {0}. Chats using this worktree will become read-only.', tree.parent ?? tree.root)
			: vscode.l10n.t('All local files in {0}, including unapplied edits, will be removed. Chat history will be kept.', tree.path);
		if (await vscode.window.showWarningMessage(question, { modal: true, detail }, label) !== label) { return; }
		if (this.records.get(record.id) !== record || !current() || this.updating.has(tree.path) ||
			!vscode.workspace.isTrusted || !this.inWorkspace(checkout.project) || checkout.state !== state) { return; }
		const { related, sessions, parents } = this.ready(tree, apply);

		this.updating.add(tree.path);
		if (apply && tree.parent) { this.updating.add(tree.parent); }
		try {
			for (const parent of parents) { this.session(parent.id)?.snapshot(); }
			for (const tab of sessions) { tab.suspend(); tab.snapshot(); }
			if (apply) {
				if (!await applyWorktree(tree)) {
					void vscode.window.showInformationMessage(vscode.l10n.t('No changes to apply.'));
					return;
				}
				void vscode.window.showInformationMessage(tree.parent ? vscode.l10n.t('Changes applied to the source worktree.') : vscode.l10n.t('Changes applied to the original project.'));
			} else {
				await discardWorktree(tree);
			}
			for (const other of related) { other.worktree!.state = apply ? 'applied' : 'discarded'; }
		} finally {
			this.updating.delete(tree.path);
			if (apply && tree.parent) { this.updating.delete(tree.parent); }
			for (const other of [...related, ...parents]) { this.session(other.id)?.snapshot(); }
		}
	}
}
