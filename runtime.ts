// Deterministic JavaScript workflow runtime for the ultracode extension.
// Host-agnostic: agent execution, journal persistence and budget live behind WorkflowHost so this
// module is testable without a live omp session. Pure module apart from node:vm and node:crypto.

import { createHash } from "node:crypto";
import * as vm from "node:vm";

export const MAX_AGENTS = 1000;
export const MAX_BATCH_ITEMS = 1000;
export const MAX_SCRIPT_CHARS = 524288;
export const MAX_RESULT_BYTES = 4 * 1024 * 1024;
export const MAX_LOADED_WORKFLOW_CHARS = 64_000_000;

export type WorkflowEffort = "lo" | "med" | "hi";

export interface AgentRunOptions {
	label?: string;
	phase?: string;
	schema?: unknown;
	model?: string;
	effort?: WorkflowEffort;
	isolation?: "worktree";
	agentType?: string;
}

export interface AgentRunRequest extends AgentRunOptions {
	prompt: string;
	/** 1-based position among the run's agent() calls. */
	index: number;
	/** Group prefix for a nested workflow() call, empty at top level. */
	group: string;
}

export interface WorkflowBudgetProvider {
	total(): number | null;
	spent(): number;
}

export interface JournalEntry {
	v: 1;
	index: number;
	fingerprint: string;
	ok: boolean;
	value?: unknown;
	error?: string;
	label?: string;
	phase?: string;
	group?: string;
}

export interface WorkflowHost {
	readonly runDir: string;
	readonly transcriptDir: string;
	readonly budget: WorkflowBudgetProvider;
	onLog(text: string): void;
	onPhase(title: string, detail?: string): void;
	onAgentStart(info: { label: string; index: number; phase: string; prompt: string; group: string }): void;
	onAgentEnd(info: { label: string; index: number; phase: string; ok: boolean; cached: boolean; group: string }): void;
	/** Append one journal line. Synchronous so a crash cannot lose a finished call. */
	appendJournal(entry: JournalEntry): void;
	/** Run one subagent. Returns its text/structured value, or null for a terminal agent failure. May throw preflight errors. */
	runAgent(request: AgentRunRequest, signal: AbortSignal): Promise<unknown>;
	/** Load a saved workflow by name (`.omp/workflows/<name>.js`, `.claude/workflows/<name>.js`, user dir). */
	loadWorkflow(name: string): Promise<{ script: string; path: string } | undefined>;
	/** Read a workflow script file by path. */
	readWorkflowFile(scriptPath: string): Promise<{ script: string; path: string }>;
}

export interface WorkflowMeta {
	name: string;
	description: string;
	phases?: Array<{ title: string; detail?: string }>;
}

export interface ParsedWorkflow {
	meta: WorkflowMeta;
	body: string;
}

export class WorkflowScriptError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "WorkflowScriptError";
	}
}

export class WorkflowAgentCapError extends Error {
	constructor() {
		super(
			`Workflow agent() call cap reached (${MAX_AGENTS}). This usually means a loop using budget.remaining() never terminates because budget.total is null (remaining() is Infinity). Add a hard iteration cap to the loop, or pass a token budget (+500k) in your prompt.`,
		);
		this.name = "WorkflowAgentCapError";
	}
}

export class WorkflowBudgetExceededError extends Error {
	constructor(spent: number, total: number) {
		super(
			`Workflow token budget exceeded (${spent}/${total} output tokens). Stopping further agent() calls. In-flight agents will complete; their results are preserved.`,
		);
		this.name = "WorkflowBudgetExceededError";
	}
}

/** Raised inside a script by argument errors the model can fix. */
export class WorkflowArgumentError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "WorkflowArgumentError";
	}
}

// ── meta parsing ───────────────────────────────────────────────────────────────────────────────

