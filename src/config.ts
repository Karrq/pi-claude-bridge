// User-facing extension config. Loaded once at extension registration from
// the global agent dir (getAgentDir(), e.g. ~/.pi/agent/claude-bridge.json).
// There is no project config: a cloned repo could otherwise point the bridge at
// its own Claude Code executable or turn on metered billing. A missing or
// unparseable file is ignored (error to console.error, empty object returned)
// so the extension always starts.

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync } from "fs";
import { join } from "path";

export interface Config {
	/** Removed: AskClaude is its own package. Read only to warn whoever still has it enabled. */
	askClaude?: { enabled?: boolean };
	webSearch?: {
		enabled?: boolean;
		name?: string;
		label?: string;
		description?: string;
		// Model that executes the search. Defaults to "haiku" — its only job is
		// calling the WebSearch tool once, so a small model is cheap and sufficient.
		model?: string;
	};
	/** Low-level Claude Agent SDK plumbing. Most users won't need these. */
	provider?: {
		strictMcpConfig?: boolean;
		autoMemoryEnabled?: boolean;
		pathToClaudeCodeExecutable?: string;
		// Subscription plan tier. Setting to "max" enables Opus 4.6 at 1M context;
		// newer models get 1M on every plan.
		plan?: "pro" | "max";
		// Set to true to opt into metered 1M context usage ("extra usage" in
		// Anthropic billing). Enables Sonnet 4.6 [1m] on every plan and Opus 4.6
		// [1m] on Pro.
		longContextExtraUsage?: boolean;
		// Model ids (e.g. "claude-future-9") whose declared 1M context Claude Code
		// does not actually serve; pins them to the bare id at 200K.
		forceTwoHundredK?: string[];
		// Claude Code's own preset goes in front of pi's prompt, with pi's whole prompt
		// as its append. On by default (unset or "claude_code"); false or null turns it
		// off, making pi's prompt the whole system prompt. Any other value is a startup
		// error. Loaded config holds "claude_code" when on and omits the key when off.
		systemPromptPreset?: "claude_code" | false | null;
	};
	/** Prompt-cache warming past pi's 30-minute native window (see warm-scheduler.ts). */
	cacheWarming?: {
		/** Master switch. Default false. */
		enabled?: boolean;
		/** Keep refreshing for this long after the last real turn. Default 360. */
		windowMinutes?: number;
		/** Refresh cadence, in minutes. Must stay under the 60-minute 1h cache TTL.
		 *  Default 54 (90% of the TTL, matching pi's own margin). */
		refreshMinutes?: number;
		/** Skip warming below this prompt size (tokens). Default 50000. */
		minPromptTokens?: number;
		/** Estimated chance a real turn returns within the TTL; drives the
		 *  expected-savings gate. Default 0.3. */
		continuationProbability?: number;
		/** Minimum expected dollar savings per refresh. Default 0.05. */
		minExpectedSavings?: number;
		/** Hard cap on refreshes per window, a quota guard. Default 8. */
		maxReplays?: number;
		/** Notify on each successful refresh (a toast with the window's run count)
		 *  and record a `claude-bridge:cache-warm` session entry. Default true. */
		notify?: boolean;
	};
}

function tryParseJson(path: string): Partial<Config> {
	if (!existsSync(path)) return {};
	try {
		return JSON.parse(readFileSync(path, "utf-8"));
	} catch (e) {
		console.error(`claude-bridge: failed to parse ${path}: ${e}`);
		return {};
	}
}

export function claudeCodeSettings(provider: Config["provider"] = {}): { autoMemoryEnabled: boolean } {
	return { autoMemoryEnabled: provider.autoMemoryEnabled ?? false };
}

export function globalConfigPath(): string {
	return join(getAgentDir(), "claude-bridge.json");
}

export function loadConfig(): Config {
	const global = tryParseJson(globalConfigPath());
	const preset = global.provider?.systemPromptPreset as unknown;
	if (preset !== undefined && preset !== null && preset !== false && preset !== "claude_code") {
		throw new Error(`claude-bridge: provider.systemPromptPreset must be "claude_code" or unset (on), or false/null (off), got ${JSON.stringify(preset)}`);
	}
	// Normalize unset to "claude_code" and false/null to absent so each state hashes one way.
	const provider = { ...global.provider };
	if (preset === undefined || preset === "claude_code") provider.systemPromptPreset = "claude_code";
	else delete provider.systemPromptPreset;
	return { askClaude: global.askClaude, provider, webSearch: global.webSearch, cacheWarming: global.cacheWarming };
}
