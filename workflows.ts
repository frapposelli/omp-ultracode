// Saved workflow lookup: project `.omp/workflows/`, project `.claude/workflows/`, and the active
// profile's agent dir `workflows/`. Shared by the `workflow` tool's `name` input and by
// `workflow()` calls inside a script.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";

/** Directories searched for saved workflows, project first, then the active agent dir. */
export function savedWorkflowRoots(ctx: ExtensionContext): string[] {
	const agentDir = process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".omp", "agent");
	return [
		path.join(ctx.cwd, ".omp", "workflows"),
		path.join(ctx.cwd, ".claude", "workflows"),
		path.join(agentDir, "workflows"),
	];
}

/** Resolve a workflow name to its script text and path, or undefined when no root holds it. */
export function loadSavedWorkflowScript(ctx: ExtensionContext, name: string): { script: string; path: string } | undefined {
	for (const root of savedWorkflowRoots(ctx)) {
		for (const candidate of [name, `${name}.js`, `${name}.mjs`]) {
			const file = path.join(root, candidate);
			try {
				return { script: fs.readFileSync(file, "utf8"), path: file };
			} catch {
				// next candidate
			}
		}
	}
	return undefined;
}
