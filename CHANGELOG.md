# Changelog

## [0.2.0] - 2026-12-14

Checked against the Vibe 3.2.3 sources and requests captured from its CLI.

- `metadata.arch` is the system's name for the CPU, as Vibe's `platform.machine()` reports
  it (`x86_64`, `aarch64`, `amd64` on Windows), not Node's (`x64`). Apple Silicon was
  already right, which is where the 3.2.0 fixture was recorded.
- Metadata keys are in the order Vibe serializes them.
- rpc mode describes an ACP client the way Vibe does: `client_name` `vibe_acp_client` and
  `client_version` `unknown` (the placeholders for an editor that names neither), terminal
  `unknown`, and a UUID message id. `vibe_acp` is only Vibe's crash-report tag.
- Default Vibe version 3.2.3; the differential fixture is re-recorded from it and now also
  holds the key order.
- `os_version` falls back to `/usr/lib/os-release`, as Vibe does.

## [0.1.1] - 2026-12-06

- Keep `/vibe-ua off` effective across reloads and isolate attribution state per Pi session.
- When several Pi sessions share one process, attribute each request to the session that
  made it. If the session can't be determined, use the most recently active one.
- Attribute virtual-model requests based on the resolved provider, not the selected alias.
- Preserve explicitly requested output caps, even when they equal the model default.

## [0.1.0] - 2026-12-02

Initial release.

- Sets Vibe's `metadata` on every Mistral request and the UA/x-affinity headers, with
  launch identity following pi's mode (tui, print, json, rpc).
- Covers the agent loop, compaction, the cache warmer, and utility completions from
  other extensions by wrapping `ModelRuntime.prepareRequest`, with a `ModelRegistry`
  fallback when that method is gone.
- Sends Vibe's body shape where pi differs: default `temperature`, `max_tokens` only
  when pinned, `parallel_tool_calls` with tools, no `prompt_cache_key`.
- Marks Mistral as subscription-billed for the footer's `(sub)` cost suffix.
- `/vibe-ua` shows state and toggles rewriting for the process.
- Differential test against a request captured from `vibe` 3.2.0, with
  `npm run diff:capture` to re-record it from the installed binary.
- The message id follows the claiming client: `rs-<nanos>` for the TUI,
  `user-turn-<turn hex>-<n>` for the programmatic entrypoint.
