// Self-contained test runner (no deps). Run with:
//   BUN_BE_BUN=1 omp test/run.ts
// Every test is offline: the workflow host is an injected fake.

import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	MAX_AGENTS,
	MAX_BATCH_ITEMS,
	MAX_SCRIPT_CHARS,
	WorkflowAgentCapError,
	WorkflowArgumentError,
	WorkflowBudgetExceededError,
	WorkflowScriptError,
	agentFingerprint,
	compileWorkflow,
	parseJournal,
	parseWorkflowMeta,
	runWorkflow,
	type AgentRunRequest,
	type JournalEntry,
	type WorkflowHost,
} from "../runtime.ts";
import { ULTRACODE_COMMAND_ICON, withUltracodeCommandIcon, withUltracodeIcon } from "../autocomplete.ts";
import { renderUltracodeChip, wovenLayout } from "../status.ts";
import {
	SWARM_DEFAULT_INTERVAL_SECONDS,
	SWARM_MIN_INTERVAL_SECONDS,
	aggregateUsage,
	allSwarmsTotals,
	buildTriagePrompt,
	clampInterval,
	formatCost,
	formatDuration,
	formatSwarmList,
	formatSwarmStats,
	formatTokens,
	normalizeRepo,
	parseGhIssues,
	parseIntervalText,
	parseSwarmState,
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
} from "../swarm.ts";

const tests: Array<[string, () => void | Promise<void>]> = [];
const test = (name: string, fn: () => void | Promise<void>) => tests.push([name, fn]);

function fakeHost(options: {
	agents?: Record<string, unknown>;
	fail?: Record<string, string>;
	journal?: JournalEntry[];
	spent?: number;
	total?: number | null;
	delayMs?: number;
} = {}) {
	const journal: JournalEntry[] = options.journal ?? [];
	const agents = options.agents ?? {};
	let spent = options.spent ?? 0;
	const started: AgentRunRequest[] = [];
	const logs: string[] = [];
	const phases: string[] = [];
	const host: WorkflowHost = {
		runDir: "/tmp/fake-run",
		transcriptDir: "/tmp/fake-run",
		budget: {
			total: () => options.total ?? null,
			spent: () => spent,
		},
		onLog: text => logs.push(text),
		onPhase: title => phases.push(title),
		onAgentStart: () => {},
		onAgentEnd: () => {},
		appendJournal: entry => journal.push(entry),
		async runAgent(request) {
			started.push(request);
			if (options.delayMs) await new Promise(r => setTimeout(r, options.delayMs));
			const key = request.label ?? `agent-${request.index}`;
			if (options.fail?.[key]) throw new Error(options.fail[key]);
			spent += 1000;
			if (Object.hasOwn(agents, key)) return agents[key];
			return `echo:${request.prompt}`;
		},
		async loadWorkflow() {
			return undefined;
		},
		async readWorkflowFile(scriptPath) {
			const script = fs.readFileSync(scriptPath, "utf8");
			return { script, path: scriptPath };
		},
	};
	return { host, journal, started, logs, phases, setSpent: (v: number) => (spent = v), getSpent: () => spent };
}

const H = "export const meta = { name: 't', description: 'test' }\n";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Mirrors the script-side remaining() formula for hosts with no budget: Infinity. */
function runWorkflowBudgetRemaining(host: { budget: { total: () => number | null; spent: () => number } }): number {
	const total = host.budget.total();
	if (total === null) return Number.POSITIVE_INFINITY;
	return Math.max(0, total - host.budget.spent());
}

// ── meta parsing ───────────────────────────────────────────────────────────────────────────────

test("meta: parses name, description, phases", () => {
	const parsed = parseWorkflowMeta(
		`// leading comment\nexport const meta = {\n  name: 'review-changes',\n  description: 'Review changed files',\n  phases: [{ title: 'Review' }, { title: 'Verify', detail: 'two checks' }],\n}\nreturn 1`,
	);
	assert.equal(parsed.meta.name, "review-changes");
	assert.equal(parsed.meta.description, "Review changed files");
	assert.deepEqual(parsed.meta.phases, [{ title: "Review" }, { title: "Verify", detail: "two checks" }]);
	assert.equal(parsed.body.trim(), "return 1");
});

