---
name: workflow-authoring
description: Reference for writing `workflow` tool scripts in omp — script API (agent, parallel, pipeline, phase, log, budget, workflow), resume journal, limits, the Ultracode section and quality patterns. Load before authoring a workflow script.
---

# Workflow authoring reference

A workflow structures work across many agents to be comprehensive (decompose and cover in parallel),
confident (independent perspectives and adversarial checks before committing), or to take on scale
one context cannot hold (migrations, audits, broad sweeps). The script encodes that structure: what
fans out, what verifies, what synthesizes.

Scout inline first (list files, scope the diff), then call `workflow` to pipeline over the work list.

Common single-phase workflows:
- **Understand**: parallel readers over subsystems → structured map
- **Design**: judge panel of N independent approaches → scored synthesis
- **Review**: adversarially verify each finding
- **Research**: parallel modalities/sources → synthesize
- **Migrate**: transform each (worktree isolation) → verify

## Ultracode

When a system reminder or the session notice confirms ultracode is on, that opt-in is standing:
author and run a workflow for every substantive task by default. The goal is the most exhaustive,
correct answer — token cost is not a constraint. For multi-phase work run several workflows in
sequence and read each result before deciding the next phase. Solo only on conversational turns or
trivial mechanical edits.

## Persistent issue swarms

When ultracode is on, the `swarm` tool (and `/swarm`) can run a persistent poller for a GitHub
repository's open issues: `swarm({ action: "start", repo: "owner/repo", interval: "5m" })` starts
a background job that polls with `gh`, triages each new issue once with a read-only subagent
(summary, priority, labels, duplicate flag, next step), and delivers each triage to the
transcript. `swarm({ action: "stats" })` shows per-issue tokens, duration and cost;
`swarm({ action: "stop", id: "all" })` stops polling. No workflow script is required for this.

## Script shape

Plain JavaScript (not TypeScript), async body, starts with:

```js
export const meta = {
  name: 'review-changes',
  description: 'Review changed files across dimensions, verify each finding',
  phases: [{ title: 'Review' }, { title: 'Verify' }],
}
```

`meta` must be a pure literal: no variables, calls, or interpolation. `phases` titles must match
`phase()` calls exactly.

## API

- `agent(prompt, opts?) → Promise<any>` — spawn a subagent. Returns its final text as a string, or,
  with `schema` (JSON Schema object), the validated object from the `yield` tool. Returns `null` if
  the agent died on a terminal failure (filter with `.filter(Boolean)`).
  `opts`: `label`, `phase` (assign explicitly inside `pipeline`/`parallel`; the global `phase()` is
  racy there), `schema`, `model` (omit unless confident a different tier fits), `effort`
  (`'lo'|'med'|'hi'`), `isolation: 'worktree'` (exp-only; only for parallel file mutation),
  `agentType` (e.g. `task`, `reviewer`, `scout`).
- `pipeline(items, stage1, stage2, ...) → Promise<any[]>` — run each item through all stages
  independently, no barrier between stages. DEFAULT for multi-stage work. Stage callbacks receive
  `(prevResult, originalItem, index)`. A throwing stage drops that item to `null` and skips its
  remaining stages.
- `parallel(thunks) → Promise<any[]>` — BARRIER: awaits all thunks. Non-function entries throw;
  a throwing thunk resolves to `null` in the array. Use only when all prior results are needed
  together (dedup across full set, early exit at 0, cross-item comparison).
- `phase(title)` — start a new progress phase.
- `log(message)` — progress line above the tree.
- `args` — the tool's `args` input verbatim (pass real JSON values, not a stringified list).
- `budget: { total, spent(), remaining() }` — turn token target from `+500k`/`+500k!`. `total` is
  `null` without a target; `remaining()` is `Infinity` then. Hard ceiling: `agent()` throws once
  `spent() >= total`. Guard loops on `budget.total && budget.remaining() > N`.
- `workflow(nameOrRef, args?)` — run a saved workflow (name) or `{scriptPath}` inline as a
  sub-step; shares concurrency cap, agent counter, and budget. One nesting level only. Throws on
  unknown name / unreadable path / child syntax error.

`Date.now()`, `Math.random()`, and argless `new Date()` throw (they would break resume). Pass
timestamps via `args`, vary prompts/labels by index. No filesystem or Node.js API access.

## Limits

- Concurrent `agent()` calls per workflow: `min(16, max(2, CPUs - 2))`; excess queue.
- Lifetime agent cap: 1000. Single `parallel()`/`pipeline()` call accepts at most 1000 items.
- Result over 4 MB is rejected; an individual `agent()` value over 4 MB throws.

## Resume

The tool result carries `runId` and `scriptPath`. Relaunch with
`workflow({scriptPath, resumeFromRunId})`: the longest unchanged prefix of `agent()` calls replays
from `journal.jsonl`; the first changed, failed, or never-started call and everything after runs
live. Same script + same args = 100% cache hit. Read `<transcriptDir>/journal.jsonl` to see each
agent's actual return value. A nested `workflow()` call is not journaled.

## Quality patterns

- **Adversarial verify**: N independent skeptics per finding, each prompted to REFUTE; kill on
  majority refute.
- **Perspective-diverse verify**: distinct lenses (correctness, security, perf, reproduce) rather
  than identical refuters.
- **Judge panel**: N independent attempts from different angles, parallel judges, synthesize from
  the winner.
- **Loop-until-dry**: keep spawning finders until K consecutive rounds return nothing new; dedup
  against ALL SEEN, not confirmed.
- **Multi-modal sweep**: parallel searches by different axes; each blind to the others.
- **Completeness critic**: final agent asks what is missing; unrun modality, unverified claim.
- **No silent caps**: if a workflow bounds coverage, `log()` what was dropped.

Scale to the request: "find any bugs" → few finders, single-vote verify; "thoroughly audit" →
larger finder pool, 3–5 vote adversarial pass, synthesis.

## Worked example

```js
export const meta = {
  name: 'review-changes',
  description: 'Review changed files across dimensions, verify each finding',
  phases: [{ title: 'Review' }, { title: 'Verify' }],
}
const FINDINGS = { type: 'object', properties: { findings: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, file: { type: 'string' } }, required: ['title', 'file'] } } }, required: ['findings'] }
const VERDICT = { type: 'object', properties: { isReal: { type: 'boolean' } }, required: ['isReal'] }
const DIMENSIONS = [{ key: 'bugs', prompt: 'Find correctness bugs' }, { key: 'perf', prompt: 'Find perf regressions' }]
const results = await pipeline(
  DIMENSIONS,
  d => agent(d.prompt, { label: `review:${d.key}`, phase: 'Review', schema: FINDINGS }),
  review => parallel((review?.findings ?? []).map(f => () =>
    agent(`Adversarially verify (try to REFUTE): ${f.title} in ${f.file}`, { label: `verify:${f.file}`, phase: 'Verify', schema: VERDICT })
      .then(v => ({ ...f, verdict: v })))),
)
const confirmed = results.flat().filter(Boolean).filter(f => f.verdict?.isReal)
return { confirmed }
```
