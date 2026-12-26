// Persistent GitHub issue swarm controller: the omp bridge that runs one background poller job per
// running swarm, fetches open issues with the `gh` CLI, triages new issues with a read-only
// subagent, records token usage, and keeps the status chip and `/swarm` views fresh.

import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { getBundledAgent } from "@oh-my-pi/pi-coding-agent/task/agents";
import { runWorkflowAgentDetailed, type WorkflowAgentOutcome } from "./host.ts";
import type { ChipTheme } from "./status.ts";
import {
	SWARM_MAX_TRIAGE_RECORDS,
	SWARM_DEFAULT_LIMIT,
	SWARM_MAX_RUNNING,
	TRIAGE_SCHEMA,
	buildTriagePrompt,
	clampInterval,
	formatCost,
	formatDuration,
	formatSwarmList,
	formatSwarmStats,
	formatTokens,
	normalizeRepo,
	parseGhIssues,
	readSwarmState,
	renderSwarmChip,
	resolveSwarm,
	selectNewIssues,
	swarmIdFor,
	swarmTotals,
	snapshotUsage,
	writeSwarmState,
	type GhIssue,
	type SwarmRecord,
	type SwarmState,
	type TriageRecord,
	type TriageResult,
} from "./swarm.ts";

/** Global swarm state directory (survives sessions; env override for tests). */
export function swarmStateDir(env: NodeJS.ProcessEnv = process.env): string {
	return env.OMP_ULTRACODE_STATE || path.join(os.homedir(), ".local", "state", "omp-ultracode");
}

const TRIAGE_TOOLS = ["read", "find", "grep", "glob", "ast_grep", "web_search"];

/** Read-only triage subagent: the bundled task worker restricted to read-only tools. */
function triageAgentDefinition(): AgentDefinition {
	const base = getBundledAgent("task");
	if (!base) throw new Error("omp bundled task agent is unavailable");
	return {
		...base,
		name: "swarm-triage",
		description: "Read-only GitHub issue triage subagent; returns its triage as structured output",
		tools: TRIAGE_TOOLS,
		systemPrompt: `${base.systemPrompt}\n\nYou are triaging a GitHub issue. Work strictly read-only: do not create, edit or delete files, and never post comments, labels or edits to GitHub. Return your verdict through the yield tool.`,
		source: "user",
	};
}

