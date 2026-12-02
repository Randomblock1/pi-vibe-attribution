/**
 * Mistral Vibe attribution: makes pi's Mistral requests carry the metadata and
 * headers the Vibe CLI sends, which is what moves billing to the Vibe plan. The
 * README covers what is sent and why; references below point at Vibe's sources.
 *
 * Three entry points, because no single one sees every request:
 *
 *   before_provider_headers  UA + x-affinity for the agent loop
 *   before_provider_request  metadata for the agent loop; only it can tell a run's
 *                            first request (`main_call`) from the ones after it
 *   prepareRequest wrapper   everything else (compaction, the cache warmer, other
 *                            extensions' `streamSimple` calls), as `secondary_call`
 *
 * pi runs the agent's own `before_provider_request` inside the `onPayload` this
 * wrapper chains onto, so agent-loop bodies are already stamped when it sees them.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import { arch as osArch, homedir, release as osRelease } from "node:os";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/** Track `vibe/__init__.py` of the release being attributed against. */
const DEFAULT_VIBE_VERSION = "3.2.0";

/** Vibe's `backend == "mistral"` branch prefixes the stock SDK product onto the UA. */
const SDK_PRODUCT = "mistral-client-python";

const PLATFORM_IDS: Record<string, string> = { win32: "windows", darwin: "darwin", linux: "linux" };

/**
 * Vibe's session id shape (`harness/.../_session_id.py`): hyphenated 8-4-4-4-12.
 * UUID-shaped but not a v4 UUID — no version or variant nibble, which `randomUUID()`
 * would set.
 */
function hyphenate(hex: string): string {
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Vibe keeps one id per session, across resume, so derive it from Pi's session id (which
 * is stable the same way) instead of randomizing per process.
 */
function deriveSessionId(piSessionId: string): string {
	return hyphenate(createHash("sha256").update(`vibe-attribution:${piSessionId}`).digest("hex"));
}

const OS_VERSION_SOURCES: Record<string, [path: string, patterns: RegExp[]]> = {
	darwin: [
		"/System/Library/CoreServices/SystemVersion.plist",
		[/<key>ProductVersion<\/key>\s*<string>([^<]+)<\/string>/],
	],
	linux: ["/etc/os-release", [/^VERSION_ID="?([^"\n]+)"?/m, /^VERSION="?([^"\n]+)"?/m]],
};

/** `get_platform_version()`: the product version (macOS `mac_ver()`), not the kernel. */
function osVersion(): string {
	const source = OS_VERSION_SOURCES[process.platform];
	if (source) {
		try {
			const text = readFileSync(source[0], "utf8");
			for (const pattern of source[1]) {
				const match = pattern.exec(text);
				if (match) return match[1].trim();
			}
		} catch {}
	}
	return osRelease();
}

const TERM_PROGRAM_IDS: Record<string, string> = {
	apple_terminal: "apple_terminal",
	"iterm.app": "iterm2",
	wezterm: "wezterm",
	ghostty: "ghostty",
	alacritty: "alacritty",
	kitty: "kitty",
	hyper: "hyper",
};

/** Terminals that announce themselves only through an environment variable. */
const TERM_MARKERS: [variable: string, id: string][] = [
	["WEZTERM_PANE", "wezterm"],
	["GHOSTTY_RESOURCES_DIR", "ghostty"],
	["KITTY_WINDOW_ID", "kitty"],
	["ALACRITTY_SOCKET", "alacritty"],
	["ALACRITTY_LOG", "alacritty"],
	["WT_SESSION", "windows_terminal"],
	["WT_PROFILE_ID", "windows_terminal"],
];

/** Port of `cli-rust/src/terminal_detect.rs`, the source of `ClientInfo.terminalEmulator`. */
function terminalEmulator(): string {
	const env = process.env;
	const program = (env.TERM_PROGRAM ?? "").toLowerCase();
	if (program === "vscode") {
		const fork = ["VSCODE_GIT_ASKPASS_NODE", "VSCODE_GIT_ASKPASS_MAIN", "VSCODE_IPC_HOOK_CLI", "VSCODE_NLS_CONFIG"];
		if (fork.some((name) => (env[name] ?? "").toLowerCase().includes("cursor"))) return "cursor";
		return (env.TERM_PROGRAM_VERSION ?? "").toLowerCase().endsWith("-insider") ? "vscode_insiders" : "vscode";
	}
	if (TERM_PROGRAM_IDS[program]) return TERM_PROGRAM_IDS[program];
	for (const [variable, id] of TERM_MARKERS) if (env[variable]) return id;
	if ((env.TERMINAL_EMULATOR ?? "").toLowerCase().includes("jetbrains")) return "jetbrains";
	return "unknown";
}

