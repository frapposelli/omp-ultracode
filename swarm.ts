// Persistent GitHub issue swarm: state, persistence and pure logic (issue selection, triage
// records, usage aggregation, status-chip rendering). Host-agnostic so it and its tests run outside
// omp; the omp bridge (background job, gh polling, subagent triage) lives in swarm-control.ts.

import * as fs from "node:fs";
import * as path from "node:path";
import type { ChipTheme } from "./status.ts";

export const SWARM_STATE_FILE = "swarms.json";
export const SWARM_DEFAULT_INTERVAL_SECONDS = 60;
export const SWARM_MIN_INTERVAL_SECONDS = 15;
export const SWARM_MAX_INTERVAL_SECONDS = 86_400;
export const SWARM_DEFAULT_LIMIT = 5;
export const SWARM_MAX_RUNNING = 5;
export const SWARM_MAX_TRIAGE_RECORDS = 500;

/** Token and cost usage of one triage subagent, normalized from the subagent result's `usage`. */
export interface SubagentUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	costUsd: number;
}

/** One triaged (or failed) issue. */
export interface TriageRecord {
	issueNumber: number;
	title: string;
	url?: string;
	status: "triaged" | "failed";
	startedAt: number;
	endedAt: number;
	summary?: string;
	priority?: string;
	labels?: string[];
	duplicate?: boolean;
	nextStep?: string;
	usage?: SubagentUsage;
	error?: string;
}

/** One persistent poller watching a GitHub repository's open issues. */
export interface SwarmRecord {
	id: string;
	repo: string;
	intervalSeconds: number;
	limit: number;
	guidance?: string;
	status: "running" | "stopped";
	createdAt: number;
	startedAt?: number;
	stoppedAt?: number;
	lastPollAt?: number;
	nextPollAt?: number;
	lastError?: string;
	/** Polls completed (including ones that found no new issues). */
	polls: number;
	/** Issue numbers already attempted (triaged or failed), so they are not re-triaged. */
	seen: number[];
	/** Most recent first. */
	triage: TriageRecord[];
	jobId?: string;
	/** Pid of the omp process that owns the running poller job, so another session does not double-poll. */
	ownerPid?: number;
	/** Session id that owns the running poller job. */
	ownerSessionId?: string;
}

export interface SwarmState {
	version: 1;
	swarms: SwarmRecord[];
}

/** One open issue as `gh issue list --json` reports it. */
export interface GhIssue {
	number: number;
	title: string;
	body: string;
	url?: string;
	labels: string[];
	author?: string;
	createdAt?: string;
}

/** The structured output a triage subagent returns. */
export interface TriageResult {
	summary: string;
	priority: string;
	labels: string[];
	duplicate: boolean;
	nextStep: string;
}

/** JSON schema for triage subagent structured output. */
export const TRIAGE_SCHEMA = {
	type: "object",
	properties: {
		summary: { type: "string", description: "One to three sentences describing the issue." },
		priority: { type: "string", enum: ["P0", "P1", "P2", "P3"], description: "Maintainer priority." },
		labels: { type: "array", items: { type: "string" }, description: "Suggested labels." },
		duplicate: { type: "boolean", description: "Whether this looks like a duplicate of another issue." },
		nextStep: { type: "string", description: "The next concrete action for a maintainer." },
	},
	required: ["summary", "priority", "labels", "duplicate", "nextStep"],
	additionalProperties: false,
} as const;

// ── normalization ──────────────────────────────────────────────────────────────────────────────

const REPO_PART = /^[A-Za-z0-9_.-]+$/;

