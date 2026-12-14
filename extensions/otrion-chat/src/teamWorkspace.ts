/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { isAbsolute, relative, sep } from 'node:path';
import * as vscode from 'vscode';
import type { SessionRecord } from './chatSession';
import { reviewPatch } from './editReview';
import { memberFiles } from './orchestration';
import { applyWorktree, createWorktree, discardWorktree, sharedDiff, validateWorktree, worktreeDiff } from './teamWorktrees';

/** One checkout can be used by successive attempts and by reviewers. Only its current worker owns it. */
export class TeamWorkspace {
	private readonly preparing = new Set<string>();
	private readonly updating = new Set<string>();

	constructor(
		private readonly records: ReadonlyMap<string, SessionRecord>,
		private readonly members: (root: string) => SessionRecord[],
		private readonly busy: (id: string) => boolean,
		private readonly suspend: (id: string) => void,
	) {}

	unavailable(record: SessionRecord): string | undefined {
		const member = record.member;
		if (!member) { return undefined; }
		if (member.state === 'queued' || member.state === 'blocked') { return member.reason || 'Waiting for prerequisites.'; }
		if (this.preparing.has(record.id)) { return 'Preparing the working directory.'; }
		if (member.supersededBy) { return 'This task has been reassigned to ' + member.supersededBy + '.'; }
		if (member.discarded || member.applied) { return 'This worktree has been closed.'; }
		if (record.cwd && this.updating.has(record.cwd)) { return 'Updating the worktree.'; }
		if (member.isolated && !member.worktree && record.cwd === this.records.get(member.parent)?.cwd) { return 'No isolated workspace is available.'; }
		return undefined;
	}

	/** Selecting a restored task can launch its adapter before a new prompt. */
	async validate(record: SessionRecord) {
		const member = record.member;
		if (!member) { return; }
		const cwd = this.records.get(member.parent)?.cwd;
		const owner = member.workspaceOf && member.role === 'reviewer'
			? this.members(member.parent).find(other => other.member?.name === member.workspaceOf)?.member : member;
		if (!owner || !cwd || record.cwd !== (owner.worktree?.cwd ?? cwd) || (owner.isolated && !owner.worktree)) {
			throw new Error('The task’s original working directory is unavailable.');
		}
		if (owner.worktree) { await validateWorktree(owner.worktree, cwd); }
	}

	async prepare(record: SessionRecord) {
		const member = record.member;
		if (!member) { return; }
		const cwd = this.records.get(member.parent)?.cwd;
		if (!cwd) { throw new Error('The team has no working directory.'); }
		this.preparing.add(record.id);
		try {
			const source = member.workspaceOf ? this.members(member.parent).find(other => other.member?.name === member.workspaceOf)?.member : undefined;
			if (member.workspaceOf && !source) { throw new Error('The original workspace is unavailable.'); }
			const tree = member.worktree ?? source?.worktree;
			if (tree) {
				if (this.updating.has(tree.cwd) || source?.applied || source?.discarded) { throw new Error('The worktree is no longer available.'); }
				await validateWorktree(tree, cwd);
				if (member.role === 'worker' && !member.worktree && source?.supersededBy === member.name) {
					member.worktree = tree;
					delete source.worktree;
				}
				record.cwd = tree.cwd;
			} else if (member.isolated && member.role === 'worker' && !member.discarded && !member.applied) {
				const created = await createWorktree(cwd, !!member.dependsOn?.length);
				if (this.records.get(record.id) !== record || member.state !== 'working' || member.supersededBy) {
					await discardWorktree(created);
					return;
				}
				member.worktree = created;
				record.cwd = created.cwd;
			} else if (source?.isolated) {
				throw new Error('The requested isolated workspace is unavailable.');
			}
		} finally {
			this.preparing.delete(record.id);
		}
	}

	async action(record: SessionRecord, action: string) {
		const member = record.member;
		if (!member || !vscode.workspace.isTrusted) { return; }
		const cwd = this.records.get(member.parent)?.cwd;
		if (!cwd) { return; }
		const tree = member.worktree;
		if (tree) { await validateWorktree(tree, cwd); }
		if (action === 'diff') {
			const content = tree ? await worktreeDiff(tree) : await sharedDiff(cwd, memberFiles(member) ?? []);
			if (!content.trim()) { void vscode.window.showInformationMessage('No changes to show.'); return; }
			await reviewPatch(member.name, content, !!tree);
			return;
		}
		if (!tree) { return; }
		if (action === 'open') {
			await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(tree.cwd), { forceNewWindow: true });
			return;
		}
		const apply = action === 'apply';
		if ((!apply && action !== 'discard') || (apply && member.applied)) { return; }
		const label = apply ? 'Apply Changes' : 'Discard Worktree';
		const question = apply ? 'Apply this worktree’s changes to the project?' : 'Permanently delete this worktree and its local files?';
		const detail = tree.path + (apply ? '\nChanges will be left uncommitted. The checkout is retained until discarded.' : '\nThis also removes any unapplied changes.');
		if (await vscode.window.showWarningMessage(question, { modal: true, detail }, label) !== label) { return; }
		if (this.records.get(record.id) !== record || member.worktree !== tree || member.supersededBy ||
			this.updating.has(tree.cwd) || (apply && member.applied)) { return; }
		const related = this.members(member.parent).filter(other => other.cwd === tree.cwd);
		if (related.some(other => this.busy(other.id) || other.member?.pending) ||
			this.members(member.parent).some(other => other.member?.pending && other.member.workspaceOf === member.name)) {
			throw new Error('Wait for the worker and its reviewers to finish.');
		}
		const dirty = vscode.workspace.textDocuments.some(doc => doc.isDirty && doc.uri.scheme === 'file' &&
			[tree.path, ...(apply ? [tree.root] : [])].some(root => {
				const path = relative(root, doc.uri.fsPath);
				return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
			}));
		if (dirty) { throw new Error('Save unsaved changes in this workspace first.'); }
		this.updating.add(tree.cwd);
		try {
			for (const other of related) { this.suspend(other.id); }
			if (apply) {
				const changed = await applyWorktree(tree);
				for (const other of related) { other.member!.applied = true; }
				void vscode.window.showInformationMessage(changed ? 'Changes applied to the working directory.' : 'No changes to apply.');
			} else {
				await discardWorktree(tree);
				delete member.worktree;
				for (const other of related) { other.member!.discarded = true; }
				if (!member.applied && !member.supersededBy) {
					member.state = 'failed';
					member.reason = 'Worktree discarded before applying changes.';
					member.reported = false;
				}
			}
		} finally {
			this.updating.delete(tree.cwd);
		}
	}
}
