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
import { agentRequest, payload, started } from "./support/harness.ts";

const fixture = JSON.parse(
	readFileSync(new URL("./differential/vibe-3.2.3-headless.json", import.meta.url), "utf8"),
) as {
	client: string;
	userAgent: string;
	bodyKeys: string[];
	metadataKeys: string[];
	metadata: Record<string, string>;
	idPatterns: Record<string, string>;
	temperature: number;
	parallelToolCalls: boolean;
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
async function shape(mode: string) {
	const request = await agentRequest(started({ mode }), {
		body: payload({ stream: true, tools: [{ type: "function", function: { name: "bash" } }] }),
	});
	assert.ok(request.metadata);
	return { ...request, metadata: request.metadata };
}

test(`matches the captured request (${fixture.client})`, async () => {
	const { headers, body, metadata } = await shape("print");

	assert.equal(headers["User-Agent"], fixture.userAgent, "the UA is byte-for-byte Vibe's");
	assert.equal(headers["x-affinity"], metadata.session_id, "affinity is the session id");

	// The key set also rules out pi-ai's promptCacheKey and its default maxTokens.
	assert.deepEqual(Object.keys(body).sort(), fixture.bodyKeys, "same fields, no pi-ai extras");
	assert.equal(body.temperature, fixture.temperature);
	assert.equal(body.parallel_tool_calls, fixture.parallelToolCalls);
});

test("sends the same metadata fields with the same values", async () => {
	const { metadata } = await shape("print");

	assert.deepEqual(Object.keys(metadata).sort(), fixture.metadataKeys);
	// The fixture keeps the metadata in the order Vibe serialized it.
	assert.deepEqual(Object.keys(metadata), Object.keys(fixture.metadata), "same key order");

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
	// The CPU is named as Python names it (`x86_64`), not as Node does (`x64`): on the kind
	// of host the fixture was recorded on, the value is the fixture's.
	assert.notEqual(metadata.arch, "x64");
	if (process.platform === "linux" && process.arch === "x64" && fixture.metadata.os === "linux") {
		assert.equal(metadata.arch, fixture.metadata.arch);
	}
});

test(`matches the TUI capture (${fixture.tui.client})`, async () => {
	const { headers, metadata } = await shape("tui");
	assert.equal(headers["User-Agent"], fixture.tui.userAgent);
	assert.equal(metadata.agent_entrypoint, fixture.tui.agent_entrypoint);
	assert.equal(metadata.client_name, fixture.tui.client_name);
	assert.equal(metadata.call_type, fixture.tui.call_type);
	assert.match(metadata.message_id, ID_PATTERNS[fixture.tui.messageIdPattern]!);
});

test("uses the id shapes Vibe's headless client mints", async () => {
	const { metadata: headless } = await shape("print");
	assert.match(headless.session_id, ID_PATTERNS[fixture.idPatterns.session_id]!);
	assert.match(headless.message_id, ID_PATTERNS[fixture.idPatterns.message_id]!);
});
