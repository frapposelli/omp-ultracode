// Host bridge: runs workflow agents on an omp session through the task runtime's
// runStructuredSubagent, persists the workflow journal under the session directory, and exposes the
// saved-workflow registry. All omp-specific types live here; runtime.ts stays host-agnostic.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext, Settings, ToolSession } from "@oh-my-pi/pi-coding-agent";
import { formatModelStringWithRouting } from "@oh-my-pi/pi-coding-agent/config/model-resolver";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import { getBundledAgent } from "@oh-my-pi/pi-coding-agent/task/agents";
import { reserveStructuredSubagentId, runStructuredSubagent } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import { loadSavedWorkflowScript } from "./workflows.ts";
import { WORKFLOW_SUBAGENT_INSTRUCTION } from "./prompts.ts";
import {
	parseJournal,
	type AgentRunRequest,
	type JournalEntry,
	type WorkflowBudgetProvider,
	type WorkflowHost,
} from "./runtime.ts";

/** Session manager surface this extension reads beyond ReadonlySessionManager's typed Pick. */
interface SessionManagerExtras {
	getArtifactsDir?: () => string | null;
	getStorage?: () => unknown;
	recordEvalSubagentOutput?: (output: number) => void;
	getTurnBudget?: () => { total: number | null; spent: number; hard: boolean };
	getUsageStatistics?: () => { output: number };
}

function sessionExtras(ctx: ExtensionContext): SessionManagerExtras {
	return ctx.sessionManager as unknown as SessionManagerExtras;
}

/** Artifacts directory for the active session, or a per-run temp directory when the session is not persisted. */
function resolveRunRoot(ctx: ExtensionContext, runId: string): string {
	const sm = sessionExtras(ctx);
	const artifactsDir = typeof sm.getArtifactsDir === "function" ? sm.getArtifactsDir() : null;
	if (artifactsDir) return path.join(artifactsDir, "workflows", runId);
	return path.join(os.tmpdir(), "omp-ultracode", runId);
}

/** Synthetic agent definition for workflow subagents: the bundled task worker plus the workflow return contract. */
function workflowAgentDefinition(): AgentDefinition {
	const base = getBundledAgent("task");
	if (!base) throw new Error("omp bundled task agent is unavailable");
	return {
		...base,
		name: "workflow",
		description: "Subagent managed by a workflow script; its final text is the script's return value",
		systemPrompt: `${base.systemPrompt}\n\n${WORKFLOW_SUBAGENT_INSTRUCTION}`,
		source: "user",
	};
}

/** Build a ToolSession from the extension context for runStructuredSubagent. */
function buildToolSession(ctx: ExtensionContext, pi: ExtensionAPI, agents: AgentDefinition[]): ToolSession {
	const sm = sessionExtras(ctx);
	const settings = pi.pi.settings as unknown as Settings;
	const registry = ctx.modelRegistry;
	return {
		cwd: ctx.cwd,
		hasUI: false,
		canPromptUser: false,
		settings,
		getSessionFile: () => ctx.sessionManager.getSessionFile() ?? null,
		getSessionSpawns: () => "*",
		getActiveModel: () => ctx.model,
		getActiveModelString: () => (ctx.model ? formatModelStringWithRouting(ctx.model) : undefined),
		getModelString: () => undefined,
		getThinkingLevel: () => pi.getThinkingLevel(),
		getSessionAgents: () => agents,
		getArtifactsDir: () => (typeof sm.getArtifactsDir === "function" ? sm.getArtifactsDir() : null),
		sessionManager: ctx.sessionManager as unknown as ToolSession["sessionManager"],
		authStorage: registry.authStorage,
		modelRegistry: registry,
		skills: ctx.skills,
		enableLsp: false,
		enableIrc: false,
		taskDepth: 0,
	};
}

/** Outcome of one subagent run: its value (or failure reason) plus the raw usage omp reported. */
export interface WorkflowAgentOutcome {
	ok: boolean;
	value?: unknown;
	/** Raw omp `Usage` from the settled subagent result; undefined when the run failed before settling. */
	usage?: unknown;
	error?: string;
}

