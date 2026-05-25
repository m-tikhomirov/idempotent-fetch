import { describe, expect, it, vi } from "vitest";

import {
  IdempotentFetchError,
  createIdempotencyKey,
  idempotentFetch
} from "../src/index";

type FetchMock = ReturnType<
  typeof vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>
>;

describe("createIdempotencyKey", () => {
  it("uses the provided prefix", () => {
    const key = createIdempotencyKey("workout-create");
    expect(key.startsWith("workout-create-")).toBe(true);
  });

  it("falls back to request prefix for empty values", () => {
    const key = createIdempotencyKey("   ");
    expect(key.startsWith("request-")).toBe(true);
  });

  it("uses crypto.randomUUID when available", () => {
    const originalCrypto = globalThis.crypto;

    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      value: {
        randomUUID: () => "fixed-random"
      }
    });

    try {
      const key = createIdempotencyKey("abc");
      expect(key).toBe("abc-fixed-random");
    } finally {
      Object.defineProperty(globalThis, "crypto", {
        configurable: true,
        value: originalCrypto
      });
    }
  });

  it("falls back when crypto.randomUUID is unavailable", () => {
    const originalCrypto = globalThis.crypto;

    Object.defineProperty(globalThis, "crypto", {
      configurable: true,
      value: {}
    });

    try {
      const key = createIdempotencyKey("abc");
      expect(key.startsWith("abc-")).toBe(true);
    } finally {
      Object.defineProperty(globalThis, "crypto", {
        configurable: true,
        value: originalCrypto
      });
    }
  });

  it("produces unique keys across calls", () => {
    const first = createIdempotencyKey("workout");
    const second = createIdempotencyKey("workout");

    expect(first).not.toBe(second);
  });
});