/** `owner/repo` from a plain slug or a GitHub URL; undefined when it is not a valid repository. */
export function normalizeRepo(input: string): string | undefined {
	let value = input.trim();
	value = value.replace(/^https?:\/\/(?:www\.)?github\.com\//i, "");
	value = value.replace(/^github\.com\//i, "");
	value = value.replace(/\.git$/i, "").replace(/\/+$/, "");
	const parts = value.split("/");
	if (parts.length !== 2) return undefined;
	const [owner, name] = parts;
	if (!REPO_PART.test(owner) || !REPO_PART.test(name)) return undefined;
	return `${owner}/${name}`;
}

/** Stable swarm id for a repository (`sw_owner-repo`). */
export function swarmIdFor(repo: string): string {
	const slug = repo
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return `sw_${slug || "repo"}`;
}

/** Resolve an `<id|owner/repo|id-prefix>` argument to one swarm record. */
export function resolveSwarm(swarms: readonly SwarmRecord[], idOrRepo: string): SwarmRecord | undefined {
	const needle = idOrRepo.trim().toLowerCase();
	if (!needle) return undefined;
	const repo = normalizeRepo(idOrRepo);
	return (
		swarms.find(s => s.id.toLowerCase() === needle) ??
		swarms.find(s => repo !== undefined && s.repo.toLowerCase() === repo.toLowerCase()) ??
		swarms.find(s => s.id.toLowerCase().startsWith(needle))
	);
}

/** Clamp an interval to the allowed range; undefined keeps the default. */
export function clampInterval(seconds: number | undefined): number {
	if (seconds === undefined || !Number.isFinite(seconds)) return SWARM_DEFAULT_INTERVAL_SECONDS;
	return Math.max(SWARM_MIN_INTERVAL_SECONDS, Math.min(SWARM_MAX_INTERVAL_SECONDS, Math.floor(seconds)));
}

/** Parse a duration like `60s`, `5m`, `2h`, or a bare number of seconds. */
export function parseIntervalText(text: string): number | undefined {
	const m = /^(\d+)([smh]?)$/i.exec(text.trim());
	if (!m) return undefined;
	const n = Number(m[1]);
	const unit = m[2].toLowerCase();
	if (unit === "h") return n * 3600;
	if (unit === "m") return n * 60;
	return n;
}

/** Normalize a subagent result's `usage` object into a SubagentUsage snapshot. */
export function snapshotUsage(raw: unknown): SubagentUsage | undefined {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
	const u = raw as Record<string, unknown>;
	const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);
	const input = num(u.input);
	const output = num(u.output);
	const cacheRead = num(u.cacheRead);
	const cacheWrite = num(u.cacheWrite);
	const totalTokens = num(u.totalTokens) || input + output + cacheRead + cacheWrite;
	const cost = u.cost;
	const costUsd = typeof cost === "object" && cost !== null ? num((cost as Record<string, unknown>).total) : 0;
	return { input, output, cacheRead, cacheWrite, totalTokens, costUsd };
}

/** Parse `gh issue list --json number,title,body,labels,author,createdAt,url` output. */
export function parseGhIssues(stdout: string): GhIssue[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		throw new Error("gh issue list returned invalid JSON");
	}
	if (!Array.isArray(parsed)) throw new Error("gh issue list returned a non-array response");
	const out: GhIssue[] = [];
	for (const item of parsed) {
		if (typeof item !== "object" || item === null) continue;
		const raw = item as Record<string, unknown>;
		if (typeof raw.number !== "number" || typeof raw.title !== "string") continue;
		const labels: string[] = [];
		if (Array.isArray(raw.labels)) {
			for (const label of raw.labels) {
				if (typeof label === "string") labels.push(label);
				else if (typeof label === "object" && label !== null && typeof (label as Record<string, unknown>).name === "string") {
					labels.push((label as Record<string, unknown>).name as string);
				}
			}
		}
		const author = raw.author;
		out.push({
			number: raw.number,
			title: raw.title,
			body: typeof raw.body === "string" ? raw.body : "",
			url: typeof raw.url === "string" ? raw.url : undefined,
			labels,
			author:
				typeof author === "string"
					? author
					: typeof author === "object" && author !== null && typeof (author as Record<string, unknown>).login === "string"
						? ((author as Record<string, unknown>).login as string)
						: undefined,
			createdAt: typeof raw.createdAt === "string" ? raw.createdAt : undefined,
		});
	}
	return out;
}

