# idempotent-fetch

<p align="left">
  <img src="https://raw.githubusercontent.com/m-tikhomirov/idempotent-fetch/main/logo.png" alt="idempotent-fetch logo" width="180">
</p>

`idempotent-fetch` is a platform-agnostic wrapper around `fetch` for `Idempotency-Key` workflows.

Pairs with [`idempotency_kit`](https://hex.pm/packages/idempotency_kit) for Phoenix/Ecto on the server side.

Runtime support: browsers, React Native, Node 18+, Bun, Deno, and edge runtimes.

It provides:

- automatic idempotency key generation
- network retries with exponential backoff
- processing-state polling
- replay detection via `x-idempotency-status: replayed`

## Usage

### Basic request

```ts
import { idempotentFetch } from "idempotent-fetch";

const result = await idempotentFetch("https://api.example.com/workouts", {
  method: "POST",
  headers: {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json"
  },
  body: JSON.stringify({ name: "Leg day" }),
  idempotency: {
    keyPrefix: "workout-create",
    maxPollAttempts: 30,
    pollDelayMs: 2500,
    networkRetryAttempts: 3,
    timeoutMs: 30_000
  }
});

if (result.replayed) {
  console.log("response came from idempotency cache");
}

const payload = await result.response.json();
```

### Fixed idempotency key

```ts
import { idempotentFetch } from "idempotent-fetch";

await idempotentFetch("https://api.example.com/workouts", {
  method: "POST",
  body: JSON.stringify({ name: "Leg day" }),
  idempotency: {
    key: "workout-create-123"
  }
});
```

### Custom processing matcher

```ts
import { idempotentFetch } from "idempotent-fetch";

const result = await idempotentFetch("https://api.example.com/jobs", {
  method: "POST",
  idempotency: {
    isProcessingResponse: ({ response }) => response.status === 202
  }
});
```

### Rebuild non-replayable bodies with `requestFactory`

```ts
import { idempotentFetch } from "idempotent-fetch";

await idempotentFetch("https://api.example.com/upload", {
  method: "POST",
  requestFactory: () => {
    const stream = createFreshReadableStreamSomehow();

    return {
      body: stream,
      headers: {
        "content-type": "application/octet-stream"
      }
    };
  },
  idempotency: {
    networkRetryAttempts: 2
  }
});
```

## Installation

```bash
npm install idempotent-fetch
```

## API

### `idempotentFetch(input, options)`

Returns:

- `response: Response`
- `idempotencyKey: string`
- `replayed: boolean`
- `pollAttempts: number`
- `networkAttempts: number`

Default processing detection expects:

- HTTP status `409`
- JSON body with `errors.code === "idempotency_request_in_progress"`

Override via `idempotency.isProcessingResponse` when needed.

When `idempotency.isProcessingResponse` is provided, `idempotentFetch` currently parses a cloned JSON
body eagerly for each response and passes it as `responseBody` to the matcher.

### `createIdempotencyKey(prefix?)`

Creates a key like `<prefix>-<random-id>`. If prefix is missing/blank, uses `request`.

### `IdempotentFetchError`

Errors thrown by retries/polling are instances of `IdempotentFetchError` with `code`:

- `"timeout"`
- `"network"`
- `"unknown"`
- `"still_processing"`
- `"non_replayable_body"`

The original failure is available as `error.cause`.

## Notes

- Works in modern browsers, React Native, Node 18+, Bun, Deno, and edge runtimes with a standards-compatible `fetch`.
- If `globalThis.fetch` is unavailable, pass a fetch implementation via `options.fetch`.
- `timeoutMs: 0` disables timeout.
- Retries and polling resend the request. Use replayable bodies (for example JSON strings, blobs) or `requestFactory`.
- `Request` inputs that include a body are treated as non-replayable for retries/polls; use `requestFactory` or set retries/polls to `0`.
- `createIdempotencyKey` uses `crypto.randomUUID()` when available; fallback randomness is non-cryptographic. Supply `idempotency.key` if you need strict key control.

## License

MIT