describe("idempotentFetch", () => {
  it("works with no options argument", async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = createFetchMock(new Response("ok", { status: 200 }));

    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: fetchMock
    });

    try {
      const result = await idempotentFetch("https://api.example.com/workouts");
      expect(result.response.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      Object.defineProperty(globalThis, "fetch", {
        configurable: true,
        value: originalFetch
      });
    }
  });

  it("adds Idempotency-Key and reports replayed responses", async () => {
    const fetchMock = createFetchMock(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: {
          "content-type": "application/json",
          "x-idempotency-status": "replayed"
        }
      })
    );

    const result = await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      body: JSON.stringify({ name: "Leg day" }),
      fetch: fetchMock
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.replayed).toBe(true);
    expect(result.response.status).toBe(200);

    const init = fetchMock.mock.calls[0][1];
    expect(idempotencyHeader(init)).toBeTypeOf("string");
  });

  it("uses Idempotency-Key as the default header name", async () => {
    const fetchMock = createFetchMock(new Response("ok", { status: 200 }));

    await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      idempotency: {
        key: "default-header-key",
        timeoutMs: 0
      }
    });

    const headers = new Headers(fetchMock.mock.calls[0][1]?.headers);

    expect(headers.get("Idempotency-Key")).toBe("default-header-key");
    expect(headers.has("X-Idempotency-Key")).toBe(false);
  });

  it("returns telemetry fields and idempotency key on a single successful attempt", async () => {
    const fetchMock = createFetchMock(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: {
          "content-type": "application/json"
        }
      })
    );

    const result = await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      idempotency: {
        key: "telemetry-key",
        timeoutMs: 0,
        networkRetryAttempts: 0,
        maxPollAttempts: 0
      }
    });

    expect(result.idempotencyKey).toBe("telemetry-key");
    expect(result.pollAttempts).toBe(0);
    expect(result.networkAttempts).toBe(1);
    expect(result.replayed).toBe(false);
    expect(idempotencyHeader(fetchMock.mock.calls[0][1])).toBe("telemetry-key");
  });

  it("preserves caller headers and adds idempotency header", async () => {
    const fetchMock = createFetchMock(new Response("ok", { status: 200 }));

    await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      headers: {
        authorization: "Bearer token",
        "x-trace-id": "trace-1"
      }
    });

    const headers = new Headers(fetchMock.mock.calls[0][1]?.headers);

    expect(headers.get("authorization")).toBe("Bearer token");
    expect(headers.get("x-trace-id")).toBe("trace-1");
    expect(headers.get("idempotency-key")).toBeTypeOf("string");
  });

  it("overrides an existing Idempotency-Key header", async () => {
    const fetchMock = createFetchMock(new Response("ok", { status: 200 }));

    await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      headers: {
        "Idempotency-Key": "old-key"
      },
      idempotency: {
        key: "new-key"
      }
    });

    expect(idempotencyHeader(fetchMock.mock.calls[0][1])).toBe("new-key");
  });

  it("works with Headers instance input", async () => {
    const fetchMock = createFetchMock(new Response("ok", { status: 200 }));

    const headers = new Headers();
    headers.set("x-existing", "yes");

    await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      headers,
      idempotency: {
        key: "fixed"
      }
    });

    const sentHeaders = new Headers(fetchMock.mock.calls[0][1]?.headers);
    expect(sentHeaders.get("x-existing")).toBe("yes");
    expect(sentHeaders.get("idempotency-key")).toBe("fixed");
  });

  it("works with tuple-array headers input", async () => {
    const fetchMock = createFetchMock(new Response("ok", { status: 200 }));

    await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      headers: [["authorization", "Bearer tuple-token"]],
      idempotency: {
        key: "fixed"
      }
    });

    const sentHeaders = new Headers(fetchMock.mock.calls[0][1]?.headers);
    expect(sentHeaders.get("authorization")).toBe("Bearer tuple-token");
    expect(sentHeaders.get("idempotency-key")).toBe("fixed");
  });

  it("preserves Request input headers and adds idempotency header", async () => {
    const fetchMock = createFetchMock(new Response("ok", { status: 200 }));

    const request = new Request("https://api.example.com/workouts", {
      method: "POST",
      headers: {
        authorization: "Bearer request-token",
        "x-request-trace": "request-1"
      },
      body: JSON.stringify({ name: "Leg day" })
    });

    await idempotentFetch(request, {
      fetch: fetchMock,
      idempotency: {
        key: "from-request",
        timeoutMs: 0,
        networkRetryAttempts: 0,
        maxPollAttempts: 0
      }
    });

    expect(fetchMock.mock.calls[0]?.[0]).toBe("https://api.example.com/workouts");

    const sentHeaders = new Headers(fetchMock.mock.calls[0][1]?.headers);
    expect(sentHeaders.get("authorization")).toBe("Bearer request-token");
    expect(sentHeaders.get("x-request-trace")).toBe("request-1");
    expect(sentHeaders.get("idempotency-key")).toBe("from-request");
  });

  it("rejects Request input with body when replay may occur and requestFactory is missing", async () => {
    const request = new Request("https://api.example.com/workouts", {
      method: "POST",
      body: JSON.stringify({ name: "Leg day" }),
      headers: {
        "content-type": "application/json"
      }
    });

    await expect(
      idempotentFetch(request, {
        fetch: createFetchMock(new Response("ok", { status: 200 })),
        idempotency: {
          timeoutMs: 0,
          networkRetryAttempts: 1,
          pollDelayMs: 0
        }
      })
    ).rejects.toMatchObject({
      name: "IdempotentFetchError",
      code: "non_replayable_body"
    });
  });

  it("allows requestFactory to override a Request input body", async () => {
    const fetchMock = createFetchMock(new Response("ok", { status: 200 }));

    const request = new Request("https://api.example.com/workouts", {
      method: "POST",
      body: "original-request-body",
      headers: {
        "content-type": "text/plain"
      }
    });

    await idempotentFetch(request, {
      fetch: fetchMock,
      requestFactory: () => ({
        body: JSON.stringify({ replacement: true }),
        headers: {
          "content-type": "application/json"
        }
      }),
      idempotency: {
        key: "request-factory-body",
        timeoutMs: 0,
        pollDelayMs: 0,
        networkRetryAttempts: 0
      }
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe(JSON.stringify({ replacement: true }));
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("content-type")).toBe(
      "application/json"
    );
  });

  it("reuses caller-provided key during polling", async () => {
    const fetchMock = createFetchMock(
      processingResponse(),
      new Response(JSON.stringify({ data: { id: 1 } }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );

    await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      idempotency: {
        key: "my-fixed-key",
        pollDelayMs: 0,
        timeoutMs: 0
      }
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(idempotencyHeader(fetchMock.mock.calls[0][1])).toBe("my-fixed-key");
    expect(idempotencyHeader(fetchMock.mock.calls[1][1])).toBe("my-fixed-key");
  });

  it("returns the final response payload after processing poll completes", async () => {
    const fetchMock = createFetchMock(
      processingResponse(),
      new Response(JSON.stringify({ workoutId: "w1", status: "ok" }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );

    const result = await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      idempotency: {
        timeoutMs: 0,
        pollDelayMs: 0,
        networkRetryAttempts: 0
      }
    });

    expect(result.response.status).toBe(200);
    expect(await result.response.json()).toEqual({ workoutId: "w1", status: "ok" });
  });

  it("throws structured still_processing error when max poll attempts is exceeded", async () => {
    const fetchMock = createFetchMock(processingResponse(), processingResponse());

    await expect(
      idempotentFetch("https://api.example.com/workouts", {
        method: "POST",
        fetch: fetchMock,
        idempotency: {
          key: "evt_123",
          pollDelayMs: 0,
          maxPollAttempts: 1,
          timeoutMs: 0
        }
      })
    ).rejects.toMatchObject({
      name: "IdempotentFetchError",
      code: "still_processing",
      idempotencyKey: "evt_123",
      pollAttempts: 1,
      networkAttempts: 2
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("fails immediately on first processing response when max poll attempts is zero", async () => {
    const fetchMock = createFetchMock(processingResponse());

    await expect(
      idempotentFetch("https://api.example.com/workouts", {
        method: "POST",
        fetch: fetchMock,
        idempotency: {
          key: "evt_123",
          pollDelayMs: 0,
          maxPollAttempts: 0,
          timeoutMs: 0
        }
      })
    ).rejects.toMatchObject({
      name: "IdempotentFetchError",
      code: "still_processing",
      pollAttempts: 0,
      networkAttempts: 1
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("retries retriable network failures", async () => {
    const fetchMock = vi
      .fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockRejectedValueOnce(new TypeError("Network request failed"))
      .mockResolvedValue(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" }
        })
      );

    const result = await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      idempotency: {
        pollDelayMs: 0,
        timeoutMs: 0,
        networkRetryBackoffMs: 0,
        networkRetryAttempts: 2
      }
    });

    expect(result.response.status).toBe(200);
    expect(result.networkAttempts).toBe(3);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not retry non-network errors and returns structured unknown error", async () => {
    const fetchMock = vi
      .fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
      .mockRejectedValueOnce(new Error("boom"));

    await expect(
      idempotentFetch("https://api.example.com/workouts", {
        method: "POST",
        fetch: fetchMock,
        idempotency: {
          pollDelayMs: 0,
          timeoutMs: 0,
          networkRetryAttempts: 3
        }
      })
    ).rejects.toMatchObject({
      name: "IdempotentFetchError",
      code: "unknown"
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("keeps original network error as cause", async () => {
    const original = new TypeError("Network request failed");

    const fetchMock = vi
      .fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
      .mockRejectedValueOnce(original);

    await expect(
      idempotentFetch("https://api.example.com/workouts", {
        method: "POST",
        fetch: fetchMock,
        idempotency: {
          pollDelayMs: 0,
          timeoutMs: 0,
          networkRetryAttempts: 0
        }
      })
    ).rejects.toMatchObject({
      name: "IdempotentFetchError",
      code: "network",
      cause: original
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry when networkRetryAttempts is zero", async () => {
    const fetchMock = vi
      .fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));

    await expect(
      idempotentFetch("https://api.example.com/workouts", {
        method: "POST",
        fetch: fetchMock,
        idempotency: {
          timeoutMs: 0,
          networkRetryAttempts: 0,
          pollDelayMs: 0
        }
      })
    ).rejects.toMatchObject({
      name: "IdempotentFetchError",
      code: "network"
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("supports custom processing matcher", async () => {
    const fetchMock = createFetchMock(
      new Response("still working", { status: 202 }),
      new Response("done", { status: 200 })
    );

    const result = await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      idempotency: {
        pollDelayMs: 0,
        timeoutMs: 0,
        isProcessingResponse: ({ response }) => response.status === 202
      }
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.response.status).toBe(200);
  });

  it("awaits async custom processing matcher", async () => {
    const fetchMock = createFetchMock(
      new Response("pending", { status: 202 }),
      new Response("done", { status: 200 })
    );

    const result = await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      idempotency: {
        timeoutMs: 0,
        pollDelayMs: 0,
        isProcessingResponse: async ({ response }) => response.status === 202
      }
    });

    expect(result.response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("passes parsed body and context into custom processing matcher", async () => {
    const fetchMock = createFetchMock(
      new Response(JSON.stringify({ status: "done" }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );

    const matcher = vi.fn(
      (_context: {
        idempotencyKey: string;
        pollAttempt: number;
        response: Response;
        responseBody?: unknown;
      }) => false
    );

    await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      idempotency: {
        key: "ctx-key",
        timeoutMs: 0,
        isProcessingResponse: matcher
      }
    });

    expect(matcher).toHaveBeenCalledTimes(1);
    expect(matcher.mock.calls[0]?.[0]).toMatchObject({
      idempotencyKey: "ctx-key",
      pollAttempt: 0,
      responseBody: { status: "done" }
    });
  });

  it("can use a custom idempotency header name", async () => {
    const fetchMock = createFetchMock(new Response("ok", { status: 200 }));

    await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      idempotency: {
        headerName: "X-Idempotency-Key",
        timeoutMs: 0
      }
    });

    const init = fetchMock.mock.calls[0][1];
    const headers = new Headers(init?.headers ?? {});

    expect(headers.get("X-Idempotency-Key")).toBeTypeOf("string");
  });

  it("keeps custom idempotency header name during processing polls", async () => {
    const fetchMock = createFetchMock(processingResponse(), processingResponse(), new Response("ok", { status: 200 }));

    await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      idempotency: {
        key: "fixed",
        headerName: "X-Idempotency-Key",
        pollDelayMs: 0,
        timeoutMs: 0,
        networkRetryAttempts: 0
      }
    });

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get("x-idempotency-key")).toBe("fixed");
    expect(new Headers(fetchMock.mock.calls[1][1]?.headers).get("x-idempotency-key")).toBe("fixed");
    expect(new Headers(fetchMock.mock.calls[2][1]?.headers).get("x-idempotency-key")).toBe("fixed");
  });

  it("falls back to default header name when headerName is blank", async () => {
    const fetchMock = createFetchMock(new Response("ok", { status: 200 }));

    await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      idempotency: {
        key: "blank-header-name",
        headerName: "   ",
        timeoutMs: 0
      }
    });

    const headers = new Headers(fetchMock.mock.calls[0][1]?.headers);
    expect(headers.get("Idempotency-Key")).toBe("blank-header-name");
    expect(headers.has("X-Idempotency-Key")).toBe(false);
  });

  it("supports custom processing status and code", async () => {
    const fetchMock = createFetchMock(
      new Response(JSON.stringify({ errors: { code: "still_processing" } }), {
        status: 503,
        headers: { "content-type": "application/json" }
      }),
      new Response("ok", { status: 200 })
    );

    const result = await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      idempotency: {
        pollDelayMs: 0,
        timeoutMs: 0,
        processingStatus: 503,
        processingErrorCode: "still_processing"
      }
    });

    expect(result.response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("uses idempotency_request_in_progress as the default processing code", async () => {
    const fetchMock = createFetchMock(
      new Response(
        JSON.stringify({
          errors: {
            detail: "A request with this key is already in progress.",
            code: "idempotency_request_in_progress"
          }
        }),
        {
          status: 409,
          headers: { "content-type": "application/json" }
        }
      ),
      new Response("ok", { status: 200 })
    );

    const result = await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      idempotency: {
        pollDelayMs: 0,
        timeoutMs: 0,
        networkRetryAttempts: 0
      }
    });

    expect(result.response.status).toBe(200);
    expect(result.pollAttempts).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("treats idempotency_kit error payload as processing by default", async () => {
    const fetchMock = createFetchMock(
      new Response(
        JSON.stringify({
          errors: {
            detail: "This request is still being processed.",
            code: "idempotency_request_in_progress"
          }
        }),
        {
          status: 409,
          headers: { "content-type": "application/json" }
        }
      ),
      new Response(JSON.stringify({ id: "done" }), {
        status: 200,
        headers: { "content-type": "application/json" }
      })
    );

    const result = await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      idempotency: {
        pollDelayMs: 0,
        timeoutMs: 0,
        networkRetryAttempts: 0
      }
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.response.status).toBe(200);
  });

  it("falls back to default processing code when processingErrorCode is blank", async () => {
    const fetchMock = createFetchMock(
      new Response(
        JSON.stringify({
          errors: {
            detail: "Still processing",
            code: "idempotency_request_in_progress"
          }
        }),
        {
          status: 409,
          headers: { "content-type": "application/json" }
        }
      ),
      new Response("ok", { status: 200 })
    );

    const result = await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      idempotency: {
        processingErrorCode: "   ",
        pollDelayMs: 0,
        timeoutMs: 0,
        networkRetryAttempts: 0
      }
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.response.status).toBe(200);
  });

  it("does not poll when status matches but code is different", async () => {
    const fetchMock = createFetchMock(
      new Response(JSON.stringify({ errors: { code: "other" } }), {
        status: 409,
        headers: { "content-type": "application/json" }
      })
    );

    const result = await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      idempotency: {
        pollDelayMs: 0,
        timeoutMs: 0
      }
    });

    expect(result.response.status).toBe(409);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("falls back to status 409 when processingStatus is below 100", async () => {
    const fetchMock = createFetchMock(processingResponse(), new Response("ok", { status: 200 }));

    const result = await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      idempotency: {
        processingStatus: 99,
        pollDelayMs: 0,
        timeoutMs: 0,
        networkRetryAttempts: 0
      }
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.response.status).toBe(200);
  });

  it("falls back to status 409 when processingStatus is above 599", async () => {
    const fetchMock = createFetchMock(processingResponse(), new Response("ok", { status: 200 }));

    const result = await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      idempotency: {
        processingStatus: 600,
        pollDelayMs: 0,
        timeoutMs: 0,
        networkRetryAttempts: 0
      }
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.response.status).toBe(200);
  });

  it("supports top-level processing code shape", async () => {
    const fetchMock = createFetchMock(
      new Response(JSON.stringify({ code: "idempotency_request_in_progress" }), {
        status: 409,
        headers: { "content-type": "application/json" }
      }),
      new Response("ok", { status: 200 })
    );

    const result = await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      idempotency: {
        pollDelayMs: 0,
        timeoutMs: 0
      }
    });

    expect(result.response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not treat non-JSON 409 response as processing", async () => {
    const fetchMock = createFetchMock(new Response("not json", { status: 409 }));

    const result = await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      idempotency: {
        pollDelayMs: 0,
        timeoutMs: 0
      }
    });

    expect(result.response.status).toBe(409);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not consume large/binary success response body", async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const fetchMock = createFetchMock(
      new Response(bytes, {
        status: 200,
        headers: { "content-type": "application/octet-stream" }
      })
    );

    const result = await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      idempotency: {
        timeoutMs: 0
      }
    });

    expect(result.response.bodyUsed).toBe(false);
    const body = new Uint8Array(await result.response.arrayBuffer());
    expect(Array.from(body)).toEqual([1, 2, 3, 4]);
  });

  it("aborts during poll delay", async () => {
    const fetchMock = createFetchMock(processingResponse());
    const controller = new AbortController();

    const promise = idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      signal: controller.signal,
      idempotency: {
        pollDelayMs: 500,
        timeoutMs: 0
      }
    });

    setTimeout(() => controller.abort(), 10);

    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("falls back to default poll delay when pollDelayMs is NaN", async () => {
    vi.useFakeTimers();

    try {
      const fetchMock = createFetchMock(processingResponse(), new Response("ok", { status: 200 }));

      const promise = idempotentFetch("https://api.example.com/workouts", {
        method: "POST",
        fetch: fetchMock,
        idempotency: {
          pollDelayMs: Number.NaN,
          timeoutMs: 0,
          networkRetryAttempts: 0
        }
      });

      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(2_500);
      await expect(promise).resolves.toMatchObject({ pollAttempts: 1 });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("falls back to default poll delay when pollDelayMs is Infinity", async () => {
    vi.useFakeTimers();

    try {
      const fetchMock = createFetchMock(processingResponse(), new Response("ok", { status: 200 }));

      const promise = idempotentFetch("https://api.example.com/workouts", {
        method: "POST",
        fetch: fetchMock,
        idempotency: {
          pollDelayMs: Number.POSITIVE_INFINITY,
          timeoutMs: 0,
          networkRetryAttempts: 0
        }
      });

      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(2_500);
      await expect(promise).resolves.toMatchObject({ pollAttempts: 1 });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts immediately when external signal is already aborted", async () => {
    const fetchMock = createFetchMock(new Response("ok", { status: 200 }));
    const controller = new AbortController();
    controller.abort();

    await expect(
      idempotentFetch("https://api.example.com/workouts", {
        method: "POST",
        fetch: fetchMock,
        signal: controller.signal,
        idempotency: {
          timeoutMs: 0,
          pollDelayMs: 0
        }
      })
    ).rejects.toMatchObject({ name: "AbortError" });

    expect(fetchMock).toHaveBeenCalledTimes(0);
  });

  it("aborts during network retry backoff", async () => {
    const fetchMock = vi
      .fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));

    const controller = new AbortController();

    const promise = idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      signal: controller.signal,
      idempotency: {
        timeoutMs: 0,
        networkRetryAttempts: 5,
        networkRetryBackoffMs: 500,
        pollDelayMs: 0
      }
    });

    setTimeout(() => controller.abort(), 10);

    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("times out underlying fetch and retries before failing", async () => {
    const fetchMock = vi
      .fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
      .mockImplementation((_input, init) => {
        return new Promise((_, reject) => {
          const onAbort = () => reject(abortError());
          init?.signal?.addEventListener("abort", onAbort, { once: true });
        });
      });

    await expect(
      idempotentFetch("https://api.example.com/workouts", {
        method: "POST",
        fetch: fetchMock,
        idempotency: {
          timeoutMs: 20,
          networkRetryAttempts: 1,
          networkRetryBackoffMs: 0,
          pollDelayMs: 0
        }
      })
    ).rejects.toMatchObject({
      name: "IdempotentFetchError",
      code: "timeout"
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("propagates external abort during fetch attempt", async () => {
    const controller = new AbortController();

    const fetchMock = vi
      .fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
      .mockImplementation((_input, init) => {
        return new Promise((resolve, reject) => {
          const onAbort = () => reject(abortError());
          init?.signal?.addEventListener("abort", onAbort, { once: true });

          setTimeout(() => {
            init?.signal?.removeEventListener("abort", onAbort);
            resolve(new Response("ok", { status: 200 }));
          }, 100);
        });
      });

    const promise = idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      signal: controller.signal,
      idempotency: {
        timeoutMs: 0,
        networkRetryAttempts: 0,
        pollDelayMs: 0
      }
    });

    setTimeout(() => controller.abort(), 10);

    await expect(promise).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("throws clear error when fetch implementation is missing", async () => {
    const originalFetch = globalThis.fetch;

    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: undefined
    });

    try {
      await expect(
        idempotentFetch("https://api.example.com/workouts", {
          method: "POST"
        })
      ).rejects.toThrow("No fetch implementation found");
    } finally {
      Object.defineProperty(globalThis, "fetch", {
        configurable: true,
        value: originalFetch
      });
    }
  });

  it("throws when non-replayable body is used without requestFactory", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("payload"));
        controller.close();
      }
    });

    await expect(
      idempotentFetch("https://api.example.com/workouts", {
        method: "POST",
        body,
        fetch: createFetchMock(new Response("ok", { status: 200 })),
        idempotency: {
          timeoutMs: 0,
          pollDelayMs: 0,
          networkRetryAttempts: 1
        }
      })
    ).rejects.toMatchObject({
      name: "IdempotentFetchError",
      code: "non_replayable_body"
    });
  });

  it("supports requestFactory for rebuilding per-attempt request bodies", async () => {
    const fetchMock = vi
      .fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockResolvedValueOnce(new Response("ok", { status: 200 }));

    const requestFactory = vi.fn(() => ({
      body: new Blob([JSON.stringify({ t: Date.now() })]),
      headers: {
        "content-type": "application/json"
      }
    }));

    await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      requestFactory,
      idempotency: {
        timeoutMs: 0,
        networkRetryAttempts: 1,
        networkRetryBackoffMs: 0,
        pollDelayMs: 0,
        key: "abc"
      }
    });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(requestFactory).toHaveBeenCalledTimes(2);
  });

  it("merges base headers with requestFactory headers and keeps idempotency header", async () => {
    const fetchMock = createFetchMock(new Response("ok", { status: 200 }));

    await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      headers: {
        Authorization: "Bearer token"
      },
      requestFactory: ({ networkAttempt }) => ({
        headers: {
          "X-Attempt": String(networkAttempt),
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ attempt: networkAttempt })
      }),
      idempotency: {
        key: "fixed-key",
        timeoutMs: 0,
        networkRetryAttempts: 0,
        pollDelayMs: 0
      }
    });

    const sentHeaders = new Headers(fetchMock.mock.calls[0][1]?.headers);

    expect(sentHeaders.get("authorization")).toBe("Bearer token");
    expect(sentHeaders.get("x-attempt")).toBe("1");
    expect(sentHeaders.get("content-type")).toBe("application/json");
    expect(sentHeaders.get("idempotency-key")).toBe("fixed-key");
  });

  it("calls requestFactory on processing polls with incrementing pollAttempt", async () => {
    const fetchMock = createFetchMock(processingResponse(), processingResponse(), new Response("ok", { status: 200 }));

    const requestFactory = vi.fn(({ pollAttempt, networkAttempt }) => ({
      headers: {
        "X-Poll-Attempt": String(pollAttempt),
        "X-Network-Attempt": String(networkAttempt)
      },
      body: JSON.stringify({ pollAttempt, networkAttempt })
    }));

    await idempotentFetch("https://api.example.com/workouts", {
      method: "POST",
      fetch: fetchMock,
      requestFactory,
      idempotency: {
        key: "fixed-key",
        timeoutMs: 0,
        pollDelayMs: 0,
        networkRetryAttempts: 0
      }
    });

    expect(requestFactory).toHaveBeenCalledTimes(3);
    expect(requestFactory.mock.calls[0]?.[0]).toMatchObject({ pollAttempt: 0, networkAttempt: 1 });
    expect(requestFactory.mock.calls[1]?.[0]).toMatchObject({ pollAttempt: 1, networkAttempt: 1 });
    expect(requestFactory.mock.calls[2]?.[0]).toMatchObject({ pollAttempt: 2, networkAttempt: 1 });
  });
});

function createFetchMock(...responses: Response[]): FetchMock {
  const queue = [...responses];

  return vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>(
    async () => {
      const next = queue.shift();

      if (!next) {
        throw new Error("fetch mock exhausted");
      }

      return next;
    }
  );
}

function idempotencyHeader(init?: RequestInit): string | null {
  const headers = new Headers(init?.headers ?? {});
  return headers.get("Idempotency-Key");
}

function processingResponse(): Response {
  return new Response(JSON.stringify({ errors: { code: "idempotency_request_in_progress" } }), {
    status: 409,
    headers: {
      "content-type": "application/json"
    }
  });
}

function abortError(): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException("The operation was aborted.", "AbortError");
  }

  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}
