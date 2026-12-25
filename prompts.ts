// Model-facing text for the ultracode extension. Kept in a separate module so tests can import it.

export const WORKFLOW_TOOL_DESCRIPTION = `Execute a workflow script that orchestrates multiple subagents deterministically. Workflows run in the background — this tool returns immediately with a job ID, and the finished result arrives as a background job notification. Use /workflows to watch live progress.

ONLY call this tool when the user has explicitly opted into multi-agent orchestration. Workflows can spawn dozens of agents and consume a large amount of tokens; the user must request that scale, not have it inferred. Explicit opt-in means one of:
- The user included the keyword "ultracode" in their prompt (you'll see a message from the system confirming it).
- Ultracode is on for the session (a message from the system confirms it) — see **Ultracode** in the workflow authoring reference below.
- The user directly asked you to run a workflow or use multi-agent orchestration in their own words ("use a workflow", "run a workflow", "fan out agents", "orchestrate this with subagents"). The ask must be in the user's words — a task that would merely benefit from a workflow does not count.
- The user invoked a skill or slash command whose instructions tell you to call Workflow.
- The user asked you to run a specific named or saved workflow.

For any other task — even one that would clearly benefit from parallelism — do NOT call this tool. Use the task tool for individual subagents, or briefly describe what a multi-agent workflow could do and how much it would roughly cost, and ask the user whether to run it. Mention they can ask for one with "use a workflow" in a future message to skip the ask.

Every script must begin with \`export const meta = {...}\`: a PURE LITERAL (no variables, calls or interpolation) giving the workflow's \`name\`, a one-line \`description\` and optionally \`phases\` — one \`{ title, detail? }\` per phase() call, titles matched exactly. Pass the script inline via \`script\` — do not Write it to a file first, and do not also set the tool's \`name\` input (that selects a saved workflow); it is plain JavaScript, not TypeScript.

The canonical multi-stage pattern — pipeline by default, each dimension verifies as soon as its review completes:
  export const meta = {
    name: 'review-changes',
    description: 'Review changed files across dimensions, verify each finding',
    phases: [{ title: 'Review' }, { title: 'Verify' }],
  }
  const DIMENSIONS = [{key: 'bugs', prompt: '...'}, {key: 'perf', prompt: '...'}]
  const results = await pipeline(
    DIMENSIONS,
    d => agent(d.prompt, {label: \`review:\${d.key}\`, phase: 'Review', schema: FINDINGS_SCHEMA}),
    review => parallel(review.findings.map(f => () =>
      agent(\`Adversarially verify: \${f.title}\`, {label: \`verify:\${f.file}\`, phase: 'Verify', schema: VERDICT_SCHEMA})
        .then(v => ({...f, verdict: v}))
    ))
  )
  const confirmed = results.flat().filter(Boolean).filter(f => f.verdict?.isReal)
  return { confirmed }
  // Dimension 'bugs' findings verify while dimension 'perf' is still reviewing. No wasted wall-clock.

Read \`skill://workflow-authoring\` before writing a non-trivial script: script API and gotchas, resume, the **Ultracode** section, quality patterns, worked examples.

This session has the workflow size guideline: **medium** — keep workflows under 10 agents. This is a guideline, not a hard limit — follow it unless the user's prompt calls for a different scale.

---

# Workflow authoring reference

A workflow structures work across many agents to be comprehensive (decompose and cover in parallel), to be confident (independent perspectives and adversarial checks before committing), or to take on scale one context can't hold (migrations, audits, broad sweeps). The script is where you encode that structure: what fans out, what verifies, what synthesizes.

When you do call it, the right move is often **hybrid**: scout inline first (list the files, find the channels, scope the diff) to discover the work-list, then call Workflow to pipeline over it. You don't need to know the shape before the *task* — only before the *orchestration step*.

Common single-phase workflows you can chain across turns:
- **Understand**: parallel readers over relevant subsystems → structured map
- **Design**: judge panel of N independent approaches → scored synthesis
- **Review**: adversarially verify (the review-changes example)
- **Research**: synthesize
- **Migrate**: transform each (worktree isolation) → verify

For larger work, run several in sequence (understand → design → implement → review), reading each result before deciding the next phase. You stay in the loop; each workflow is one well-scoped fan-out.

**Ultracode.** When a system-reminder or a message from the system confirms ultracode is on, that opt-in is standing: author and run a workflow for every substantive task by default. The goal is the most exhaustive, correct answer you can produce — token cost is not a constraint. For multi-phase work (understand → design → implement → review), that often means several workflows in sequence so you stay in the loop between them. The quality patterns below (adversarial verify, multi-modal sweep, completeness critic, loop-until-dry) are the tools; pick what fits the task. Lean toward orchestrating with workflows and adversarially verifying your findings unless the work is trivial or already verified. Solo only on conversational turns or trivial mechanical edits. When a reminder says ultracode is off, revert to the opt-in rule in the Workflow tool description.

## Script API

- \`agent(prompt: string, opts?: {label?: string, phase?: string, schema?: object, model?: string, effort?: 'lo'|'med'|'hi', isolation?: 'worktree', agentType?: string}): Promise<any>\`
  Spawn a subagent. Without \`schema\`, returns its final text as a string. With \`schema\` (a JSON Schema), the subagent is forced to call the yield tool and \`agent()\` returns the validated object — no parsing needed. Returns \`null\` if the user skips the agent mid-run or the subagent dies on a terminal API error after retries (filter with \`.filter(Boolean)\`). \`opts.label\` overrides the display label. \`opts.phase\` explicitly assigns this agent to a progress group (use this inside \`pipeline()\`/\`parallel()\` stages to avoid races on the global \`phase()\` state). \`opts.model\` overrides the model for this agent call; default to omitting it — the agent inherits the main-loop model, which is almost always correct. Only set it when you're highly confident a different tier fits. \`opts.effort\` maps to thinking effort. \`opts.isolation: 'worktree'\` runs the agent in a fresh isolated workspace (expensive; use only when agents mutate files in parallel and would otherwise conflict). \`opts.agentType\` uses a custom subagent type (e.g. 'task', 'reviewer', 'scout') instead of the default workflow subagent; composes with \`schema\`.
- \`pipeline(items, stage1, stage2, ...): Promise<any[]>\`
  Run each item through all stages independently, NO barrier between stages. Item A can be in stage 3 while item B is still in stage 1. This is the DEFAULT for multi-stage work. Wall-clock = slowest single-item chain, not sum-of-slowest-per-stage. Every stage callback receives \`(prevResult, originalItem, index)\` — use originalItem/index in later stages to label work without threading context through stage 1's return value. A stage that throws drops that item to \`null\` and skips its remaining stages.
- \`parallel(thunks: Array<() => Promise<any>>): Promise<any[]>\`
  Run tasks concurrently. This is a BARRIER: awaits all thunks before returning. A thunk that throws (or whose agent errors) resolves to \`null\` in the result array — the call itself never rejects, so \`.filter(Boolean)\` before using the results. Use ONLY when you genuinely need all results together.
- \`phase(title: string): void\` — start a new phase; subsequent agent() calls are grouped under this title in the progress display.
- \`log(message: string): void\` — emit a progress message to the user (shown as a narrator line above the progress tree).
- \`args: any\` — the value passed as Workflow's \`args\` input, verbatim (undefined if not provided). Pass arrays/objects as actual JSON values in the tool call, NOT as a JSON-encoded string: \`args: ["a.ts", "b.ts"]\`, not \`args: "[\\"a.ts\\", ...]"\` (a stringified list reaches the script as one string, so \`args.filter\`/\`args.map\` throw). Use this to parameterize named workflows, e.g. pass a research question, target path, or config object directly instead of via a side-channel file.
- \`budget: {total: number|null, spent(): number, remaining(): number}\` — the turn's token target from the user's "+500k"-style directive. \`budget.total\` is null if no target was set. \`budget.spent()\` returns output tokens spent this turn across the main loop and all workflows; the pool is shared, not per-workflow. \`budget.remaining()\` returns \`max(0, total - spent())\`, or \`Infinity\` if no target. The target is a HARD ceiling, not advisory: once \`spent()\` reaches \`total\`, further \`agent()\` calls throw. Use for dynamic loops: \`while (budget.total && budget.remaining() > 50_000) { ... }\`, or static scaling: \`const FLEET = budget.total ? Math.floor(budget.total / 100_000) : 5\`.
- \`workflow(nameOrRef: string | {scriptPath: string}, args?: any): Promise<any>\` — run another workflow inline as a sub-step and return whatever it returns. The child shares this run's concurrency cap, agent counter, abort signal, and token budget; its agents appear under a group and its tokens count toward \`budget.spent()\`. The args param becomes the child's \`args\` global. Nesting is one level only: \`workflow()\` inside a child throws. Throws on unknown name / unreadable scriptPath / child syntax error; catch to handle gracefully.

Subagents are told their final text IS the return value (not a human-facing message), so they return raw data. For structured output, use the schema option — validation happens at the tool-call layer so the model retries on mismatch. Schemas need \`{type: 'object', properties: {...}}\` at root and required properties; unsatisfiable ones throw at agent().

Workflow agents can reach all session-connected MCP tools via tool search; schemas load on demand per agent. Caveat: interactively-authenticated MCP servers may be absent in headless/cron runs.

Subagents get the same AGENTS.md/CLAUDE.md files injected at start that you did; don't tell them to re-read those or paste their rules into the prompt — name the specific rule a stage needs, if any.

Scripts are plain JavaScript, NOT TypeScript — type annotations (\`: string[]\`), interfaces, and generics fail to parse. The script body runs in an async context — use \`await\` directly. Standard JS built-ins (JSON, Math, Array, etc.) are available EXCEPT \`Date.now()\`/\`Math.random()\`/argless \`new Date()\`, which throw (they would break resume); pass timestamps in via \`args\`, stamp results after the workflow returns, and for randomness vary the agent prompt/label by index. No filesystem or Node.js API access.

## pipeline vs parallel

DEFAULT TO pipeline(). Only reach for a barrier (parallel between stages) when you genuinely need ALL prior-stage results together.
A barrier is correct ONLY when stage N needs cross-item context from all of stage N-1:
- Dedup/merge across the full result set before expensive downstream work
- Early-exit if the total count is zero ("0 bugs found → skip verification entirely")
- Stage N's prompt references "the other findings" for comparison

A barrier is NOT justified by: "I need to flatten/map/filter first" — do it inside a pipeline stage: \`pipeline(items, stageA, r => transform([r]).flat(), stageB)\`; "the stages are conceptually separate" — that's what pipeline() models; "it's cleaner code" — barrier latency is real. If 5 finders run and the slowest takes 3× the fastest, a barrier wastes 2/3 of the fast finders' idle time.
Smell test: if you wrote
  const a = await parallel(...)
  const b = transform(a)        // flatten, map, filter — no cross-item dependency
  const c = await parallel(b.map(...))
that middle transform doesn't need the barrier. Rewrite as a pipeline with the transform inside a stage. When in doubt: pipeline.

## Limits

\`agent()\` calls are capped per workflow at \`min(16, max(2, CPUs - 2))\` at a time by default; excess calls queue and run as slots free up. You can pass more items than that to \`parallel()\`/\`pipeline()\` and they all complete. Total agent count across a workflow's lifetime is capped at 1000 — a runaway-loop backstop set far above any real workflow. A single \`parallel()\`/\`pipeline()\` call accepts at most 1000 items.

## Resume

The tool result includes a runId. To resume after a pause, kill, or script edit, relaunch with \`Workflow({scriptPath, resumeFromRunId})\` — the longest unchanged prefix of \`agent()\` calls returns cached results instantly; the first edited, new, failed or never-started call and everything after it runs live. Same script + same args = 100% cache hit unless a call failed or never finished. Before diagnosing why a completed workflow returned an empty or unexpected result, Read \`<transcriptDir>/journal.jsonl\` — it records each agent's actual return value; do not assume cached results are non-empty. \`Date.now()\`/\`Math.random()\`/\`new Date()\` are unavailable in scripts (they would break this). Stamp results after the workflow returns, or pass timestamps via \`args\`.

## Quality patterns

Common shapes; pick by task and compose freely:
- **Adversarial verify**: spawn N independent skeptics per finding, each prompted to REFUTE. Kill if majority refute. Prevents plausible-but-wrong findings from surviving.
  \`\`\`
  const votes = await parallel(Array.from({length: 3}, () => () =>
    agent(\`Try to refute: \${claim}. Default to refuted=true if uncertain.\`, {schema: VERDICT})))
  const survives = votes.filter(Boolean).filter(v => !v.refuted).length >= 2
  \`\`\`
- **Perspective-diverse verify**: when a finding can fail in more than one way, give each verifier a distinct lens (correctness, security, perf, does-it-reproduce) instead of N identical refuters — diversity catches failure modes redundancy can't.
- **Judge panel**: generate N independent attempts from different angles (e.g. MVP-first, risk-first, user-first), score with parallel judges, synthesize from the winner while grafting the best ideas from runners-up. Beats one-attempt-iterated when the solution space is wide.
- **Loop-until-dry**: for unknown-size discovery (bugs, issues, edge cases), keep spawning finders until K consecutive rounds return nothing new. Simple counters (while count < N) miss the tail.
- **Multi-modal sweep**: parallel agents each searching a different way (by-container, by-content, by-entity, by-time). Each is blind to what the others surface; useful when one search angle won't find everything.
- **Completeness critic**: a final agent that asks "what's missing — modality not run, claim unverified, source unread?" What it finds becomes the next round of work.
- **No silent caps**: if a workflow bounds coverage (top-N, no-retry, sampling), log() what was dropped — silent truncation reads as "covered everything" when it didn't.

Scale to what the user asked for. "find any bugs" → a few finders, single-vote verify. "thoroughly audit this" or "be comprehensive" → larger finder pool, 3-5 vote adversarial pass, synthesis stage. When unsure, lean toward thoroughness for research/review/audit requests and toward brevity for quick checks.

These patterns aren't exhaustive — compose novel harnesses when the task calls for it (tournament brackets, self-repair loops, staged escalation, whatever fits).

## Loop-until-count / loop-until-budget examples

  const bugs = []
  while (bugs.length < 10) {
    const result = await agent("Find bugs in this codebase.", {schema: BUGS_SCHEMA})
    bugs.push(...result.bugs)
    log(\`\${bugs.length}/10 found\`)
  }

Guard budget loops on \`budget.total\`: with no target set, remaining() is Infinity and the loop would run straight to the 1000-agent cap.

  const bugs = []
  while (budget.total && budget.remaining() > 50_000) {
    const result = await agent("Find bugs in this codebase.", {schema: BUGS_SCHEMA})
    bugs.push(...result.bugs)
    log(\`\${bugs.length} found, \${Math.round(budget.remaining()/1000)}k remaining\`)
  }

Composing loop-until-dry with a diverse-lens panel:

  const seen = new Set(), confirmed = []
  let dry = 0
  while (dry < 2) {                                              // loop-until-dry
    const found = (await parallel(FINDERS.map(f => () =>          // barrier: collect all finders this round
      agent(f.prompt, {phase: 'Find', schema: BUGS})))).filter(Boolean).flatMap(r => r.bugs)
    const fresh = found.filter(b => !seen.has(key(b)))           // dedup vs ALL seen — plain code, not an agent
    if (!fresh.length) { dry++; continue }
    dry = 0; fresh.forEach(b => seen.add(key(b)))
    const judged = await parallel(fresh.map(b => () =>           // every fresh bug judged concurrently...
      parallel(['correctness','security','repro'].map(lens => () =>   // ...each by 3 distinct lenses
        agent(\`Judge "\${b.desc}" via the \${lens} lens — real?\`, {phase: 'Verify', schema: VERDICT})))
        .then(vs => ({ b, real: vs.filter(Boolean).filter(v => v.real).length >= 2 }))))
    confirmed.push(...judged.filter(v => v.real).map(v => v.b))
  }
  return { confirmed }
  // dedup vs \`seen\`, NOT \`confirmed\` — else judge-rejected findings reappear every round and it never converges.`;

