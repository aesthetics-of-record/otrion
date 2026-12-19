/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import mermaid from 'mermaid';

// Runs only inside the sandbox. The parent provides one reply port per diagram.
mermaid.startOnLoad = false;
window.addEventListener('message', async event => {
	const [reply] = event.ports;
	if (event.source !== parent || !reply) { return; }
	try {
		mermaid.initialize({
			startOnLoad: false,
			securityLevel: 'strict',
			suppressErrorRendering: true,
			htmlLabels: false,
			theme: event.data.dark ? 'dark' : 'default',
			flowchart: { layout: 'dagre' },
		});
		const { svg } = await mermaid.render('diagram', event.data.source);
		// Preserve natural dimensions for zoom and serialize HTML labels as valid XML.
		const template = document.createElement('template');
		template.innerHTML = svg;
		const diagram = template.content.querySelector('svg')!;
		const { width, height } = diagram.viewBox.baseVal;
		if (width > 0 && height > 0) {
			diagram.setAttribute('width', String(width));
			diagram.setAttribute('height', String(height));
		}
		reply.postMessage(new XMLSerializer().serializeToString(diagram));
	} catch {
		reply.postMessage(undefined);
	} finally {
		reply.close();
	}
});
