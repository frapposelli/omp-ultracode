// Extension entry: the `workflow` tool, `/ultracode` toggle, `/workflows` progress view, the
// `ultracode` keyword notice and the standing session notice. Business logic lives in sibling modules.

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { containsMagicKeyword } from "@oh-my-pi/pi-coding-agent/session/magic-keywords";
import {
	createWorkflowHost,
	prepareRunDir,
	readRunJournal,
	readRunOutput,
	readRunScript,
	RunRegistry,
} from "./host.ts";
import {
	KEYWORD_NOTICE,
	SESSION_NOTICE,
	WORKFLOW_TOOL_DESCRIPTION,
	WORKFLOW_USAGE,
} from "./prompts.ts";
import {
	parseJournal,
	runWorkflow,
	WorkflowScriptError,
	type JournalEntry,
} from "./runtime.ts";
import { withUltracodeCommandIcon } from "./autocomplete.ts";
import { renderUltracodeChip, weaveStatusSegment } from "./status.ts";
import { loadSavedWorkflowScript } from "./workflows.ts";

const STATE_ENTRY = "ultracode.state";
const KEYWORD_NOTICE_TYPE = "ultracode-keyword-notice";
const SESSION_NOTICE_TYPE = "ultracode-notice";
const MAX_SCRIPT_CHARS = 524288;

interface UltracodeState {
	enabled: boolean;
}

