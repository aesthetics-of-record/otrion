/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

const script = document.currentScript as HTMLScriptElement;
const darkTheme = () => document.body.matches('.vscode-dark, .vscode-high-contrast');
let renderer: Promise<HTMLIFrameElement> | undefined;
const diagrams = new Map<string, Promise<string | undefined>>();

/** The webview resource loader belongs to the parent. Pass only bundled code into the opaque frame. */
async function createRenderer() {
	const response = await fetch(script.dataset.mermaid!);
	if (!response.ok) { throw new Error('Mermaid unavailable'); }
	const bundle = await response.text();
	const frame = document.createElement('iframe');
	frame.sandbox.add('allow-scripts');
	frame.className = 'mermaid-renderer';
	frame.setAttribute('aria-hidden', 'true');
	frame.tabIndex = -1;
	const nonce = script.nonce;
	frame.srcdoc = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'nonce-${nonce}'; style-src 'unsafe-inline'">
		<style>body { margin: 0; font: 16px sans-serif; }</style>
		<script nonce="${nonce}">${bundle}</script>`;
	const ready = new Promise<void>(resolve => frame.onload = () => resolve());
	document.body.append(frame);
	await ready;
	const observer = new MutationObserver(() => {
		for (const image of document.querySelectorAll<HTMLImageElement>('.mermaid-preview img')) {
			const pre = image.parentElement!.nextElementSibling!;
			void updateImage(image, pre.textContent);
		}
	});
	observer.observe(document.body, { attributes: true, attributeFilter: ['class'] });
	window.addEventListener('pagehide', () => observer.disconnect(), { once: true });
	return frame;
}

async function renderDiagram(source: string, dark: boolean) {
	const frame = await (renderer ??= createRenderer());
	const { port1, port2 } = new MessageChannel();
	return new Promise<string | undefined>(resolve => {
		const timer = window.setTimeout(() => {
			port1.close();
			resolve(undefined);
		}, 15000);
		port1.onmessage = event => {
			clearTimeout(timer);
			port1.close();
			resolve(typeof event.data === 'string' ? 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(event.data) : undefined);
		};
		frame.contentWindow!.postMessage({ source, dark }, '*', [port2]);
	});
}

// Chat rebuilds the response on each streamed update, including previously completed fences.
function diagramUrl(source: string, dark: boolean) {
	const key = (dark ? 'dark' : 'light') + source;
	let result = diagrams.get(key);
	if (!result) {
		if (diagrams.size >= 24) { diagrams.delete(diagrams.keys().next().value!); }
		result = renderDiagram(source, dark);
		diagrams.set(key, result);
	}
	return result;
}

async function updateImage(image: HTMLImageElement, source: string): Promise<boolean> {
	const dark = darkTheme();
	try {
		const url = await diagramUrl(source, dark);
		if (!url) { return false; }
		if (dark !== darkTheme()) { return updateImage(image, source); }
		image.src = url;
		await image.decode();
		return true;
	} catch {
		// Leave the escaped, copyable code in place on render or image decode failure.
		return false;
	}
}

export async function showDiagram(pre: HTMLElement, bar: HTMLElement) {
	const controls = document.importNode(document.querySelector<HTMLTemplateElement>('#mermaid-controls')!.content, true);
	const toggle = controls.querySelector<HTMLButtonElement>('.mermaid-source')!;
	const preview = controls.querySelector<HTMLButtonElement>('.mermaid-preview')!;
	if (!await updateImage(preview.querySelector('img')!, pre.textContent) || !pre.isConnected) { return; }
	const codeLabel = toggle.textContent;
	toggle.onclick = () => {
		pre.hidden = !pre.hidden;
		preview.hidden = !pre.hidden;
		toggle.textContent = pre.hidden ? codeLabel : toggle.dataset.diagram!;
	};
	preview.onclick = () => preview.setAttribute('aria-pressed', String(preview.getAttribute('aria-pressed') !== 'true'));
	const thread = pre.closest('#thread');
	const follow = thread && thread.scrollHeight - thread.clientHeight - thread.scrollTop < 48;
	pre.hidden = true;
	pre.before(preview);
	bar.lastElementChild!.before(toggle);
	if (follow) { thread.scrollTop = thread.scrollHeight; }
}