/** Issues not yet in `seen`, oldest first (FIFO), capped at `limit`. */
export function selectNewIssues(issues: readonly GhIssue[], seen: ReadonlySet<number>, limit: number): GhIssue[] {
	const sorted = [...issues].sort((a, b) => a.number - b.number);
	const fresh: GhIssue[] = [];
	for (const issue of sorted) {
		if (seen.has(issue.number)) continue;
		fresh.push(issue);
		if (fresh.length >= limit) break;
	}
	return fresh;
}

// ── persistence ────────────────────────────────────────────────────────────────────────────────

function normalizeTriageRecord(raw: unknown): TriageRecord | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const r = raw as Record<string, unknown>;
	if (typeof r.issueNumber !== "number" || typeof r.title !== "string") return undefined;
	if (r.status !== "triaged" && r.status !== "failed") return undefined;
	if (typeof r.startedAt !== "number" || typeof r.endedAt !== "number") return undefined;
	const usage = snapshotUsage(r.usage);
	return {
		issueNumber: r.issueNumber,
		title: r.title,
		status: r.status,
		startedAt: r.startedAt,
		endedAt: r.endedAt,
		...(typeof r.url === "string" ? { url: r.url } : {}),
		...(typeof r.summary === "string" ? { summary: r.summary } : {}),
		...(typeof r.priority === "string" ? { priority: r.priority } : {}),
		...(Array.isArray(r.labels) ? { labels: r.labels.filter((l): l is string => typeof l === "string") } : {}),
		...(typeof r.duplicate === "boolean" ? { duplicate: r.duplicate } : {}),
		...(typeof r.nextStep === "string" ? { nextStep: r.nextStep } : {}),
		...(usage ? { usage } : {}),
		...(typeof r.error === "string" ? { error: r.error } : {}),
	};
}

function normalizeSwarmRecord(raw: unknown): SwarmRecord | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const r = raw as Record<string, unknown>;
	if (typeof r.id !== "string" || typeof r.repo !== "string") return undefined;
	const triage: TriageRecord[] = [];
	if (Array.isArray(r.triage)) {
		for (const item of r.triage) {
			const rec = normalizeTriageRecord(item);
			if (rec) triage.push(rec);
		}
	}
	return {
		id: r.id,
		repo: r.repo,
		intervalSeconds: clampInterval(typeof r.intervalSeconds === "number" ? r.intervalSeconds : undefined),
		limit: typeof r.limit === "number" && r.limit > 0 ? Math.min(50, Math.floor(r.limit)) : SWARM_DEFAULT_LIMIT,
		status: r.status === "running" ? "running" : "stopped",
		createdAt: typeof r.createdAt === "number" ? r.createdAt : 0,
		polls: typeof r.polls === "number" ? Math.max(0, Math.floor(r.polls)) : 0,
		seen: Array.isArray(r.seen) ? r.seen.filter((n): n is number => typeof n === "number") : [],
		triage,
		...(typeof r.guidance === "string" ? { guidance: r.guidance } : {}),
		...(typeof r.startedAt === "number" ? { startedAt: r.startedAt } : {}),
		...(typeof r.stoppedAt === "number" ? { stoppedAt: r.stoppedAt } : {}),
		...(typeof r.lastPollAt === "number" ? { lastPollAt: r.lastPollAt } : {}),
		...(typeof r.nextPollAt === "number" ? { nextPollAt: r.nextPollAt } : {}),
		...(typeof r.lastError === "string" ? { lastError: r.lastError } : {}),
		...(typeof r.jobId === "string" ? { jobId: r.jobId } : {}),
		...(typeof r.ownerPid === "number" ? { ownerPid: r.ownerPid } : {}),
		...(typeof r.ownerSessionId === "string" ? { ownerSessionId: r.ownerSessionId } : {}),
	};
}

