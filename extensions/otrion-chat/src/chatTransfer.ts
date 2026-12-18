/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { isAbsolute, relative, resolve, sep } from 'node:path';
import { agents } from './agentCatalog';
import type { SessionRecord } from './chatSession';
import type { ChatMessage, PromptContext } from './transcript';
import { sessionDiff, trackedChanges, worktreeDiff, type Worktree } from './worktrees';

export type TransferKind = 'review' | 'continue';

function clipped(value: string, length: number) {
	return value.length > length ? value.slice(0, length) + '\n[… shortened]' : value;
}

/** Only collect edits inside the current folder. Tool arguments, command output and thoughts stay private. */
function editedFiles(rows: readonly ChatMessage[], cwd: string) {
	const paths = new Set<string>();
	const snapshots = new Map<string, string>();
	function add(path: string, before?: string, after?: string) {
		const local = relative(cwd, resolve(cwd, path));
		if (!local || isAbsolute(local) || local === '..' || local.startsWith('..' + sep) || local.includes('\0')) { return; }
		const file = local.split(sep).join('/');
		if (!paths.has(file) && paths.size >= 80) { return; }
		paths.add(file);
		if (after !== undefined && after !== before) {
			snapshots.set(file, file + '\nBefore\n' + clipped(before ?? '', 2000) + '\nAfter\n' + clipped(after, 2000));
		}
	}
	function collect(messages: readonly ChatMessage[]) {
		for (const row of messages) {
			if (row.conversation) { collect(row.conversation); }
			if (row.kind !== 'tool' || (row.status && row.status !== 'completed')) { continue; }
			if (row.toolKind === 'edit') {
				for (const location of row.locations ?? []) { add(location.path); }
			}
			for (const artifact of row.artifacts ?? []) {
				if (artifact.after !== undefined) { add(artifact.label, artifact.before, artifact.after); }
			}
		}
	}
	collect(rows);
	return { files: [...paths], snapshots: [...snapshots.values()] };
}

/** Preserve the original goal and the most recent exchanges within a bounded text budget. */
function conversation(rows: readonly ChatMessage[], review: boolean) {
	const turns = rows.filter(row => !row.kind && row.role !== 'Connection' && row.text.trim());
	const recent: string[] = [];
	let remaining = review ? 4000 : 16000;
	for (let index = turns.length - 1; index >= 0 && remaining > 0 && recent.length < (review ? 2 : 16); index--) {
		const row = turns[index];
		const entry = (row.role === 'You' ? 'User' : row.role) + '\n' + clipped(row.text, Math.min(remaining, review ? 2000 : 4000));
		remaining -= entry.length;
		recent.unshift(entry);
	}
	if (!review && turns.length > recent.length) {
		recent.unshift('Original request\n' + clipped(turns[0].text, 1600), '[… older messages omitted]');
	}
	return recent.join('\n\n');
}

/** Build a local draft. Nothing is sent to the destination until the user submits it. */
export async function transferDraft(source: SessionRecord, cwd: string, kind: TransferKind, snapshot?: Worktree) {
	const review = kind === 'review';
	const name = agents[source.agent].name;
	const { files, snapshots } = editedFiles(source.messages, cwd);
	const sections: string[] = [];
	// A second handoff should retain the task that started the first one.
	const earlier = source.messages.find(row => row.role === 'You' && row.context)?.context;
	if (!review && earlier) { sections.push(earlier.label + '\n' + clipped(earlier.text, 6000)); }
	sections.push(conversation(source.messages, review));
	if (files.length) { sections.push('Edited files\n' + clipped(files.join('\n'), 4000)); }
	if (review) {
		let patch = '';
		let tracked = '';
		try {
			if (source.worktree) { patch = await worktreeDiff(source.worktree.tree, true, snapshot); }
			else if (files.length) { patch = await sessionDiff(snapshot?.cwd ?? cwd, files); }
			else { tracked = await trackedChanges(snapshot?.cwd ?? cwd); }
		} catch {
			// Edits reported over ACP also work outside Git and after a commit.
		}
		if (patch) {
			const scope = source.worktree ? 'Worktree changes since creation' : 'Current changes in these files vs HEAD (may include unrelated edits)';
			sections.push(scope + '\n' + clipped(patch, 24000));
		} else if (snapshots.length) {
			sections.push('Recorded edits (check against the current files)\n' + clipped(snapshots.join('\n\n'), 24000));
		} else if (tracked) {
			sections.push('Tracked changes vs HEAD (may include unrelated files). Inspect the diff in this folder.\n' + clipped(tracked, 4000));
		} else if (!files.length) {
			sections.push('No individual edits were reported. Inspect the current working changes in this folder.');
		}
	}
	const context: PromptContext = { type: 'context', label: (review ? 'Changes' : 'Conversation') + ' from ' + name,
		text: sections.filter(Boolean).join('\n\n') };
	const text = review
		? 'Review these changes without editing files. Report concrete bugs and missing tests, with file and line references.'
		: 'Continue this work from the current files. Check what is already done before making changes.';
	return [context, { type: 'text', text }] as const;
}
