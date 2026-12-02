/**
 * Points the mistral provider at the capture server. Used only by the wire check in
 * test/support/capture.mjs; see that file for the full command.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	const port = process.env.CAPTURE_PORT ?? "8787";
	pi.registerProvider("mistral", { baseUrl: `http://127.0.0.1:${port}` } as never);
}
