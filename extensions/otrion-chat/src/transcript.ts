/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import type { SessionUpdate } from './acp';

export interface ContentBlock {
	type: string;
	text?: string;
	name?: string;
	uri?: string;
	mimeType?: string;
	data?: string;
	resource?: { uri: string; text?: string };
}

export interface ToolContent {
	type: string;
	content?: ContentBlock;
	path?: string;
	oldText?: string | null;
	newText?: string;
	terminalId?: string;
}

/** A user prompt segment; mentioned files keep their identity so the transcript can show them as chips. */
export type MessagePart = { type: 'text'; text: string } | { type: 'resource_link'; uri: string; name: string; folder?: boolean };

/** The URI fragment of mentioned lines of a file, such as `L15` or `L15-L19`. */
export function lineFragment(start: number, end: number) {
	return start === end ? 'L' + start : 'L' + start + '-L' + end;
}

/** The first and last line a file mention covers, from its `#L15` or `#L15-L19` fragment. */
export function mentionedLines(uri: string): [number, number] | undefined {
	const match = /#L(?<start>[1-9]\d*)(?:-L(?<end>[1-9]\d*))?$/.exec(uri);
	if (!match?.groups) { return undefined; }
	const start = Number(match.groups.start);
	const end = Number(match.groups.end ?? start);
	return end >= start ? [start, end] : undefined;
}

/** The chip label of a file mention, with the lines it covers, as in `README.md (15-19)`. */
export function mentionName(file: string, lines?: [number, number]) {
	return lines ? file + ' (' + (lines[0] === lines[1] ? lines[0] : lines[0] + '-' + lines[1]) + ')' : file;
}

export interface PromptContext {
	type: 'context';
	label: string;
	text: string;
}

/** The exact text of the attached context is also available to clients outside Otrion. */
export function contextText(context: PromptContext) {
	return '\n\n' + context.label + '\n' + context.text;
}

/** Fold only text that matches what the user explicitly attached to this message. */
export function restoreContexts(previous: ChatMessage[], replay: ChatMessage[]) {
	const known = new Map<string, ChatMessage>();
	for (const row of previous) {
		if (row.role === 'You' && row.context) { known.set(row.text + contextText(row.context), row); }
	}
	if (!known.size) { return; }
	for (const row of replay) {
		const original = row.role === 'You' && known.get(row.text);
		if (original) {
			row.text = original.text;
			row.context = original.context;
			row.parts = original.parts;
		}
	}
}

export interface ChatMessage {
	context?: PromptContext;
	role: string;
	text: string;
	/** Set on user messages that mention files or folders. */
	parts?: MessagePart[];
	messageId?: string;
	kind?: 'thought' | 'tool' | 'plan' | 'notice' | 'compaction' | 'subagent' | 'decision';
	childId?: string;
	parentId?: string;
	conversation?: ChatMessage[];
	compactionId?: string;
	title?: string;
	status?: string;
	toolCallId?: string;
	toolKind?: string;
	locations?: { path: string; line?: number }[];
	input?: string;
	output?: string;
	terminal?: string;
	exit?: string;
	artifacts?: { label: string; text?: string; before?: string; after?: string; image?: string }[];
	entries?: { content: string; status: string }[];
}

export function firstPrompt(messages: readonly ChatMessage[]) {
	const prompt = messages.find(m => m.role === 'You')?.text;
	return prompt === undefined ? undefined : prompt.trim().split(/\r?\n/)[0].slice(0, 80) || undefined;
}