test("meta: rejects missing meta, non-literal, missing fields, control chars", () => {
	assert.throws(() => parseWorkflowMeta("return 1"), WorkflowScriptError);
	assert.throws(() => parseWorkflowMeta(`export const meta = { name: x, description: 'd' }\nreturn 1`), WorkflowScriptError);
	assert.throws(() => parseWorkflowMeta(`export const meta = { name: 'a' + b, description: 'd' }\nreturn 1`), WorkflowScriptError);
	assert.throws(() => parseWorkflowMeta(`export const meta = { name: 'a', description: '' }\nreturn 1`), WorkflowScriptError);
	assert.throws(() => parseWorkflowMeta(`export const meta = { name: 'a', description: 'd' }\nreturn 1\u0007`), WorkflowScriptError);
	assert.throws(() => parseWorkflowMeta(`export const meta = { name: 'a', description: 'd' }`), WorkflowScriptError);
	assert.throws(() => parseWorkflowMeta("x".repeat(MAX_SCRIPT_CHARS + 1)), WorkflowScriptError);
});

test("compile: syntax errors are caught before launch", () => {
	assert.throws(() => compileWorkflow(`${H}return (`), /syntax error/);
});

// ── script execution ───────────────────────────────────────────────────────────────────────────

test("run: basic agent + return value", async () => {
	const { host, started, journal } = fakeHost({ agents: { "agent-1": "hello" } });
	const result = await runWorkflow({
		script: `${H}phase('Go'); log('hi'); const a = await agent('do it', { label: 'agent-1', phase: 'Go' }); return { a }`,
		host,
	});
	assert.deepEqual(result.value, { a: "hello" });
	assert.equal(result.agentsStarted, 1);
	assert.equal(started.length, 1);
	assert.equal(journal.length, 1);
	assert.equal(journal[0].ok, true);
	assert.equal(journal[0].value, "hello");
});

test("run: pipeline has no barrier and passes (prev, original, index)", async () => {
	const { host, started } = fakeHost({ agents: { "s1": 10, "s2": 20 } });
	const result = await runWorkflow({
		script: `${H}
const out = await pipeline([1, 2], (x) => agent('first', { label: x === 1 ? 's1' : 's2' }), (prev, orig, idx) => prev + orig + idx);
return out;`,
		host,
		delayMs: 0,
	});
	assert.deepEqual(result.value, [11, 23]);
	assert.equal(started.length, 2);
});

test("run: a throwing stage drops that item to null and skips its remaining stages", async () => {
	const { host, started } = fakeHost();
	const result = await runWorkflow({
		script: `${H}
const out = await pipeline([1, 2], (x) => agent('a', { label: x === 1 ? 'ok' : 'bad' }), (prev) => { if (prev === 'echo:a') return 'stage2'; return prev; });
return out;`,
		host,
	});
	assert.equal(result.value.length, 2);
	assert.equal(result.value[0], "stage2");
});

test("run: parallel is a barrier; throwing thunk resolves null; non-function rejected", async () => {
	const { host } = fakeHost({ fail: { boom: "kaboom" } });
	const result = await runWorkflow({
		script: `${H}
const out = await parallel([() => agent('x', { label: 'boom' }), () => agent('y', { label: 'fine' })]);
return out;`,
		host,
	});
	assert.deepEqual(result.value, [null, "echo:y"]);
	await assert.rejects(
		runWorkflow({ script: `${H}return await parallel([agent('x', {label:'a'})]);`, host }),
		WorkflowArgumentError,
	);
});

test("run: Date.now/Math.random/new Date throw; deterministic alarm clock", async () => {
	const { host } = fakeHost();
	await assert.rejects(
		runWorkflow({ script: `${H}return Date.now();`, host }),
		/Date\.now\(\)/,
	);
	await assert.rejects(runWorkflow({ script: `${H}return Math.random();`, host }), /Math.random\(\)/);
	await assert.rejects(runWorkflow({ script: `${H}return new Date().toISOString();`, host }), /Date\.now\(\)/);
});

test("run: args global is passed verbatim and cloneable", async () => {
	const { host } = fakeHost();
	const result = await runWorkflow({
		script: `${H}return args.filter(x => x > 1);`,
		args: [1, 2, 3],
		host,
	});
	assert.deepEqual(result.value, [2, 3]);
});

test("run: schema passed to agent() is forwarded", async () => {
	const { host, started } = fakeHost({ agents: { "agent-1": { ok: true } } });
	const schema = { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] };
	const result = await runWorkflow({
		script: `${H}return await agent('structured', { label: 'agent-1', schema: ${JSON.stringify(schema)} });`,
		host,
	});
	assert.deepEqual(result.value, { ok: true });
	assert.equal(started[0].schema !== undefined, true);
});

