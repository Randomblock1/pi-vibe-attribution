/**
 * Drives the extension the way pi does, without pi: handlers are registered onto a
 * fake `ExtensionAPI` and invoked with the event and context pi would supply.
 */

import assert from "node:assert/strict";
import extension from "../../extensions/vibe-attribution.ts";

export type Handler = (event: unknown, ctx: unknown) => unknown;

export function load() {
	const handlers = new Map<string, Handler>();
	const commands = new Map<string, { handler: Handler }>();
	(extension as unknown as (pi: unknown) => void)({
		on(name: string, handler: Handler) {
			handlers.set(name, handler);
		},
		registerCommand(name: string, def: { handler: Handler }) {
			commands.set(name, def);
		},
	});
	return {
		emit(name: string, event: Record<string, unknown> = {}, ctx: Record<string, unknown> = {}) {
			const handler = handlers.get(name);
			assert.ok(handler, `no handler for ${name}`);
			return handler(event, ctx);
		},
		command(name: string) {
			const command = commands.get(name);
			assert.ok(command, `no command for ${name}`);
			return command;
		},
	};
}

export function model(over: Record<string, unknown> = {}) {
	return {
		id: "mistral-small-latest",
		provider: "mistral",
		api: "mistral-conversations",
		baseUrl: "https://api.mistral.ai",
		maxTokens: 4096,
		...over,
	};
}

/** The pre-wire body: pi-ai builds camelCase and renames on the way out. */
export function payload(over: Record<string, unknown> = {}) {
	return {
		model: "mistral-small-latest",
		messages: [{ role: "user", content: "hi" }],
		maxTokens: 4096,
		promptCacheKey: "cache-1",
		...over,
	};
}

type TestBody = Record<string, unknown>;
type TestModel = ReturnType<typeof model>;
type TestHeaders = Record<string, string>;
type TestOptions = Record<string, unknown> & {
	headers?: TestHeaders;
	onPayload?: (body: TestBody, sentModel: TestModel) => unknown;
	transformHeaders?: (headers: TestHeaders) => TestHeaders;
};

/** The bits of ModelRuntime.prepareRequest this extension relies on. */
export function testRuntime() {
	return {
		isUsingSubscription: (provider: string) => provider === "other-subscription",
		prepareRequest: async (m: TestModel, options: TestOptions = {}) => {
			const { transformHeaders, ...rest } = options;
			return {
				model: m,
				options: transformHeaders ? { ...rest, headers: transformHeaders(rest.headers ?? {}) } : options,
			};
		},
	};
}

export function context(
	over: { sessionId?: string; mode?: string; runtime?: unknown; registry?: unknown } = {},
) {
	const notifications: string[] = [];
	const runtime = over.runtime ?? testRuntime();
	const modelRegistry = over.registry ?? { runtime };
	return {
		ctx: {
			sessionManager: { getSessionId: () => over.sessionId ?? "pi-session" },
			modelRegistry,
			mode: over.mode ?? "tui",
			ui: { notify: (message: string) => notifications.push(message) },
		},
		notifications,
		runtime: runtime as ReturnType<typeof testRuntime>,
		modelRegistry: modelRegistry as Record<string, unknown>,
	};
}

/** A loaded extension with a session already started and a run already begun. */
export function started(options: Parameters<typeof context>[0] = {}) {
	const api = load();
	const c = context(options);
	api.emit("session_start", {}, c.ctx);
	api.emit("before_agent_start");
	return { ...api, ...c };
}

/** Pi's payload/header hooks see the selection, but the runtime sends the resolved model. */
export async function agentRequest(
	session: ReturnType<typeof started>,
	{ selected = model(), resolved = selected, body = payload(), options = {} }: {
		selected?: TestModel;
		resolved?: TestModel;
		body?: TestBody;
		options?: TestOptions;
	} = {},
) {
	const prepared = await session.runtime.prepareRequest(resolved, {
		sessionId: session.ctx.sessionManager.getSessionId(),
		...options,
		transformHeaders: (headers) => {
			session.emit("before_provider_headers", { headers }, { model: selected });
			return headers;
		},
		onPayload: (payload) => session.emit("before_provider_request", { payload }, { model: selected }),
	});
	const out = (await prepared.options.onPayload?.(body, resolved) ?? body) as TestBody;
	return { body: out, headers: prepared.options.headers ?? {}, metadata: out.metadata as Record<string, string> | undefined };
}
