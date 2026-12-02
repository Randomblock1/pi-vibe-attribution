/**
 * Holds this extension to a request a real Vibe CLI sent.
 *
 * The fixture is recorded by `npm run diff:capture` from the installed `vibe` binary,
 * so it moves with the client rather than with anyone's reading of its source. What is
 * compared is the part attribution depends on — UA, body key set, metadata key set and
 * values, and the body flags — not message text or tool schemas, which differ because
 * pi and Vibe are different agents.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { model, payload, started } from "./support/harness.ts";

const fixture = JSON.parse(
	readFileSync(new URL("./differential/vibe-3.2.0-headless.json", import.meta.url), "utf8"),
) as {
	client: string;
	userAgent: string;
	bodyKeys: string[];
	metadataKeys: string[];
	metadata: Record<string, string>;
	idPatterns: Record<string, string>;
	temperature: number;
	stream: boolean;
	parallelToolCalls: boolean;
	maxTokensSent: boolean;
	tui: {
		client: string;
		userAgent: string;
		agent_entrypoint: string;
		client_name: string;
		call_type: string;
		messageIdPattern: string;
	};
};

const ID_PATTERNS: Record<string, RegExp> = {
	"uuid-shape": /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,
	"rs-<hex>": /^rs-[0-9a-f]+$/,
	"user-turn-<hex>-<n>": /^user-turn-[0-9a-f]{32}-\d+$/,
};

/** The request our extension produces for the same logical call Vibe made. */
function shape(mode: string) {
	const { emit } = started({ mode });
	const headers: Record<string, string> = {};
	emit("before_provider_headers", { headers }, { model: model() });
	const body = emit(
		"before_provider_request",
		{ payload: payload({ stream: true, tools: [{ type: "function", function: { name: "bash" } }] }) },
		{ model: model() },
	) as Record<string, unknown>;
	return { headers, body, metadata: body.metadata as Record<string, string> };
}

test(`matches the captured request (${fixture.client})`, () => {
	const { headers, body, metadata } = shape("print");

	assert.equal(headers["User-Agent"], fixture.userAgent, "the UA is byte-for-byte Vibe's");
	assert.equal(headers["x-affinity"], metadata.session_id, "affinity is the session id");

	assert.deepEqual(Object.keys(body).sort(), fixture.bodyKeys, "same fields, no pi-ai extras");
	assert.equal(body.temperature, fixture.temperature);
	assert.equal(body.stream, fixture.stream);
	assert.equal(body.parallel_tool_calls, fixture.parallelToolCalls);
	assert.equal(body.max_tokens !== undefined, fixture.maxTokensSent);
});

test("sends the same metadata fields with the same values", () => {
	const { metadata } = shape("print");

	assert.deepEqual(Object.keys(metadata).sort(), fixture.metadataKeys);

	// Values that identify the client: same for every Vibe request of this kind, and
	// the ones detection would read.
	for (const key of [
		"call_source",
		"host_kind",
		"call_type",
		"agent_entrypoint",
		"client_name",
		"version",
		"agent_version",
		"client_version",
	]) {
		assert.equal(metadata[key], fixture.metadata[key], key);
	}
	// Host facts, which differ between the machine that recorded the fixture and the
	// one running the test: present, non-empty, and shaped like the fixture's.
	for (const key of ["os", "arch", "os_version", "terminal_emulator"]) {
		assert.ok(metadata[key], `${key} is sent`);
		assert.equal(typeof metadata[key], typeof fixture.metadata[key], key);
	}
});

test(`matches the TUI capture (${fixture.tui.client})`, () => {
	const { headers, metadata } = shape("tui");
	assert.equal(headers["User-Agent"], fixture.tui.userAgent);
	assert.equal(metadata.agent_entrypoint, fixture.tui.agent_entrypoint);
	assert.equal(metadata.client_name, fixture.tui.client_name);
	assert.equal(metadata.call_type, fixture.tui.call_type);
	assert.match(metadata.message_id, ID_PATTERNS[fixture.tui.messageIdPattern]!);
});

test("uses the id shapes Vibe's client of that mode mints", () => {
	assert.match(shape("print").metadata.session_id, ID_PATTERNS[fixture.idPatterns.session_id]!);
	assert.match(shape("print").metadata.message_id, ID_PATTERNS[fixture.idPatterns.message_id]!);
	assert.match(shape("tui").metadata.message_id, /^rs-[0-9a-f]+$/, "the TUI mints rs-<nanos>");
});