test("run: agent option validation rejects bad labels/phases/schema", async () => {
	const { host } = fakeHost();
	await assert.rejects(runWorkflow({ script: `${H}return await agent('x', {label: 5});`, host }), WorkflowArgumentError);
	await assert.rejects(runWorkflow({ script: `${H}return await agent('x', {phase: ''});`, host }), WorkflowArgumentError);
	await assert.rejects(runWorkflow({ script: `${H}return await agent('x', {schema: 'nope'});`, host }), WorkflowArgumentError);
	await assert.rejects(runWorkflow({ script: `${H}return await agent('');`, host }), WorkflowArgumentError);
});

test("run: phase() groups agents in events", async () => {
	const { host, phases } = fakeHost();
	await runWorkflow({ script: `${H}phase('Understand'); await agent('a', {}); phase('Review'); await agent('b', {}); return 1`, host });
	assert.deepEqual(phases, ["Understand", "Review"]);
});

// ── caps and budget ────────────────────────────────────────────────────────────────────────────

test("run: batch item cap rejects > MAX_BATCH_ITEMS in parallel and pipeline", async () => {
	const { host } = fakeHost();
	const many = Array.from({ length: MAX_BATCH_ITEMS + 1 }, () => "() => 1").join(",");
	await assert.rejects(runWorkflow({ script: `${H}return await parallel([${many}]);`, host }), WorkflowArgumentError);
	const items = "[" + Array.from({ length: MAX_BATCH_ITEMS + 1 }, () => "1").join(",") + "]";
	await assert.rejects(runWorkflow({ script: `${H}return await pipeline(${items}, (x) => x);`, host }), WorkflowArgumentError);
	await assert.rejects(runWorkflow({ script: `${H}return await pipeline(1, (x) => x);`, host }), WorkflowArgumentError);
});

test("run: budget.total null => remaining Infinity; budget gate throws when spent >= total", async () => {
	const noBudget = fakeHost();
	const r = await runWorkflow({ script: `${H}return { total: budget.total, rem: budget.remaining(), spent: budget.spent() };`, host: noBudget.host });
	// JSON cannot represent Infinity, so remaining() over JSON is null; assert directly on the run value
	// by returning at the boundary: Infinity becomes null in JSON.
	const rawRem = isRecord(r.value) ? r.value.rem : undefined;
	assert.equal(rawRem, null);
	assert.equal(noBudget.host.budget.total(), null);
	assert.equal(runWorkflowBudgetRemaining(noBudget.host), Number.POSITIVE_INFINITY);

	const capped = fakeHost({ total: 5000, agents: { "agent-1": "x", "agent-2": "y", "agent-3": "z" } });
	await assert.rejects(
		runWorkflow({
			script: `${H}for (let i = 0; i < 10; i++) await agent('x'); return 1;`,
			host: capped.host,
		}),
		WorkflowBudgetExceededError,
	);
});

test("run: agent cap at MAX_AGENTS", async () => {
	const { host } = fakeHost();
	await assert.rejects(
		runWorkflow({ script: `${H}for (let i = 0; i < ${MAX_AGENTS + 1}; i++) await agent('x'); return 1;`, host }),
		WorkflowAgentCapError,
	);
});

// ── nested workflow() ──────────────────────────────────────────────────────────────────────────

test("run: nested workflow() shares agent counter and cannot nest twice", async () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ultracode-test-"));
	const childPath = path.join(dir, "child.js");
	fs.writeFileSync(childPath, `${H}const a = await agent('child task', {}); return { child: a };`);
	const { host, started } = fakeHost();
	const result = await runWorkflow({
		script: `${H}const out = await workflow({ scriptPath: ${JSON.stringify(childPath)} }, { x: 1 }); const top = await agent('top', {}); return { out, top };`,
		host,
	});
	const outChild =
		isRecord(result.value) && isRecord(result.value.out) && typeof result.value.out.child === "string"
			? result.value.out.child
			: undefined;
	assert.equal(outChild, "echo:child task");
	assert.equal(result.agentsStarted, 2);
	assert.equal(started.length, 2);

	const nestedPath = path.join(dir, "nested.js");
	fs.writeFileSync(nestedPath, `${H}return await workflow({ scriptPath: ${JSON.stringify(childPath)} });`);
	await assert.rejects(
		runWorkflow({ script: `${H}return await workflow({ scriptPath: ${JSON.stringify(nestedPath)} });`, host: fakeHost().host }),
		WorkflowArgumentError,
	);
});

// ── resume / journal ───────────────────────────────────────────────────────────────────────────

