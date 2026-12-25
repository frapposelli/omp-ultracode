// The `/ultracode` slash-command popup icon. omp gives every extension command the shared
// `cmd.extension` glyph (the puzzle piece), with no per-command icon option on registerCommand.
// An autocomplete-provider factory wraps the composer's provider and rewrites the icon of the
// `ultracode` completion item only. Pure module; the provider type is structural so it loads
// without omp.

/** The glyph shown beside `/ultracode` in the slash-command popup. */
export const ULTRACODE_COMMAND_ICON = "🐙";

/** One slash-command completion item (the slice this module reads/rewrites). */
export interface CommandCompletionItem {
	value: string;
	icon?: string;
	[key: string]: unknown;
}

/** A completion result as returned by the composer provider. */
export interface CommandCompletionResult {
	items: CommandCompletionItem[];
	prefix: string;
}

/** The provider methods this factory intercepts; everything else is delegated untouched. */
export interface CompletionProviderLike {
	getSuggestions(...args: unknown[]): unknown;
	applyCompletion(...args: unknown[]): unknown;
	trySyncSlashCompletion?(textBeforeCursor: string): CommandCompletionResult | null;
	trySyncMidPromptSlashCompletion?(lines: string[], line: number, col: number): CommandCompletionResult | null;
	[key: string]: unknown;
}

/** Rewrite the icon of the `ultracode` command row in a completion result. */
export function withUltracodeIcon<T extends CommandCompletionResult | null | undefined>(result: T): T {
	if (!result || !Array.isArray(result.items)) return result;
	let changed = false;
	const items = result.items.map(item => {
		if (item?.value !== "ultracode" || item.icon === ULTRACODE_COMMAND_ICON) return item;
		changed = true;
		return { ...item, icon: ULTRACODE_COMMAND_ICON };
	});
	return changed ? ({ ...result, items } as T) : result;
}

/** Wrap a composer autocomplete provider so only the `ultracode` row gets its own icon. */
export function withUltracodeCommandIcon<T extends CompletionProviderLike>(base: T): T {
	return new Proxy(base, {
		get(target, prop, receiver) {
			if (prop === "trySyncSlashCompletion" && typeof target.trySyncSlashCompletion === "function") {
				const fn = target.trySyncSlashCompletion;
				return (textBeforeCursor: string) => withUltracodeIcon(fn.call(target, textBeforeCursor) ?? null);
			}
			if (
				prop === "trySyncMidPromptSlashCompletion" &&
				typeof target.trySyncMidPromptSlashCompletion === "function"
			) {
				const fn = target.trySyncMidPromptSlashCompletion;
				return (lines: string[], line: number, col: number) => withUltracodeIcon(fn.call(target, lines, line, col) ?? null);
			}
			if (prop === "getSuggestions") {
				return async (...args: unknown[]) => {
					const result = await (target.getSuggestions as (...a: unknown[]) => Promise<CommandCompletionResult | null>)(...args);
					return withUltracodeIcon(result);
				};
			}
			const value = Reflect.get(target, prop, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}
