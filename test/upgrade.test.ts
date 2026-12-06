/**
 * A reload after an upgrade evaluates the new release in a process where an older one
 * already left its process-wide state. This file runs in its own process, so that state is
 * planted before the extension module is first evaluated.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

const KEY = Symbol.for("pi-vibe-attribution");
// An older release's shape: no version, and patches this release can't use.
(globalThis as Record<symbol, unknown>)[KEY] = { enabled: false, patches: "not a WeakMap" };
const { agentRequest, started } = await import("./support/harness.ts");

test("a release with a different state shape starts fresh but keeps the on/off switch", async () => {
	const session = started();
	assert.equal((await agentRequest(session)).metadata, undefined, "off survives the upgrade");

	await session.command("vibe-ua").handler("on", session.ctx);
	assert.equal((await agentRequest(session)).metadata?.call_source, "vibe_code");
	assert.equal((globalThis as Record<symbol, { version?: unknown }>)[KEY]?.version, 1);
});