function pidAlive(pid: number | undefined): boolean {
	if (typeof pid !== "number" || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function sleepUntil(whenMs: number, signal: AbortSignal): Promise<void> {
	return new Promise(resolve => {
		if (signal.aborted) return resolve();
		const wait = Math.max(0, whenMs - Date.now());
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, wait);
		const onAbort = () => {
			clearTimeout(timer);
			resolve();
		};
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

function readTriageResult(value: unknown): TriageResult | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const v = value as Record<string, unknown>;
	if (typeof v.summary !== "string" || typeof v.priority !== "string" || typeof v.nextStep !== "string") return undefined;
	return {
		summary: v.summary,
		priority: ["P0", "P1", "P2", "P3"].includes(v.priority) ? v.priority : "P3",
		labels: Array.isArray(v.labels) ? v.labels.filter((l): l is string => typeof l === "string") : [],
		duplicate: v.duplicate === true,
		nextStep: v.nextStep,
	};
}

/**
 * Deliver a triage record to the transcript immediately, without starting a turn.
 * Idle + default delivery + display:true paints the message now; `deliverAs:"nextTurn"`
 * would keep it hidden until the next turn consumes it.
 */
export function deliverTriageMessage(pi: Pick<ExtensionAPI, "sendMessage">, content: string): void {
	pi.sendMessage(
		{ customType: "omp-ultracode.swarm", content, display: true },
		{ triggerTurn: false },
	);
}

/** Channel a triage result into the transcript without starting a turn. */
function formatTriageMessage(swarm: SwarmRecord, rec: TriageRecord, current: SwarmRecord): string {
	const totals = swarmTotals(current);
	const tokens = rec.usage ? formatTokens(rec.usage.totalTokens) : "unknown";
	const lines = [
		`🐙 swarm ${swarm.repo} — issue #${rec.issueNumber} ${rec.status === "triaged" ? `triaged ${rec.priority ?? ""}`.trim() : "triage FAILED"}: ${rec.title}`,
	];
	if (rec.url) lines.push(rec.url);
	if (rec.status === "triaged") {
		if (rec.summary) lines.push(rec.summary);
		if (rec.labels?.length) lines.push(`Labels: ${rec.labels.join(", ")}${rec.duplicate ? " · possible duplicate" : ""}`);
		if (rec.nextStep) lines.push(`Next: ${rec.nextStep}`);
	} else if (rec.error) {
		lines.push(`Error: ${rec.error}`);
	}
	lines.push(
		`Tokens ${tokens} (in ${formatTokens(rec.usage?.input ?? 0)} / out ${formatTokens(rec.usage?.output ?? 0)}) · ${formatDuration(Math.max(0, rec.endedAt - rec.startedAt))} · swarm total ${totals.triaged}✓${totals.failed ? ` ${totals.failed}✗` : ""} · ${formatTokens(totals.totalTokens)} tok · ${formatCost(totals.costUsd, totals.totalTokens)}`,
	);
	return lines.join("\n");
}

export interface SwarmControllerOptions {
	pi: ExtensionAPI;
	/** Status chip updater; receives the rendered chip text (undefined clears it). */
	setChip?: (text: string | undefined) => void;
}

/** Owns swarm records, background poller jobs and the chip for one main session. */
export class SwarmController {
	private state: SwarmState;
	private readonly pi: ExtensionAPI;
	private readonly stateDir: string;
	private readonly setChip: (text: string | undefined) => void;
	/** Per-swarm cancellation for poll loops we started in this process. */
	private readonly stops = new Map<string, AbortController>();
	/** Swarms owned by another live omp process (not started here). */
	private readonly foreign = new Set<string>();
	private sessionId = "";
	private lastCtx: ExtensionContext | undefined;
	private chipTheme: ChipTheme | undefined;
	/** Set during session teardown so the poll job's finally does not mark running swarms stopped. */
	private shuttingDown = false;

	constructor(options: SwarmControllerOptions) {
		this.pi = options.pi;
		this.stateDir = swarmStateDir();
		this.setChip = options.setChip ?? (() => {});
		this.state = readSwarmState(this.stateDir);
	}

	/** Main-session start: remember the context, claim and arm every running swarm. */
	onSessionStart(ctx: ExtensionContext): void {
		if (ctx.agent?.kind !== "main") return;
		this.shuttingDown = false;
		this.lastCtx = ctx;
		this.chipTheme = ctx.ui.theme;
		this.sessionId = ctx.sessionManager.getSessionId() ?? "";
		this.state = readSwarmState(this.stateDir);
		this.refreshChip();
		for (const swarm of this.state.swarms) {
			if (swarm.status !== "running") continue;
			if (this.stops.has(swarm.id)) continue;
			if (swarm.ownerPid && swarm.ownerPid !== process.pid && pidAlive(swarm.ownerPid) && swarm.ownerSessionId !== this.sessionId) {
				this.foreign.add(swarm.id);
				continue;
			}
			this.arm(swarm, ctx);
		}
	}

	/** Re-read context for a command call (theme may have changed, context is freshest). */
	noteContext(ctx: ExtensionContext): void {
		if (ctx.agent?.kind !== "main") return;
		this.lastCtx = ctx;
		this.chipTheme = ctx.ui.theme;
		if (!this.sessionId) this.sessionId = ctx.sessionManager.getSessionId() ?? "";
	}

	/** Session teardown: cancel our poll loops but keep running swarms recorded as running for the next session. */
	onSessionShutdown(): void {
		this.shuttingDown = true;
		for (const controller of this.stops.values()) controller.abort();
		this.stops.clear();
		this.persist();
	}

	get swarms(): readonly SwarmRecord[] {
		return this.state.swarms;
	}

	getStateDir(): string {
		return this.stateDir;
	}

	private persist(): void {
		try {
			writeSwarmState(this.stateDir, this.state);
		} catch {
			// Best-effort: a read-only state dir must not break the session.
		}
	}

	refreshChip(): void {
		try {
			this.setChip(renderSwarmChip(this.chipTheme, this.state.swarms));
		} catch {
			// Chip failures never break polling.
		}
	}

	/** Start (or resume) polling a repository. */
	start(rawRepo: string, opts: { interval?: number; limit?: number; guidance?: string; force?: boolean } = {}): string {
		const repo = normalizeRepo(rawRepo);
		if (!repo) return `Not a GitHub repository: "${rawRepo}". Use owner/repo or a github.com URL.`;
		const ctx = this.lastCtx;
		if (!ctx) return "No active session: start omp first, then /swarm start.";
		const id = swarmIdFor(repo);
		let swarm = this.state.swarms.find(s => s.id === id);
		if (swarm && swarm.status === "running" && this.stops.has(swarm.id) && !opts.force) {
			return `Swarm ${swarm.id} is already running for ${swarm.repo}.`;
		}
		if (!swarm) {
			const running = this.state.swarms.filter(s => s.status === "running").length;
			if (running >= SWARM_MAX_RUNNING) return `Too many running swarms (max ${SWARM_MAX_RUNNING}). Stop one first with /swarm stop.`;
			swarm = {
				id,
				repo,
				intervalSeconds: clampInterval(opts.interval),
				limit: Math.max(1, Math.min(50, Math.floor(opts.limit ?? SWARM_DEFAULT_LIMIT))),
				guidance: opts.guidance?.trim() || undefined,
				status: "running",
				createdAt: Date.now(),
				polls: 0,
				seen: [],
				triage: [],
			};
			this.state.swarms.push(swarm);
		} else {
			if (opts.interval !== undefined) swarm.intervalSeconds = clampInterval(opts.interval);
			if (opts.limit !== undefined) swarm.limit = Math.max(1, Math.min(50, Math.floor(opts.limit)));
			if (opts.guidance !== undefined) swarm.guidance = opts.guidance.trim() || undefined;
			if (swarm.status === "running" && this.stops.has(swarm.id) && opts.force) {
				// Restart with fresh settings: cancel the current loop and re-arm.
				const old = this.stops.get(swarm.id);
				this.stops.delete(swarm.id);
				old?.abort();
			}
		}
		swarm.status = "running";
		swarm.startedAt = Date.now();
		swarm.stoppedAt = undefined;
		swarm.lastError = undefined;
		swarm.nextPollAt = undefined;
		this.foreign.delete(swarm.id);
		this.persist();
		this.arm(swarm, ctx);
		this.refreshChip();
		return `Swarm ${swarm.id} watching ${swarm.repo} every ${swarm.intervalSeconds}s (up to ${swarm.limit} new issue(s) per poll). First poll now; triage results arrive in the transcript and /swarm stats shows tokens and cost.`;
	}

	/** Stop polling (explicit user action). */
	stop(rawId: string): string {
		const all = rawId.trim().toLowerCase() === "all";
		const targets = all ? [...this.state.swarms] : this.state.swarms.filter(s => resolveSwarm(this.state.swarms, rawId)?.id === s.id);
		if (targets.length === 0) return `No swarm "${rawId}". Use /swarm list to see them.`;
		const done: string[] = [];
		for (const swarm of targets) {
			if (swarm.status === "stopped" && !this.stops.has(swarm.id)) {
				done.push(`${swarm.id} (already stopped)`);
				continue;
			}
			swarm.status = "stopped";
			swarm.stoppedAt = Date.now();
			swarm.nextPollAt = undefined;
			const controller = this.stops.get(swarm.id);
			this.stops.delete(swarm.id);
			if (controller) controller.abort();
			else this.foreign.delete(swarm.id);
			done.push(swarm.id);
		}
		this.persist();
		this.refreshChip();
		return `Stopped: ${done.join(", ")}.`;
	}

	/** Delete a swarm and its triage history. */
	remove(rawId: string): string {
		const swarm = resolveSwarm(this.state.swarms, rawId);
		if (!swarm) return `No swarm "${rawId}".`;
		const controller = this.stops.get(swarm.id);
		this.stops.delete(swarm.id);
		controller?.abort();
		this.foreign.delete(swarm.id);
		this.state.swarms = this.state.swarms.filter(s => s.id !== swarm.id);
		this.persist();
		this.refreshChip();
		return `Removed swarm ${swarm.id} (${swarm.repo}).`;
	}

	/** Run a single poll + triage pass right now (waits for completion). */
	async pollNow(rawId: string): Promise<string> {
		const swarm = resolveSwarm(this.state.swarms, rawId);
		if (!swarm) return `No swarm "${rawId}". Start one: /swarm start owner/repo.`;
		const ctx = this.lastCtx;
		if (!ctx) return "No active session.";
		const signal = new AbortController().signal;
		await this.pollOnce(swarm, ctx, signal);
		this.persist();
		this.refreshChip();
		const totals = swarmTotals(swarm);
		return `Polled ${swarm.repo}: ${totals.triaged} triaged, ${totals.failed} failed, ${formatTokens(totals.totalTokens)} tokens.${swarm.lastError ? ` Last error: ${swarm.lastError}` : ""}`;
	}

	list(): string {
		const names = this.state.swarms.map(s => s.id);
		const foreign = names.filter(id => this.foreign.has(id));
		const list = formatSwarmList(this.state.swarms);
		return foreign.length ? `${list}\n(owned by another live omp session: ${foreign.join(", ")})` : list;
	}

	stats(rawId?: string): string {
		return formatSwarmStats(this.state.swarms, rawId);
	}

	/** Start the background poller job for a running swarm. */
	private arm(swarm: SwarmRecord, ctx: ExtensionContext): void {
		const startJob = ctx.startAsyncJob;
		if (typeof startJob !== "function") {
			swarm.status = "stopped";
			swarm.stoppedAt = Date.now();
			swarm.lastError = "async jobs unavailable in this session";
			this.persist();
			this.refreshChip();
			return;
		}
		if (this.stops.has(swarm.id)) return;
		const controller = new AbortController();
		this.stops.set(swarm.id, controller);
		swarm.ownerPid = process.pid;
		swarm.ownerSessionId = this.sessionId;
		this.persist();
		let jobId: string;
		try {
			jobId = startJob(
				`swarm:${swarm.repo}`,
				async job => {
					const signal = AbortSignal.any([job.signal, controller.signal]);
					let lastProgress = 0;
					const report = (text: string) => {
						const now = Date.now();
						if (now - lastProgress < 1000) return;
						lastProgress = now;
						void job.reportProgress(text).catch(() => {});
					};
					try {
						while (!signal.aborted) {
							await this.pollOnce(swarm, ctx, signal, report);
							if (signal.aborted) break;
							swarm.nextPollAt = Date.now() + swarm.intervalSeconds * 1000;
							this.persist();
							this.refreshChip();
							const totals = swarmTotals(swarm);
							void job
								.reportProgress(
									`swarm ${swarm.repo}: poll ${swarm.polls} · ${totals.triaged} triaged${totals.failed ? `, ${totals.failed} failed` : ""} · ${formatTokens(totals.totalTokens)} tok · ${formatCost(totals.costUsd, totals.totalTokens)} · next poll in ${swarm.intervalSeconds}s`,
								)
								.catch(() => {});
							await sleepUntil(swarm.nextPollAt, signal);
						}
					} finally {
						if (this.stops.get(swarm.id) === controller) this.stops.delete(swarm.id);
						// Explicit stop already set status; a cancel/kill or own abort stops the swarm, but a
						// session teardown keeps it running so the next session resumes polling.
						if (swarm.status === "running" && (controller.signal.aborted || job.signal.aborted)) {
							const teardown = this.shuttingDown || (job.signal.aborted && job.isShutdown());
							if (!teardown) {
								swarm.status = "stopped";
								swarm.stoppedAt = Date.now();
								swarm.nextPollAt = undefined;
							}
						}
						if (swarm.ownerPid === process.pid) {
							swarm.ownerPid = undefined;
							swarm.ownerSessionId = undefined;
						}
						this.persist();
						this.refreshChip();
					}
					const totals = swarmTotals(swarm);
					return `Swarm ${swarm.id} (${swarm.repo}) ${swarm.status} after ${swarm.polls} poll(s): ${totals.triaged} triaged, ${totals.failed} failed, ${formatTokens(totals.totalTokens)} tokens, ${formatCost(totals.costUsd, totals.totalTokens)}.`;
				},
				{ intent: `Poll GitHub issues for ${swarm.repo} and triage new ones` },
			);
		} catch (err) {
			this.stops.delete(swarm.id);
			swarm.status = "stopped";
			swarm.lastError = `could not start background job: ${(err as Error).message}`;
			this.persist();
			return;
		}
		swarm.jobId = jobId;
		this.persist();
	}

	/** One poll: fetch open issues, triage new ones, record usage, notify. */
	private async pollOnce(
		swarm: SwarmRecord,
		ctx: ExtensionContext,
		signal: AbortSignal,
		report?: (text: string) => void,
	): Promise<void> {
		if (signal.aborted) return;
		swarm.lastPollAt = Date.now();
		swarm.polls += 1;
		let issues: GhIssue[];
		try {
			issues = await this.fetchIssues(swarm.repo, signal);
		} catch (err) {
			swarm.lastError = (err as Error).message;
			this.persist();
			report?.(`swarm ${swarm.repo}: fetch failed — ${swarm.lastError}`);
			return;
		}
		swarm.lastError = undefined;
		const seen = new Set(swarm.seen);
		const fresh = selectNewIssues(issues, seen, swarm.limit);
		this.persist();
		if (fresh.length === 0) {
			report?.(`swarm ${swarm.repo}: poll ${swarm.polls} — no new issues (${issues.length} open)`);
			return;
		}
		report?.(`swarm ${swarm.repo}: poll ${swarm.polls} — ${fresh.length} new issue(s): ${fresh.map(i => `#${i.number}`).join(", ")}`);
		for (const issue of fresh) {
			if (signal.aborted) break;
			swarm.seen.push(issue.number);
			const startedAt = Date.now();
			report?.(`swarm ${swarm.repo}: triaging #${issue.number} — ${issue.title}`);
			let outcome: WorkflowAgentOutcome;
			try {
				outcome = await runWorkflowAgentDetailed(
					ctx,
					this.pi,
					{
						prompt: buildTriagePrompt(issue, swarm.repo, swarm.guidance),
						schema: TRIAGE_SCHEMA,
						label: `issue-${issue.number}`,
						phase: "Triage",
						index: swarm.polls * 1000 + (swarm.triage.length % 1000),
						group: `swarm:${swarm.id}`,
						agentType: "swarm-triage",
					},
					signal,
					{ retainArtifacts: false, agentDefinition: triageAgentDefinition() },
				);
			} catch (err) {
				outcome = { ok: false, error: (err as Error).message };
			}
			const endedAt = Date.now();
			const usage = snapshotUsage(outcome.usage);
			const triage = outcome.ok ? readTriageResult(outcome.value) : undefined;
			const rec: TriageRecord = triage
				? {
						issueNumber: issue.number,
						title: issue.title,
						url: issue.url,
						status: "triaged",
						startedAt,
						endedAt,
						summary: triage.summary,
						priority: triage.priority,
						labels: triage.labels,
						duplicate: triage.duplicate,
						nextStep: triage.nextStep,
						usage,
					}
				: {
						issueNumber: issue.number,
						title: issue.title,
						url: issue.url,
						status: "failed",
						startedAt,
						endedAt,
						usage,
						error: outcome.error ?? (outcome.ok ? "triage output did not match the schema" : "triage subagent failed"),
					};
			swarm.triage.unshift(rec);
			if (swarm.triage.length > SWARM_MAX_TRIAGE_RECORDS) swarm.triage.length = SWARM_MAX_TRIAGE_RECORDS;
			this.persist();
			this.refreshChip();
			report?.(`swarm ${swarm.repo}: #${issue.number} ${rec.status}${rec.priority ? ` ${rec.priority}` : ""}${usage ? ` · ${formatTokens(usage.totalTokens)} tok` : ""}`);
			try {
				deliverTriageMessage(this.pi, formatTriageMessage(swarm, rec, swarm));
			} catch {
				// A closed session must not break the poll loop.
			}
		}
	}

	/** Fetch open issues for a repo through the `gh` CLI (read-only). */
	private async fetchIssues(repo: string, signal: AbortSignal): Promise<GhIssue[]> {
		const result = await this.pi.exec(
			"gh",
			[
				"issue",
				"list",
				"-R",
				repo,
				"--state",
				"open",
				"--limit",
				"100",
				"--json",
				"number,title,body,labels,author,createdAt,url",
			],
			{ timeout: 30_000, signal },
		);
		if (result.code !== 0) {
			const detail = (result.stderr || result.stdout).trim().slice(0, 400) || `exit code ${result.code}`;
			throw new Error(`gh issue list failed: ${detail}`);
		}
		return parseGhIssues(result.stdout);
	}
}

/** Parse `/swarm <verb> ...` arguments into an action line. */
export function formatSwarmUsage(): string {
	return [
		"Usage:",
		"  /swarm start <owner/repo|url> [interval] [--limit N] [--guidance text]   start or update a persistent poller (interval: 60s, 5m, 2h; default 60s)",
		"  /swarm list                                                             running and stopped swarms",
		"  /swarm stats [id|owner/repo]                                            triage counts, tokens, cost per issue",
		"  /swarm stop <id|owner/repo|all>                                         stop polling (keeps history)",
		"  /swarm remove <id|owner/repo>                                           delete a swarm and its history",
		"  /swarm poll <id|owner/repo>                                             poll once now (waits for the triage)",
	].join("\n");
}
