# omp-ultracode

Multi-agent orchestration for [OMP](https://github.com/can1357/oh-my-pi), inspired by the ultracode
workflow pattern: a deterministic JavaScript `workflow` tool that fans out subagents, a per-turn
`ultracode` keyword opt-in, a session toggle with a status-line chip, and a `workflow-authoring`
skill.

An extension for OMP. Nothing here runs on its own — it registers into a live OMP session.

## Quickstart

After install and restart, the `ultracode` chip appears on the status line (gray = off, purple = on).
Things you can ask for, verbatim:

**Turn ultracode on for the session**

- `/ultracode on` — chip goes purple; every substantive turn defaults to a workflow.
- One turn only, write `ultracode` in the prompt:
  > ultracode: audit the payment module for race conditions and verify each finding adversarially

**Run a workflow**

> use a workflow to review every file in src/api for missing input validation; verify each
> finding with an independent skeptic before reporting

> use a workflow to compare v1.4 and v1.5 of the bundled JS app and list every new endpoint

Resume after a failure or edit:

> resume workflow wf_<runId> — the unchanged prefix replays from the journal

List and inspect runs: `/workflows list`, `/workflows show <runId>`, `/workflows journal <runId>`.

**Persistent GitHub issue swarm**

- `/swarm start owner/repo 5m` — poll open issues every 5 minutes; triage each new issue once in
  the background, results arrive in the transcript.
- With options:
  `/swarm start frapposelli/satisfactory-sandbox-java 60s --limit 1 --guidance focus on build failures`
- Or just ask:
  > start a swarm on frapposelli/satisfactory-sandbox-java, poll every 5 minutes, triage new
  > issues and keep going in the background
- Watch it: `/swarm list`, `/swarm stats`; stop with `/swarm stop all`.

**Cost and stats of the background triage agents**

- `/swarm stats` — per-issue tokens (in / out / cache read), duration, USD cost, priority,
  labels, duplicate flag, summary and next step; while any swarm runs the `swarm` chip shows
  `swarm N▶ M✓ X tok`, and it is cleared when none does.
- Or ask:
  > show me the token cost and stats of the swarm triage agents

**Status line**

- `ultracode` chip: gray off, purple on; `/ultracode status` prints the current state.
- `swarm` chip appears only while a swarm is running: running count, triaged count, tokens, purple;
  it clears when no swarm runs (history stays in `/swarm list` and `/swarm stats`).

## Why

A single agent context is a bottleneck for work that decomposes: audits, migrations, broad
searches, multi-angle reviews. Ultracode lets you structure that work as a **workflow script** —
plain JavaScript that spawns subagents, pipelines items through stages, verifies findings
adversarially, and returns a value — without leaving the session.

- **Deterministic scripts** — the orchestration logic is code you can read, not a prompt. Same
  script plus same args replays identically.
- **Resumable** — every `agent()` result is journaled; a re-run resumes from the longest
  unchanged prefix.
- **Scoped opt-in** — nothing spawns a fleet unless you asked for it (keyword, toggle, or an
  explicit request in your own words).
- **Visible** — a status-line chip shows whether ultracode is on; `/workflows` shows every run.

## What it adds

- **`workflow` tool** — run a self-contained JavaScript script that fans out subagents through
  `agent()`, `parallel()`, `pipeline()`, `phase()`, `log()`, `budget`, and nested `workflow()`.
  Runs in the background as a job; the result arrives as a job notification. Scripts start with
  `export const meta = { name, description, phases }` (pure literal). Runs are journaled to
  `<session-artifacts>/workflows/<runId>/journal.jsonl`, and `resumeFromRunId` replays the
  unchanged prefix of `agent()` calls.
- **`ultracode` keyword** — writing `ultracode` as standalone prose in a prompt injects a hidden
  per-turn notice that opts the turn into multi-agent orchestration (matches only prose, never code
  spans or identifiers).
- **Session toggle** — `/ultracode on|off|status` persists a standing notice across turns: every
  substantive task defaults to a workflow, token cost not a constraint.
- **`/workflows` command** — list runs, `show <runId>`, `journal <runId>`.
- **Status-line chip** — a persistent `ultracode` chip in the bar's `status` segment: gray when
  off, purple when the session toggle is on. The extension weaves the `status` segment into the
  active status-line layout at load so the chip renders inline; profiles that already customize
  `statusLine` keep their layout.
- **Octopus command icon** — the `/ultracode` row in the slash-command popup gets its own 🐙 glyph
  instead of the shared extension glyph.
- **`swarm` tool and `/swarm` command** — a persistent GitHub issue swarm: point it at one
  repository (`/swarm start owner/repo [interval] [--limit N] [--guidance text]`) and a background
  job polls the repo's open issues with the `gh` CLI, triages each new issue with a read-only
  subagent (summary, priority, labels, duplicate flag, next step), and delivers the triage to the
  transcript. Already-triaged issue numbers are remembered, so each issue is triaged once. State is
  kept in `~/.local/state/omp-ultracode/swarms.json` (override: `OMP_ULTRACODE_STATE`); a running
  swarm resumes polling when a new session starts. `/swarm list|stats|stop|remove|poll`, and the
  same actions through the `swarm` tool. Token usage of every triage subagent is recorded per
  issue; `/swarm stats` shows tokens in/out/cache, duration, and cost, and a second status-line
  chip (`swarm N▶ M✓ X tok`) stays inline in the bar's `status` segment next to the `ultracode` chip while a swarm runs and clears when none does.
- **`workflow-authoring` skill** — the script API reference, limits, quality patterns, Ultracode
  section, and a worked example, bundled under `skills/workflow-authoring/`.

## Install

OMP discovers extensions from `<agent-dir>/extensions/` (`~/.omp/agent/extensions/` for the default
profile, `~/.omp/profiles/<name>/agent/extensions/` for a named profile). Clone anywhere and link
the directory in — a symlinked extension directory is discovered the same as a real one:

```sh
git clone https://github.com/frapposelli/omp-ultracode.git ~/src/omp-ultracode
ln -s ~/src/omp-ultracode ~/.omp/agent/extensions/ultracode
```

For a named profile, link into that profile's extensions dir instead:

```sh
ln -s ~/src/omp-ultracode ~/.omp/profiles/<name>/agent/extensions/ultracode
```

The `workflow-authoring` skill is discovered from `<agent-dir>/skills/workflow-authoring/SKILL.md`.
Link the bundled copy when using the extension from a clone:

```sh
mkdir -p ~/.omp/agent/skills/workflow-authoring
ln -s ~/src/omp-ultracode/skills/workflow-authoring/SKILL.md ~/.omp/agent/skills/workflow-authoring/SKILL.md
```

Extensions are discovered **at session start** — restart `omp` (or start a new session) after
installing.

Verify:

```
/ultracode status
/workflows list
```

Disable without uninstalling, either way:

```sh
OMP_ULTRACODE_DISABLED=1 omp      # kill switch for this process
```

```yaml
# ~/.omp/agent/config.yml
disabledExtensions:
  - extension-module:ultracode
```

## Tool input

`workflow({ script | name | scriptPath, args?, resumeFromRunId? })` — `scriptPath` takes precedence;
`name` resolves from `.omp/workflows/`, `.claude/workflows/`, or `<agent-dir>/workflows/`. `args` is
exposed verbatim to the script. `script` (or the file) must be plain JavaScript, not TypeScript.

`swarm({ action, repo?, id?, interval?, limit?, guidance? })` — `action` is one of `start`, `list`,
`stats`, `stop`, `remove`, `poll`. Same operations as `/swarm`.

## Swarm cost and stats

`/swarm stats [id|owner/repo]` (or `swarm({ action: "stats" })`) reports per swarm:

- polls, triaged / failed counts, triage agents, average triage duration
- tokens: total, input, output, cache read, cache write
- cost: USD when the model defines per-token prices; on a zero-rate custom model the tokens are
  real but cost reads `$0 (unpriced model)` — add a `cost:` block to the model in `models.yml` to
  price it
- per-issue rows: priority, title, tokens, duration, labels, duplicate flag, summary, next step

The swarm chip in the status line shows running swarms, triaged count and total tokens; it is
purple while any swarm runs and clears when none does (stopped swarms keep their history in
`/swarm list` and `/swarm stats`).

## Limits

- Agent concurrency: `min(16, max(2, CPUs - 2))`; excess queue.
- Lifetimes: 1000 agents per run; 1000 items per `parallel()`/`pipeline()` call.
- Result > 4 MB rejected; a single `agent()` value > 4 MB throws.
- `Date.now()`, `Math.random()`, and argless `new Date()` throw (would break resume). No fs/Node API.

## Files

| File | Role |
|---|---|
| `index.ts` | Extension entry: `workflow` tool, `/ultracode`, `/workflows`, notices, status lifecycle |
| `runtime.ts` | Host-agnostic script engine: vm sandbox, `agent/pipeline/parallel/phase/log/budget/workflow`, caps, journal |
| `host.ts` | Bridges workflow agents to OMP's structured subagent runtime; run dirs and budget |
| `prompts.ts` | Tool description, authoring reference, notices, subagent instruction |
| `status.ts` | Status-line chip and statusLine `status`-segment weave |
| `autocomplete.ts` | `/ultracode` popup icon override |
| `swarm.ts` | Persistent issue-swarm state, persistence, GH parsing, triage prompt, usage stats, chip formatting |
| `swarm-control.ts` | omp bridge: background poller jobs, `gh` fetching, triage subagent runs, `/swarm` controller |
| `workflows.ts` | Saved-workflow lookup |
| `skills/workflow-authoring/` | The workflow-authoring skill |
| `test/run.ts` | Offline test suite (fake host) |

## Test

```sh
BUN_BE_BUN=1 omp test/run.ts
```

`bun` is not on the PATH on every machine — `BUN_BE_BUN=1 omp` runs with the Bun embedded in OMP.
The suite is offline: the workflow host is a fake; covers meta parsing, pipeline/parallel
semantics, caps, budget gate, nested workflow, resume journal, fingerprints, the status chip and
weave, the autocomplete icon override, and the swarm module (repo/interval parsing, GH JSON,
issue selection, usage roll-up, persistence, chip, formatters, triage prompt, controller
stop/remove/list).

## License

MIT
