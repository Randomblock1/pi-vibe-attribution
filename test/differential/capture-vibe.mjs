/**
 * Regenerates the differential fixture from a real Vibe CLI.
 *
 *   npm run diff:capture
 *
 * Runs the installed `vibe` headless against a capture server that pretends to be the
 * Mistral API, then records what Vibe actually sent: header names, the UA, body keys,
 * metadata keys and values, and the body flags this package cares about. The fixture
 * is what `test/differential.test.ts` holds this extension to, so a new Vibe release
 * is one command away from being checked.
 *
 * The run writes its own project config in a temp directory and passes --trust; the
 * user's ~/.vibe/config.toml is never touched, and no Mistral request is made (the
 * capture server answers everything).
 */

import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";

const PORT = Number(process.env.CAPTURE_PORT ?? 8799);
const OUT = new URL(`./vibe-${process.env.VIBE_VERSION ?? "captured"}-headless.json`, import.meta.url);

const workdir = mkdtempSync(join(tmpdir(), "vibe-diff-"));
mkdirSync(join(workdir, ".vibe"), { recursive: true });
writeFileSync(
	join(workdir, ".vibe/config.toml"),
	`active_model = "capture-test"

[[providers]]
name = "capture"
api_base = "http://127.0.0.1:${PORT}"
api_key_env_var = "CAPTURE_API_KEY"
backend = "mistral"

[models.capture-test]
name = "mistral-small-latest"
provider = "capture"
alias = "capture-test"
max_context_length = 131072
max_output_tokens = 4096
temperature = 1.0
`,
);

const captured = [];
const server = createServer((request, response) => {
	let raw = "";
	request.on("data", (chunk) => (raw += chunk));
	request.on("end", () => {
		let body = {};
		try {
			body = JSON.parse(raw);
		} catch {}
		captured.push({ headers: request.headers, body });

		response.writeHead(200, { "content-type": "text/event-stream" });
		response.write(
			`data: ${JSON.stringify({
				id: "capture",
				object: "chat.completion.chunk",
				created: 1,
				model: body.model,
				choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			})}\n\n`,
		);
		response.write("data: [DONE]\n\n");
		response.end();
	});
});

await new Promise((resolve) => server.listen(PORT, "127.0.0.1", resolve));

const version = spawnSync("vibe", ["--version"], { encoding: "utf8" }).stdout?.trim().replace(/^vibe\s*/, "");
// The capture server runs in this process, so the child must not be spawned
// synchronously: spawnSync would block the event loop that has to answer it.
const run = await new Promise((resolve) => {
	const child = spawn(
		"vibe",
		["--trust", "--model", "capture-test", "-p", "Reply with exactly: OK", "--max-turns", "1", "--output", "json"],
		{ cwd: workdir, env: { ...process.env, CAPTURE_API_KEY: "capture-dummy-key" } },
	);
	let stderr = "";
	child.stderr.on("data", (chunk) => (stderr += chunk));
	const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
	child.on("close", (code) => {
		clearTimeout(timer);
		resolve({ code, stderr });
	});
});
server.close();

const chat = captured.find((entry) => Array.isArray(entry.body?.messages) && entry.body?.metadata);
if (!chat) {
	console.error("no chat completion reached the capture server; vibe said:");
	console.error(run.stderr?.split("\n").slice(-10).join("\n"));
	process.exit(1);
}

const { body, headers } = chat;
const metadata = body.metadata;
const pattern = (value, name) =>
	typeof value === "string" && name === "session_id"
		? value.replace(/[0-9a-f]/g, "f")
		: typeof value === "string" && name === "message_id"
			? value.replace(/[0-9a-f]{4,}/g, "f".repeat(4))
			: value;

const fixture = {
	client: `vibe ${version} (headless, ${metadata.agent_entrypoint} entrypoint)`,
	capturedAt: new Date().toISOString().slice(0, 10),
	requestHeaderNames: Object.keys(headers).sort(),
	userAgent: headers["user-agent"],
	bodyKeys: Object.keys(body).sort(),
	metadataKeys: Object.keys(metadata).sort(),
	metadata: Object.fromEntries(Object.entries(metadata).map(([key, value]) => [key, pattern(value, key)])),
	idPatterns: {
		session_id: /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(metadata.session_id)
			? "uuid-shape"
			: metadata.session_id,
		message_id: /^rs-[0-9a-f]+$/.test(metadata.message_id)
			? "rs-<hex>"
			: /^user-turn-[0-9a-f]{32}-\d+$/.test(metadata.message_id)
				? "user-turn-<hex>-<n>"
				: metadata.message_id,
	},
	temperature: body.temperature,
	stream: body.stream,
	parallelToolCalls: body.parallel_tool_calls,
	maxTokensSent: body.max_tokens !== undefined,
	messageCount: body.messages.length,
	toolCount: Array.isArray(body.tools) ? body.tools.length : 0,
};

writeFileSync(OUT, `${JSON.stringify(fixture, null, 2)}\n`);
console.log(`captured ${fixture.client}`);
console.log(`  UA ${fixture.userAgent}`);
console.log(`  body keys ${fixture.bodyKeys.join(", ")}`);
console.log(`  metadata keys ${fixture.metadataKeys.join(", ")}`);
console.log(`  ids ${fixture.idPatterns.session_id}, ${fixture.idPatterns.message_id}`);
console.log(`  wrote ${OUT.pathname}`);