/** A random `wf_` run id (the `^wf_[a-z0-9-]{6,}$` pattern the workflow tool validates on resume). */
function newRunId(): string {
	return `wf_${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Latest persisted ultracode toggle on the branch. */
function projectState(branch: readonly { type?: string; customType?: string; data?: unknown }[]): UltracodeState {
	let enabled = false;
	for (const entry of branch) {
		if (entry?.type === "custom" && entry.customType === STATE_ENTRY && isRecord(entry.data)) {
			if (typeof entry.data.enabled === "boolean") enabled = entry.data.enabled;
		}
	}
	return { enabled };
}

function statusBadge(record: { status: string; agents: number; cachedAgents: number }): string {
	if (record.status === "running") return `running (${record.agents} agents)`;
	if (record.status === "completed") return `completed (${record.agents} live, ${record.cachedAgents} cached)`;
	if (record.status === "stopped") return `stopped (${record.agents} agents)`;
	return `failed (${record.agents} agents)`;
}

export default async function ultracode(pi: ExtensionAPI): Promise<void> {
	if (process.env.OMP_ULTRACODE_DISABLED === "1") return;
	// Runtime-only statusLine weave so the chip renders inside the bar's `status` segment, never a
	// separate footer row. Must run at load, before any session event.
	await weaveStatusSegment(pi);
	// Give the `/ultracode` popup row its own glyph instead of the shared extension puzzle piece.
	pi.on("session_start", async (_event, ctx) => {
		ctx.ui.addAutocompleteProvider?.(base => withUltracodeCommandIcon(base as never) as never);
	});
	const z = pi.zod;
	const registry = new RunRegistry();
	const currentState = (ctx: ExtensionContext): UltracodeState =>
		projectState(ctx.sessionManager.getBranch() as unknown as Array<{ type?: string; customType?: string; data?: unknown }>);

	const setState = (ctx: ExtensionContext, enabled: boolean): void => {
		pi.appendEntry(STATE_ENTRY, { enabled } satisfies UltracodeState);
		updateStatus(ctx, enabled);
	};

	const updateStatus = (ctx: ExtensionContext, enabled: boolean): void => {
		// Always shown: gray when off, purple when on (theme `dim` / magenta palette slot 5).
		ctx.ui.setStatus("ultracode", renderUltracodeChip(enabled, ctx.ui.theme));
	};

	// ── notice + status lifecycle ────────────────────────────────────────────────────────────

	pi.on("session_start", async (_event, ctx) => {
		const state = currentState(ctx);
		updateStatus(ctx, state.enabled);
	});

	pi.on("session_switch", async (_event, ctx) => {
		updateStatus(ctx, currentState(ctx).enabled);
	});

	pi.on("before_agent_start", async (event, ctx) => {
		if (event.reason !== "prompt") return;
		const parts: string[] = [];
		if (containsMagicKeyword(event.prompt, "ultracode")) parts.push(KEYWORD_NOTICE);
		if (currentState(ctx).enabled) parts.push(SESSION_NOTICE);
		if (parts.length === 0) return;
		// before_agent_start carries one hidden companion message; combine when both apply.
		return {
			message: {
				customType: currentState(ctx).enabled ? SESSION_NOTICE_TYPE : KEYWORD_NOTICE_TYPE,
				content: parts.join("\n\n"),
				display: false,
				attribution: "user",
			},
		};
	});

	// ── commands ─────────────────────────────────────────────────────────────────────────────

	pi.registerCommand("ultracode", {
		description: "Toggle ultracode: standing dynamic-workflow orchestration at any effort level",
		getArgumentCompletions: prefix => {
			const options = ["on", "off", "status", "markdown"];
			const filter = prefix.trim().toLowerCase();
			return options.filter(o => o.startsWith(filter)).map(o => ({ value: o, label: o }));
		},
		handler: async (args, ctx) => {
				const verb = args.trim().toLowerCase();
			if (verb === "status" || verb === "") {
				const state = currentState(ctx);
				ctx.ui.notify(
					state.enabled
						? "Ultracode is on for this session. Use the workflow tool on every substantive task."
						: "Ultracode is off. Include the keyword \"ultracode\" in a prompt to opt that turn into a workflow.",
					"info",
				);
				return;
			}
			if (verb === "on") {
				setState(ctx, true);
				ctx.ui.notify("Ultracode on (this session only). New turns get the standing orchestration notice.", "info");
				return;
			}
			if (verb === "off") {
				setState(ctx, false);
				ctx.ui.notify("Ultracode off. The keyword opt-in still works per turn.", "info");
				return;
			}
			ctx.ui.notify(`Unknown /ultracode option "${verb}". Usage: /ultracode [on|off|status]`, "error");
		},
	});

	pi.registerCommand("workflows", {
		description: "List dynamic workflow runs, or show one run's result/journal",
		getArgumentCompletions: prefix => {
			const filter = prefix.trim().toLowerCase();
			const verbs = ["list", "show", "journal"];
			const runs = registry.list().map(r => r.runId);
			return [...verbs, ...runs].filter(o => o.startsWith(filter)).map(o => ({ value: o, label: o }));
		},
		handler: async (args, ctx) => {
				const parts = args.trim().split(/\s+/).filter(Boolean);
			const verb = (parts[0] ?? "list").toLowerCase();
			if (verb === "help" || verb === "-h" || verb === "--help") {
				ctx.ui.notify(WORKFLOW_USAGE, "info");
				return;
			}
			if (verb === "list") {
				const runs = registry.list();
				const lines: string[] = [];
				for (const run of runs) {
					lines.push(`${run.runId}  ${run.name}  ${statusBadge(run)}`);
				}
				// Include runs persisted under the session artifacts dir that this process did not start.
				for (const onDisk of persistedRuns(ctx)) {
					if (!registry.list().some(r => r.runId === onDisk.runId)) lines.push(`${onDisk.runId}  ${onDisk.name}  (from an earlier process)`);
				}
				ctx.ui.notify(lines.length ? lines.join("\n") : "No workflow runs in this session.", "info");
				return;
			}
			if (verb === "show" || verb === "journal") {
				const runId = parts[1];
				if (!runId) {
					ctx.ui.notify(`Usage: /workflows ${verb} <runId>`, "error");
					return;
				}
				const run = registry.get(runId);
				if (verb === "journal") {
					const text = run ? readJournal(run.runDir) : readJournalFromDisk(ctx, runId);
					ctx.ui.notify(text ? text : `No journal for run "${runId}".`, "info");
					return;
				}
				if (run) {
					const summary = [
						`Run ${run.runId} — ${run.name} [${statusBadge(run)}]`,
						`Script: ${run.scriptPath}`,
						`Transcript dir: ${run.transcriptDir}`,
						run.error ? `Error: ${run.error}` : undefined,
						run.resultText ? `\n${run.resultText}` : undefined,
					]
						.filter(Boolean)
						.join("\n");
					ctx.ui.notify(summary, "info");
					return;
				}
				const fromDisk = readRunOutput(ctx, runId);
				ctx.ui.notify(fromDisk ?? `No workflow run "${runId}" in this session.`, "info");
				return;
			}
			ctx.ui.notify(WORKFLOW_USAGE, "info");
		},
	});

	// ── the workflow tool ────────────────────────────────────────────────────────────────────

	pi.registerTool({
		name: "workflow",
		label: "Workflow",
		description: WORKFLOW_TOOL_DESCRIPTION,
		approval: "exec",
		strict: false,
		loadMode: "essential",
		parameters: z.object({
			script: z
				.string()
				.optional()
				.describe(
					"Self-contained workflow script. Must begin with `export const meta = { name, description, phases }` (pure literal, no computed values) followed by the script body using agent()/parallel()/pipeline()/phase().",
				),
			name: z
				.string()
				.optional()
				.describe("Name of a predefined workflow (built-in or from .omp/workflows/ or .claude/workflows/). Resolves to a self-contained script."),
			scriptPath: z
				.string()
				.optional()
				.describe("Path to a workflow script file on disk. Takes precedence over script and name."),
			args: z
				.unknown()
				.optional()
				.describe("Optional input value exposed to the script as the global `args`, verbatim. Pass arrays/objects as actual JSON values."),
			resumeFromRunId: z
				.string()
				.optional()
				.describe("Run ID of a prior workflow invocation to resume from. Finished agent() calls replay from cache up to the first changed, failed or never-started call."),
		}),
		async execute(toolCallId, params, signal, onUpdate, ctx) {
				try {
				return await executeWorkflow({
					pi,
					ctx,
					registry,
					params,
					signal: signal ?? new AbortController().signal,
				});
			} catch (err) {
				const message = err instanceof WorkflowScriptError ? `${err.name}: ${err.message}` : `${(err as Error).message}`;
				return { content: [{ type: "text", text: `Workflow did not launch: ${message}` }], isError: true, details: { runId: null } };
			}
		},
	});
}

interface WorkflowParams {
	script?: string;
	name?: string;
	scriptPath?: string;
	args?: unknown;
	resumeFromRunId?: string;
}

interface ExecuteArgs {
	pi: ExtensionAPI;
	ctx: ExtensionContext;
	registry: RunRegistry;
	params: WorkflowParams;
	signal: AbortSignal;
}

/** Resolve the script for a tool call and run it in the background. */
async function executeWorkflow(args: ExecuteArgs) {
	const { pi, ctx, registry, params, signal } = args;
	if (params.resumeFromRunId && !/^wf_[a-z0-9-]{6,}$/.test(params.resumeFromRunId)) {
		throw new WorkflowScriptError("resumeFromRunId must be a run id starting with wf_ (pattern ^wf_[a-z0-9-]{6,}$)");
	}
	let script: string | undefined;
	let scriptPath: string | undefined;
	let cached: JournalEntry[] | undefined;

	if (params.scriptPath !== undefined) {
		if (typeof params.scriptPath !== "string" || !params.scriptPath.trim()) {
			throw new WorkflowScriptError("scriptPath must be a non-empty string");
		}
		const resolved = path.isAbsolute(params.scriptPath) ? params.scriptPath : path.resolve(ctx.cwd, params.scriptPath);
		if (!fs.existsSync(resolved)) throw new WorkflowScriptError(`Workflow script file not found: ${params.scriptPath}`);
		script = fs.readFileSync(resolved, "utf8");
		scriptPath = resolved;
	} else if (params.script !== undefined) {
		if (typeof params.script !== "string" || !params.script.trim()) {
			throw new WorkflowScriptError("Must provide script, name, or scriptPath");
		}
		if (params.script.length > MAX_SCRIPT_CHARS) {
			throw new WorkflowScriptError(`workflow script exceeds ${MAX_SCRIPT_CHARS} characters`);
		}
		script = params.script;
	} else if (params.name !== undefined) {
		if (typeof params.name !== "string" || !params.name.trim()) {
			throw new WorkflowScriptError("Must provide script, name, or scriptPath");
		}
		const found = loadSavedWorkflowScript(ctx, params.name.trim());
		if (!found) throw new WorkflowScriptError(`workflow({scriptPath}): no workflow with that name "${params.name}". Put scripts in .omp/workflows/ or .claude/workflows/`);
		script = found.script;
		scriptPath = found.path;
	} else {
		throw new WorkflowScriptError("Must provide script, name, or scriptPath");
	}

	if (params.resumeFromRunId) {
		cached = readRunJournal(ctx, params.resumeFromRunId);
		if (!script && cached) {
			const prior = readRunScript(ctx, params.resumeFromRunId);
			if (prior) {
				script = prior.script;
				scriptPath = prior.scriptPath;
			}
		}
	}

	if (script === undefined) throw new WorkflowScriptError("Must provide script, name, or scriptPath");

	// Prepare the run directory, persist the script, and start the background job.
	const runId = params.resumeFromRunId ?? newRunId();
	const metaName = guessWorkflowName(script);
	const prepared = prepareRunDir({ runId, name: metaName, script, args: params.args, ctx });
	const run = registry.start({
		runId,
		name: metaName,
		scriptPath: prepared.scriptPath,
		runDir: prepared.runDir,
		transcriptDir: prepared.transcriptDir,
		status: "running",
		startedAt: Date.now(),
	});

	// startAsyncJob returns at once; the workflow completes in the background.
	const startJob = ctx.startAsyncJob;
	if (typeof startJob !== "function") {
		run.status = "failed";
		return {
			content: [{ type: "text", text: "workflow tool needs the session's async job manager; unavailable here." }],
			isError: true,
			details: { runId: null },
		};
	}

	const jobId = startJob(`workflow:${metaName}`, async ({ signal: jobSignal, reportProgress }) => {
		try {
			const host = createWorkflowHost({
				ctx,
				pi,
				run,
				signal: jobSignal,
				onProgress: text => reportProgress(text),
			});
			const result = await runWorkflow({
				script,
				args: params.args,
				host,
				signal: jobSignal,
				cached,
			});
			run.status = "completed";
			run.endedAt = Date.now();
			run.valueJson = result.json;
			const text = formatResult(result.meta.name, result.json, result.agentsStarted, params, run);
			run.resultText = text;
			fs.writeFileSync(path.join(run.runDir, "result.md"), text, { mode: 0o600 });
			return text;
		} catch (err) {
			run.status = "failed";
			run.endedAt = Date.now();
			const isAbort = jobSignal.aborted || (err as Error)?.name === "AbortError";
			if (isAbort) run.status = "stopped";
			run.error = (err as Error).message;
			const lines = [
				`Workflow "${metaName}" ${run.status} after ${run.agents} agents.`,
				`Run ID: ${run.runId}`,
				`Script file: ${prepared.scriptPath}`,
				`Transcript dir: ${prepared.transcriptDir}`,
				run.agents > 0
					? `To resume after fixing, with the same args if this run had any: workflow({scriptPath: "${prepared.scriptPath}", resumeFromRunId: "${run.runId}"${params.args === undefined ? "" : `, args: ${JSON.stringify(params.args)}`}})`
					: undefined,
				run.status === "stopped" ? undefined : `Error: ${(err as Error).message}`,
			].filter(Boolean);
			return lines.join("\n");
		}
	}, { intent: `Run workflow ${metaName}` });

	run.jobId = jobId;
	return {
		content: [
			{
				type: "text",
				text: [
					`Workflow launched in background. Job ID: ${jobId}`,
					`Run ID: ${run.runId}`,
					`Script file: ${prepared.scriptPath}`,
					`Transcript dir: ${prepared.transcriptDir}`,
					`A background job notification arrives when the workflow completes. Use /workflows to watch live progress.`,
				].join("\n"),
			},
		],
		details: { runId: run.runId, jobId, scriptPath: prepared.scriptPath, transcriptDir: prepared.transcriptDir },
	};
}

function guessWorkflowName(script: string): string {
	const m = /export\s+const\s+meta\s*=\s*\{[\s\S]*?\bname\s*:\s*['"`]([^'"`]+)['"`]/.exec(script);
	return m ? m[1] : "workflow";
}

function formatResult(
	name: string,
	json: string,
	agents: number,
	params: WorkflowParams,
	run: { runId: string; scriptPath: string; transcriptDir: string },
): string {
	const lines = [
		`Workflow "${name}" completed (${agents} live agents).`,
		`Run ID: ${run.runId}`,
		`Script file: ${run.scriptPath}`,
		`Transcript dir: ${run.transcriptDir}`,
		`Result:`,
		json,
	];
	if (params.resumeFromRunId) lines.push(`Resumed from: ${params.resumeFromRunId}`);
	return lines.join("\n");
}

// ── persisted run view helpers ─────────────────────────────────────────────────────────────────

interface PersistedRun {
	runId: string;
	name: string;
}

function persistedRuns(ctx: ExtensionContext): PersistedRun[] {
	const sm = ctx.sessionManager as unknown as { getArtifactsDir?: () => string | null };
	const dir = sm.getArtifactsDir?.();
	if (!dir) return [];
	const workflowsDir = path.join(dir, "workflows");
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(workflowsDir, { withFileTypes: true });
	} catch {
		return [];
	}
	const out: PersistedRun[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory() || !entry.name.startsWith("wf_")) continue;
		let name = "workflow";
		try {
			const raw: unknown = JSON.parse(fs.readFileSync(path.join(workflowsDir, entry.name, "run.json"), "utf8"));
			if (isRecord(raw) && typeof raw.name === "string") name = raw.name;
		} catch {
			// default name
		}
		out.push({ runId: entry.name, name });
	}
	return out;
}

function readJournal(runDir: string): string | undefined {
	try {
		const text = fs.readFileSync(path.join(runDir, "journal.jsonl"), "utf8");
		const entries = parseJournal(text);
		if (entries.length === 0) return text.trim() ? text : undefined;
		return entries
			.map(e => {
				const status = e.ok ? "ok" : `FAILED: ${e.error ?? "unknown"}`;
				const preview = e.ok ? JSON.stringify(e.value).slice(0, 120) : "";
				return `#${e.index} ${e.label ?? ""} [${e.phase ?? "?"}] ${status}${preview ? ` ${preview}` : ""}`;
			})
			.join("\n");
	} catch {
		return undefined;
	}
}

function readJournalFromDisk(ctx: ExtensionContext, runId: string): string | undefined {
	const sm = ctx.sessionManager as unknown as { getArtifactsDir?: () => string | null };
	const dir = sm.getArtifactsDir?.();
	if (!dir) return undefined;
	return readJournal(path.join(dir, "workflows", runId));
}