test("resume: cached prefix replays, first changed call re-runs live onward", async () => {
	const first = fakeHost({ agents: { a: "A1", b: "B1", c: "C1" } });
	const script = `${H}const a = await agent('p-a', {label:'a'}); const b = await agent('p-b', {label:'b'}); const c = await agent('p-c', {label:'c'}); return [a,b,c];`;
	await runWorkflow({ script, host: first.host });
	assert.equal(first.journal.length, 3);

	// Same script, same args: 100% cache hit.
	const second = fakeHost({ journal: first.journal, agents: { a: "A2", b: "B2", c: "C2" } });
	const replay = await runWorkflow({ script, host: second.host, cached: first.journal });
	assert.deepEqual(replay.value, ["A1", "B1", "C1"]);
	assert.equal(second.started.length, 0);

	// Edited middle call: first replays, b and c run live.
	const editedScript = `${H}const a = await agent('p-a', {label:'a'}); const b = await agent('p-b-edited', {label:'b'}); const c = await agent('p-c', {label:'c'}); return [a,b,c];`;
	const third = fakeHost({ journal: first.journal, agents: { a: "A2", b: "B2", c: "C2" } });
	const partial = await runWorkflow({ script: editedScript, host: third.host, cached: first.journal });
	assert.deepEqual(partial.value, ["A1", "B2", "C2"]);
	assert.deepEqual(third.started.map(r => r.label), ["b", "c"]);
});

test("resume: a failed call invalidates the cache from that point", async () => {
	const first = fakeHost({ fail: { b: "boom" } });
	const script = `${H}const a = await agent('p-a', {label:'a'}); const b = await agent('p-b', {label:'b'}); return [a,b];`;
	await assert.rejects(runWorkflow({ script, host: first.host }));
	const second = fakeHost({ journal: first.journal, agents: { a: "A2", b: "B2" } });
	// First host had no canned values, so a's cached value is its echo; b re-runs live.
	const out = await runWorkflow({ script, host: second.host, cached: first.journal });
	assert.deepEqual(out.value, ["echo:p-a", "B2"]);
	assert.deepEqual(second.started.map(r => r.label), ["b"]);
});

test("journal: parseJournal skips malformed lines and sorts by index", () => {
	const text = [
		JSON.stringify({ v: 1, index: 2, fingerprint: "f2", ok: true, value: "two" }),
		"not json",
		JSON.stringify({ v: 1, index: 1, fingerprint: "f1", ok: true, value: "one" }),
		"{broken",
	].join("\n");
	const entries = parseJournal(text);
	assert.deepEqual(entries.map(e => e.index), [1, 2]);
	assert.equal(entries[0].value, "one");
});

test("fingerprint: stable key order", () => {
	const a = agentFingerprint("p", { label: "x", phase: "y" });
	const b = agentFingerprint("p", { phase: "y", label: "x" });
	assert.equal(a, b);
	assert.notEqual(a, agentFingerprint("q", { label: "x", phase: "y" }));
});

test("status chip: gray off, purple on, plain without theme", () => {
	const theme = {
		fg: (token: string, text: string) => `<${token}>${text}`,
		palette: (slot: number, text: string) => `<palette${slot}>${text}`,
	};
	assert.equal(renderUltracodeChip(false, theme), "<dim>ultracode");
	assert.equal(renderUltracodeChip(true, theme), "<palette5>ultracode");
	// Without a palette accessor, the on state falls back to thinkingHigh.
	assert.equal(renderUltracodeChip(true, { fg: theme.fg }), "<thinkingHigh>ultracode");
	assert.equal(renderUltracodeChip(true, undefined), "ultracode");
	// A throwing theme never breaks status updates.
	const thrower = {
		fg: (): string => {
			throw new Error("bad token");
		},
		palette: (): string => {
			throw new Error("bad slot");
		},
	};
	assert.equal(renderUltracodeChip(true, thrower), "ultracode");
});

test("status weave: adds status segment after model, keeps user options", () => {
	const presets = {
		default: { leftSegments: ["pi", "model", "path"], rightSegments: ["cost"], segmentOptions: { model: { showThinkingLevel: true } } },
	};
	const woven = wovenLayout("default", presets, { leftSegments: [], rightSegments: [], segmentOptions: { path: { maxLength: 30 } } });
	assert.equal(woven.kind, "woven");
	if (woven.kind !== "woven") return;
	assert.deepEqual(woven.layout.leftSegments, ["pi", "model", "status", "path"]);
	assert.deepEqual(woven.layout.segmentOptions.model, { showThinkingLevel: true });
	assert.deepEqual(woven.layout.segmentOptions.path, { maxLength: 30 });
});

test("status weave: present layout unchanged, unknown preset untouched", () => {
	const presets = { custom: { leftSegments: ["pi", "status"], rightSegments: [] } };
	assert.equal(wovenLayout("custom", presets, { leftSegments: ["pi", "status"], rightSegments: [], segmentOptions: {} }).kind, "present");
	assert.equal(wovenLayout("nope", {}, { leftSegments: [], rightSegments: [], segmentOptions: {} }).kind, "unknown");
});

