/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import * as vscode from 'vscode';
import { canStart, listContainers, type ContainerTarget } from './container';
import type { DockerHost } from './host';

/** Containers created from a devcontainer.json project, or every other container on the host. */
interface ContainerGroup {
	kind: 'devContainers' | 'otherContainers';
	containers: ContainerTarget[];
}

type ExplorerNode = ContainerGroup | ContainerTarget;

function isGroup(node: ExplorerNode): node is ContainerGroup {
	return 'containers' in node;
}

/** The project folder name, for host paths in either POSIX or Windows form. */
function folderName(folder: string) {
	return folder.split(/[\\/]/).filter(Boolean).at(-1) ?? folder;
}

export function registerContainerExplorer(context: vscode.ExtensionContext, getHost: () => Promise<DockerHost>, currentId: string | undefined, log: vscode.OutputChannel) {
	const change = new vscode.EventEmitter<void>();
	context.subscriptions.push(change);
	const view = vscode.window.createTreeView<ExplorerNode>('otrion.devContainers.containers', {
		treeDataProvider: {
			onDidChangeTreeData: change.event,
			async getChildren(element) {
				if (element) { return isGroup(element) ? element.containers : []; }
				if (!vscode.workspace.isTrusted) {
					view.message = vscode.l10n.t("Trust this workspace to view its containers.");
					return [];
				}
				try {
					const containers = await listContainers(await getHost(), log, true);
					view.message = containers.length ? undefined : vscode.l10n.t("No containers on this Docker host.");
					const groups: ContainerGroup[] = [
						{ kind: 'devContainers', containers: containers.filter(container => container.folder) },
						{ kind: 'otherContainers', containers: containers.filter(container => !container.folder) }
					];
					return groups.filter(group => group.containers.length);
				} catch (error) {
					log.appendLine(String(error));
					view.message = error instanceof Error && error.message === 'spawn docker ENOENT'
						? vscode.l10n.t("Docker CLI not found. Check the project host’s PATH and refresh.")
						: vscode.l10n.t("Could not list containers. Check Docker on the project host and refresh.");
					return [];
				}
			},
			getTreeItem(node) {
				if (isGroup(node)) {
					const label = node.kind === 'devContainers' ? vscode.l10n.t("Dev Containers") : vscode.l10n.t("Other Containers");
					const item = new vscode.TreeItem(label, vscode.TreeItemCollapsibleState.Expanded);
					item.id = node.kind;
					return item;
				}
				// Dev containers read as their project, like the folder they were opened from.
				const item = new vscode.TreeItem(node.folder ? folderName(node.folder) : node.label);
				item.id = node.id;
				const detail = node.folder ? node.label : node.description;
				const current = node.state === 'running' && node.id === currentId;
				item.description = current ? vscode.l10n.t("{0} · Current", detail) : detail;
				if (node.state === 'running') {
					item.contextValue = current ? 'current' : 'running';
					item.iconPath = new vscode.ThemeIcon(current ? 'vm-active' : 'vm-running');
				} else {
					item.contextValue = canStart(node) ? 'stopped' : 'unavailable';
					item.iconPath = new vscode.ThemeIcon('vm');
				}
				item.tooltip = [node.folder, node.label, node.description, node.status].filter(Boolean).join('\n');
				return item;
			}
		}
	});
	context.subscriptions.push(view,
		vscode.commands.registerCommand('otrion.devContainers.explorer.refresh', () => change.fire()),
		vscode.workspace.onDidGrantWorkspaceTrust(() => change.fire()),
		view.onDidChangeVisibility(({ visible }) => { if (visible) { change.fire(); } })
	);
}
