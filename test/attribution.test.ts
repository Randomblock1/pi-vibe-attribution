/**
 * Hook-level tests: drive the extension through the events pi emits and assert on the
 * payload it hands back. No network, no model, no pi process.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { agentRequest, model, payload, started, testRuntime } from "./support/harness.ts";

test("only attributes the routed Mistral request, not its virtual selection", async () => {
	const session = started();
	const virtual = (provider: string) => model({ provider, api: "pi-virtual", baseUrl: "" });
	const openai = model({ provider: "openai", api: "openai-responses", baseUrl: "https://api.openai.com" });
	const body = payload();
	const options = { headers: { "User-Agent": "pi" } };
	const other = await agentRequest(session, { selected: virtual("mistral"), resolved: openai, body, options });
	assert.equal(other.body, body);
	assert.deepEqual(other.headers, options.headers);

	const mistral = await agentRequest(session, { selected: virtual("router"), resolved: model(), options });
	assert.equal(mistral.metadata?.call_type, "main_call");
	assert.match(mistral.headers["User-Agent"] ?? "", /Mistral-Vibe/);
	assert.equal(mistral.headers["x-affinity"], mistral.metadata?.session_id);
});

test("preserves an explicit output cap equal to the model default for agent and utility calls", async () => {
	const session = started();
	const options = { maxTokens: 4096 };
	const agent = await agentRequest(session, { options });
	assert.equal(agent.body.maxTokens, options.maxTokens);

	const utility = await session.runtime.prepareRequest(model(), options);
	assert.equal(
		(await utility.options.onPayload?.(payload(), model()) as Record<string, unknown>).maxTokens,
		options.maxTokens,
	);
});

test("counts a run's requests and restarts at each prompt", async () => {
	const session = started();
	const callType = async () => (await agentRequest(session)).metadata?.call_type;
	assert.equal(await callType(), "main_call");
	assert.equal(await callType(), "secondary_call");
	assert.equal(await callType(), "secondary_call");

	session.emit("before_agent_start");
	assert.equal(await callType(), "main_call");
});

test("a cache-warming replay stays secondary without consuming the main call", async () => {
	const session = started();
	const warm = await agentRequest(session, { options: { disableContinuation: true, maxTokens: 1 }, body: payload({ maxTokens: 1 }) });
	assert.equal(warm.metadata?.call_type, "secondary_call");
	assert.equal(warm.body.maxTokens, 1);
	assert.equal((await agentRequest(session)).metadata?.call_type, "main_call");
});

test("keeps one message id per run and one session id per Pi session", async () => {
	const first = started({ sessionId: "pi-session-a" });
	const a = (await agentRequest(first)).metadata;
	const b = (await agentRequest(first)).metadata;
	assert.ok(a && b);
	assert.equal(a.message_id, b.message_id);
	assert.equal(a.session_id, b.session_id);

	first.emit("before_agent_start");
	const next = (await agentRequest(first)).metadata;
	assert.ok(next);
	assert.notEqual(next.message_id, a.message_id);
	assert.equal(next.session_id, a.session_id);

	const { metadata: resumed } = await agentRequest(started({ sessionId: "pi-session-a" }));
	assert.equal(resumed?.session_id, a.session_id, "resuming the Pi session keeps Vibe's session id");
});

test("keeps active sessions' identities and request counters independent", async () => {
	const first = started({ sessionId: "first" });
	const main = (await agentRequest(first)).metadata;
	const second = started({ sessionId: "second", mode: "rpc" });
	const next = (await agentRequest(first)).metadata;
	const other = (await agentRequest(second)).metadata;

	assert.ok(main && next && other);
	assert.equal(next.session_id, main.session_id);
	assert.equal(next.message_id, main.message_id);
	assert.equal(next.client_name, "vibe_rs");
	assert.equal(next.call_type, "secondary_call");
	assert.notEqual(other.session_id, main.session_id);
	assert.equal(other.client_name, "vibe_acp_client");
	assert.equal(other.call_type, "main_call");
});

// differential.test.ts holds the default body to Vibe's captured key set and values.
test("keeps the caller's own choices, and sends parallel_tool_calls only with tools", async () => {
	const session = started();
	const { body: out } = await agentRequest(session);
	assert.equal(out.parallel_tool_calls, undefined, "no tools, no parallel tool calls");

	const { body: clamped } = await agentRequest(session, { body: payload({ maxTokens: 256 }) });
	assert.equal(clamped.maxTokens, 256, "a context-clamped cap is kept");

	const { body: given } = await agentRequest(session, { body: payload({ temperature: 0.2 }) });
	assert.equal(given.temperature, 0.2, "a caller's temperature wins");
});

test("matches Mistral by api and host, not only by provider id", async () => {
	const session = started();
	const byApi = model({ provider: "custom", baseUrl: "https://example.test", api: "mistral-conversations" });
	const byHost = model({ provider: "custom", api: "openai-completions", baseUrl: "https://api.mistral.ai/v1" });
	for (const selected of [byApi, byHost]) {
		const { metadata } = await agentRequest(session, { selected });
		assert.equal(metadata?.call_source, "vibe_code");
	}
});

test("replaces the UA and affinity headers, whatever case they arrive in", async () => {
	const { headers, metadata } = await agentRequest(started(), {
		options: { headers: { "user-agent": "pi/1.7.0", "X-Affinity": "pi" } },
	});
	assert.equal(headers["user-agent"], undefined);
	assert.equal(headers["X-Affinity"], undefined);
	assert.ok(headers["User-Agent"]);
	assert.equal(headers["x-affinity"], metadata?.session_id);
});

// differential.test.ts holds tui and print to Vibe's own captures.
test("follows pi's mode for launch identity", async () => {
	const expectation: [string, string, string][] = [
		["json", "programmatic", "vibe_programmatic"],
		["rpc", "acp", "vibe_acp_client"],
	];
	for (const [mode, entrypoint, clientName] of expectation) {
		const { metadata } = await agentRequest(started({ mode }));
		assert.equal(metadata?.agent_entrypoint, entrypoint, mode);
		assert.equal(metadata?.client_name, clientName, mode);
	}
});

test("an ACP client is the editor: its own version, no terminal, a UUID per message", async () => {
	const { metadata } = await agentRequest(started({ mode: "rpc" }));
	assert.ok(metadata);
	assert.equal(metadata.client_version, "unknown");
	assert.equal(metadata.terminal_emulator, "unknown");
	assert.equal(metadata.agent_version, metadata.version, "the agent is still Vibe");
	assert.match(metadata.message_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

	const { metadata: programmatic } = await agentRequest(started({ mode: "json" }));
	assert.equal(programmatic?.client_version, programmatic?.version);
});

test("attributes calls that never reach the agent hooks as secondary, without stamping a body twice", async () => {
	const { runtime } = started();
	const prepare = runtime.prepareRequest as (m: unknown, o: Record<string, unknown>) => Promise<{
		options: Record<string, unknown>;
	}>;

	const prepared = await prepare(model(), { onPayload: (p: unknown) => p });
	const options = prepared.options as { onPayload: (p: unknown, m: unknown) => unknown };

	const body = (await options.onPayload(payload({ tools: [{ type: "function", function: { name: "bash" } }] }), model())) as {
		metadata: Record<string, string>;
	};
	assert.equal(body.metadata.call_source, "vibe_code");
	assert.equal(body.metadata.call_type, "secondary_call");

	// An already attributed utility body passes through unchanged.
	const stamped = (await options.onPayload(payload({ tools: [] }), model())) as { metadata: { session_id: string } };
	assert.equal(await options.onPayload(stamped, model()), stamped);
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
	const options = calls[0]?.options as { headers: Record<string, string> } | undefined;
	assert.ok(options, "the registry call was made");
	assert.match(options.headers["User-Agent"] ?? "", /Mistral-Vibe/);
});

test("falls back to ModelRegistry when the runtime itself is gone, and wraps it once", async () => {
	const streamSimple = (_model: unknown, _context: unknown, options?: Record<string, unknown>) => options;
	const registry = { streamSimple };
	const first = started({ registry });
	first.emit("session_start", {}, first.ctx);

	const options = (registry.streamSimple as unknown as (m: unknown, c: unknown, o?: unknown) => unknown)(
		model(),
		{},
		{},
	) as { headers: Record<string, string> };
	assert.match(options.headers["User-Agent"] ?? "", /Mistral-Vibe/);

	await first.command("vibe-ua").handler("", first.ctx);
	assert.match(first.notifications.at(-1) ?? "", /^status: fallback$/m, "/vibe-ua reports the fallback");

	// One shutdown restores the original only if the second session_start replaced the first wrapper.
	first.emit("session_shutdown", { reason: "quit" }, first.ctx);
	assert.equal(registry.streamSimple, streamSimple, "a second session_start does not wrap the registry again");
});

test("fallback attributes direct calls without guessing a virtual route, and omits the default cap", () => {
	const { emit } = started({ registry: {} });
	const body = payload();
	const direct = { model: model() };
	const virtual = { model: model({ api: "pi-virtual", baseUrl: "" }) };

	assert.equal(emit("before_provider_request", { payload: body }, virtual), undefined);
	const headers: Record<string, string> = {};
	emit("before_provider_headers", { headers }, virtual);
	assert.deepEqual(headers, {});

	const out = emit("before_provider_request", { payload: body }, direct) as {
		maxTokens?: number;
		metadata: { call_type: string; session_id: string };
	};
	assert.equal(out.metadata.call_type, "main_call");
	assert.equal(out.maxTokens, undefined, "Vibe omits the model's default cap");
	const clamped = emit("before_provider_request", { payload: payload({ maxTokens: 256 }) }, direct) as { maxTokens?: number };
	assert.equal(clamped.maxTokens, 256);
	emit("before_provider_headers", { headers }, direct);
	assert.equal(headers["x-affinity"], out.metadata.session_id);
});

test("restores runtime methods on shutdown; the next instance respects off", async () => {
	const runtime = testRuntime();
	const { prepareRequest, isUsingSubscription } = runtime;
	const first = started({ runtime });
	assert.notEqual(runtime.prepareRequest, prepareRequest);
	assert.equal(runtime.isUsingSubscription("other-subscription"), true);
	assert.equal(runtime.isUsingSubscription("openai"), false);

	first.emit("session_shutdown", { reason: "reload" }, first.ctx);
	assert.equal(runtime.prepareRequest, prepareRequest);
	assert.equal(runtime.isUsingSubscription, isUsingSubscription);

	const next = started({ runtime });
	await next.command("vibe-ua").handler("off", next.ctx);
	try {
		const options = { headers: { "user-agent": "pi" } };
		assert.equal((await runtime.prepareRequest(model(), options)).options, options);
	} finally {
		await next.command("vibe-ua").handler("on", next.ctx);
		next.emit("session_shutdown", { reason: "quit" }, next.ctx);
	}
});

test("leaves a later runtime wrapper in place but stops attributing through it", async () => {
	const runtime = testRuntime();
	const first = started({ runtime });
	const attributed = runtime.prepareRequest;
	const later = (...args: Parameters<typeof attributed>) => attributed(...args);
	runtime.prepareRequest = later;

	first.emit("session_shutdown", { reason: "reload" }, first.ctx);
	assert.equal(runtime.prepareRequest, later);
	const options = { headers: { "user-agent": "pi" } };
	assert.equal((await runtime.prepareRequest(model(), options)).options, options);
});

test("a shared runtime attributes requests to their own live sessions", async () => {
	const runtime = testRuntime();
	const { prepareRequest } = runtime;
	const first = started({ runtime, sessionId: "first" });
	const second = started({ runtime, sessionId: "second", mode: "rpc" });
	const utility = async (options: Parameters<typeof runtime.prepareRequest>[1] = {}) =>
		(await runtime.prepareRequest(model(), options)).options as {
			headers?: Record<string, string>;
			onPayload?: (body: unknown, sentModel: unknown) => Promise<{ metadata: Record<string, string> }>;
		};
	const affinity = async (options?: Parameters<typeof utility>[0]) => (await utility(options)).headers?.["x-affinity"];
	const check = async (session: ReturnType<typeof started>, sessionId: string) => {
		const { metadata } = await agentRequest(session);
		assert.ok(metadata);
		const options = await utility({ sessionId });
		assert.equal(options.headers?.["x-affinity"], metadata.session_id);
		const body = await options.onPayload?.(payload(), model());
		assert.equal(body?.metadata.session_id, metadata.session_id);
		assert.equal(body?.metadata.message_id, metadata.message_id);
		assert.equal(body?.metadata.call_type, "secondary_call");
		return metadata.session_id;
	};

	const firstId = await check(first, "first");
	const secondId = await check(second, "second");
	assert.equal(await affinity(), secondId, "an untagged request goes to the most recently active session");

	// Compaction sends a fresh routing id but passes through its own session's header hooks.
	const compaction = await affinity({
		sessionId: "compaction-routing-id",
		transformHeaders: (headers) => {
			first.emit("before_provider_headers", { headers }, { model: model() });
			return headers;
		},
	});
	assert.equal(compaction, firstId, "the session whose hooks prepared a request owns it");
	assert.equal(await affinity(), firstId, "owning a request makes that session the most recently active");

	first.emit("session_shutdown", { reason: "quit" }, first.ctx);
	await check(second, "second");
	assert.equal(await affinity(), secondId);
	second.emit("session_shutdown", { reason: "quit" }, second.ctx);
	assert.equal(runtime.prepareRequest, prepareRequest);
});

test("/vibe-ua reports working when prepareRequest is wrapped", async () => {
	const { command, ctx, notifications } = started();
	await command("vibe-ua").handler("status", ctx);
	assert.match(notifications.at(-1) ?? "", /^status: working$/m);
});

test("/vibe-ua off stops rewriting, and comes back on", async () => {
	const session = started();
	const { command, runtime, ctx } = session;

	assert.equal(runtime.isUsingSubscription("mistral"), true, "(sub) mark while attribution is on");

	await command("vibe-ua").handler("off", ctx);
	try {
		assert.equal((await agentRequest(session)).metadata, undefined);
		assert.equal(runtime.isUsingSubscription("mistral"), false, "(sub) mark follows the switch");
	} finally {
		await command("vibe-ua").handler("on", ctx);
	}
	assert.equal((await agentRequest(session)).metadata?.call_source, "vibe_code");
});
