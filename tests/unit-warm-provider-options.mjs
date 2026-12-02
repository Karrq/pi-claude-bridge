/**
 * The provider path and the cache-warming probe build their Claude Code options
 * from one builder (buildProviderQueryOptions). A probe whose request differs
 * from the last real turn's rewrites the prompt cache instead of reading it, so
 * these pin both the builder's shape and the parity between a real turn's
 * options and the probe built from that turn's snapshot.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import activate, { __test, buildProviderExtraArgs, buildProviderQueryOptions, warmSnapshotKey } from "../src/index.js";
import { buildReplayMcpServers, runWarmReplay } from "../src/warm-replay.js";

const base = { cwd: "/tmp/proj", env: { MARKER: "1" }, cliModel: "claude-sonnet-5-5" };

describe("buildProviderQueryOptions", () => {
	it("holds the provider path's fixed request fields", () => {
		const options = buildProviderQueryOptions({ ...base, systemPrompt: "PI PROMPT", systemPromptPreset: "claude_code" });
		assert.equal(options.cwd, "/tmp/proj");
		assert.deepEqual(options.env, { MARKER: "1" });
		assert.equal(options.permissionMode, "bypassPermissions");
		assert.equal(options.includePartialMessages, true);
		assert.deepEqual(options.tools, [], "tools stays empty; tool schemas come from mcpServers");
		assert.deepEqual(options.settingSources, ["user"]);
		assert.deepEqual(options.settings, {
			autoMemoryEnabled: false,
			claudeMdExcludes: ["**/CLAUDE.md", "**/AGENTS.md", "**/.claude/rules/**"],
			includeGitInstructions: false,
			outputStyle: "default",
		});
		assert.deepEqual(options.systemPrompt, { type: "preset", preset: "claude_code", append: "PI PROMPT" });
		assert.equal(options.model, "claude-sonnet-5-5");
		assert.equal(options.strictMcpConfig, true);
		for (const key of ["resume", "effort", "thinking", "mcpServers", "forkSession", "persistSession", "maxTurns", "sessionId"]) {
			assert.equal(options[key], undefined, `${key} absent when not requested`);
		}
	});

	it("sends pi's prompt as the whole system prompt when the preset is off", () => {
		const options = buildProviderQueryOptions({ ...base, systemPrompt: "you are a summarizer" });
		assert.equal(options.systemPrompt, "you are a summarizer");
	});

	it("carries effort, thinking, tools and the resumed session", () => {
		const mcpServers = { pi: { type: "sdk", name: "pi", instance: {} } };
		const options = buildProviderQueryOptions({
			...base, effort: "high", thinking: { type: "adaptive" }, mcpServers, resumeSessionId: "cc-session-1",
		});
		assert.equal(options.resume, "cc-session-1");
		assert.equal(options.effort, "high");
		assert.deepEqual(options.thinking, { type: "adaptive" });
		assert.equal(options.mcpServers, mcpServers);
		assert.equal(options.extraArgs["thinking-display"], "summarized");
	});
});

describe("buildProviderExtraArgs", () => {
	it("always asks Claude Code to replay user messages", () => {
		assert.deepEqual(buildProviderExtraArgs(undefined), { "replay-user-messages": null });
	});

	it("asks for summarized thinking only when an effort level is sent", () => {
		assert.deepEqual(buildProviderExtraArgs("high"), { "replay-user-messages": null, "thinking-display": "summarized" });
	});
});

describe("warmSnapshotKey", () => {
	it("separates session and model so one session can hold several windows", () => {
		assert.notEqual(warmSnapshotKey("pi-1", "claude-opus-5"), warmSnapshotKey("pi-1", "claude-sonnet-5-5"));
		assert.notEqual(warmSnapshotKey("pi-1", "claude-opus-5"), warmSnapshotKey("pi-2", "claude-opus-5"));
	});
});

// Keys a probe legitimately sets differently from the real turn: session
// placement, process plumbing, debug output and the probe's own isolation.
const PLACEMENT_KEYS = new Set([
	"env", "mcpServers", "resume", "sessionId", "forkSession", "resumeSessionAt", "persistSession", "maxTurns",
	"spawnClaudeCodeProcess", "debug", "debugFile", "stderr",
]);
const requestFields = (options) => Object.fromEntries(Object.entries(options).filter(([key]) => !PLACEMENT_KEYS.has(key)));

describe("warm probe parity", () => {
	it("sends the request the real turn sent, resumed from the session it left behind", async (t) => {
		const SESSION = "pi-warm-parity";
		let providerConfig;
		activate({ on: () => {}, registerProvider: (_name, config) => { providerConfig = config; } });
		t.after(() => { __test.setQuery(null); __test.resetSharedSession(SESSION); });

		const launches = [];
		const stub = ({ options }) => {
			launches.push(options);
			const gen = (async function* () {
				yield { type: "system", subtype: "init", session_id: options.sessionId ?? options.resume };
				yield { type: "result", subtype: "success", is_error: false, result: "ok", usage: { input_tokens: 1, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 0 } };
			})();
			gen.interrupt = async () => {};
			gen.close = () => {};
			return gen;
		};
		__test.setQuery(stub);

		const model = providerConfig.models.find((m) => m.reasoning) ?? providerConfig.models[0];
		const tool = { name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } };
		await providerConfig.streamSimple(model, {
			systemPrompt: "PI PROMPT",
			messages: [{ role: "user", content: "hi", timestamp: 0 }],
			tools: [tool],
		}, { sessionId: SESSION, reasoning: "high" }).result();

		const snapshot = __test.getWarmSnapshot(SESSION, model.id);
		assert.ok(snapshot, "the real turn recorded a snapshot");
		const real = launches.at(-1);
		assert.equal(snapshot.ccSessionId, real.sessionId ?? real.resume, "the snapshot names the session the turn wrote");

		const usage = await runWarmReplay({ snapshot, mcpServers: buildReplayMcpServers(snapshot.mcpTools), queryFn: stub });
		assert.deepEqual(usage, { cacheRead: 90_000, cacheWrite: 0, cacheWrite1h: 0 });
		const probe = launches.at(-1);

		assert.deepEqual(requestFields(probe), requestFields(real));
		assert.deepEqual(Object.keys(probe.mcpServers), Object.keys(real.mcpServers), "same tool servers");
		assert.equal(probe.resume, snapshot.ccSessionId);
		assert.equal(probe.forkSession, true, "the probe forks rather than continuing the real session");
		assert.equal(probe.persistSession, false, "the probe writes no session file");
		assert.equal(probe.maxTurns, 1);
	});
});