/** Execute one agent() call through omp's structured subagent runtime and keep its usage. */
export async function runWorkflowAgentDetailed(
	ctx: ExtensionContext,
	pi: ExtensionAPI,
	request: AgentRunRequest,
	signal: AbortSignal,
	options: { retainArtifacts?: boolean; agentDefinition?: AgentDefinition } = {},
): Promise<WorkflowAgentOutcome> {
	const agents = [options.agentDefinition ?? workflowAgentDefinition()];
	const session = buildToolSession(ctx, pi, agents);
	const agentName = request.agentType ?? agents[0]?.name ?? "workflow";
	const id = await reserveStructuredSubagentId(session, { label: request.label ?? `wf-${request.index}` });
	const execution = await runStructuredSubagent({
		session,
		invocationKind: "eval",
		assignment: request.prompt,
		agent: agentName,
		...(request.schema !== undefined ? { outputSchema: request.schema, schemaMode: "strict" as const } : {}),
		...(request.effort !== undefined ? { effort: request.effort } : {}),
		...(request.isolation === "worktree" ? { isolation: { requested: true } } : {}),
		identity: { id, ...(request.label ? { label: request.label } : {}) },
		index: request.index,
		keepAlive: false,
		enableIrc: false,
		enableLsp: false,
		retainArtifacts: options.retainArtifacts ?? true,
		signal,
	});
	const result = execution.result;
	const sm = sessionExtras(ctx);
	sm.recordEvalSubagentOutput?.(result.usage?.output ?? 0);
	const usage = result.usage;
	if (result.exitCode !== 0 || result.error || result.aborted) {
		return { ok: false, usage, error: result.error ?? result.abortReason ?? (result.aborted ? "aborted" : `exit ${result.exitCode}`) };
	}
	if (request.schema !== undefined) {
		const so = result.structuredOutput;
		if (!so || so.status !== "valid") {
			return { ok: false, usage, error: so?.error ?? "subagent returned no structured output" };
		}
		return { ok: true, usage, value: so.data ?? null };
	}
	return { ok: true, usage, value: result.output };
}

/** Execute one workflow agent() call through omp's structured subagent runtime. */
export async function runWorkflowAgent(
	ctx: ExtensionContext,
	pi: ExtensionAPI,
	request: AgentRunRequest,
	signal: AbortSignal,
): Promise<unknown> {
	const outcome = await runWorkflowAgentDetailed(ctx, pi, request, signal);
	return outcome.ok ? (outcome.value ?? null) : null;
}

export interface WorkflowRunRecord {
	runId: string;
	name: string;
	jobId?: string;
	scriptPath: string;
	runDir: string;
	transcriptDir: string;
	status: "running" | "completed" | "failed" | "stopped";
	startedAt: number;
	endedAt?: number;
	resultText?: string;
	error?: string;
	valueJson?: string;
	agents: number;
	cachedAgents: number;
	/** Last phase per agent label for the /workflows progress view. */
	phases: Map<string, string>;
}

/** Session-scoped run registry for /workflows. */
export class RunRegistry {
	private readonly runs = new Map<string, WorkflowRunRecord>();

	start(record: Omit<WorkflowRunRecord, "phases" | "agents" | "cachedAgents">): WorkflowRunRecord {
		const full: WorkflowRunRecord = { ...record, phases: new Map(), agents: 0, cachedAgents: 0 };
		this.runs.set(full.runId, full);
		return full;
	}

	get(runId: string): WorkflowRunRecord | undefined {
		if (this.runs.has(runId)) return this.runs.get(runId);
		for (const record of this.runs.values()) if (record.runId.startsWith(runId)) return record;
		return undefined;
	}

	list(): WorkflowRunRecord[] {
		return [...this.runs.values()].sort((a, b) => b.startedAt - a.startedAt);
	}
}

export interface CreateHostOptions {
	ctx: ExtensionContext;
	pi: ExtensionAPI;
	run: WorkflowRunRecord;
	signal: AbortSignal;
	onProgress?: (text: string) => void;
}

