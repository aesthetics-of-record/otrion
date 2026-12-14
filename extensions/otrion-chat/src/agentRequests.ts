/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { randomUUID } from 'node:crypto';

interface Choice { const: string; title: string; description?: string }
interface Field {
	_meta?: { codex?: { isSecret?: boolean } };
	type: string;
	title?: string;
	description?: string;
	oneOf?: Choice[];
	enum?: string[];
	items?: { anyOf?: Choice[]; enum?: string[] };
	minLength?: number;
	maxLength?: number;
	minimum?: number;
	maximum?: number;
	minItems?: number;
	maxItems?: number;
}
interface Option { optionId: string; name: string; kind: string }
export interface AgentRequest {
	sessionId?: string;
	requestId?: number;
	options?: Option[];
	toolCall?: { title?: string; kind?: string; rawInput?: unknown; content?: unknown; locations?: unknown };
	message?: string;
	mode?: string;
	requestedSchema?: { properties?: Record<string, Field>; required?: string[] };
}

export interface Decision {
	key: string;
	child?: string;
	title: string;
	detail?: string;
	toolKind?: string;
	options?: Option[];
	fields?: { name: string; field: Field; choices?: Choice[]; required: boolean }[];
}

function choices(field: Field) {
	const named = field.type === 'array' ? field.items?.anyOf : field.oneOf;
	const values = field.type === 'array' ? field.items?.enum : field.enum;
	return named ?? values?.map(value => ({ const: value, title: value }));
}

function decision(permission: boolean, params: AgentRequest, child?: string): Decision | undefined {
	const key = randomUUID();
	if (permission) {
		const { toolCall, options } = params;
		if (!toolCall || (toolCall.title && typeof toolCall.title !== 'string') || !Array.isArray(options) || !options.length || options.some(o =>
			typeof o?.optionId !== 'string' || typeof o.name !== 'string' || !['allow_once', 'allow_always', 'reject_once', 'reject_always'].includes(o.kind))
			|| new Set(options.map(o => o.optionId)).size !== options.length) { return; }
		const detail = JSON.stringify({ input: toolCall.rawInput, locations: toolCall.locations, content: toolCall.content }, null, 2);
		return { key, child, toolKind: toolCall.kind, title: toolCall.title || 'Tool permission', detail: detail === '{}' ? undefined : detail, options };
	}
	if (params.mode !== 'form' || !params.requestedSchema || typeof params.message !== 'string') { return; }
	const { properties, required } = params.requestedSchema;
	const fields = Object.entries(properties ?? {}).map(([name, field]) => ({
		name, field, choices: choices(field), required: required?.includes(name) ?? false
	}));
	if (required?.some(name => !fields.some(f => f.name === name)) || fields.some(({ field, choices }) =>
		!['array', 'boolean', 'number', 'integer', 'string'].includes(field.type) || (field.type === 'array' && !choices)
		|| choices && (!Array.isArray(choices) || choices.some(c => typeof c?.const !== 'string' || typeof c.title !== 'string')))) { return; }
	return { key, child, title: params.message, fields };
}

function valid(field: Field, options: Choice[] | undefined, value: unknown) {
	const allowed = (v: unknown) => typeof v === 'string' && (!options || options.some(o => o.const === v));
	switch (field.type) {
		case 'boolean': return typeof value === 'boolean';
		case 'number':
		case 'integer': return typeof value === 'number' && Number.isFinite(value) && (field.type !== 'integer' || Number.isInteger(value))
			&& value >= (field.minimum ?? -Infinity) && value <= (field.maximum ?? Infinity);
		case 'string': return typeof value === 'string' && allowed(value) && value.length >= (field.minLength ?? 0) && value.length <= (field.maxLength ?? Infinity);
		case 'array': return Array.isArray(value) && value.every(allowed) && new Set(value).size === value.length
			&& value.length >= (field.minItems ?? 0) && value.length <= (field.maxItems ?? Infinity);
		default: return false;
	}
}

/** A request an agent is waiting on, by its RPC id. */
export type PendingDecision = [number | string, { item: Decision; sessionId?: string; requestId?: number }];

/** Incoming RPC ids belong to the agent. Only a one-use random key crosses the webview boundary. */
export class AgentRequests {
	private readonly pending = new Map<PendingDecision[0], PendingDecision[1]>();
	constructor(private readonly write: (response: object) => void, private readonly changed: (receipt?: string) => void) {}
	get current(): Decision | undefined { return this.pending.values().next().value?.item; }

	/** The requests that still wait for an answer, for a client that takes the agent over. */
	pendingDecisions(): PendingDecision[] { return [...this.pending]; }

	/** Takes over the requests an earlier client left unanswered. */
	restore(decisions: PendingDecision[]) {
		for (const [id, entry] of decisions) { this.pending.set(id, entry); }
	}

	add(id: number | string, permission: boolean, params: AgentRequest, known: boolean, child?: string) {
		if (this.pending.has(id)) { return; }
		let item: Decision | undefined;
		try { if (known && this.pending.size < 32) { item = decision(permission, params, child); } }
		catch { /* Reject malformed or unsupported forms. */ }
		if (!item) {
			this.write({ id, result: permission ? { outcome: { outcome: 'cancelled' } } : { action: 'cancel' } });
			return;
		}
		this.pending.set(id, { item, sessionId: params.sessionId, requestId: params.requestId });
		this.changed();
	}

	answer(key: string, action: string, values?: unknown) {
		const first = this.pending.entries().next().value;
		if (!first || key !== first[1].item.key) { return; }
		const [id, { item }] = first;
		let result: object;
		let receipt: string;
		if (item.options) {
			const selected = action === 'select' && item.options.find(o => o.optionId === values);
			receipt = selected ? selected.kind.startsWith('allow') ? 'Allowed' : 'Denied' : 'Cancelled';
			result = { outcome: selected ? { outcome: 'selected', optionId: selected.optionId } : { outcome: 'cancelled' } };
		} else if (action === 'accept' && Array.isArray(values)) {
			const content = new Map<string, unknown>();
			for (const [index, { name, field, choices, required }] of item.fields!.entries()) {
				const value = values[index];
				if (!required && (value === null || value === undefined)) { continue; }
				if (!valid(field, choices, value)) { return; }
				content.set(name, value);
			}
			receipt = 'Answered';
			result = { action, content: Object.fromEntries(content) };
		} else {
			receipt = action === 'decline' ? 'Declined' : 'Cancelled';
			result = { action: action === 'decline' ? 'decline' : 'cancel' };
		}
		this.pending.delete(id);
		this.write({ id, result });
		this.changed(receipt);
	}

	cancel(filter: { id?: number | string; sessionId?: string; requestId?: number } = {}) {
		let removed = false;
		for (const [id, entry] of this.pending) {
			if (filter.id !== undefined && filter.id !== id || filter.sessionId !== undefined && filter.sessionId !== entry.sessionId
				|| filter.requestId !== undefined && filter.requestId !== entry.requestId) { continue; }
			this.pending.delete(id);
			this.write({ id, result: entry.item.options ? { outcome: { outcome: 'cancelled' } } : { action: 'cancel' } });
			removed = true;
		}
		if (removed) { this.changed(); }
	}
}