const OS_VERSION = osVersion();
const TERMINAL_EMULATOR = terminalEmulator();

type RequestModel = Pick<Model<string>, "id" | "provider" | "api" | "baseUrl" | "maxTokens">;

/** Pi's run modes; declared locally, the package does not re-export the type. */
type Mode = "tui" | "rpc" | "json" | "print";

/**
 * How Vibe's own client of each kind describes itself (`ClientInfo` in
 * cli-rust/src/startup/mod.rs and headless/session.rs, entrypoint in acp/entrypoint.py).
 */
type LaunchIdentity = { entrypoint: string; clientName: string };

const LAUNCH_IDENTITIES: Record<Mode, LaunchIdentity> = {
	tui: { entrypoint: "cli", clientName: "vibe_rs" },
	print: { entrypoint: "programmatic", clientName: "vibe_programmatic" },
	json: { entrypoint: "programmatic", clientName: "vibe_programmatic" },
	rpc: { entrypoint: "acp", clientName: "vibe_acp" },
};

type PreparedRequest = {
	provider?: unknown;
	model?: RequestModel;
	options?: Record<string, unknown>;
};

type Body = Record<string, unknown>;

/** `inactive` until a session starts; `fallback` when only `ModelRegistry` is wrapped. */
type Status = "inactive" | "working" | "fallback";

const state = {
	/** Live switch behind `/vibe-ua on|off`; every path reads it on each request. */
	enabled: true,
	sessionId: hyphenate(randomBytes(16).toString("hex")),
	/** One id per user run, reset on `before_agent_start`. */
	messageId: newMessageId(LAUNCH_IDENTITIES.tui),
	/** Requests served in the current run: the first is `main_call`. */
	requestIndex: 0,
	launch: LAUNCH_IDENTITIES.tui,
	/** Which interception path the last session got; see `patchRuntime`. */
	status: "inactive" as Status,
};

