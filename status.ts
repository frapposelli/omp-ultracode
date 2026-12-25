// The ultracode chip in omp's status line: a single `ultracode` word, always present, gray when
// off and purple when the session toggle is on. Pure module: the theme is injected at call time so
// theme switches apply on the next render.
//
// Also homes the status-line weave: extension hook statuses (`ctx.ui.setStatus`) only sit inside
// the bar when the `status` segment is part of the active layout. Presets do not include it, so
// the active layout is re-expressed as `custom` with `status` added (after `model`, or right after
// the brand when absent), and the separate footer copy (`showHookStatus`) is turned off. This
// mirrors the autorouter extension's weave so both chips land inline.

/** The slice of omp's Theme the chip uses. */
export interface ChipTheme {
	fg(token: string, text: string): string;
	/** ANSI palette slot 0–15; slot 5 is magenta (purple) in every built-in theme. */
	palette?(slot: number, text: string): string;
}

/**
 * The chip text: always `ultracode`, gray (`dim`) when off, purple (magenta palette slot 5) when
 * on. `thinkingHigh` is the fallback when the theme has no palette accessor; a theme that cannot
 * color it at all yields the plain word.
 */
export function renderUltracodeChip(enabled: boolean, theme: ChipTheme | undefined): string {
	if (!theme) return "ultracode";
	if (!enabled) {
		try {
			return theme.fg("dim", "ultracode");
		} catch {
			return "ultracode";
		}
	}
	try {
		if (typeof theme.palette === "function") return theme.palette(5, "ultracode");
		return theme.fg("thinkingHigh", "ultracode");
	} catch {
		return "ultracode";
	}
}

/** A status-line preset as omp defines it (STATUS_LINE_PRESETS) or as `custom` settings hold it. */
export interface PresetLayout {
	leftSegments: string[];
	rightSegments: string[];
	segmentOptions?: Record<string, Record<string, unknown>>;
}

export type Weave =
	/** Layout to apply (as `custom`). */
	| { kind: "woven"; layout: Required<PresetLayout> }
	/** `status` is already in the layout: nothing to rewrite. */
	| { kind: "present" }
	/** Preset layout unknown (preset table unavailable): leave the bar and its footer row alone. */
	| { kind: "unknown" };

/**
 * The active preset re-expressed as a `custom` layout with the `status` segment right after
 * `model` (end of the left side when there is no model segment). Preset segment options are kept,
 * with the user's own options layered on top. A non-`custom` preset missing from the table is never
 * guessed: the settings' lists are not the preset's lists, so rewriting from them would drop
 * segments.
 */
export function wovenLayout(
	presetName: string,
	presets: Readonly<Record<string, PresetLayout>>,
	user: Required<PresetLayout>,
): Weave {
	const base = presetName === "custom" ? user : presets[presetName];
	if (!base) return { kind: "unknown" };
	if (base.leftSegments.includes("status") || base.rightSegments.includes("status")) return { kind: "present" };
	const at = base.leftSegments.indexOf("model");
	const leftSegments =
		at >= 0 ? [...base.leftSegments.slice(0, at + 1), "status", ...base.leftSegments.slice(at + 1)] : [...base.leftSegments, "status"];
	const segmentOptions: Record<string, Record<string, unknown>> = { ...(base.segmentOptions ?? {}) };
	for (const [seg, opts] of Object.entries(user.segmentOptions)) segmentOptions[seg] = { ...segmentOptions[seg], ...opts };
	return { kind: "woven", layout: { leftSegments, rightSegments: [...base.rightSegments], segmentOptions } };
}

/** Settings handle shape (omp's config registry handle) for the statusLine keys this weave touches. */
interface SettingHandle {
	get(scope: unknown): unknown;
	override(scope: unknown, value: unknown): void;
}

/**
 * Runtime-only statusLine overrides so extension statuses render in the bar's `status` segment
 * rather than a separate footer row. Never persisted. Applied at extension load, before any session
 * event, because the status line reads its layout before events fire.
 */
export async function weaveStatusSegment(pi: { pi?: { settings?: unknown } }): Promise<void> {
	// omp's settings registry and preset table only resolve inside the omp runtime, so they are
	// imported dynamically: this module and its tests also load outside omp.
	let lookup: (id: string) => SettingHandle | undefined;
	let presets: Record<string, PresetLayout> = {};
	try {
		({ lookup } = await import("@oh-my-pi/pi-coding-agent/config/registry"));
	} catch {
		return;
	}
	try {
		({ STATUS_LINE_PRESETS: presets } = await import("@oh-my-pi/pi-coding-agent/modes/view-model/status-line/presets"));
	} catch {
		// Without the preset table, `custom` and the settings' own segment lists still weave correctly.
	}
	const scope = pi.pi?.settings;
	const [preset, left, right, options, hookFooter] = ["preset", "leftSegments", "rightSegments", "segmentOptions", "showHookStatus"].map(k =>
		lookup(`statusLine.${k}`),
	);
	if (!scope || !preset || !left || !right || !options || !hookFooter) return;
	const weave = wovenLayout(String(preset.get(scope)), presets, {
		leftSegments: (left.get(scope) as string[] | undefined) ?? [],
		rightSegments: (right.get(scope) as string[] | undefined) ?? [],
		segmentOptions: (options.get(scope) as Record<string, Record<string, unknown>> | undefined) ?? {},
	});
	// Unknown layout: keep the bar as is, and keep the footer row so the chip stays visible.
	if (weave.kind === "unknown") return;
	if (weave.kind === "woven") {
		left.override(scope, weave.layout.leftSegments);
		right.override(scope, weave.layout.rightSegments);
		options.override(scope, weave.layout.segmentOptions);
		preset.override(scope, "custom");
	}
	// The hook status now renders inline in the `status` segment, so the footer copy goes.
	if (hookFooter.get(scope) !== false) hookFooter.override(scope, false);
}
