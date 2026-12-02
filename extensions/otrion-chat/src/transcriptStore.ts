/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import type { ChatMessage } from './transcript';

/**
 * Keeps each session transcript in its own file, so saving one session never rewrites the others.
 * Writes are batched; reads see transcripts that are still waiting to be written.
 */
export class TranscriptStore {
	readonly #dirty = new Map<string, readonly ChatMessage[]>();
	/** Serialized transcripts that are being written. `undefined` removes the file. */
	readonly #pending = new Map<string, string | undefined>();
	#writes = Promise.resolve();
	#timer: NodeJS.Timeout | undefined;

	constructor(private readonly directory: string, private readonly delay = 1000) {}

	#file(id: string) {
		return path.join(this.directory, encodeURIComponent(id) + '.json');
	}

	/** Reads a transcript. A missing or damaged file reads as an empty transcript. */
	async read(id: string): Promise<ChatMessage[]> {
		const dirty = this.#dirty.get(id);
		if (dirty) { return [...dirty]; }
		let content: string | undefined;
		if (this.#pending.has(id)) {
			content = this.#pending.get(id);
		} else {
			try { content = await readFile(this.#file(id), 'utf8'); } catch { return []; }
			// The transcript changed while the file was read.
			if (this.#dirty.has(id) || this.#pending.has(id)) { return this.read(id); }
		}
		try {
			const messages: unknown = content ? JSON.parse(content) : [];
			return Array.isArray(messages) ? messages : [];
		} catch {
			return [];
		}
	}

	/** Schedules a transcript to be written. An empty transcript removes the file. */
	update(id: string, messages: readonly ChatMessage[]) {
		this.#dirty.set(id, messages);
		this.#timer ??= setTimeout(() => void this.flush(), this.delay);
	}

	/** Writes every scheduled transcript. Resolves to false when a transcript could not be written. */
	flush(): Promise<boolean> {
		clearTimeout(this.#timer);
		this.#timer = undefined;
		const batch = [...this.#dirty].map(([id, messages]) => [id, messages.length ? JSON.stringify(messages) : undefined] as const);
		this.#dirty.clear();
		for (const [id, content] of batch) { this.#pending.set(id, content); }
		let saved = true;
		const writes = this.#writes.then(async () => {
			for (const [id, content] of batch) {
				// A later batch holds a newer copy of this transcript.
				if (this.#pending.get(id) !== content) { continue; }
				try {
					const file = this.#file(id);
					if (content === undefined) {
						await rm(file, { force: true });
					} else {
						await mkdir(this.directory, { recursive: true });
						const temporary = file + '.' + randomUUID() + '.tmp';
						await writeFile(temporary, content);
						await rename(temporary, file);
					}
					if (this.#pending.get(id) === content) { this.#pending.delete(id); }
				} catch (error) {
					saved = false;
					console.error('Could not save the chat transcript', error);
				}
			}
		});
		this.#writes = writes;
		return writes.then(() => saved);
	}

	dispose() {
		void this.flush();
	}
}