const limit = 32000;
function excerpt(value: string) {
	return value.length > limit ? value.slice(0, limit) + '\n… (output truncated)' : value;
}
function pretty(value: unknown) {
	return excerpt(typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? '');
}
function contentText(block: ContentBlock) {
	switch (block.type) {
		case 'text': return block.text ?? '';
		case 'resource_link': return '@' + (block.name || block.uri || 'resource');
		case 'resource': return block.resource?.text ?? block.resource?.uri ?? '';
		case 'image': return 'Image';
		case 'audio': return 'Audio attachment';
		default: return '';
	}
}
function imageSource(block: ContentBlock) {
	if (block.type === 'image' && /^image\/(png|jpeg|gif|webp)$/.test(block.mimeType ?? '')
		&& typeof block.data === 'string' && block.data.length <= 5_592_408) {
		return 'data:' + block.mimeType + ';base64,' + block.data;
	}
	return undefined;
}
function artifacts(content: ToolContent[]): NonNullable<ChatMessage['artifacts']> {
	const parts: NonNullable<ChatMessage['artifacts']> = [];
	for (const item of content) {
		if (item?.type === 'diff' && typeof item.newText === 'string') {
			parts.push({ label: item.path || 'File change', before: excerpt(item.oldText ?? ''), after: excerpt(item.newText) });
		} else if (item?.type === 'content' && item.content) {
			parts.push({ label: 'Result', text: excerpt(contentText(item.content)), image: imageSource(item.content) });
		} else if (item?.type === 'terminal') {
			parts.push({ label: 'Terminal', text: item.terminalId });
		}
	}
	return parts;
}

function appendUserPart(row: ChatMessage, block: ContentBlock, text: string) {
	if (block.type === 'resource_link' && block.uri) {
		const uri = block.uri.startsWith('/') ? pathToFileURL(block.uri).href : block.uri;
		row.parts ??= row.text ? [{ type: 'text', text: row.text }] : [];
		row.parts.push({ type: 'resource_link', uri, name: block.name || basename(block.uri) || block.uri });
	} else if (row.parts) {
		const last = row.parts.at(-1);
		if (last?.type === 'text') { last.text += text; } else { row.parts.push({ type: 'text', text }); }
	}
}

/** Return the top-level row to refresh, even for a deeply nested child. */
function findChild(rows: ChatMessage[], id: string): { index: number; child: ChatMessage } | undefined {
	for (let index = rows.length - 1; index >= 0; index--) {
		const row = rows[index];
		if (row.kind !== 'subagent') { continue; }
		if (row.childId === id) { return { index, child: row }; }
		const nested = row.conversation && findChild(row.conversation, id);
		if (nested) { return { index, child: nested.child }; }
	}
	return undefined;
}

function active(row: ChatMessage) {
	return row.status === 'pending' || row.status === 'in_progress' || row.status === 'requires_action';
}

export function hasActiveSubagents(rows: ChatMessage[]): boolean {
	return rows.some(row => row.kind === 'subagent' && (active(row) || !!row.conversation && hasActiveSubagents(row.conversation)));
}

/** A terminated adapter can no longer finish tools or child sessions. */
export function endActivity(row: ChatMessage, cancelled: boolean): boolean {
	let changed = false;
	if ((row.kind === 'tool' || row.kind === 'subagent') && active(row)) {
		row.status = cancelled ? 'cancelled' : 'ended';
		changed = true;
	}
	for (const entry of row.conversation ?? []) {
		if (endActivity(entry, cancelled)) { changed = true; }
	}
	return changed;
}

