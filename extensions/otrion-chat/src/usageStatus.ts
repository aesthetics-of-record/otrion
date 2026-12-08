/* Copyright (c) Otrion contributors. Licensed under the MIT License. */

import * as vscode from 'vscode';
import type { AccountQuota, QuotaWindow } from './acp';
import { agents, type AgentId } from './agentCatalog';
import type { AgentStore } from './agents';

interface SessionUsage {
	agent: AgentId;
	active: boolean;
}

// Reserve an empty or full meter for an actual zero or exhausted limit.
function remainingPercent(usedPercent: number) {
	if (usedPercent >= 100) { return 0; }
	if (usedPercent <= 0) { return 100; }
	return Math.max(1, Math.min(99, Math.round(100 - usedPercent)));
}

function quotaPeriod(window: QuotaWindow) {
	if (window.label) { return window.label; }
	const minutes = window.windowDurationMins;
	if (!minutes) { return vscode.l10n.t("Limit"); }
	if (minutes % 1440 === 0) { return vscode.l10n.t("{0}d", minutes / 1440); }
	if (minutes % 60 === 0) { return vscode.l10n.t("{0}h", minutes / 60); }
	return vscode.l10n.t("{0}m", minutes);
}

function timeUntilReset(timestamp?: number | null) {
	if (!timestamp) { return ''; }
	const minutes = Math.max(1, Math.ceil((timestamp * 1000 - Date.now()) / 60_000));
	const hours = Math.floor(minutes / 60);
	if (hours >= 24) { return vscode.l10n.t("{0}d {1}h", Math.floor(hours / 24), hours % 24); }
	if (hours) { return vscode.l10n.t("{0}h {1}m", hours, minutes % 60); }
	return vscode.l10n.t("{0}m", minutes);
}

