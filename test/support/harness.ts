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

export function context(
	over: { sessionId?: string; mode?: string; runtime?: unknown; registry?: unknown } = {},
) {
	const notifications: string[] = [];
	const runtime = over.runtime ?? {
		isUsingSubscription: () => false,
		prepareRequest: async (m: unknown, o: Record<string, unknown> | undefined) => ({
			provider: {},
			model: m,
			options: o ?? {},
		}),
	};
	const modelRegistry = over.registry ?? { runtime };
	return {
		ctx: {
			sessionManager: { getSessionId: () => over.sessionId ?? "pi-session" },
			modelRegistry,
			mode: over.mode ?? "tui",
			ui: { notify: (message: string) => notifications.push(message) },
		},
		notifications,
		runtime: runtime as { isUsingSubscription: (id: string) => boolean; prepareRequest?: unknown },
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