/** Parse a persisted swarm state object, dropping malformed records. */
export function parseSwarmState(raw: unknown): SwarmState {
	const empty: SwarmState = { version: 1, swarms: [] };
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return empty;
	const list = (raw as Record<string, unknown>).swarms;
	if (!Array.isArray(list)) return empty;
	const swarms: SwarmRecord[] = [];
	for (const item of list) {
		const rec = normalizeSwarmRecord(item);
		if (rec) swarms.push(rec);
	}
	return { version: 1, swarms };
}

/** Read the swarm state file; missing or corrupt files yield an empty state. */
export function readSwarmState(dir: string): SwarmState {
	try {
		const text = fs.readFileSync(path.join(dir, SWARM_STATE_FILE), "utf8");
		return parseSwarmState(JSON.parse(text));
	} catch {
		return { version: 1, swarms: [] };
	}
}

/** Atomic write (mode 0600) of the swarm state file. */
export function writeSwarmState(dir: string, state: SwarmState): void {
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = path.join(dir, SWARM_STATE_FILE);
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
	fs.renameSync(tmp, file);
}

// ── usage stats ────────────────────────────────────────────────────────────────────────────────

export interface UsageTotals extends SubagentUsage {
	agents: number;
}

/** Sum usage over triage records (records without usage skipped). */
export function aggregateUsage(records: readonly TriageRecord[]): UsageTotals {
	const total: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, costUsd: 0, agents: 0 };
	for (const rec of records) {
		if (!rec.usage) continue;
		total.agents++;
		total.input += rec.usage.input;
		total.output += rec.usage.output;
		total.cacheRead += rec.usage.cacheRead;
		total.cacheWrite += rec.usage.cacheWrite;
		total.totalTokens += rec.usage.totalTokens;
		total.costUsd += rec.usage.costUsd;
	}
	return total;
}

export interface SwarmTotals extends UsageTotals {
	triaged: number;
	failed: number;
	running: boolean;
	avgDurationMs: number | undefined;
}

/** Roll up one swarm's triage outcomes and token usage. */
export function swarmTotals(swarm: SwarmRecord): SwarmTotals {
	const usage = aggregateUsage(swarm.triage);
	const triaged = swarm.triage.filter(r => r.status === "triaged");
	const failed = swarm.triage.length - triaged.length;
	const durations = triaged.map(r => Math.max(0, r.endedAt - r.startedAt));
	return {
		...usage,
		triaged: triaged.length,
		failed,
		running: swarm.status === "running",
		avgDurationMs: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : undefined,
	};
}

/** Roll up totals across every swarm. */
export function allSwarmsTotals(swarms: readonly SwarmRecord[]): SwarmTotals {
	const totals: SwarmTotals = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		costUsd: 0,
		agents: 0,
		triaged: 0,
		failed: 0,
		running: false,
		avgDurationMs: undefined,
	};
	const durations: number[] = [];
	for (const swarm of swarms) {
		const t = swarmTotals(swarm);
		totals.input += t.input;
		totals.output += t.output;
		totals.cacheRead += t.cacheRead;
		totals.cacheWrite += t.cacheWrite;
		totals.totalTokens += t.totalTokens;
		totals.costUsd += t.costUsd;
		totals.agents += t.agents;
		totals.triaged += t.triaged;
		totals.failed += t.failed;
		totals.running = totals.running || t.running;
		if (t.avgDurationMs !== undefined) durations.push(t.avgDurationMs);
	}
	if (durations.length) totals.avgDurationMs = Math.round(durations.reduce((a, b) => a + b, 0) / durations.length);
	return totals;
}

