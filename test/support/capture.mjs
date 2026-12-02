/**
 * Wire-check harness: a local SSE endpoint that records exactly what pi sent.
 *
 *   npm run capture                      # terminal 1, writes capture.jsonl
 *   pi -p --no-extensions \
 *      -e ./extensions/vibe-attribution.ts \
 *      -e ./test/support/local-provider.ts \
 *      --model mistral/mistral-small-latest "Reply with exactly: OK"
 *
 * Then inspect capture.jsonl: `ua`, `affinity`, and `body.metadata` are the fields the
 * attribution depends on. Compare against a request the Vibe CLI made, or against the
 * table in README.md.
 *
 * Nothing here runs during `npm test`: the unit tests cover the same shaping without a
 * network or a model, and this exists only to confirm the assumptions behind them.
 */

import { createServer } from "node:http";
import { appendFileSync, writeFileSync } from "node:fs";

const PORT = Number(process.env.CAPTURE_PORT ?? 8787);
const OUT = process.env.CAPTURE_OUT ?? "capture.jsonl";

writeFileSync(OUT, "");
console.log(`capturing on http://127.0.0.1:${PORT} -> ${OUT}`);

let count = 0;
createServer((request, response) => {
	let raw = "";
	request.on("data", (chunk) => (raw += chunk));
	request.on("end", () => {
		count += 1;
		let body = {};
		try {
			body = JSON.parse(raw);
		} catch {}

		appendFileSync(
			OUT,
			`${JSON.stringify({
				n: count,
				userAgent: request.headers["user-agent"],
				affinity: request.headers["x-affinity"],
				body,
			})}\n`,
		);

		response.writeHead(200, { "content-type": "text/event-stream" });
		const chunk = (event) => `data: ${JSON.stringify(event)}\n\n`;
		const id = `capture-${count}`;
		response.write(
			chunk({
				id,
				object: "chat.completion.chunk",
				created: 1,
				model: body.model,
				choices: [
					{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: "stop" },
				],
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			}),
		);
		response.write("data: [DONE]\n\n");
		response.end();
	});
}).listen(PORT, "127.0.0.1");