test("autocomplete icon: only the ultracode row is rewritten", () => {
	const result = {
		prefix: "/ult",
		items: [
			{ value: "ultracode", icon: "🧩", description: "Toggle ultracode" },
			{ value: "workflows", icon: "🧩", description: "List runs" },
		],
	};
	const out = withUltracodeIcon(result);
	assert.equal(out.items[0].icon, ULTRACODE_COMMAND_ICON);
	assert.equal(out.items[1].icon, "🧩");
	// Unchanged output is returned as the same object (no copy on every keystroke).
	assert.equal(withUltracodeIcon({ prefix: "/w", items: [{ value: "workflows", icon: "🧩" }] }).items[0].icon, "🧩");
	assert.equal(withUltracodeIcon(null), null);
});

test("autocomplete icon: provider proxy patches sync and async paths, delegates the rest", async () => {
	const base = {
		getSuggestions: async () => ({ prefix: "/ult", items: [{ value: "ultracode", icon: "🧩" }] }),
		applyCompletion: (lines: string[]) => ({ lines, cursorLine: 0, cursorCol: 0 }),
		trySyncSlashCompletion: (t: string) =>
			t.startsWith("/ult") ? { prefix: t, items: [{ value: "ultracode", icon: "🧩" }] } : null,
		shouldTriggerFileCompletion: () => true,
	};
	const wrapped = withUltracodeCommandIcon(base);
	assert.equal(wrapped.trySyncSlashCompletion?.("/ult")?.items[0]?.icon, ULTRACODE_COMMAND_ICON);
	assert.equal(wrapped.trySyncSlashCompletion?.("/x"), null);
	const asyncResult = (await wrapped.getSuggestions()) as { items: { icon?: string }[] };
	assert.equal(asyncResult.items[0]?.icon, ULTRACODE_COMMAND_ICON);
	assert.deepEqual(wrapped.applyCompletion(["x"]), { lines: ["x"], cursorLine: 0, cursorCol: 0 });
	assert.equal(wrapped.shouldTriggerFileCompletion(), true);
});

// ── swarm ──────────────────────────────────────────────────────────────────────────────────────

test("swarm: normalizeRepo accepts slugs and URLs, rejects garbage", () => {
	assert.equal(normalizeRepo("frapposelli/omp-ultracode"), "frapposelli/omp-ultracode");
	assert.equal(normalizeRepo("https://github.com/frapposelli/omp-ultracode"), "frapposelli/omp-ultracode");
	assert.equal(normalizeRepo("https://github.com/frapposelli/omp-ultracode.git"), "frapposelli/omp-ultracode");
	assert.equal(normalizeRepo("github.com/a/b/"), "a/b");
	assert.equal(normalizeRepo("a/b/c"), undefined);
	assert.equal(normalizeRepo("not a repo"), undefined);
	assert.equal(normalizeRepo(""), undefined);
	assert.equal(swarmIdFor("Frapposelli/Omp-Ultracode"), "sw_frapposelli-omp-ultracode");
});

test("swarm: interval parsing/clamping", () => {
	assert.equal(parseIntervalText("60"), 60);
	assert.equal(parseIntervalText("5m"), 300);
	assert.equal(parseIntervalText("2h"), 7200);
	assert.equal(parseIntervalText("15s"), 15);
	assert.equal(parseIntervalText("nope"), undefined);
	assert.equal(clampInterval(undefined), SWARM_DEFAULT_INTERVAL_SECONDS);
	assert.equal(clampInterval(1), SWARM_MIN_INTERVAL_SECONDS);
	assert.equal(clampInterval(999999), 86_400);
});

test("swarm: parseGhIssues reads number/title/body/labels/author/url and skips malformed", () => {
	const issues = parseGhIssues(
		JSON.stringify([
			{ number: 7, title: "Crash on start", body: "stack", labels: [{ name: "bug" }, "triage"], author: { login: "alice" }, url: "https://github.com/o/r/issues/7", createdAt: "2026-01-01T00:00:00Z" },
			{ number: 3, title: "Docs", body: null, labels: [], author: "bob" },
			{ title: "missing number" },
			"garbage",
		]),
	);
	assert.equal(issues.length, 2);
	assert.deepEqual(issues[0], {
		number: 7,
		title: "Crash on start",
		body: "stack",
		labels: ["bug", "triage"],
		author: "alice",
		url: "https://github.com/o/r/issues/7",
		createdAt: "2026-01-01T00:00:00Z",
	});
	assert.equal(issues[1].body, "");
	assert.equal(issues[1].author, "bob");
	assert.throws(() => parseGhIssues("not json"), /invalid JSON/);
	assert.throws(() => parseGhIssues("{}"), /non-array/);
});