export function registerUsageStatus(context: vscode.ExtensionContext, store: AgentStore, enabled: () => ReadonlySet<AgentId>, connected: () => SessionUsage[], logo: (id: AgentId) => string | undefined) {
	const status = vscode.window.createStatusBarItem('otrion.agentUsage', vscode.StatusBarAlignment.Left, 0);
	const name = vscode.l10n.t("Agent Usage");
	status.name = name;
	status.command = '_otrion.showUsagePopover';
	const accounts = new Map<AgentId, { quota?: AccountQuota; updatedAt?: number; nextRead: number; request?: AbortController; reading?: Promise<void> }>();
	const running = new Set<Promise<AccountQuota | undefined>>();
	const checking = () => [...accounts.values()].some(state => state.request);

	function rows() {
		const sessions = connected().filter(s => enabled().has(s.agent)).sort((a, b) => Number(b.active) - Number(a.active));
		const now = Date.now() / 1000;
		// Agents with an open session come first, led by the focused one.
		const order = new Set([...sessions.map(s => s.agent), ...accounts.keys()]);
		return [...order].flatMap(agent => {
			const account = accounts.get(agent)?.quota;
			const windows = account?.windows ?? [];
			const current = windows.filter(w => !w.resetsAt || w.resetsAt > now);
			const previous = windows.length > 0 && !current.length;
			const quota = previous ? windows : current;
			const percent = quota.length && !(previous && (account?.credits !== undefined || account?.balance || account?.unlimited || account?.unmetered?.length)) ? remainingPercent(quota[0].usedPercent) : undefined;
			const balance = account?.credits;
			const credits = account?.unlimited ? vscode.l10n.t("Unlimited credits")
				: account?.balance ? account.balance.amount.toLocaleString(undefined, { style: 'currency', currency: account.balance.currency })
				: balance !== undefined ? vscode.l10n.t("{0} credits", Number.isFinite(Number(balance)) ? Number(balance).toLocaleString() : balance) : '';
			const unmetered = account?.unmetered?.length ? vscode.l10n.t("Unlimited · {0}", account.unmetered.join(', ')) : '';
			const summary = percent === undefined ? credits || unmetered : previous ? vscode.l10n.t("Previous period · {0}% left", percent) : vscode.l10n.t("{0} {1}% left", quotaPeriod(quota[0]), percent);
			if (!summary) { return []; }
			const statusLabel = percent !== undefined && previous ? summary : percent !== undefined ? vscode.l10n.t("{0}% left", percent) : unmetered && !credits ? vscode.l10n.t("Unlimited") : summary;
			return [{ agent, label: agents[agent].name, summary, statusLabel,
				percent, credits, unmetered, previous: previous && percent !== undefined,
				limits: quota.map(w => ({ label: quotaPeriod(w), percent: remainingPercent(w.usedPercent), resetsAt: w.resetsAt, resetsIn: previous ? undefined : timeUntilReset(w.resetsAt) })) }];
		});
	}

	function clearQuota(id: AgentId) {
		accounts.get(id)?.request?.abort();
		accounts.delete(id);
	}

	async function readAccount(id: AgentId, signal: AbortSignal) {
		while (running.size >= 3) { await Promise.race(running); }
		if (signal.aborted) { return undefined; }
		const work = store.accountQuota(id, AbortSignal.any([signal, AbortSignal.timeout(20_000)])).catch(() => undefined);
		running.add(work);
		try { return await work; }
		finally { running.delete(work); }
	}

	function refresh(force = false) {
		const ids = enabled();
		for (const id of accounts.keys()) {
			if (!vscode.workspace.isTrusted || !ids.has(id)) { clearQuota(id); }
		}
		if (!vscode.workspace.isTrusted || !ids.size) { status.hide(); return; }
		for (const id of ids) {
			if (!accounts.has(id)) { accounts.set(id, { nextRead: 0 }); }
			const state = accounts.get(id)!;
			if (state.request || (!force && Date.now() < state.nextRead)) { continue; }
			const request = new AbortController();
			state.request = request;
			state.nextRead = Date.now() + 5 * 60_000;
			state.reading = readAccount(id, request.signal).then(result => {
				if (accounts.get(id) !== state) { return; }
				state.request = undefined;
				state.reading = undefined;
				state.quota = result;
				state.updatedAt = result ? Date.now() : undefined;
				render();
			});
		}
		render();
	}

	function render() {
		const items = rows();
		if (!items.length) {
			status.text = name;
			status.tooltip = checking() ? vscode.l10n.t("Checking account usage…") : vscode.l10n.t("No account limits or credits reported yet.");
			status.accessibilityInformation = { label: status.name + '. ' + status.tooltip };
			status.show();
			return;
		}
		const first = items.find(item => !item.previous && (item.percent !== undefined || item.credits || item.unmetered)) ?? items[0];
		status.text = first.label + ' ' + first.statusLabel + (items.length > 1 ? '  +' + (items.length - 1) : '');
		status.tooltip = vscode.l10n.t("{0} · {1}. Click for details.", first.label, first.summary);
		status.accessibilityInformation = { label: vscode.l10n.t("Agent usage. {0}, {1}. Show usage details.", first.label, first.summary) };
		status.show();
	}

	const timer = setInterval(refresh, 60_000);
	context.subscriptions.push(status, vscode.commands.registerCommand('_otrion.readUsagePopover', async (force?: boolean) => {
		if (force) {
			refresh(true);
			await Promise.all([...accounts.values()].map(state => state.reading));
		}
		const items = vscode.workspace.isTrusted ? rows() : [];
		const providers = items.map(item => ({ id: item.agent, name: item.label, logo: logo(item.agent), summary: item.summary, percent: item.percent,
			previous: item.previous, plan: accounts.get(item.agent)?.quota?.plan, updatedAt: accounts.get(item.agent)?.updatedAt, unmetered: item.unmetered,
			limits: item.limits, credits: item.credits }));
		const unreported = [...accounts].filter(([id, state]) => !state.request && !items.some(item => item.agent === id && (item.percent !== undefined || item.credits || item.unmetered)));
		return { providers, unreported: unreported.map(([id]) => agents[id].name), empty: checking() ? vscode.l10n.t("Checking account usage…") : vscode.l10n.t("No usage reported yet.") };
	}), { dispose() { clearInterval(timer); for (const id of accounts.keys()) { clearQuota(id); } } });
	refresh();
	return { refresh: () => refresh(), resetAccount(id?: AgentId) {
		for (const agent of accounts.keys()) { if (!id || agent === id) { clearQuota(agent); } }
		refresh();
	} };
}
