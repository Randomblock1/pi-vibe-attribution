/**
 * Hook-level tests: drive the extension through the events pi emits and assert on the
 * payload it hands back. No network, no model, no pi process.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { model, payload, started } from "./support/harness.ts";

test("attributes the agent loop with Vibe's metadata", () => {
	const { emit } = started();
	const out = emit("before_provider_request", { payload: payload() }, { model: model() }) as {
		metadata: Record<string, string>;
	};

	assert.equal(out.metadata.call_source, "vibe_code");
	assert.equal(out.metadata.host_kind, "local");
	assert.equal(out.metadata.call_type, "main_call");
	assert.equal(out.metadata.agent_entrypoint, "cli");
	assert.equal(out.metadata.client_name, "vibe_rs");
	assert.equal(out.metadata.version, out.metadata.agent_version);
	assert.equal(out.metadata.client_version, out.metadata.agent_version);
	assert.match(out.metadata.session_id, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
	// Vibe's Rust clients mint user message ids as `rs-<epoch nanos in hex>`.
	assert.match(out.metadata.message_id, /^rs-[0-9a-f]+$/);
});

test("counts a run's requests and restarts at each prompt", () => {
	const { emit } = started();
	const callType = () =>
		(emit("before_provider_request", { payload: payload() }, { model: model() }) as { metadata: { call_type: string } })
			.metadata.call_type;

	assert.equal(callType(), "main_call");
	assert.equal(callType(), "secondary_call");
	assert.equal(callType(), "secondary_call");

	emit("before_agent_start");
	assert.equal(callType(), "main_call");
});

test("keeps one message id per run and one session id per session", () => {
	const first = started({ sessionId: "pi-session-a" });
	const stamp = () =>
		first.emit("before_provider_request", { payload: payload() }, { model: model() }) as {
			metadata: { message_id: string; session_id: string };
		};

	const a = stamp().metadata;
	const b = stamp().metadata;
	assert.equal(a.message_id, b.message_id);
	assert.equal(a.session_id, b.session_id);

	first.emit("before_agent_start");
	assert.notEqual(stamp().metadata.message_id, a.message_id);
	assert.equal(stamp().metadata.session_id, a.session_id);

	const other = started({ sessionId: "pi-session-b" });
	const c = other.emit("before_provider_request", { payload: payload() }, { model: model() }) as {
		metadata: { session_id: string };
	};
	assert.notEqual(c.metadata.session_id, a.session_id);
});

test("sends Vibe's body shape", () => {
	const { emit } = started();
	const out = emit("before_provider_request", { payload: payload() }, { model: model() }) as Record<string, unknown>;

	assert.equal(out.promptCacheKey, undefined, "pi-ai's cache key is pi's brand");
	assert.equal(out.temperature, 1, "Vibe always sends a temperature");
	assert.equal(out.maxTokens, undefined, "an unpinned cap is the model's own maximum");
	assert.equal(out.parallel_tool_calls, undefined, "no tools, no parallel tool calls");

	const withTools = emit(
		"before_provider_request",
		{ payload: payload({ tools: [{ type: "function", function: { name: "bash" } }] }) },
		{ model: model() },
	) as Record<string, unknown>;
	assert.equal(withTools.parallel_tool_calls, true);

	const pinned = emit("before_provider_request", { payload: payload({ maxTokens: 256 }) }, { model: model() }) as Record<
		string,
		unknown
	>;
	assert.equal(pinned.maxTokens, 256, "a caller's own cap is kept");

	const given = emit("before_provider_request", { payload: payload({ temperature: 0.2 }) }, { model: model() }) as Record<
		string,
		unknown
	>;
	assert.equal(given.temperature, 0.2, "a caller's temperature wins");
});

test("leaves other providers alone", () => {
	const { emit } = started();
	const openai = model({ provider: "openai", api: "openai-responses", baseUrl: "https://api.openai.com" });
	assert.equal(emit("before_provider_request", { payload: payload() }, { model: openai }), undefined);
	const headers = { "user-agent": "pi/1" };
	emit("before_provider_headers", { headers }, { model: openai });
	assert.deepEqual(headers, { "user-agent": "pi/1" });
});

test("matches Mistral by api and host, not only by provider id", () => {
	const { emit } = started();
	const byApi = model({ provider: "custom", baseUrl: "https://example.test", api: "mistral-conversations" });
	const byHost = model({ provider: "custom", api: "openai-completions", baseUrl: "https://api.mistral.ai/v1" });
	for (const m of [byApi, byHost]) {
		const out = emit("before_provider_request", { payload: payload() }, { model: m }) as {
			metadata: Record<string, string>;
		};
		assert.equal(out.metadata.call_source, "vibe_code");
	}
});

test("replaces the UA and affinity headers, whatever case they arrive in", () => {
	const { emit } = started();
	const headers: Record<string, string> = { "user-agent": "pi/1.7.0", "x-affinity": "pi" };
	emit("before_provider_headers", { headers }, { model: model() });

	assert.equal(headers["user-agent"], undefined);
	assert.match(headers["User-Agent"] ?? "", /^mistral-client-python\/Mistral-Vibe\/3\.\d+\.\d+$/);
	assert.match(headers["x-affinity"] ?? "", /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
});

test("follows pi's mode for launch identity", () => {
	const expectation: [string, string, string][] = [
		["tui", "cli", "vibe_rs"],
		["print", "programmatic", "vibe_programmatic"],
		["json", "programmatic", "vibe_programmatic"],
		["rpc", "acp", "vibe_acp"],
	];
	for (const [mode, entrypoint, clientName] of expectation) {
		const { emit } = started({ mode });
		const out = emit("before_provider_request", { payload: payload() }, { model: model() }) as {
			metadata: Record<string, string>;
		};
		assert.equal(out.metadata.agent_entrypoint, entrypoint, mode);
		assert.equal(out.metadata.client_name, clientName, mode);
	}
});

test("attributes calls that never reach the agent hooks", async () => {
	const { runtime } = started();
	const prepare = runtime.prepareRequest as (m: unknown, o: Record<string, unknown>) => Promise<{
		options: Record<string, unknown>;
	}>;

	const prepared = await prepare(model(), { headers: { "user-agent": "pi/1" }, onPayload: (p: unknown) => p });
	const options = prepared.options as {
		headers: Record<string, string>;
		onPayload: (p: unknown, m: unknown) => unknown;
	};
	assert.match(options.headers["User-Agent"] ?? "", /Mistral-Vibe/);
	assert.ok(options.headers["x-affinity"]);

	const body = (await options.onPayload(payload({ tools: [{ type: "function", function: { name: "bash" } }] }), model())) as {
		metadata: Record<string, string>;
	};
	assert.equal(body.metadata.call_source, "vibe_code");
	assert.equal(body.metadata.call_type, "secondary_call");

	// A body the agent hook already stamped is not stamped twice.
	const stamped = (await options.onPayload(payload({ tools: [] }), model())) as { metadata: { session_id: string } };
	const again = (await options.onPayload(stamped, model())) as { metadata: { session_id: string } };
	assert.equal(again.metadata.session_id, stamped.metadata.session_id);
});

test("falls back to ModelRegistry when prepareRequest is gone", async () => {
	const calls: { options?: Record<string, unknown> }[] = [];
	const registry = {
		runtime: { isUsingSubscription: () => false },
		streamSimple: (_model: unknown, _context: unknown, options?: Record<string, unknown>) => {
			calls.push({ options });
			return { result: async () => ({}) };
		},
	};
	const { notifications } = started({ registry });

	assert.ok(notifications.some((message) => message.includes("ModelRegistry")), "the fallback says so once");

	(registry.streamSimple as unknown as (m: unknown, c: unknown, o?: unknown) => unknown)(model(), {}, { maxTokens: 32 });
	const options = calls[0]?.options as { headers: Record<string, string>; onPayload: unknown } | undefined;
	assert.ok(options, "the registry call was made");
	assert.match(options.headers["User-Agent"] ?? "", /Mistral-Vibe/);
	assert.equal(typeof options.onPayload, "function");
});

test("falls back to ModelRegistry when the runtime itself is gone, and wraps it once", async () => {
	let calls = 0;
	const registry = {
		streamSimple: (_model: unknown, _context: unknown, options?: Record<string, unknown>) => {
			calls += 1;
			return options;
		},
	};
	const first = started({ registry });
	first.emit("session_start", {}, first.ctx);

	const options = (registry.streamSimple as unknown as (m: unknown, c: unknown, o?: unknown) => unknown)(
		model(),
		{},
		{},
	) as { headers: Record<string, string> };
	assert.equal(calls, 1, "a second session_start does not wrap the registry again");
	assert.match(options.headers["User-Agent"] ?? "", /Mistral-Vibe/);

	await first.command("vibe-ua").handler("", first.ctx);
	assert.match(first.notifications.at(-1) ?? "", /^status: fallback$/m, "/vibe-ua reports the fallback");
});

test("/vibe-ua reports working when prepareRequest is wrapped", async () => {
	const { command, ctx, notifications } = started();
	await command("vibe-ua").handler("status", ctx);
	assert.match(notifications.at(-1) ?? "", /^status: working$/m);
});

test("/vibe-ua off stops rewriting, and comes back on", async () => {
	const { emit, command, runtime, ctx } = started();

	assert.equal(runtime.isUsingSubscription("mistral"), true, "(sub) mark while attribution is on");

	await command("vibe-ua").handler("off", ctx);
	assert.equal(emit("before_provider_request", { payload: payload() }, { model: model() }), undefined);
	assert.equal(runtime.isUsingSubscription("mistral"), false, "(sub) mark follows the switch");

	await command("vibe-ua").handler("on", ctx);
	const out = emit("before_provider_request", { payload: payload() }, { model: model() }) as {
		metadata: Record<string, string>;
	};
	assert.equal(out.metadata.call_source, "vibe_code");
});