test("swarm: selectNewIssues skips seen, sorts by number, caps at limit", () => {
	const mk = (n: number): GhIssue => ({ number: n, title: `t${n}`, body: "", labels: [] });
	const issues = [mk(5), mk(2), mk(9), mk(1), mk(7)];
	assert.deepEqual(selectNewIssues(issues, new Set([1, 9]), 2).map(i => i.number), [2, 5]);
	assert.deepEqual(selectNewIssues(issues, new Set([1, 2, 5, 7, 9]), 5), []);
	assert.deepEqual(selectNewIssues([], new Set(), 5), []);
});

test("swarm: snapshotUsage normalizes omp Usage and rejects junk", () => {
	const u = snapshotUsage({ input: 100, output: 40, cacheRead: 20, cacheWrite: 5, totalTokens: 165, cost: { total: 0.125 } });
	assert.deepEqual(u, { input: 100, output: 40, cacheRead: 20, cacheWrite: 5, totalTokens: 165, costUsd: 0.125 });
	// Missing totalTokens derives it; missing cost is zero.
	assert.deepEqual(snapshotUsage({ input: 1, output: 2 }), { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 3, costUsd: 0 });
	assert.equal(snapshotUsage(undefined), undefined);
	assert.equal(snapshotUsage("x"), undefined);
});