const META_OPEN = /^[\s]*(?:(?:\/\/[^\n]*\n)|(?:\/\*[\s\S]*?\*\/)|[\s])*export\s+const\s+meta\s*=\s*\{/;

/** Index of the `}` matching the `{` at `open`, skipping string literals and comments. */
function findClosingBrace(text: string, open: number): number {
	let depth = 0;
	let i = open;
	const n = text.length;
	while (i < n) {
		const ch = text[i];
		if (ch === "/" && text[i + 1] === "/") {
			const nl = text.indexOf("\n", i);
			i = nl < 0 ? n : nl + 1;
			continue;
		}
		if (ch === "/" && text[i + 1] === "*") {
			const end = text.indexOf("*/", i + 2);
			if (end < 0) return -1;
			i = end + 2;
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") {
			const quote = ch;
			i++;
			while (i < n) {
				if (text[i] === "\\") {
					i += 2;
					continue;
				}
				if (text[i] === quote) {
					i++;
					break;
				}
				i++;
			}
			continue;
		}
		if (ch === "{") depth++;
		else if (ch === "}") {
			depth--;
			if (depth === 0) return i;
		}
		i++;
	}
	return -1;
}

/** Strip string literals from a literal object text, rejecting interpolation and template expressions. */
function stripLiteralStrings(literal: string): string {
	let out = "";
	let i = 0;
	const n = literal.length;
	while (i < n) {
		const ch = literal[i];
		if (ch === '"' || ch === "'" || ch === "`") {
			const quote = ch;
			i++;
			while (i < n) {
				if (literal[i] === "\\") {
					i += 2;
					continue;
				}
				if (quote === "`" && literal[i] === "$" && literal[i + 1] === "{") {
					throw new WorkflowScriptError("`export const meta = {` must be a pure literal: no template interpolation");
				}
				if (literal[i] === quote) {
					i++;
					break;
				}
				i++;
			}
			out += "0";
			continue;
		}
		out += ch;
		i++;
	}
	return out;
}

/** Reject computed expressions in the meta literal: only object/array literals of primitives survive. */
function assertPureLiteral(literal: string): void {
	const stripped = stripLiteralStrings(literal);
	// Remove numbers, then boolean/null keywords, then bare identifier keys (followed by ":").
	const noNumbers = stripped.replace(/-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, "0");
	const noKeywords = noNumbers.replace(/\b(?:true|false|null)\b/g, "0");
	const noKeys = noKeywords.replace(/(?:^|[\s,{])([A-Za-z_$][\w$]*)\s*(?=:)/g, "$1");
	const leftovers = noKeys.replace(/[A-Za-z_$][\w$]*/g, "@");
	if (/[^@\s{}\[\]:,0]/.test(leftovers)) {
		throw new WorkflowScriptError(
			"`export const meta = {` must be a pure literal: no variables, calls or interpolation (found a computed expression)",
		);
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse and validate the leading `export const meta = {...}` of a workflow script. */
export function parseWorkflowMeta(script: string): ParsedWorkflow {
	if (typeof script !== "string") throw new WorkflowScriptError("invalid workflow script: expected a string");
	if (script.length > MAX_SCRIPT_CHARS) {
		throw new WorkflowScriptError(`workflow script exceeds ${MAX_SCRIPT_CHARS} characters (${script.length})`);
	}
	// eslint-disable-next-line no-control-regex
	if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(script)) {
		throw new WorkflowScriptError("workflow script contains disallowed control characters.");
	}
	const head = META_OPEN.exec(script);
	if (!head) {
		throw new WorkflowScriptError(
			"`export const meta = {` must begin the script, with only whitespace and comments before it, only whitespace between those words, and no type annotation.",
		);
	}
	const open = head[0].lastIndexOf("{");
	const close = findClosingBrace(script, open);
	if (close < 0) throw new WorkflowScriptError("invalid workflow script: meta object is not closed");
	const literal = script.slice(open, close + 1);
	assertPureLiteral(literal);
	let raw: unknown;
	try {
		raw = vm.runInNewContext(`(${literal})`, Object.create(null), { timeout: 200 });
	} catch (err) {
		throw new WorkflowScriptError(`invalid workflow script: meta parse failed: ${(err as Error).message}`);
	}
	if (!isRecord(raw)) throw new WorkflowScriptError("invalid workflow script: meta must be an object");
	const name = raw.name;
	if (typeof name !== "string" || !name.trim()) {
		throw new WorkflowScriptError("meta.name must be a non-empty string");
	}
	const description = raw.description;
	if (typeof description !== "string" || !description.trim()) {
		throw new WorkflowScriptError("`meta.description must be a non-empty string");
	}
	let phases: Array<{ title: string; detail?: string }> | undefined;
	if (raw.phases !== undefined) {
		if (!Array.isArray(raw.phases)) throw new WorkflowScriptError("meta.phases must be an array of { title, detail? }");
		// Build host-realm arrays/objects: the literal was evaluated in a vm realm whose prototypes
		// differ from the host's, which would leak into deep equality and JSON consumers.
		const list: Array<{ title: string; detail?: string }> = [];
		for (let index = 0; index < raw.phases.length; index++) {
			const phase: unknown = raw.phases[index];
			if (!isRecord(phase) || typeof phase.title !== "string" || !phase.title.trim()) {
				throw new WorkflowScriptError(`meta.phases[${index}] must be an object with a non-empty string title`);
			}
			if (phase.detail !== undefined && typeof phase.detail !== "string") {
				throw new WorkflowScriptError(`meta.phases[${index}].detail must be a string`);
			}
			list.push(phase.detail === undefined ? { title: phase.title } : { title: phase.title, detail: phase.detail });
		}
		phases = list;
	}
	const meta: WorkflowMeta = { name: String(name), description: String(description), ...(phases ? { phases } : {}) };
	let rest = script.slice(close + 1);
	// What follows the meta's closing brace may continue its statement (`;`), nothing else is stripped.
	rest = rest.replace(/^;/, "");
	if (rest.trim() === "") throw new WorkflowScriptError("Workflow script has no body after its meta block.");
	return { meta, body: rest };
}

/** Compile a workflow body (plain JavaScript, not TypeScript) into an async function in a new context. */
export function compileWorkflow(script: string): { meta: WorkflowMeta; body: string } {
	const parsed = parseWorkflowMeta(script);
	try {
		new vm.Script(`(async () => {\n${parsed.body}\n})`, { filename: `${parsed.meta.name}.js` });
	} catch (err) {
		throw new WorkflowScriptError(`Workflow script has a syntax error and was not launched: ${(err as Error).message}`);
	}
	return parsed;
}

// ── journal fingerprints ───────────────────────────────────────────────────────────────────────

function sha256(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function canonical(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(canonical);
	if (isRecord(value)) {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value).sort()) {
			const v = value[key];
			if (v !== undefined) out[key] = canonical(v);
		}
		return out;
	}
	return value;
}

export function agentFingerprint(prompt: string, opts: AgentRunOptions): string {
	return sha256(JSON.stringify({ prompt, opts: canonical(opts) }));
}

// ── concurrency semaphore ──────────────────────────────────────────────────────────────────────

class Semaphore {
	private readonly waiters: Array<{ resolve: () => void; reject: (err: unknown) => void; signal?: AbortSignal; onAbort?: () => void }> = [];
	private active = 0;

	constructor(private readonly limit: number) {}

	acquire(signal?: AbortSignal): Promise<void> {
		if (signal?.aborted) return Promise.reject(new Error("workflow aborted"));
		if (this.active < this.limit) {
			this.active++;
			return Promise.resolve();
		}
		return new Promise<void>((resolve, reject) => {
			const waiter: { resolve: () => void; reject: (err: unknown) => void; signal?: AbortSignal; onAbort?: () => void } = {
				resolve,
				reject,
				signal,
			};
			if (signal) {
				waiter.onAbort = () => {
					const idx = this.waiters.indexOf(waiter);
					if (idx >= 0) this.waiters.splice(idx, 1);
					reject(new Error("workflow aborted"));
				};
				signal.addEventListener("abort", waiter.onAbort, { once: true });
			}
			this.waiters.push(waiter);
		});
	}

	release(): void {
		const next = this.waiters.shift();
		if (!next) {
			this.active = Math.max(0, this.active - 1);
			return;
		}
		if (next.signal && next.onAbort) next.signal.removeEventListener("abort", next.onAbort);
		next.resolve();
	}
}

// ── shared run state ───────────────────────────────────────────────────────────────────────────

export interface SharedRunState {
	/** agent() calls started (including cached replays count toward index, not the cap). */
	nextAgentIndex: number;
	agentsStarted: number;
	semaphore: Semaphore;
	loadedChars: number;
	budgetTotal: number | null;
	/** Scripts already read by this run (for the 64M char cap). */
	aborted: AbortSignal | undefined;
	/** Positional resume cache; invalidated at the first mismatching/failed call. */
	cached: JournalEntry[];
	cacheValid: boolean;
}

export function createSharedState(options: { cached?: JournalEntry[]; budgetTotal: number | null; signal?: AbortSignal; maxConcurrency: number }): SharedRunState {
	return {
		nextAgentIndex: 1,
		agentsStarted: 0,
		semaphore: new Semaphore(Math.max(1, options.maxConcurrency)),
		loadedChars: 0,
		budgetTotal: options.budgetTotal,
		aborted: options.signal,
		cached: options.cached ?? [],
		cacheValid: (options.cached?.length ?? 0) > 0,
	};
}

// ── the run ────────────────────────────────────────────────────────────────────────────────────

export interface WorkflowRunOptions {
	script: string;
	args?: unknown;
	host: WorkflowHost;
	signal?: AbortSignal;
	/** Positional journal from the prior run (resumeFromRunId). */
	cached?: JournalEntry[];
	/** Set for a nested workflow() call. */
	depth?: number;
	/** Group label prefix for a nested workflow() call. */
	group?: string;
	/** Shared state owned by the top-level run; created when absent. */
	shared?: SharedRunState;
	/** Default agent() concurrency: min(16, max(2, cpus - 2)). */
	maxConcurrency?: number;
}

export interface WorkflowRunResult {
	meta: WorkflowMeta;
	value: unknown;
	agentsStarted: number;
	/** True when the script's return value is JSON-serializable and within 4 MB. */
	json: string;
}

const DATE_ERR =
	"Date.now() / new Date() are unavailable in workflow scripts (breaks resume). Stamp results after the workflow returns, or pass timestamps via args.";
const RANDOM_ERR =
	"Math.random() is unavailable in workflow scripts (breaks resume). Vary prompts or labels by index instead.";

function defaultConcurrency(): number {
	const cpus = typeof navigator !== "undefined" && navigator.hardwareConcurrency ? navigator.hardwareConcurrency : 8;
	return Math.min(16, Math.max(2, cpus - 2));
}

function isFunction(value: unknown): value is (...args: unknown[]) => unknown {
	return typeof value === "function";
}

function normalizeAgentOpts(raw: unknown): AgentRunOptions {
	if (raw === undefined || raw === null) return {};
	if (!isRecord(raw)) throw new WorkflowArgumentError("agent() opts must be an object");
	const out: AgentRunOptions = {};
	if (raw.label !== undefined) {
		if (typeof raw.label !== "string") throw new WorkflowArgumentError("agent() opts.label must be a string");
		out.label = raw.label;
	}
	if (raw.phase !== undefined) {
		if (typeof raw.phase !== "string" || !raw.phase.trim()) throw new WorkflowArgumentError("agent() opts.phase must be a non-empty string");
		out.phase = raw.phase;
	}
	if (raw.schema !== undefined) {
		if (!isRecord(raw.schema)) throw new WorkflowArgumentError("agent({schema}) expects a JSON Schema object");
		out.schema = raw.schema;
	}
	if (raw.model !== undefined) {
		if (typeof raw.model !== "string" || !raw.model.trim()) throw new WorkflowArgumentError("agent() opts.model must be a non-empty string");
		out.model = raw.model;
	}
	if (raw.effort !== undefined) {
		if (raw.effort !== "lo" && raw.effort !== "med" && raw.effort !== "hi") {
			throw new WorkflowArgumentError("agent() opts.effort must be 'lo', 'med' or 'hi'");
		}
		out.effort = raw.effort;
	}
	if (raw.isolation !== undefined) {
		if (raw.isolation !== "worktree") throw new WorkflowArgumentError("agent() opts.isolation only supports 'worktree'");
		out.isolation = raw.isolation;
	}
	if (raw.agentType !== undefined) {
		if (typeof raw.agentType !== "string" || !raw.agentType.trim()) {
			throw new WorkflowArgumentError("agent() opts.agentType must be a non-empty string");
		}
		out.agentType = raw.agentType;
	}
	return out;
}

function abortError(): Error {
	const err = new Error("workflow aborted");
	err.name = "AbortError";
	return err;
}

/** Run one workflow script to completion. */
export async function runWorkflow(options: WorkflowRunOptions): Promise<WorkflowRunResult> {
	const { meta, body } = compileWorkflow(options.script);
	const host = options.host;
	const depth = options.depth ?? 0;
	const group = options.group ?? "";
	const signal = options.signal;
	const shared =
		options.shared ??
		createSharedState({
			cached: options.cached,
			budgetTotal: host.budget.total(),
			signal,
			maxConcurrency: options.maxConcurrency ?? defaultConcurrency(),
		});

	let currentPhase = meta.phases?.[0]?.title ?? "";
	const declaredPhases = new Map<string, string | undefined>();
	for (const phase of meta.phases ?? []) declaredPhases.set(phase.title, phase.detail);

	const phase = (titleRaw: unknown): void => {
		if (typeof titleRaw !== "string" || !titleRaw.trim()) {
			throw new WorkflowArgumentError("phase() expects a non-empty title string");
		}
		currentPhase = titleRaw;
		host.onPhase(titleRaw, declaredPhases.get(titleRaw));
	};

	const log = (messageRaw: unknown): void => {
		host.onLog(typeof messageRaw === "string" ? messageRaw : String(messageRaw));
	};

	const budget = {
		total: shared.budgetTotal,
		spent: (): number => host.budget.spent(),
		remaining: (): number => {
			if (shared.budgetTotal === null) return Number.POSITIVE_INFINITY;
			return Math.max(0, shared.budgetTotal - host.budget.spent());
		},
	};

	const budgetGate = (): void => {
		if (shared.budgetTotal === null) return;
		const spent = host.budget.spent();
		if (spent >= shared.budgetTotal) throw new WorkflowBudgetExceededError(spent, shared.budgetTotal);
	};

	const record = (entry: JournalEntry): void => {
		try {
			host.appendJournal(entry);
		} catch (err) {
			host.onLog(`workflow journal: did not save an agent() result, so a resumed run will re-run from this call: ${(err as Error).message}`);
		}
	};

	const agent = async (promptRaw: unknown, optsRaw?: unknown): Promise<unknown> => {
		if (typeof promptRaw !== "string" || !promptRaw.trim()) {
			throw new WorkflowArgumentError("agent() expects a non-empty prompt string");
		}
		const opts = normalizeAgentOpts(optsRaw);
		const index = shared.nextAgentIndex++;
		const callPhase = opts.phase ?? currentPhase;
		const fingerprint = agentFingerprint(promptRaw, opts);
		const label = opts.label ?? `agent-${index}`;

		if (shared.cacheValid && depth === 0) {
			const cached = shared.cached[index - 1];
			if (cached && cached.index === index && cached.ok && cached.fingerprint === fingerprint) {
				host.onAgentEnd({ label, index, phase: callPhase, ok: true, cached: true, group });
				return cached.value;
			}
			shared.cacheValid = false;
		}

		if (shared.agentsStarted >= MAX_AGENTS) throw new WorkflowAgentCapError();
		budgetGate();
		shared.agentsStarted++;

		const runSignal = signal ?? shared.aborted;
		await shared.semaphore.acquire(runSignal);
		try {
			if (runSignal?.aborted) throw abortError();
			host.onAgentStart({ label, index, phase: callPhase, prompt: promptRaw, group });
			let value: unknown;
			try {
				value = await host.runAgent(
					{ prompt: promptRaw, ...opts, index, group },
					runSignal ?? new AbortController().signal,
				);
			} catch (err) {
				record({ v: 1, index, fingerprint, ok: false, error: (err as Error).message, label, phase: callPhase, group });
				throw err;
			}
			if (value !== null && value !== undefined) {
				const size = valueSize(value);
				if (size > MAX_RESULT_BYTES) {
					const message = "This agent() call holds more than 4 MB, which this session cannot pass on. Pass less.";
					record({ v: 1, index, fingerprint, ok: false, error: message, label, phase: callPhase, group });
					throw new Error(message);
				}
			}
			const normalized = value === undefined ? null : value;
			record({ v: 1, index, fingerprint, ok: true, value: normalized, label, phase: callPhase, group });
			host.onAgentEnd({ label, index, phase: callPhase, ok: normalized !== null, cached: false, group });
			return normalized;
		} finally {
			shared.semaphore.release();
		}
	};

	const parallel = async (thunksRaw: unknown): Promise<unknown[]> => {
		if (!Array.isArray(thunksRaw)) {
			throw new WorkflowArgumentError("parallel() expects an array of functions, not promises. Wrap each call: () => agent(...)");
		}
		if (thunksRaw.length > MAX_BATCH_ITEMS) {
			throw new WorkflowArgumentError(`A single parallel()/pipeline() call accepts at most ${MAX_BATCH_ITEMS} items (got ${thunksRaw.length}).`);
		}
		for (const thunk of thunksRaw) {
			if (!isFunction(thunk)) {
				throw new WorkflowArgumentError("parallel() expects an array of functions, not promises. Wrap each call: () => agent(...)");
			}
		}
		const settled = await Promise.all(
			thunksRaw.map(thunk =>
				Promise.resolve()
					.then(() => thunk())
					.catch(() => null),
			),
		);
		return settled.map(v => (v === undefined ? null : v));
	};

	const pipeline = async (itemsRaw: unknown, ...stages: unknown[]): Promise<unknown[]> => {
		if (!Array.isArray(itemsRaw)) throw new WorkflowArgumentError("pipeline() expects an array as the first argument");
		if (itemsRaw.length > MAX_BATCH_ITEMS) {
			throw new WorkflowArgumentError(`A single parallel()/pipeline() call accepts at most ${MAX_BATCH_ITEMS} items (got ${itemsRaw.length}).`);
		}
		if (stages.length === 0 || !stages.every(isFunction)) {
			throw new WorkflowArgumentError("pipeline() stages must be functions: pipeline(items, item => ..., result => ...)");
		}
		const results = await Promise.all(
			itemsRaw.map(async (original, index) => {
				let value: unknown = original;
				for (const stage of stages as Array<(prev: unknown, item: unknown, i: number) => unknown>) {
					try {
						value = await stage(value, original, index);
					} catch {
						return null;
					}
				}
				return value === undefined ? null : value;
			}),
		);
		return results;
	};

	const workflow = async (nameOrRef: unknown, childArgs?: unknown): Promise<unknown> => {
		if (depth >= 1) throw new WorkflowArgumentError("workflow() can't be used inside a nested workflow");
		let loaded: { script: string; path: string };
		let childName: string;
		if (typeof nameOrRef === "string" && nameOrRef.trim()) {
			const found = await host.loadWorkflow(nameOrRef.trim());
			if (!found) throw new WorkflowArgumentError(`workflow({scriptPath}): no workflow with that name. Available: check .omp/workflows/ and .claude/workflows/`);
			loaded = found;
			childName = nameOrRef.trim();
		} else if (isRecord(nameOrRef) && typeof nameOrRef.scriptPath === "string" && nameOrRef.scriptPath.trim()) {
			loaded = await host.readWorkflowFile(nameOrRef.scriptPath);
			childName = loaded.path;
		} else {
			throw new WorkflowArgumentError("workflow() expects a workflow name (string) or {scriptPath: string}");
		}
		shared.loadedChars += loaded.script.length;
		if (shared.loadedChars > MAX_LOADED_WORKFLOW_CHARS) {
			throw new WorkflowArgumentError("workflow() can't load more: this run has read 64 million characters of workflow files.");
		}
		const child = await runWorkflow({
			script: loaded.script,
			args: childArgs,
			host,
			signal,
			depth: depth + 1,
			group: group + (childName ? `${childName}>` : ""),
			shared,
		});
		return child.value;
	};

	// Sandbox: standard JS built-ins only; Date.now/new Date()/Math.random throw; no fs/process/timers.
	const sandbox: Record<string, unknown> = {
		agent,
		parallel,
		pipeline,
		phase,
		log,
		budget,
		workflow,
		args: cloneArgs(options.args),
		console: {
			log: (...parts: unknown[]) => log(parts.map(p => (typeof p === "string" ? p : JSON.stringify(p))).join(" ")),
		},
	};
	const context = vm.createContext(sandbox, {
		name: `workflow:${meta.name}`,
		codeGeneration: { strings: false, wasm: false },
	});
	vm.runInContext(
		`(() => {
			const RealDate = Date;
			class ShimDate extends RealDate {
				constructor(...a) {
					if (a.length === 0) throw new Error(${JSON.stringify(DATE_ERR)});
					super(...a);
				}
				static now() { throw new Error(${JSON.stringify(DATE_ERR)}); }
			}
			globalThis.Date = ShimDate;
			Math.random = () => { throw new Error(${JSON.stringify(RANDOM_ERR)}); };
		})();`,
		context,
		{ timeout: 200 },
	);

	let fn: unknown;
	const compiled = new vm.Script(`(async () => {\n${body}\n})`, { filename: `${meta.name}.js` });
	fn = compiled.runInContext(context, { timeout: 500 });
	if (!isFunction(fn)) throw new WorkflowScriptError("Workflow script could not be run.");
	let value: unknown = await (fn as () => unknown)();
	if (typeof value === "function") throw new WorkflowScriptError("workflow result cannot be a function");
	if (value === undefined) value = null;
	let json: string;
	try {
		json = JSON.stringify(value);
	} catch (err) {
		throw new WorkflowScriptError(`workflow result is not JSON-serializable: ${(err as Error).message}`);
	}
	if (typeof json !== "string") json = "null";
	if (Buffer.byteLength(json) > MAX_RESULT_BYTES) {
		throw new WorkflowScriptError("The workflow returned more than 4 MB, which this session cannot read. Return less.");
	}
	// Normalize to the host realm so callers never see vm-realm prototypes.
	const normalized: unknown = JSON.parse(json);
	return { meta, value: normalized, agentsStarted: shared.agentsStarted, json };
}

function cloneArgs(args: unknown): unknown {
	if (args === undefined) return undefined;
	try {
		return structuredClone(args);
	} catch {
		// Fall back to JSON semantics; the tool input already crossed JSON.
		return JSON.parse(JSON.stringify(args ?? null));
	}
}

function valueSize(value: unknown): number {
	if (typeof value === "string") return Buffer.byteLength(value);
	try {
		return Buffer.byteLength(JSON.stringify(value) ?? "");
	} catch {
		return 0;
	}
}

// ── journal ────────────────────────────────────────────────────────────────────────────────────

/**
 * Parse a journal.jsonl file; malformed lines are skipped. A resumed run appends a fresh result
 * for the calls it re-ran, so the newest ok entry per index wins (a later success supersedes an
 * earlier failure, and a later failure supersedes an earlier success).
 */
export function parseJournal(text: string): JournalEntry[] {
	const byIndex = new Map<number, JournalEntry>();
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		try {
			const raw: unknown = JSON.parse(line);
			if (isRecord(raw) && typeof raw.index === "number" && typeof raw.fingerprint === "string" && typeof raw.ok === "boolean") {
				byIndex.set(raw.index, raw as unknown as JournalEntry);
			}
		} catch {
			// skip unparseable line
		}
	}
	return [...byIndex.values()].sort((a, b) => a.index - b.index);
}