/** Build the WorkflowHost for one run. */
export function createWorkflowHost(options: CreateHostOptions): WorkflowHost {
	const { ctx, pi, run, signal } = options;
	const journalPath = path.join(run.runDir, "journal.jsonl");
	const sm = sessionExtras(ctx);

	const budget: WorkflowBudgetProvider = {
		total: () => {
			const turn = sm.getTurnBudget?.();
			if (turn && turn.total !== null) return turn.total;
			return null;
		},
		spent: () => {
			const turn = sm.getTurnBudget?.();
			if (turn) return turn.spent;
			return sm.getUsageStatistics?.().output ?? 0;
		},
	};

	const host: WorkflowHost = {
		runDir: run.runDir,
		transcriptDir: run.runDir,
		budget,
		onLog(text) {
			run.resultText = run.resultText ?? "";
			options.onProgress?.(text);
		},
		onPhase(title) {
			run.phases.set("__phase__", title);
		},
		onAgentStart(info) {
			run.phases.set(info.label, info.phase);
			options.onProgress?.(`Agent ${info.label} started (phase ${info.phase})`);
		},
		onAgentEnd(info) {
			if (info.cached) run.cachedAgents++;
			else run.agents++;
		},
		appendJournal(entry: JournalEntry) {
			fs.appendFileSync(journalPath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
		},
		async runAgent(request, agentSignal) {
			if (signal.aborted) throw new Error("workflow aborted");
			return runWorkflowAgent(ctx, pi, request, agentSignal);
		},
		async loadWorkflow(name) {
			return loadSavedWorkflowScript(ctx, name);
		},
		async readWorkflowFile(scriptPath) {
			const resolved = path.isAbsolute(scriptPath) ? scriptPath : path.resolve(ctx.cwd, scriptPath);
			const script = fs.readFileSync(resolved, "utf8");
			return { script, path: resolved };
		},
	};
	return host;
}

/** Create the run directory, persist the script/metadata, and return the paths. */
export function prepareRunDir(run: {
	runId: string;
	name: string;
	script: string;
	args: unknown;
	ctx: ExtensionContext;
}): { runDir: string; transcriptDir: string; scriptPath: string; journalPath: string } {
	const runDir = resolveRunRoot(run.ctx, run.runId);
	fs.mkdirSync(runDir, { recursive: true });
	const scriptPath = path.join(runDir, "script.js");
	const journalPath = path.join(runDir, "journal.jsonl");
	fs.writeFileSync(scriptPath, run.script, { mode: 0o600 });
	fs.writeFileSync(
		path.join(runDir, "run.json"),
		`${JSON.stringify({ runId: run.runId, name: run.name, args: run.args ?? null, startedAt: Date.now() }, null, 2)}\n`,
		{ mode: 0o600 },
	);
	if (!fs.existsSync(journalPath)) fs.writeFileSync(journalPath, "", { mode: 0o600 });
	return { runDir, transcriptDir: runDir, scriptPath, journalPath };
}

/** Read a prior run's journal for resume; returns undefined when no readable journal exists. */
export function readRunJournal(ctx: ExtensionContext, runId: string): JournalEntry[] | undefined {
	const runDir = resolveRunRoot(ctx, runId);
	const journalPath = path.join(runDir, "journal.jsonl");
	try {
		return parseJournal(fs.readFileSync(journalPath, "utf8"));
	} catch {
		return undefined;
	}
}

/** Read a prior run's persisted script (for resume when the caller passes only resumeFromRunId). */
export function readRunScript(ctx: ExtensionContext, runId: string): { script: string; scriptPath: string } | undefined {
	const runDir = resolveRunRoot(ctx, runId);
	const scriptPath = path.join(runDir, "script.js");
	try {
		return { script: fs.readFileSync(scriptPath, "utf8"), scriptPath };
	} catch {
		return undefined;
	}
}

/** Read a run's result artifact from runDir (for /workflows show after restart). */
export function readRunOutput(ctx: ExtensionContext, runId: string): string | undefined {
	const runDir = resolveRunRoot(ctx, runId);
	for (const name of ["result.md", "result.txt"]) {
		try {
			return fs.readFileSync(path.join(runDir, name), "utf8");
		} catch {
			// next
		}
	}
	return undefined;
}
