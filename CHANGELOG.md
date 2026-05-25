# Changelog

All notable changes to `idempotent-fetch` will be documented in this file.

The format is based on Keep a Changelog.

## [0.1.0] - 2026-05-25

Initial release.

- `idempotentFetch` wrapper implementing the `Idempotency-Key` retry / poll / replay protocol
- Automatic key generation via `crypto.randomUUID()` with cross-runtime fallback
- Network retry with exponential backoff for transient failures
- Per-request timeout via `AbortController`, with external signal relay through retries and poll delays
- Default `409 + errors.code === "idempotency_request_in_progress"` processing detection (matches [`idempotency_kit`](https://hex.pm/packages/idempotency_kit))
- Custom processing matcher via `isProcessingResponse` for non-standard server contracts
- Configurable header name, processing status, processing error code, and retry/poll/timeout limits
- `requestFactory` for rebuilding non-replayable request bodies (streams, `Request` inputs) per attempt
- `IdempotentFetchError` with typed `code` (`timeout` / `network` / `unknown` / `still_processing` / `non_replayable_body`), preserved `cause`, and `idempotencyKey` / `pollAttempts` / `networkAttempts` for diagnostics
- Returns `response`, `idempotencyKey`, `replayed`, `pollAttempts`, `networkAttempts` for caller telemetry
- Platform-agnostic: works in browsers, React Native, Node 18+, Bun, Deno, and edge runtimes
- ESM-first with TypeScript declarations, zero runtime dependencies
