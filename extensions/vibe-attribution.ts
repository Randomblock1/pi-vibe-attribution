/**
 * Mistral Vibe attribution: makes pi's Mistral requests carry the metadata and
 * headers the Vibe CLI sends, which is what moves billing to the Vibe plan. The
 * README covers what is sent and why; references below point at Vibe's sources.
 *
 * The prepareRequest wrapper decorates the resolved model's headers and onPayload.
 * The agent's before_provider_request hook runs inside that callback and identifies
 * agent-loop calls. Compaction, cache warming and utility calls are secondary.
 * The public hooks also cover direct agent calls when prepareRequest is unavailable.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import { AsyncLocalStorage } from "node:async_hooks";
import { arch as osArch, homedir, machine as osMachine, release as osRelease } from "node:os";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/** Track `vibe/__init__.py` of the release being attributed against. */
const DEFAULT_VIBE_VERSION = "3.2.3";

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

/**
 * Vibe's `platform.machine().lower()`: the system's name for the CPU (`x86_64`, `aarch64`,
 * `amd64` on Windows), which is not Node's `os.arch()` (`x64`, `arm64`).
 */
function machineArch(): string {
	if (process.platform === "win32") {
		const reported = process.env.PROCESSOR_ARCHITEW6432 || process.env.PROCESSOR_ARCHITECTURE;
		if (reported) return reported.toLowerCase();
		return osArch() === "x64" ? "amd64" : osArch();
	}
	return osMachine().toLowerCase();
}

const OS_RELEASE_PATTERNS = [/^VERSION_ID=["']?([^"'\n]+)["']?/m, /^VERSION=["']?([^"'\n]+)["']?/m];

/** Each platform's sources in the order Vibe reads them; the first file that exists is the one used. */
const OS_VERSION_SOURCES: Record<string, [paths: string[], patterns: RegExp[]]> = {
	darwin: [
		["/System/Library/CoreServices/SystemVersion.plist"],
		[/<key>ProductVersion<\/key>\s*<string>([^<]+)<\/string>/],
	],
	linux: [["/etc/os-release", "/usr/lib/os-release"], OS_RELEASE_PATTERNS],
};

