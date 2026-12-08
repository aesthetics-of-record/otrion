/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import * as path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';

interface DownloadOptions {
	download?: typeof fetch;
	onDownload?: (fraction: number) => void;
	/** Decompress a gzip download. The digest then covers the decompressed bytes. */
	gzip?: boolean;
	timeout?: number;
}

/** Stops a decompression bomb from filling the disk. Agent releases are far smaller. */
const maxDecodedBytes = 1024 * 1024 * 1024;

/** Downloads `url` into `staging` and rejects it unless its digest matches. Returns the downloaded file. */
export async function downloadVerified(name: string, staging: string, url: string, algorithm: 'sha256' | 'sha512', digest: string, options: DownloadOptions = {}) {
	const { download = fetch, onDownload, gzip = false, timeout = 300_000 } = options;
	const response = await download(url, { signal: AbortSignal.timeout(timeout) });
	if (!response.ok || !response.body) { throw new Error(name + ' download failed (HTTP ' + response.status + ').'); }
	const file = path.join(staging, 'download');
	const hash = createHash(algorithm);
	const total = Number(response.headers.get('content-length'));
	let received = 0;
	let decoded = 0;
	const progress = async function* (chunks: AsyncIterable<Uint8Array>) {
		for await (const chunk of chunks) {
			received += chunk.byteLength;
			if (total > 0 && !response.headers.has('content-encoding')) { onDownload?.(Math.min(1, received / total)); }
			yield chunk;
		}
	};
	const verify = async function* (chunks: AsyncIterable<Uint8Array>) {
		for await (const chunk of chunks) {
			decoded += chunk.byteLength;
			if (decoded > maxDecodedBytes) { throw new Error(name + ' download is larger than expected.'); }
			hash.update(chunk);
			yield chunk;
		}
	};
	const output = createWriteStream(file, { flags: 'wx', mode: 0o600 });
	if (gzip) { await pipeline(response.body, progress, createGunzip(), verify, output); }
	else { await pipeline(response.body, progress, verify, output); }
	if (hash.digest('hex') !== digest) { throw new Error(name + ' download failed its ' + (algorithm === 'sha512' ? 'SHA-512' : 'SHA-256') + ' check.'); }
	return file;
}