function isRecord(value: unknown): value is Body {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hostOf(baseUrl: string | undefined): string {
	if (!baseUrl) return "";
	try {
		return new URL(baseUrl).hostname.toLowerCase();
	} catch {
		return "";
	}
}

/** A Mistral API in fact, not just by provider id: a custom provider can point at it too. */
function isMistral(model: RequestModel): boolean {
	return (
		model.provider === "mistral" ||
		model.api === "mistral-conversations" ||
		/(^|\.)mistral\.ai$/.test(hostOf(model.baseUrl))
	);
}

/** The one check every entry point makes before touching a request. */
function shouldAttribute(model: RequestModel | undefined): model is RequestModel {
	return state.enabled && !!model && isMistral(model);
}

function vibeVersion(): string {
	return process.env.PI_VIBE_VERSION?.trim() || DEFAULT_VIBE_VERSION;
}

function userAgent(): string {
	return `${SDK_PRODUCT}/Mistral-Vibe/${vibeVersion()}`;
}

/** Header records are plain objects, so a differently-cased key would survive as a duplicate. */
function setHeader(headers: Record<string, string | null>, name: string, value: string): void {
	for (const key of Object.keys(headers)) {
		if (key.toLowerCase() === name.toLowerCase()) delete headers[key];
	}
	headers[name] = value;
}

/**
 * The headers Vibe sends, set in place. `x-affinity` carries the session id, which is
 * what Vibe routes prompt-cache affinity on (`request_headers()`); pi only sets it for
 * models that declare prompt caching, so fill or replace it to keep it consistent
 * with `metadata.session_id`.
 */
function setVibeHeaders(headers: Record<string, string | null>): Record<string, string | null> {
	setHeader(headers, "User-Agent", userAgent());
	setHeader(headers, "x-affinity", state.sessionId);
	return headers;
}

/**
 * A turn's user message id, in the shape the client this mode claims sends: the Rust
 * TUI mints `rs-<epoch nanos in hex>`, the headless client sends none and the app
 * server's `user-turn-<turn hex>-<n>` is what the request carries.
 */
function newMessageId(launch: LaunchIdentity): string {
	if (launch.entrypoint === "cli") {
		const nanos = BigInt(Date.now()) * 1_000_000n + (process.hrtime.bigint() % 1_000_000n);
		return `rs-${nanos.toString(16)}`;
	}
	return `user-turn-${randomBytes(16).toString("hex")}-1`;
}

/** Vibe's `TelemetryRequestMetadata`, field for field, for a CLI completion. */
function vibeMetadata(callType: string): Record<string, string> {
	const version = vibeVersion();
	return {
		os: PLATFORM_IDS[process.platform] ?? process.platform,
		arch: osArch(),
		os_version: OS_VERSION,
		version,
		session_id: state.sessionId,
		call_type: callType,
		call_source: "vibe_code",
		host_kind: "local",
		message_id: state.messageId,
		agent_entrypoint: state.launch.entrypoint,
		agent_version: version,
		client_name: state.launch.clientName,
		client_version: version,
		terminal_emulator: TERMINAL_EMULATOR,
	};
}

/** `PI_VIBE_DEBUG=<path>` records one line per attributed request. */
function debug(event: Body): void {
	const target = process.env.PI_VIBE_DEBUG;
	if (!target) return;
	try {
		const file = isAbsolute(target) ? target : join(homedir(), ".pi", "agent", "vibe-attribution.log");
		appendFileSync(file, `${JSON.stringify({ t: Date.now(), ...event })}\n`);
	} catch {}
}

function requestShape(body: Body): Body {
	return {
		tools: Array.isArray(body.tools) ? body.tools.length : 0,
		messages: Array.isArray(body.messages) ? body.messages.length : 0,
	};
}

/** Already stamped by one of the entry points; re-stamping would duplicate the counter. */
function isAttributed(body: Body): boolean {
	return isRecord(body.metadata) && body.metadata.session_id === state.sessionId;
}

/**
 * The chat body with Vibe's metadata and body style: no `promptCacheKey` (pi-ai adds
 * it whenever caching is on, Vibe never sends one), `temperature` always present,
 * `max_tokens` only when the caller pinned something below the model's own cap, and
 * `parallel_tool_calls` when tools are sent.
 */
function attributeBody(body: Body, callType: string, model: RequestModel): Body {
	const out = { ...body };
	delete out.promptCacheKey;
	delete out.prompt_cache_key;
	out.metadata = { ...vibeMetadata(callType), ...(isRecord(body.metadata) ? body.metadata : undefined) };
	if (out.temperature === undefined) out.temperature = 1;
	// The hook sees pi-ai's camelCase body, which it renames on the way out.
	if (model.maxTokens !== undefined && (out.maxTokens === model.maxTokens || out.max_tokens === model.maxTokens)) {
		delete out.maxTokens;
		delete out.max_tokens;
	}
	if (Array.isArray(out.tools) && out.tools.length > 0 && out.parallel_tool_calls === undefined) {
		out.parallel_tool_calls = true;
	}
	return out;
}

function describe(model: RequestModel | undefined): string {
	const current = model
		? `${model.provider}/${model.id} (${isMistral(model) ? "matched" : "not matched"})`
		: "none";
	return [
		`enabled: ${state.enabled ? "yes" : "no"}`,
		`status: ${state.status}`,
		`user agent: ${userAgent()}`,
		`session id: ${state.sessionId}`,
		`current model: ${current}`,
	].join("\n");
}

/**
 * `ModelRuntime` is the funnel every provider call passes through, `prepareRequest`
 * included: the agent's stream, compaction, the cache warmer, and utility calls other
 * extensions make through `ctx.modelRegistry.streamSimple` (e.g. pi-automode's
 * classifier). Wrapping it is the only way to cover calls that never reach the hooks.
 */
type UsageRuntime = {
	isUsingSubscription?: (providerId: string) => boolean;
	prepareRequest?: (model: unknown, options?: Record<string, unknown>) => Promise<PreparedRequest>;
};

/** Runtimes and registries are shared across sessions; patch each once. */
const patched = new WeakSet<object>();

let warnedFallback = false;

export default function (pi: ExtensionAPI) {
	type Payload = (payload: unknown, model: unknown) => unknown;

	/** Every provider call runs its body through the caller's `onPayload` chain, if any. */
	const stampSecondary = (inner: Payload | undefined, model: RequestModel): Payload => {
		return async (payload, sentModel) => {
			const next = typeof inner === "function" ? await inner(payload, sentModel) : undefined;
			const body = next === undefined ? payload : next;
			// Chat-shaped only; the hook already stamped the agent loop's own bodies.
			if (!isRecord(body) || !Array.isArray(body.messages) || isAttributed(body)) return next;
			const attributed = attributeBody(body, "secondary_call", model);
			debug({ event: "utility", model: model.id, ...requestShape(body) });
			return attributed;
		};
	};

	/** Vibe's shaping applied to a plain options object, which both entry points carry. */
	const decorateOptions = (options: Record<string, unknown> | undefined, model: RequestModel): Record<string, unknown> => {
		const current = options ?? {};
		return {
			...current,
			headers: setVibeHeaders({ ...((current.headers as Record<string, string | null> | undefined) ?? {}) }),
			onPayload: stampSecondary(current.onPayload as Payload | undefined, model),
		};
	};

	const decorate = (prepared: PreparedRequest): PreparedRequest =>
		shouldAttribute(prepared.model)
			? { ...prepared, options: decorateOptions(prepared.options, prepared.model) }
			: prepared;

	/**
	 * Fallback when `ModelRuntime.prepareRequest` is gone. Other extensions reach the
	 * model through these `ModelRegistry` methods, so wrapping them keeps utility calls
	 * attributed; compaction and the cache warmer talk to the runtime directly and stay
	 * unattributed, which is why this path warns.
	 */
	const patchRegistry = (ctx: ExtensionContext) => {
		const registry = ctx.modelRegistry as unknown as Record<string, unknown>;
		if (patched.has(registry)) return;
		patched.add(registry);
		for (const name of ["stream", "streamSimple", "complete", "classify"]) {
			const original = registry[name];
			if (typeof original !== "function") continue;
			registry[name] = function (model: unknown, context: unknown, options?: Record<string, unknown>) {
				const target = model as RequestModel | undefined;
				const next = shouldAttribute(target) ? decorateOptions(options, target) : options;
				return (original as (...args: unknown[]) => unknown).call(this, model, context, next);
			};
		}
		if (!warnedFallback) {
			warnedFallback = true;
			ctx.ui.notify(
				"vibe-attribution: pi no longer exposes ModelRuntime.prepareRequest; falling back to ModelRegistry wrappers. Compaction and cache-warming requests stay unattributed.",
				"warning",
			);
		}
	};

	const patchRuntime = (ctx: ExtensionContext) => {
		const runtime = (ctx.modelRegistry as unknown as { runtime?: UsageRuntime }).runtime;
		if (typeof runtime?.prepareRequest !== "function") {
			state.status = "fallback";
			return patchRegistry(ctx);
		}
		state.status = "working";
		if (patched.has(runtime)) return;
		patched.add(runtime);
		const prepare = runtime.prepareRequest.bind(runtime);
		runtime.prepareRequest = async (model, options) => decorate(await prepare(model, options));
		// The footer's `(sub)` cost mark; presentation only, billing follows the metadata.
		if (typeof runtime.isUsingSubscription === "function") {
			const isUsing = runtime.isUsingSubscription.bind(runtime);
			runtime.isUsingSubscription = (providerId: string) =>
				(providerId === "mistral" && state.enabled) || isUsing(providerId);
		}
	};

	pi.on("session_start", (_event, ctx) => {
		const piSessionId = ctx.sessionManager.getSessionId();
		if (piSessionId) state.sessionId = deriveSessionId(piSessionId);
		state.launch = LAUNCH_IDENTITIES[ctx.mode as Mode] ?? LAUNCH_IDENTITIES.tui;
		patchRuntime(ctx);
	});

	pi.on("before_agent_start", () => {
		state.messageId = newMessageId(state.launch);
		state.requestIndex = 0;
	});

	pi.on("before_provider_headers", (event, ctx) => {
		if (shouldAttribute(ctx.model)) setVibeHeaders(event.headers);
	});

	pi.on("before_provider_request", (event, ctx) => {
		const model = ctx.model;
		if (!shouldAttribute(model) || !isRecord(event.payload)) return;
		// Vibe stamps the run's first completion `main_call` and the tool-driven ones
		// after it `secondary_call`; a run's counter is what tells them apart.
		const callType = state.requestIndex === 0 ? "main_call" : "secondary_call";
		state.requestIndex += 1;
		const attributed = attributeBody(event.payload, callType, model);
		debug({ event: "agent", model: model.id, call_type: callType, ...requestShape(event.payload) });
		return attributed;
	});

	pi.registerCommand("vibe-ua", {
		description: "Show or toggle Mistral Vibe attribution (User-Agent + billing metadata)",
		handler: async (args, ctx: ExtensionContext) => {
			const action = args.trim().toLowerCase();
			if (action === "on" || action === "off") {
				state.enabled = action === "on";
			} else if (action && action !== "status") {
				ctx.ui.notify("Usage: /vibe-ua [on|off|status]", "warning");
				return;
			}
			ctx.ui.notify(describe(ctx.model), state.enabled ? "info" : "warning");
		},
	});
}