/** `get_platform_version()`: the product version (macOS `mac_ver()`), not the kernel. */
function osVersion(): string {
	const [paths, patterns] = OS_VERSION_SOURCES[process.platform] ?? [[], []];
	for (const path of paths) {
		let text: string;
		try {
			text = readFileSync(path, "utf8");
		} catch {
			continue;
		}
		for (const pattern of patterns) {
			const match = pattern.exec(text);
			if (match) return match[1].trim();
		}
		break;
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

const ARCH = machineArch();
const OS_VERSION = osVersion();
const TERMINAL_EMULATOR = terminalEmulator();

type RequestModel = Pick<Model<string>, "id" | "provider" | "api" | "baseUrl" | "maxTokens">;

/** Pi's run modes; declared locally, the package does not re-export the type. */
type Mode = "tui" | "rpc" | "json" | "print";

/**
 * How the client of each kind describes itself to Vibe's app server (`ClientInfo` in
 * cli-rust/src/startup/initialize.rs and headless/session.rs, `_client_descriptor` in
 * acp/agent.py). Vibe's own clients report Vibe's version and their terminal. An ACP client
 * is an editor: Vibe forwards the name and version it gave, and these are the placeholders
 * for one that gave none.
 */
type LaunchIdentity = {
	entrypoint: string;
	clientName: string;
	/** The client's own version, when it is not Vibe's. */
	clientVersion?: string;
	/** False for a client that reports no terminal, which Vibe sends as `unknown`. */
	terminal: boolean;
};

const PROGRAMMATIC: LaunchIdentity = { entrypoint: "programmatic", clientName: "vibe_programmatic", terminal: true };

const LAUNCH_IDENTITIES: Record<Mode, LaunchIdentity> = {
	tui: { entrypoint: "cli", clientName: "vibe_rs", terminal: true },
	print: PROGRAMMATIC,
	json: PROGRAMMATIC,
	rpc: { entrypoint: "acp", clientName: "vibe_acp_client", clientVersion: "unknown", terminal: false },
};

type PreparedRequest = {
	provider?: unknown;
	model?: RequestModel;
	options?: Record<string, unknown>;
};

type Body = Record<string, unknown>;

type SessionIdentity = {
	sessionId: string;
	messageId: string;
	requestIndex: number;
	launch: LaunchIdentity;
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
	if (model.api === "pi-virtual") return false;
	return (
		model.provider === "mistral" ||
		model.api === "mistral-conversations" ||
		/(^|\.)mistral\.ai$/.test(hostOf(model.baseUrl))
	);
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
function setVibeHeaders(headers: Record<string, string | null>, sessionId: string): Record<string, string | null> {
	setHeader(headers, "User-Agent", userAgent());
	setHeader(headers, "x-affinity", sessionId);
	return headers;
}

/**
 * A turn's user message id, in the shape the client this mode claims sends: the Rust
 * TUI mints `rs-<epoch nanos in hex>`, the ACP agent a UUID, and the headless client sends
 * none, so its requests carry the app server's `user-turn-<turn hex>-<n>`.
 */
function newMessageId(launch: LaunchIdentity): string {
	if (launch.entrypoint === "cli") {
		const nanos = BigInt(Date.now()) * 1_000_000n + (process.hrtime.bigint() % 1_000_000n);
		return `rs-${nanos.toString(16)}`;
	}
	if (launch.entrypoint === "acp") return randomUUID();
	return `user-turn-${randomBytes(16).toString("hex")}-1`;
}

/**
 * Vibe's `TelemetryRequestMetadata` as it is serialized: every value a string, keys in the
 * model's field order (the base model's, then the request's).
 */
function vibeMetadata(session: SessionIdentity, callType: string): Record<string, string> {
	const version = vibeVersion();
	const { launch } = session;
	return {
		agent_entrypoint: launch.entrypoint,
		agent_version: version,
		client_name: launch.clientName,
		client_version: launch.clientVersion ?? version,
		os: PLATFORM_IDS[process.platform] ?? process.platform,
		arch: ARCH,
		os_version: OS_VERSION,
		version,
		terminal_emulator: launch.terminal ? TERMINAL_EMULATOR : "unknown",
		session_id: session.sessionId,
		call_type: callType,
		call_source: "vibe_code",
		host_kind: "local",
		message_id: session.messageId,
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

/** A payload the caller already attributed doesn't need the secondary stamp. */
function isAttributed(body: Body, sessionId: string): boolean {
	return isRecord(body.metadata) && body.metadata.session_id === sessionId;
}

/**
 * The chat body with Vibe's metadata and body style: no `promptCacheKey` (pi-ai adds
 * it whenever caching is on, Vibe never sends one), `temperature` always present,
 * no synthesized model-default cap, and
 * `parallel_tool_calls` when tools are sent.
 */
function attributeBody(
	body: Body,
	model: RequestModel,
	session: SessionIdentity,
	agent: boolean,
	omitDefaultCap: boolean,
): Body {
	const callType = agent && session.requestIndex++ === 0 ? "main_call" : "secondary_call";
	const out = { ...body };
	delete out.promptCacheKey;
	delete out.prompt_cache_key;
	out.metadata = { ...vibeMetadata(session, callType), ...(isRecord(body.metadata) ? body.metadata : undefined) };
	if (out.temperature === undefined) out.temperature = 1;
	// A context-clamped cap is still meaningful, even when not explicitly configured.
	if (omitDefaultCap) {
		if (out.maxTokens === model.maxTokens) delete out.maxTokens;
		if (out.max_tokens === model.maxTokens) delete out.max_tokens;
	}
	if (Array.isArray(out.tools) && out.tools.length > 0 && out.parallel_tool_calls === undefined) {
		out.parallel_tool_calls = true;
	}
	debug({ event: agent ? "agent" : "utility", model: model.id, call_type: callType, ...requestShape(body) });
	return out;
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

type RuntimeSession = {
	piSessionId: string;
	decorate: (prepared: PreparedRequest) => PreparedRequest;
};

type RuntimePatch = {
	/** Live sessions on this runtime, least recently active first. */
	sessions: Set<RuntimeSession>;
	restore: () => void;
};

/** Filled by the owning session's `before_provider_headers` hook while a request is prepared. */
type Claim = { owner?: RuntimeSession };

type ProcessState = {
	version: number;
	enabled: boolean;
	claims: AsyncLocalStorage<Claim>;
	patches: WeakMap<UsageRuntime, RuntimePatch>;
};

/**
 * Pi re-evaluates the extension on reload, including after an upgrade, so the switch and
 * the per-runtime patches live on `globalThis`, shared by every loaded instance. Bump the
 * version whenever `ProcessState` changes shape. A new version starts fresh and keeps only
 * the on/off switch. That is safe because an instance detaches its patches on
 * `session_shutdown`, which Pi emits before reloading.
 */
const PROCESS_KEY = Symbol.for("pi-vibe-attribution");
const PROCESS_STATE_VERSION = 1;
const processState = ((): ProcessState => {
	const global = globalThis as typeof globalThis & { [PROCESS_KEY]?: { version?: unknown; enabled?: unknown } };
	const previous = global[PROCESS_KEY];
	if (previous?.version === PROCESS_STATE_VERSION) return previous as ProcessState;
	const state: ProcessState = {
		version: PROCESS_STATE_VERSION,
		enabled: typeof previous?.enabled === "boolean" ? previous.enabled : true,
		claims: new AsyncLocalStorage(),
		patches: new WeakMap(),
	};
	global[PROCESS_KEY] = state;
	return state;
})();

/**
 * The session a request belongs to. The session whose hooks prepared it is certain; Pi
 * sends its agent loop, compaction and cache warmer through those hooks. Otherwise use
 * the session it is tagged with, or the most recently active one, so that every Mistral
 * request is attributed to some session even when the owner is ambiguous.
 */
function ownerOf(sessions: Set<RuntimeSession>, claimed: RuntimeSession | undefined, piSessionId: unknown) {
	const owner = (claimed && sessions.has(claimed) ? claimed : undefined)
		?? [...sessions].find((session) => session.piSessionId === piSessionId);
	if (!owner) return [...sessions].at(-1);
	sessions.delete(owner);
	sessions.add(owner);
	return owner;
}

/** Restore the method without overwriting another extension's later patch. */
function replaceMethod<T extends object, K extends keyof T>(target: T, name: K, replacement: T[K]): () => void {
	const original = target[name];
	const own = Object.hasOwn(target, name);
	target[name] = replacement;
	return () => {
		if (target[name] !== replacement) return;
		if (own) target[name] = original;
		else delete target[name];
	};
}

function attachRuntime(
	runtime: UsageRuntime,
	prepare: NonNullable<UsageRuntime["prepareRequest"]>,
	session: RuntimeSession,
): () => void {
	let patch = processState.patches.get(runtime);
	if (!patch) {
		const sessions = new Set<RuntimeSession>();
		const restorePrepare = replaceMethod(runtime, "prepareRequest", async (model, options) => {
			const claim: Claim = {};
			const prepared = await processState.claims.run(claim, () => prepare.call(runtime, model, options));
			const owner = ownerOf(sessions, claim.owner, options?.sessionId);
			return owner ? owner.decorate(prepared) : prepared;
		});
		const isUsing = runtime.isUsingSubscription;
		// The footer's `(sub)` cost mark; presentation only, billing follows the metadata.
		const restoreSubscription = typeof isUsing === "function"
			? replaceMethod(runtime, "isUsingSubscription", (providerId) =>
				(providerId === "mistral" && processState.enabled && sessions.size > 0) || isUsing.call(runtime, providerId))
			: undefined;
		patch = {
			sessions,
			restore: () => {
				restorePrepare();
				restoreSubscription?.();
			},
		};
		processState.patches.set(runtime, patch);
	}
	const { sessions, restore } = patch;
	sessions.add(session);
	return () => {
		if (sessions.delete(session) && sessions.size === 0) {
			restore();
			processState.patches.delete(runtime);
		}
	};
}

let warnedFallback = false;

export default function (pi: ExtensionAPI) {
	type Payload = (payload: unknown, model: unknown) => unknown;
	let session: SessionIdentity | undefined;
	let runtimeSession: RuntimeSession | undefined;
	let detach: (() => void) | undefined;
	let status: "inactive" | "working" | "fallback" = "inactive";
	const origin = new AsyncLocalStorage<{ identity: SessionIdentity; agent: boolean }>();

	const shouldAttribute = (model: RequestModel | undefined): model is RequestModel =>
		processState.enabled && !!model && isMistral(model);

	/** Vibe's shaping applied to a plain options object, which both entry points carry. */
	const decorateOptions = (
		options: Record<string, unknown> | undefined,
		model: RequestModel,
		identity: SessionIdentity,
	): Record<string, unknown> => {
		const current = options ?? {};
		const headers = { ...(current.headers as Record<string, string | null> | undefined) };
		const inner = current.onPayload as Payload | undefined;
		const omitDefaultCap = current.maxTokens === undefined;
		const onPayload: Payload = async (payload, sentModel) => {
			const request = { identity, agent: false };
			const next = typeof inner === "function" ? await origin.run(request, inner, payload, sentModel) : undefined;
			const body = next === undefined ? payload : next;
			// The cache warmer replays the agent's callback with continuation disabled.
			const agent = request.agent && current.disableContinuation !== true;
			if (!isRecord(body) || !Array.isArray(body.messages)
				|| (!agent && isAttributed(body, identity.sessionId))) return next;
			return attributeBody(body, model, identity, agent, omitDefaultCap);
		};
		return {
			...current,
			headers: setVibeHeaders(headers, identity.sessionId),
			onPayload,
		};
	};

	/**
	 * Fallback when `ModelRuntime.prepareRequest` is gone. Other extensions reach the
	 * model through these `ModelRegistry` methods, so wrapping them keeps utility calls
	 * attributed; compaction and the cache warmer talk to the runtime directly and stay
	 * unattributed, which is why this path warns.
	 */
	const patchRegistry = (ctx: ExtensionContext, identity: SessionIdentity) => {
		const registry = ctx.modelRegistry as unknown as Record<string, unknown>;
		const restore: (() => void)[] = [];
		for (const name of ["stream", "streamSimple", "complete", "classify"]) {
			const original = registry[name];
			if (typeof original !== "function") continue;
			const wrap = function (this: unknown, model: unknown, context: unknown, options?: Record<string, unknown>) {
				const target = model as RequestModel | undefined;
				const next = session === identity && shouldAttribute(target) ? decorateOptions(options, target, identity) : options;
				return (original as (...args: unknown[]) => unknown).call(this, model, context, next);
			};
			restore.push(replaceMethod(registry, name, wrap));
		}
		if (!warnedFallback) {
			warnedFallback = true;
			ctx.ui.notify(
				"vibe-attribution: pi no longer exposes ModelRuntime.prepareRequest; falling back to hooks and ModelRegistry wrappers. Routed, compaction, and cache-warming requests may stay unattributed.",
				"warning",
			);
		}
		return () => restore.forEach((method) => method());
	};

	const stop = () => {
		detach?.();
		detach = undefined;
		session = undefined;
		runtimeSession = undefined;
		status = "inactive";
	};

	pi.on("session_start", (_event, ctx) => {
		stop();
		const piSessionId = ctx.sessionManager.getSessionId();
		const launch = LAUNCH_IDENTITIES[ctx.mode as Mode] ?? LAUNCH_IDENTITIES.tui;
		const identity = {
			sessionId: piSessionId ? deriveSessionId(piSessionId) : hyphenate(randomBytes(16).toString("hex")),
			messageId: newMessageId(launch),
			requestIndex: 0,
			launch,
		};
		session = identity;
		const runtime = (ctx.modelRegistry as unknown as { runtime?: UsageRuntime }).runtime;
		if (typeof runtime?.prepareRequest !== "function") {
			status = "fallback";
			detach = patchRegistry(ctx, identity);
			return;
		}
		runtimeSession = {
			piSessionId,
			decorate: (prepared) => shouldAttribute(prepared.model)
				? { ...prepared, options: decorateOptions(prepared.options, prepared.model, identity) }
				: prepared,
		};
		detach = attachRuntime(runtime, runtime.prepareRequest, runtimeSession);
		status = "working";
	});

	pi.on("session_shutdown", stop);

	pi.on("before_agent_start", () => {
		if (!session) return;
		session.messageId = newMessageId(session.launch);
		session.requestIndex = 0;
	});

	pi.on("before_provider_headers", (event, ctx) => {
		// Pi runs this session's header hooks inside prepareRequest, which marks the request as ours.
		const claim = processState.claims.getStore();
		if (claim && runtimeSession) claim.owner ??= runtimeSession;
		if (status === "fallback" && session && shouldAttribute(ctx.model)) setVibeHeaders(event.headers, session.sessionId);
	});

	pi.on("before_provider_request", (event, ctx) => {
		const request = origin.getStore();
		if (request) {
			if (request.identity === session) request.agent = true;
			return;
		}
		// The hook context has the selected model, not necessarily the one on the wire.
		if (status !== "fallback") return;
		const model = ctx.model;
		if (!session || !shouldAttribute(model) || !isRecord(event.payload)) return;
		// This hook has no request options, so treat a cap equal to the default as the default,
		// which Vibe omits. Only a pinned cap of exactly that value is dropped.
		return attributeBody(event.payload, model, session, true, true);
	});

	pi.registerCommand("vibe-ua", {
		description: "Show or toggle Mistral Vibe attribution (User-Agent + billing metadata)",
		handler: async (args, ctx: ExtensionContext) => {
			const action = args.trim().toLowerCase();
			if (action === "on" || action === "off") {
				processState.enabled = action === "on";
			} else if (action && action !== "status") {
				ctx.ui.notify("Usage: /vibe-ua [on|off|status]", "warning");
				return;
			}
			const model = ctx.model;
			const match = model?.api === "pi-virtual" ? "depends on route" : model && isMistral(model) ? "matched" : "not matched";
			const current = model ? `${model.provider}/${model.id} (${match})` : "none";
			const description = [
				`enabled: ${processState.enabled ? "yes" : "no"}`,
				`status: ${status}`,
				`user agent: ${userAgent()}`,
				`session id: ${session?.sessionId ?? "none"}`,
				`current model: ${current}`,
			].join("\n");
			ctx.ui.notify(description, processState.enabled ? "info" : "warning");
		},
	});
}
