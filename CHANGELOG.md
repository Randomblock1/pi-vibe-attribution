# Changelog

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