/** Compact token count: 1234 → `1.2k`, 1234567 → `1.23M`. */
export function formatTokens(n: number): string {
	if (!Number.isFinite(n) || n <= 0) return "0";
	if (n < 1000) return String(Math.round(n));
	if (n < 1_000_000) return `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k`;
	return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
}

/** Compact duration: `820ms`, `3.4s`, `2m10s`. */
export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "0ms";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(1).replace(/\.0$/, "")}s`;
	const minutes = Math.floor(ms / 60_000);
	const seconds = Math.round((ms % 60_000) / 1000);
	return `${minutes}m${seconds ? `${seconds}s` : ""}`;
}

/** Cost text: USD when priced, an explicit "unpriced" note when tokens ran on a zero-rate model. */
export function formatCost(costUsd: number, tokens: number): string {
	if (costUsd > 0) return costUsd >= 1 ? `$${costUsd.toFixed(2)}` : `$${costUsd.toFixed(4)}`;
	if (tokens > 0) return "$0 (unpriced model)";
	return "$0";
}

// ── presentation ───────────────────────────────────────────────────────────────────────────────

/**
 * Status-line chip: running swarms, triaged issues, tokens and cost. Purple (magenta palette slot
 * 5) while any swarm is running, gray (`dim`) when all are stopped; undefined (clears the chip)
 * when no swarm is configured.
 */
export function renderSwarmChip(theme: ChipTheme | undefined, swarms: readonly SwarmRecord[]): string | undefined {
	if (swarms.length === 0) return undefined;
	const totals = allSwarmsTotals(swarms);
	const running = swarms.filter(s => s.status === "running").length;
	const parts = [`swarm ${running}▶`, `${totals.triaged}✓`];
	if (totals.failed > 0) parts.push(`${totals.failed}✗`);
	parts.push(`${formatTokens(totals.totalTokens)} tok`);
	if (totals.costUsd > 0) parts.push(`$${totals.costUsd.toFixed(2)}`);
	const text = parts.join(" ");
	if (!theme) return text;
	try {
		if (running > 0) {
			if (typeof theme.palette === "function") return theme.palette(5, text);
			return theme.fg("thinkingHigh", text);
		}
		return theme.fg("dim", text);
	} catch {
		return text;
	}
}

/** One-line-per-swarm listing for `/swarm list`. */
export function formatSwarmList(swarms: readonly SwarmRecord[]): string {
	if (swarms.length === 0) return "No swarms. Start one: /swarm start owner/repo [interval]";
	return swarms
		.map(swarm => {
			const totals = swarmTotals(swarm);
			const state = swarm.status === "running" ? "▶ running" : "⏹ stopped";
			const next = swarm.status === "running" && swarm.nextPollAt ? ` · next poll in ${formatDuration(Math.max(0, swarm.nextPollAt - Date.now()))}` : "";
			return `${swarm.id}  ${swarm.repo}  ${state} · polls ${swarm.polls} · ${totals.triaged}✓${totals.failed ? ` ${totals.failed}✗` : ""} · ${formatTokens(totals.totalTokens)} tok${next}${swarm.lastError ? ` · last error: ${swarm.lastError}` : ""}`;
		})
		.join("\n");
}

/** Detailed stats for one swarm (or all), including per-issue triage rows with tokens and cost. */
export function formatSwarmStats(swarms: readonly SwarmRecord[], id?: string): string {
	let selected = swarms;
	if (id) {
		selected = swarms.filter(s => s.id === id || s.id.startsWith(id) || s.repo.toLowerCase() === id.toLowerCase());
		if (selected.length === 0) return `No swarm "${id}".`;
	}
	if (selected.length === 0) return "No swarms. Start one: /swarm start owner/repo [interval]";
	const blocks: string[] = [];
	for (const swarm of selected) {
		const totals = swarmTotals(swarm);
		const lines: string[] = [];
		lines.push(`${swarm.id} — ${swarm.repo} — ${swarm.status === "running" ? "running" : "stopped"} · every ${swarm.intervalSeconds}s · polls ${swarm.polls}`);
		lines.push(
			`triaged ${totals.triaged} · failed ${totals.failed} · agents ${totals.agents} · tokens ${formatTokens(totals.totalTokens)} (in ${formatTokens(totals.input)} / out ${formatTokens(totals.output)} / cache read ${formatTokens(totals.cacheRead)} / cache write ${formatTokens(totals.cacheWrite)}) · cost ${formatCost(totals.costUsd, totals.totalTokens)}${totals.avgDurationMs !== undefined ? ` · avg ${formatDuration(totals.avgDurationMs)}` : ""}`,
		);
		if (swarm.lastPollAt) {
			lines.push(`last poll ${formatDuration(Math.max(0, Date.now() - swarm.lastPollAt))} ago${swarm.lastError ? ` · last error: ${swarm.lastError}` : ""}`);
		} else if (swarm.lastError) {
			lines.push(`last error: ${swarm.lastError}`);
		}
		for (const rec of swarm.triage.slice(0, 20)) {
			const label = [`#${rec.issueNumber}`, rec.status === "triaged" ? "✓" : "✗", rec.priority ? rec.priority : "", rec.title.slice(0, 70)].filter(Boolean).join(" ");
			const meta: string[] = [];
			if (rec.usage) meta.push(`${formatTokens(rec.usage.totalTokens)} tok`);
			meta.push(formatDuration(Math.max(0, rec.endedAt - rec.startedAt)));
			if (rec.labels?.length) meta.push(`labels: ${rec.labels.join(", ")}`);
			if (rec.duplicate) meta.push("possible duplicate");
			lines.push(`  ${label} — ${meta.join(" · ")}`);
			if (rec.summary) lines.push(`    ${rec.summary}`);
			if (rec.nextStep) lines.push(`    next: ${rec.nextStep}`);
			if (rec.error) lines.push(`    error: ${rec.error}`);
		}
		const hidden = swarm.triage.length - 20;
		if (hidden > 0) lines.push(`  … ${hidden} older triage record(s)`);
		blocks.push(lines.join("\n"));
	}
	if (selected.length > 1) {
		const totals = allSwarmsTotals(selected);
		blocks.unshift(
			`all swarms: ${totals.triaged} triaged · ${totals.failed} failed · ${totals.agents} triage agents · ${formatTokens(totals.totalTokens)} tokens · cost ${formatCost(totals.costUsd, totals.totalTokens)}`,
		);
	}
	return blocks.join("\n\n");
}