/** Apply the same ordered ACP updates to live turns and session/load replay. */
export function applyTranscriptUpdate(rows: ChatMessage[], agent: string, update: SessionUpdate): number | undefined {
	const type = update.sessionUpdate;
	if (type === 'subagent_update' && update.sessionId) {
		const existing = findChild(rows, update.sessionId);
		const parent = update.parentId ? findChild(rows, update.parentId) : undefined;
		if (update.parentId && !parent) { return; }
		if (existing && existing.child.parentId !== update.parentId) { return; }
		const row: ChatMessage = existing?.child ?? { role: agent, kind: 'subagent', childId: update.sessionId, parentId: update.parentId,
			title: 'Subagent', text: '', status: 'pending', conversation: [] };
		if (!existing) { (parent?.child.conversation ?? rows).push(row); }
		if (typeof update.title === 'string' && update.title.trim()) { row.title = update.title; }
		if (typeof update.description === 'string') { row.text = update.description; }
		const state = update.state;
		if (state) {
			row.status = state.state === 'running' ? 'in_progress' : state.state === 'idle'
				? state.stopReason === 'error' ? 'failed' : state.stopReason === 'cancelled' ? 'cancelled' : 'completed'
				: state.state;
		}
		return existing?.index ?? parent?.index ?? rows.length - 1;
	}
	if (update.childId) {
		const target = findChild(rows, update.childId);
		if (!target?.child.conversation) { return; }
		const changed = applyTranscriptUpdate(target.child.conversation, target.child.title ?? agent, { ...update, childId: undefined });
		return changed === undefined ? undefined : target.index;
	}
	if (type === 'tool_call' || type === 'tool_call_update') {
		if (!update.toolCallId) { return; }
		let index = rows.findLastIndex(row => row.kind === 'tool' && row.toolCallId === update.toolCallId);
		if (index < 0) {
			index = rows.push({ role: agent, text: '', kind: 'tool', toolCallId: update.toolCallId, status: 'pending' }) - 1;
		}
		const row = rows[index];
		row.toolKind = update.kind ?? row.toolKind;
		row.title = update.title ?? row.title ?? update.name ?? update.kind ?? 'Tool call';
		row.status = update.status ?? row.status;
		if (Array.isArray(update.locations)) { row.locations = update.locations.filter(loc => typeof loc?.path === 'string'); }
		if (update.rawInput !== undefined && update.rawInput !== null) { row.input = pretty(update.rawInput); }
		if (update.rawOutput !== undefined && update.rawOutput !== null) { row.output = pretty(update.rawOutput); }
		const meta = update._meta;
		const snapshot = meta?.terminal_output?.data;
		const delta = meta?.terminal_output_delta?.data;
		if (typeof snapshot === 'string' || typeof delta === 'string') {
			const buffer = (typeof snapshot === 'string' ? stripVTControlCharacters(snapshot) : row.terminal ?? '')
				+ (typeof delta === 'string' ? stripVTControlCharacters(delta) : '');
			row.terminal = buffer.length > limit ? '… (earlier output truncated)\n' + buffer.slice(-limit) : buffer;
		}
		const exit = meta?.terminal_exit;
		if (exit?.signal) { row.exit = 'Signal ' + exit.signal; }
		else if (typeof exit?.exit_code === 'number') { row.exit = 'Exit code ' + exit.exit_code; }
		if (Array.isArray(update.content)) { row.artifacts = artifacts(update.content); }
		return index;
	}
	if (type === 'plan' && Array.isArray(update.entries)) {
		const entries = update.entries.filter(entry => typeof entry?.content === 'string');
		const index = rows.findLastIndex(row => row.kind === 'plan');
		if (index >= 0 && index > rows.findLastIndex(row => row.role === 'You')) {
			rows[index].entries = entries;
			return index;
		}
		return rows.push({ role: agent, text: '', kind: 'plan', title: 'Plan', entries }) - 1;
	}
	if ((type === 'compaction_update' || type === 'compaction_summary_chunk') && update.compactionId) {
		let index = rows.findLastIndex(row => row.compactionId === update.compactionId);
		if (index < 0) {
			index = rows.push({ role: agent, text: '', kind: 'compaction', title: 'Context compaction', compactionId: update.compactionId, status: 'in_progress' }) - 1;
		}
		const row = rows[index];
		row.status = update.status ?? row.status;
		if (update.summary !== undefined) { row.text = update.summary?.map(contentText).join('') ?? ''; }
		if (update.error !== undefined) { row.output = update.error ?? undefined; }
		if (update.content && !Array.isArray(update.content)) { row.text += contentText(update.content); }
		return index;
	}
	if (type === 'notice' && update.title) {
		return rows.push({ role: agent, kind: 'notice', title: update.title, text: update.description ?? '', status: update.severity }) - 1;
	}
	if (type !== 'agent_message_chunk' && type !== 'agent_thought_chunk' && type !== 'user_message_chunk') { return; }
	const block = update.content;
	if (!block || Array.isArray(block)) { return; }
	const text = contentText(block);
	if (!text) { return; }
	const role = type === 'user_message_chunk' ? 'You' : agent;
	const kind = type === 'agent_thought_chunk' ? 'thought' : undefined;
	let row = rows.at(-1);
	if (!row || row.role !== role || row.kind !== kind || row.messageId !== update.messageId) {
		row = { role, kind, text: '', messageId: update.messageId };
		rows.push(row);
	}
	const image = imageSource(block);
	if (image) { (row.artifacts ??= []).push({ label: 'Image', image }); return rows.length - 1; }
	if (role === 'You') { appendUserPart(row, block, text); }
	row.text += text;
	return rows.length - 1;
}
