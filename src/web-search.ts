// The opt-in WebSearch tool (`webSearch.enabled`): a single-shot Claude Code
// subprocess restricted to CC's own WebSearch tool, for pi sessions on any provider.

import { query, type SettingSource } from "@anthropic-ai/claude-agent-sdk";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { bundledClaudeExecutable, ccChildEnv, errorMessage, resultErrorText } from "./cc-child.js";
import type { Config } from "./config.js";
import { makeCliDebugOptions } from "./debug.js";
import { sessionCwdFor } from "./session-cwd.js";

// Only WebSearch is reachable — no filesystem/exec/skills, no mcpServers.
const WEBSEARCH_ALLOWED_TOOLS = ["WebSearch"];

const WEBSEARCH_SYSTEM_PROMPT = "You are a search executor. Call the WebSearch tool exactly once with the exact query given, then stop. Do not write any other text before or after the tool call. Do not answer from your own knowledge under any circumstances, even if you already know the answer — you must search.";

interface WebSearchOutcome {
	result?: string;
	sources?: string[];
	memoryAnswer?: string;
}

async function performWebSearch(
	searchQuery: string,
	model: string,
	piSessionId: string | undefined,
	claudeExecutable: string | undefined,
	signal?: AbortSignal,
): Promise<WebSearchOutcome> {
	// The pi session's cwd, not the host process's: a host serving many sessions from
	// one process has a single process.cwd() (issue #175, same fix as the provider).
	const cwd = sessionCwdFor(piSessionId);
	const executable = claudeExecutable || bundledClaudeExecutable();

	const sdkQuery = query({
		prompt: `Query: ${searchQuery}`,
		options: {
			cwd,
			env: ccChildEnv(),
			permissionMode: "bypassPermissions",
			tools: WEBSEARCH_ALLOWED_TOOLS,
			skills: [],
			systemPrompt: WEBSEARCH_SYSTEM_PROMPT,
			// User settings as on the isolated path (auth via env/apiKeyHelper, model
			// routing), in safe mode so none of the user's customizations run.
			settingSources: ["user"] as SettingSource[],
			settings: { outputStyle: "default" },
			extraArgs: { "safe-mode": null, "disable-slash-commands": null },
			strictMcpConfig: true,
			persistSession: false,
			// Passed through as-is: Claude Code resolves its own aliases ("haiku") and full ids.
			model,
			...(executable ? { pathToClaudeCodeExecutable: executable } : {}),
			...makeCliDebugOptions("websearch"),
		},
	});

	let wasAborted = false;
	const onAbort = () => {
		wasAborted = true;
		sdkQuery.interrupt().catch(() => { try { sdkQuery.close(); } catch {} });
	};
	if (signal?.aborted) { onAbort(); throw new Error("Aborted"); }
	signal?.addEventListener("abort", onAbort, { once: true });

	try {
		for await (const message of sdkQuery) {
			if (wasAborted) break;
			// CC's WebSearch is a client-side tool, not an API server tool: the search
			// runs inside CC and its output lands as an ordinary tool_result on a
			// user-role message (a string already containing links + a synthesized,
			// cited answer) — not a web_search_tool_result content block on the
			// assistant message, which is how the API's own server-side tool works.
			if (message.type === "user") {
				const blocks = (message as any).message?.content ?? [];
				const toolResult = blocks.find((b: any) => b.type === "tool_result");
				if (toolResult) {
					// Stop as soon as the search lands — no need for the model to spend
					// tokens narrating a second summary of a result that's already one.
					void sdkQuery.interrupt().catch(() => {});
					const content = toolResult.content;
					const text = typeof content === "string"
						? content
						: (content ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n");
					if (toolResult.is_error) throw new Error(`WebSearch failed: ${text}`);
					// CC's synthesized result embeds `Links: [{"title":...,"url":...}, ...]` ahead
					// of its narrative answer — the same links it cites inline in that answer.
					const linksMatch = text.match(/Links: (\[[\s\S]*?\])\n\n/);
					let sources: string[] | undefined;
					if (linksMatch) {
						try {
							sources = (JSON.parse(linksMatch[1]) as Array<{ url: string }>)
								.map((l) => { try { return new URL(l.url).hostname.replace(/^www\./, ""); } catch { return null; } })
								.filter((h): h is string => h !== null);
						} catch {}
					}
					return { result: text, sources };
				}
			}
			if (message.type === "assistant") {
				const blocks = (message as any).message?.content ?? [];
				const textBlock = blocks.find((b: any) => b.type === "text" && b.text?.trim());
				if (textBlock) {
					// Model answered from memory instead of calling the tool — surface the
					// text as a tool error so the caller sees it failed to search and retries.
					return { memoryAnswer: textBlock.text };
				}
			}
			if (message.type === "result") {
				const failure = wasAborted ? undefined : resultErrorText(message);
				if (failure) throw new Error(failure);
			}
		}
		return {};
	} finally {
		signal?.removeEventListener("abort", onAbort);
		sdkQuery.close();
	}
}

export function registerWebSearchTool(pi: ExtensionAPI, conf: NonNullable<Config["webSearch"]>, claudeExecutable: string | undefined): void {
	// Defaults to "haiku": its only job is calling the WebSearch tool once.
	const model = conf.model ?? "haiku";
	const params = Type.Object({
		query: Type.String({ description: "The exact search query to run." }),
	});
	pi.registerTool<typeof params>({
		name: conf.name ?? "WebSearch",
		label: conf.label ?? "Web Search",
		description: conf.description ?? "Search the web. Returns a markdown-formatted answer with inline citation links to the sources used.",
		parameters: params,
		renderCall(args, theme) {
			return new Text(`${theme.fg("mdLink", theme.bold("WebSearch "))}${theme.fg("muted", `"${args.query}"`)}`, 0, 0);
		},
		renderResult(result, { expanded, isPartial }, theme) {
			if (isPartial) return new Text(theme.fg("mdLink", "◉ Searching…"), 0, 0);
			const body = result.content[0]?.type === "text" ? result.content[0].text : "";
			const details = result.details as { error?: boolean; sources?: string[] } | undefined;
			if (details?.error) return new Text(theme.fg("error", body), 0, 0);
			if (!expanded) {
				const unique = [...new Set(details?.sources ?? [])];
				const summary = unique.length
					? `${unique.length} result${unique.length === 1 ? "" : "s"} — ${unique.slice(0, 3).join(", ")}${unique.length > 3 ? ` +${unique.length - 3}` : ""}`
					: "Done";
				return new Text(theme.fg("muted", summary), 0, 0);
			}
			return new Text(theme.fg("toolOutput", body), 0, 0);
		},
		async execute(_id, args, signal, _onUpdate, ctx) {
			try {
				const outcome = await performWebSearch(args.query, model, ctx?.sessionManager?.getSessionId(), claudeExecutable, signal);
				if (outcome.memoryAnswer) {
					return {
						content: [{ type: "text" as const, text: `Error: search was not executed — the model answered from memory instead of calling WebSearch: ${outcome.memoryAnswer}` }],
						details: { error: true },
					};
				}
				if (!outcome.result) {
					return {
						content: [{ type: "text" as const, text: "Error: no search was executed and no answer was returned." }],
						details: { error: true },
					};
				}
				return {
					content: [{ type: "text" as const, text: outcome.result }],
					details: { sources: outcome.sources },
				};
			} catch (err) {
				return {
					content: [{ type: "text" as const, text: `Error: ${errorMessage(err)}` }],
					details: { error: true },
				};
			}
		},
	});
}