/** The triage assignment for one issue. Read-only: the subagent must not edit files or the board. */
export function buildTriagePrompt(issue: GhIssue, repo: string, guidance?: string): string {
	const body = issue.body.trim();
	const clipped = body.length > 8000 ? `${body.slice(0, 8000)}\n… (truncated, ${body.length} chars total)` : body;
	const lines = [
		`Triage GitHub issue #${issue.number} in ${repo}.`,
		`Title: ${issue.title}`,
		...(issue.url ? [`URL: ${issue.url}`] : []),
		...(issue.author ? [`Author: ${issue.author}`] : []),
		...(issue.createdAt ? [`Created: ${issue.createdAt}`] : []),
		...(issue.labels.length ? [`Labels: ${issue.labels.join(", ")}`] : []),
		"",
		"Issue body:",
		clipped || "(empty)",
		"",
		"Triage it read-only. Do NOT modify files, and do NOT post comments, labels or edits to GitHub.",
		"If the repository is checked out in the working directory, read only as much as you need to judge scope and effort.",
		"Return a short summary, a priority (P0–P3), suggested labels, whether it looks like a duplicate, and the next concrete step.",
	];
	if (guidance?.trim()) lines.push("", `Maintainer guidance: ${guidance.trim()}`);
	return lines.join("\n");
}