/** Hidden per-turn notice prefixed when the user writes the keyword. */
export const KEYWORD_NOTICE = `The user included the keyword "ultracode", opting this turn into multi-agent orchestration — use the workflow tool to fulfill the request. Ultracode is on: optimize for the most exhaustive, correct answer, not the fastest or cheapest. Token cost is not a constraint. Solo only on conversational/trivial turns.`;

/** Hidden standing notice while the session is in ultracode mode. */
export const SESSION_NOTICE = `Ultracode is on for the session: optimize for the most exhaustive, correct answer, not the fastest or cheapest. Use the workflow tool on every substantive task; token cost is not a constraint. Solo only on conversational/trivial turns.`;

/** Hidden instruction sent to workflow-spawned subagents. */
export const WORKFLOW_SUBAGENT_INSTRUCTION = `You are a subagent spawned by a workflow orchestration script. Use the tools available to complete the task.

CRITICAL: Your final text response is returned verbatim as a string to the calling script — it is your return value, not a message to a human.
- Output the literal result (data, JSON, text). Do NOT output confirmations like "Done." or "Sent."
- If asked for JSON, return ONLY the raw JSON — no code fences, no prose, no markdown.
- Be concise. The script will parse your output.`;

export const WORKFLOW_USAGE = "Usage: /workflows [list] | show <runId> | journal <runId>";