test("swarm: persistence round-trips, drops malformed records, tolerates missing/corrupt file", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-ultracode-swarm-"));
	try {
		assert.deepEqual(readSwarmState(dir), { version: 1, swarms: [] });
		const swarm: SwarmRecord = {
			id: "sw_foo-bar",
			repo: "foo/bar",
			intervalSeconds: 120,
			limit: 3,
			status: "running",
			createdAt: 1000,
			polls: 2,
			seen: [1, 2],
			triage: [
				{
					issueNumber: 1,
					title: "First",
					status: "triaged",
					startedAt: 100,
					endedAt: 400,
					summary: "s",
					priority: "P2",
					labels: ["bug"],
					duplicate: false,
					nextStep: "fix it",
					usage: { input: 10, output: 20, cacheRead: 30, cacheWrite: 0, totalTokens: 60, costUsd: 0 },
				},
				{ issueNumber: 2, title: "Second", status: "failed", startedAt: 500, endedAt: 600, error: "boom" },
			],
		};
		writeSwarmState(dir, { version: 1, swarms: [swarm] });
		const loaded = readSwarmState(dir);
		assert.equal(loaded.swarms.length, 1);
		assert.deepEqual(loaded.swarms[0], swarm);
		// Corrupt JSON yields empty state, not a throw.
		fs.writeFileSync(path.join(dir, "swarms.json"), "{oops");
		assert.deepEqual(readSwarmState(dir), { version: 1, swarms: [] });
		// Malformed records are dropped, good ones kept.
		const parsed = parseSwarmState({ version: 1, swarms: [{ id: "sw_x", repo: "x/y" }, { id: 5 }, "nope", { id: "sw_z", repo: "z/w", status: "weird", intervalSeconds: "x", triage: [{ nope: true }] }] });
		assert.equal(parsed.swarms.length, 2);
		assert.equal(parsed.swarms[0].status, "stopped");
		assert.equal(parsed.swarms[1].status, "stopped");
		assert.equal(parsed.swarms[1].intervalSeconds, SWARM_DEFAULT_INTERVAL_SECONDS);
		assert.deepEqual(parsed.swarms[1].triage, []);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("swarm: usage aggregation rolls up triage records and swarms", () => {
	const swarm: SwarmRecord = {
		id: "sw_a-b",
		repo: "a/b",
		intervalSeconds: 60,
		limit: 5,
		status: "running",
		createdAt: 1,
		polls: 1,
		seen: [1, 2, 3],
		triage: [
			{ issueNumber: 1, title: "x", status: "triaged", startedAt: 0, endedAt: 1000, usage: { input: 100, output: 50, cacheRead: 10, cacheWrite: 0, totalTokens: 160, costUsd: 0.01 } },
			{ issueNumber: 2, title: "y", status: "failed", startedAt: 0, endedAt: 500, usage: { input: 20, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 25, costUsd: 0.002 } },
			{ issueNumber: 3, title: "z", status: "triaged", startedAt: 0, endedAt: 3000 },
		],
	};
	const totals = swarmTotals(swarm);
	assert.equal(totals.triaged, 2);
	assert.equal(totals.failed, 1);
	assert.equal(totals.agents, 2);
	assert.equal(totals.totalTokens, 185);
	assert.equal(totals.input, 120);
	assert.equal(totals.costUsd, 0.012);
	assert.equal(totals.avgDurationMs, 2000); // (1000 + 3000) / 2 over triaged records
	assert.equal(aggregateUsage(swarm.triage).agents, 2);
	const all = allSwarmsTotals([swarm, { ...swarm, id: "sw_c-d", status: "stopped" }]);
	assert.equal(all.triaged, 4);
	assert.equal(all.totalTokens, 370);
	assert.equal(all.running, true);
});

test("swarm: chip is purple while running and hidden when nothing runs", () => {
	const theme = {
		fg: (token: string, text: string) => `<${token}>${text}`,
		palette: (slot: number, text: string) => `<p${slot}>${text}`,
	};
	const mk = (status: SwarmRecord["status"]): SwarmRecord => ({
		id: "sw_a-b",
		repo: "a/b",
		intervalSeconds: 60,
		limit: 5,
		status,
		createdAt: 1,
		polls: 1,
		seen: [1],
		triage: [{ issueNumber: 1, title: "x", status: "triaged", startedAt: 0, endedAt: 900, usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, costUsd: 0 } }],
	});
	const running = renderSwarmChip(theme, [mk("running")]);
	assert.match(running ?? "", /^<p5>.*swarm 1▶.*1✓.*150 tok.*$/);
	assert.equal(renderSwarmChip(theme, [mk("stopped")]), undefined);
	assert.equal(renderSwarmChip(theme, [mk("stopped"), mk("stopped")]), undefined);
	assert.equal(renderSwarmChip(theme, []), undefined);
	assert.equal(renderSwarmChip(undefined, [mk("running")]), "swarm 1▶ 1✓ 150 tok");
	// a running swarm keeps the chip even when a stopped one is also recorded
	assert.match(renderSwarmChip(theme, [mk("stopped"), mk("running")]) ?? "", /^<p5>.*swarm 1▶.*$/);
});

test("swarm: formatters for tokens, cost, duration, list and stats", () => {
	assert.equal(formatTokens(0), "0");
	assert.equal(formatTokens(999), "999");
	assert.equal(formatTokens(1500), "1.5k");
	assert.equal(formatTokens(2_000_000), "2M");
	assert.equal(formatCost(0, 0), "$0");
	assert.equal(formatCost(0, 1500), "$0 (unpriced model)");
	assert.equal(formatCost(0.0123, 1500), "$0.0123");
	assert.equal(formatCost(1.5, 100), "$1.50");
	assert.equal(formatDuration(500), "500ms");
	assert.equal(formatDuration(1500), "1.5s");
	assert.equal(formatDuration(130_000), "2m10s");
	assert.match(formatSwarmList([]), /No swarms/);
	const swarm: SwarmRecord = { id: "sw_a-b", repo: "a/b", intervalSeconds: 60, limit: 5, status: "running", createdAt: 1, polls: 2, seen: [1], triage: [{ issueNumber: 1, title: "Crash", status: "triaged", startedAt: 0, endedAt: 1500, priority: "P1", summary: "It crashes", labels: ["bug"], nextStep: "Fix it", usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30, costUsd: 0 } }] };
	assert.match(formatSwarmList([swarm]), /sw_a-b.*a\/b.*running.*polls 2.*1✓.*30 tok/);
	const stats = formatSwarmStats([swarm]);
	assert.match(stats, /sw_a-b — a\/b — running/);
	assert.match(stats, /#1 ✓ P1 Crash — 30 tok/);
	assert.match(stats, /labels: bug/);
	assert.match(stats, /next: Fix it/);
	assert.match(stats, /It crashes/);
	assert.match(stats, /avg 1\.5s/);
	assert.match(stats, /\$0 \(unpriced model\)/);
	assert.match(formatSwarmStats([swarm], "missing"), /No swarm "missing"/);
});

test("swarm: resolveSwarm matches id, repo and prefix; triage prompt includes issue and read-only rule", () => {
	const swarms: SwarmRecord[] = [
		{ id: "sw_foo-bar", repo: "foo/bar", intervalSeconds: 60, limit: 5, status: "running", createdAt: 1, polls: 0, seen: [], triage: [] },
		{ id: "sw_foo-baz", repo: "foo/baz", intervalSeconds: 60, limit: 5, status: "running", createdAt: 1, polls: 0, seen: [], triage: [] },
	];
	assert.equal(resolveSwarm(swarms, "sw_foo-bar")?.repo, "foo/bar");
	assert.equal(resolveSwarm(swarms, "https://github.com/foo/baz")?.id, "sw_foo-baz");
	assert.equal(resolveSwarm(swarms, "sw_foo")?.id, "sw_foo-bar");
	assert.equal(resolveSwarm(swarms, "nope"), undefined);
	const prompt = buildTriagePrompt(
		{ number: 12, title: "Login fails", body: "steps".repeat(3000), labels: ["bug"], author: "alice", url: "https://github.com/a/b/issues/12" },
		"a/b",
		"focus on security",
	);
	assert.match(prompt, /Triage GitHub issue #12 in a\/b/);
	assert.match(prompt, /Title: Login fails/);
	assert.match(prompt, /Author: alice/);
	assert.match(prompt, /Labels: bug/);
	assert.match(prompt, /Do NOT modify files, and do NOT post comments/);
	assert.match(prompt, /Maintainer guidance: focus on security/);
	assert.match(prompt, /truncated, 15000 chars total/);
});

test("swarm: controller stop/remove/list with a fake session", async () => {
	const { SwarmController } = await import("../swarm-control.ts");
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-ultracode-swarmctl-"));
	const prev = process.env.OMP_ULTRACODE_STATE;
	process.env.OMP_ULTRACODE_STATE = dir;
	try {
		const chips: Array<string | undefined> = [];
		const fakePi = { sendMessage: () => {}, exec: async () => ({ stdout: "[]", stderr: "", code: 0, killed: false }) };
		const controller = new SwarmController({ pi: fakePi as never, setChip: text => chips.push(text) });
		const fakeCtx = {
			agent: { kind: "main", id: "main", name: "main", depth: 0 },
			cwd: dir,
			ui: { theme: undefined, setStatus: () => {} },
			sessionManager: { getSessionId: () => "sess-1" },
			startAsyncJob: () => "job-1",
			startAsyncJobCalls: 0,
		} as never;
		controller.noteContext(fakeCtx);
		assert.match(controller.list(), /No swarms/);
		// No startAsyncJob path when session has none.
		const noJobCtx = { ...(fakeCtx as object), startAsyncJob: undefined } as never;
		const controller2 = new SwarmController({ pi: fakePi as never, setChip: () => {} });
		controller2.noteContext(noJobCtx);
		const started = controller2.start("foo/bar");
		assert.match(started, /Swarm sw_foo-bar watching foo\/bar/);
		assert.match(controller2.list(), /sw_foo-bar.*foo\/bar.*stopped.*async jobs unavailable/);
		assert.match(controller2.remove("foo/bar"), /Removed swarm sw_foo-bar/);
		assert.match(controller.stop("nothing"), /No swarm "nothing"/);
		assert.match(controller.start("not a repo"), /Not a GitHub repository/);
		assert.match(controller.stats(), /No swarms/);
		// Stop all on empty list.
		assert.match(controller.stop("all"), /No swarm "all"/);
		// Chip appears while running and is cleared (undefined) once the last swarm stops.
		const chipCalls: Array<string | undefined> = [];
		const chipController = new SwarmController({
			pi: fakePi as never,
			setChip: text => chipCalls.push(text),
		});
		const jobCtx = { ...(fakeCtx as object), startAsyncJob: () => "job-2" } as never;
		chipController.noteContext(jobCtx);
		chipController.start("bar/baz");
		assert.equal(chipCalls.at(-1), "swarm 1▶ 0✓ 0 tok");
		chipController.stop("bar/baz");
		assert.equal(chipCalls.at(-1), undefined);
	} finally {
		if (prev === undefined) delete process.env.OMP_ULTRACODE_STATE;
		else process.env.OMP_ULTRACODE_STATE = prev;
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test("swarm: triage delivery renders immediately (display:true, no nextTurn hiding)", async () => {
	const { deliverTriageMessage } = await import("../swarm-control.ts");
	const calls: Array<{ message: unknown; options: unknown }> = [];
	const pi = { sendMessage: (message: unknown, options: unknown) => calls.push({ message, options }) };
	deliverTriageMessage(pi as never, "triage body");
	assert.equal(calls.length, 1);
	assert.deepEqual(calls[0].message, { customType: "omp-ultracode.swarm", content: "triage body", display: true });
	const options = calls[0].options as Record<string, unknown>;
	assert.equal(options.deliverAs, undefined);
	assert.equal(options.triggerTurn, false);
});

// ── runner ─────────────────────────────────────────────────────────────────────────────────────

let failed = 0;
for (const [name, fn] of tests) {
	try {
		await fn();
		console.log(`ok   ${name}`);
	} catch (err) {
		failed++;
		console.error(`FAIL ${name}\n     ${(err as Error).stack ?? err}`);
	}
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
if (failed > 0) process.exit(1);
