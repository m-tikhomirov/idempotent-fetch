export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export type IdempotencyProcessingContext = {
  idempotencyKey: string;
  pollAttempt: number;
  response: Response;
  responseBody?: unknown;
};

export type IdempotencyProcessingMatcher = (
  context: IdempotencyProcessingContext
) => boolean | Promise<boolean>;

export type RequestFactoryContext = {
  idempotencyKey: string;
  pollAttempt: number;
  networkAttempt: number;
};

export type RequestFactory = (context: RequestFactoryContext) => RequestInit;

export type IdempotencyOptions = {
  key?: string;
  keyPrefix?: string;
  headerName?: string;
  maxPollAttempts?: number;
  pollDelayMs?: number;
  networkRetryAttempts?: number;
  networkRetryBackoffMs?: number;
  timeoutMs?: number;
  processingStatus?: number;
  processingErrorCode?: string;
  isProcessingResponse?: IdempotencyProcessingMatcher;
};

export type IdempotentFetchOptions = RequestInit & {
  fetch?: FetchLike;
  idempotency?: IdempotencyOptions;
  requestFactory?: RequestFactory;
};

export type IdempotentFetchResult = {
  response: Response;
  idempotencyKey: string;
  replayed: boolean;
  pollAttempts: number;
  networkAttempts: number;
};

export type IdempotentFetchErrorCode =
  | "timeout"
  | "network"
  | "unknown"
  | "still_processing"
  | "non_replayable_body";

export type IdempotentFetchErrorOptions = {
  code: IdempotentFetchErrorCode;
  cause?: unknown;
  idempotencyKey?: string;
  pollAttempts?: number;
  networkAttempts?: number;
};

export class IdempotentFetchError extends Error {
  readonly code: IdempotentFetchErrorCode;
  readonly cause?: unknown;
  readonly idempotencyKey?: string;
  readonly pollAttempts?: number;
  readonly networkAttempts?: number;

  constructor(message: string, options: IdempotentFetchErrorOptions) {
    super(message);
    this.name = "IdempotentFetchError";
    this.code = options.code;
    this.cause = options.cause;
    this.idempotencyKey = options.idempotencyKey;
    this.pollAttempts = options.pollAttempts;
    this.networkAttempts = options.networkAttempts;
  }
}

const DEFAULT_KEY_PREFIX = "request";
const DEFAULT_HEADER_NAME = "Idempotency-Key";
const DEFAULT_MAX_POLL_ATTEMPTS = 30;
const DEFAULT_POLL_DELAY_MS = 2_500;
const DEFAULT_NETWORK_RETRY_ATTEMPTS = 3;
const DEFAULT_NETWORK_RETRY_BACKOFF_MS = 250;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_PROCESSING_STATUS = 409;
const DEFAULT_PROCESSING_ERROR_CODE = "idempotency_request_in_progress";

export function createIdempotencyKey(prefix = DEFAULT_KEY_PREFIX): string {
  const normalizedPrefix = prefix.trim() || DEFAULT_KEY_PREFIX;
  const randomPart = createRandomId();
  return `${normalizedPrefix}-${randomPart}`;
}

export async function idempotentFetch(
  input: RequestInfo | URL,
  options: IdempotentFetchOptions = {}
): Promise<IdempotentFetchResult> {
  const fetchImpl = resolveFetch(options.fetch);
  const idempotency = options.idempotency ?? {};
  const requestFactory = options.requestFactory;
  const idempotencyKey = idempotency.key ?? createIdempotencyKey(idempotency.keyPrefix);
  const headerName = normalizeHeaderName(idempotency.headerName);

  const maxPollAttempts = normalizeNonNegativeInteger(
    idempotency.maxPollAttempts,
    DEFAULT_MAX_POLL_ATTEMPTS
  );

  const pollDelayMs = normalizeNonNegativeInteger(idempotency.pollDelayMs, DEFAULT_POLL_DELAY_MS);

  const networkRetryAttempts = normalizeNonNegativeInteger(
    idempotency.networkRetryAttempts,
    DEFAULT_NETWORK_RETRY_ATTEMPTS
  );

  const networkRetryBackoffMs = normalizeNonNegativeInteger(
    idempotency.networkRetryBackoffMs,
    DEFAULT_NETWORK_RETRY_BACKOFF_MS
  );

  const timeoutMs = normalizeNonNegativeInteger(idempotency.timeoutMs, DEFAULT_TIMEOUT_MS);

  const processingStatus = normalizeStatusCode(idempotency.processingStatus, DEFAULT_PROCESSING_STATUS);
  const processingErrorCode =
    normalizeOptionalString(idempotency.processingErrorCode) ?? DEFAULT_PROCESSING_ERROR_CODE;

  const processingMatcher = idempotency.isProcessingResponse;
  const normalizedInput = normalizeRequestInput(input, toRequestInit(options));
  const baseRequestInit = normalizedInput.requestInit;
  const outerSignal = baseRequestInit.signal ?? undefined;

  ensureReplayableBody(baseRequestInit.body, {
    hasRequestFactory: typeof requestFactory === "function",
    maxPollAttempts,
    networkRetryAttempts,
    idempotencyKey
  });

  let pollAttempt = 0;
  let networkAttempts = 0;

  while (true) {
    const { attempts, response } = await fetchWithNetworkRetry(
      fetchImpl,
      normalizedInput.input,
      (networkAttempt) =>
        createRequestInitForAttempt(
          baseRequestInit,
          requestFactory,
          {
            idempotencyKey,
            pollAttempt,
            networkAttempt
          },
          headerName,
          idempotencyKey
        ),
      networkRetryAttempts,
      networkRetryBackoffMs,
      timeoutMs,
      outerSignal
    );

    networkAttempts += attempts;

    const shouldInspectBody =
      typeof processingMatcher === "function" || response.status === processingStatus;

    // Custom processing matchers currently receive an eagerly parsed responseBody.
    // This keeps matcher usage simple, but may buffer large/binary payloads.
    const responseBody = shouldInspectBody ? await tryParseJson(response) : undefined;

    const isProcessing =
      typeof processingMatcher === "function"
        ? await processingMatcher({
            idempotencyKey,
            pollAttempt,
            response,
            responseBody
          })
        : defaultIsProcessingResponse(response, responseBody, processingStatus, processingErrorCode);

    if (!isProcessing) {
      return {
        response,
        idempotencyKey,
        replayed: response.headers.get("x-idempotency-status") === "replayed",
        pollAttempts: pollAttempt,
        networkAttempts
      };
    }

    if (pollAttempt >= maxPollAttempts) {
      throw new IdempotentFetchError("Idempotent request is still processing after max poll attempts.", {
        code: "still_processing",
        idempotencyKey,
        pollAttempts: pollAttempt,
        networkAttempts
      });
    }

    pollAttempt += 1;
    await wait(pollDelayMs, outerSignal);
  }
}

function resolveFetch(candidate?: FetchLike): FetchLike {
  if (typeof candidate === "function") {
    return candidate;
  }

  const globalFetch = globalThis.fetch;

  if (typeof globalFetch === "function") {
    return globalFetch.bind(globalThis);
  }

  throw new Error(
    "No fetch implementation found. Provide options.fetch or run in a runtime with globalThis.fetch."
  );
}

async function fetchWithNetworkRetry(
  fetchImpl: FetchLike,
  input: RequestInfo | URL,
  initFactory: (networkAttempt: number) => RequestInit,
  maxNetworkRetries: number,
  backoffMs: number,
  timeoutMs: number,
  outerSignal?: AbortSignal | null
): Promise<{ response: Response; attempts: number }> {
  let retryCount = 0;

  while (true) {
    const attemptNumber = retryCount + 1;
    const init = initFactory(attemptNumber);
    const controller = new AbortController();

    let timedOutByUs = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;

    if (timeoutMs > 0) {
      timeout = setTimeout(() => {
        timedOutByUs = true;
        controller.abort();
      }, timeoutMs);
    }

    const signalCleanups: Array<() => void> = [];
    const requestSignal = init.signal;

    signalCleanups.push(relayAbortSignal(outerSignal, controller));

    if (requestSignal !== outerSignal) {
      signalCleanups.push(relayAbortSignal(requestSignal, controller));
    }

    try {
      if (controller.signal.aborted) {
        throw createAbortError();
      }

      const response = await fetchImpl(input, { ...init, signal: controller.signal });
      return { response, attempts: attemptNumber };
    } catch (error) {
      const aborted = isAbortError(error);

      if (aborted && !timedOutByUs) {
        throw error;
      }

      const timedOut = aborted && timedOutByUs;
      const retriable = timedOut || isRetriableNetworkError(error);

      if (!retriable || retryCount >= maxNetworkRetries) {
        if (error instanceof Error) {
          throw toConnectionError(error, timedOut);
        }
        throw new IdempotentFetchError("Request failed.", {
          code: timedOut ? "timeout" : "unknown",
          cause: error
        });
      }

      retryCount += 1;
      const retryDelayMs = backoffMs * 2 ** (retryCount - 1);
      await wait(retryDelayMs, outerSignal);
    } finally {
      if (timeout) {
        clearTimeout(timeout);
      }

      for (const cleanup of signalCleanups) {
        cleanup();
      }
    }
  }
}

function createRequestInitForAttempt(
  baseRequestInit: RequestInit,
  requestFactory: RequestFactory | undefined,
  context: RequestFactoryContext,
  headerName: string,
  idempotencyKey: string
): RequestInit {
  const factoryInit = requestFactory?.(context) ?? {};

  const merged: RequestInit = {
    ...baseRequestInit,
    ...factoryInit,
    headers: mergeHeaders(baseRequestInit.headers, factoryInit.headers)
  };

  return {
    ...merged,
    headers: withIdempotencyHeader(merged.headers, headerName, idempotencyKey)
  };
}

function mergeHeaders(
  baseHeaders: HeadersInit | undefined,
  overrideHeaders: HeadersInit | undefined
): HeadersInit | undefined {
  if (!baseHeaders && !overrideHeaders) {
    return undefined;
  }

  const merged = new Headers(baseHeaders ?? {});

  if (overrideHeaders) {
    const override = new Headers(overrideHeaders);
    override.forEach((value, key) => {
      merged.set(key, value);
    });
  }

  return merged;
}

function defaultIsProcessingResponse(
  response: Response,
  responseBody: unknown,
  processingStatus: number,
  processingErrorCode: string
): boolean {
  if (response.status !== processingStatus) {
    return false;
  }

  if (!isRecord(responseBody)) {
    return false;
  }

  const fromTopLevel = normalizeOptionalString(responseBody.code);

  if (fromTopLevel === processingErrorCode) {
    return true;
  }

  const errors = responseBody.errors;

  if (isRecord(errors)) {
    return normalizeOptionalString(errors.code) === processingErrorCode;
  }

  return false;
}

async function tryParseJson(response: Response): Promise<unknown | undefined> {
  let text: string;

  try {
    text = await response.clone().text();
  } catch {
    return undefined;
  }

  if (text.trim() === "") {
    return undefined;
  }

  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function withIdempotencyHeader(
  headersInput: HeadersInit | undefined,
  headerName: string,
  idempotencyKey: string
): Headers {
  const headers = new Headers(headersInput ?? {});
  headers.set(headerName, idempotencyKey);
  return headers;
}

function createRandomId(): string {
  const maybeCrypto = globalThis.crypto as { randomUUID?: () => string } | undefined;
  const randomUUID = maybeCrypto?.randomUUID;

  if (typeof randomUUID === "function") {
    return randomUUID.call(maybeCrypto);
  }

  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

function isRetriableNetworkError(error: unknown): boolean {
  if (!(error instanceof TypeError)) {
    return false;
  }

  const message = error.message.trim().toLowerCase();

  return (
    message.includes("network") ||
    message.includes("failed to fetch") ||
    message.includes("fetch failed") ||
    message.includes("load failed")
  );
}

function isAbortError(error: unknown): boolean {
  if (typeof DOMException !== "undefined" && error instanceof DOMException) {
    return error.name === "AbortError";
  }

  return error instanceof Error && error.name === "AbortError";
}

function toConnectionError(error: Error, timedOut = false): IdempotentFetchError {
  if (timedOut) {
    return new IdempotentFetchError("Request timed out.", {
      code: "timeout",
      cause: error
    });
  }

  if (!(error instanceof TypeError)) {
    return new IdempotentFetchError("Request failed.", {
      code: "unknown",
      cause: error
    });
  }

  const normalized = error.message.trim().toLowerCase();

  if (
    normalized.includes("network") ||
    normalized.includes("failed to fetch") ||
    normalized.includes("fetch failed") ||
    normalized.includes("load failed")
  ) {
    return new IdempotentFetchError("Network request failed.", {
      code: "network",
      cause: error
    });
  }

  return new IdempotentFetchError("Request failed.", {
    code: "unknown",
    cause: error
  });
}

function normalizeHeaderName(value?: string): string {
  const normalized = normalizeOptionalString(value);
  return normalized ?? DEFAULT_HEADER_NAME;
}

function normalizeOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }

  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

function normalizeNonNegativeInteger(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }

  return value < 0 ? fallback : Math.floor(value);
}

function normalizeStatusCode(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    return fallback;
  }

  if (value < 100 || value > 599) {
    return fallback;
  }

  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isReadableStreamLike(value: unknown): boolean {
  return isRecord(value) && typeof (value as { getReader?: unknown }).getReader === "function";
}

function ensureReplayableBody(
  body: BodyInit | null | undefined,
  options: {
    hasRequestFactory: boolean;
    maxPollAttempts: number;
    networkRetryAttempts: number;
    idempotencyKey: string;
  }
): void {
  if (options.hasRequestFactory) {
    return;
  }

  const usesPotentialReplay = options.maxPollAttempts > 0 || options.networkRetryAttempts > 0;

  if (!usesPotentialReplay || body == null) {
    return;
  }

  if (isReadableStreamLike(body)) {
    throw new IdempotentFetchError(
      "Request body is not replayable across retries. Provide a requestFactory that rebuilds the body per attempt.",
      {
        code: "non_replayable_body",
        idempotencyKey: options.idempotencyKey
      }
    );
  }
}

function toRequestInit(options: IdempotentFetchOptions): RequestInit {
  const { fetch, idempotency, requestFactory, ...requestInit } = options;

  void fetch;
  void idempotency;
  void requestFactory;

  return requestInit;
}

function normalizeRequestInput(
  input: RequestInfo | URL,
  requestInit: RequestInit
): { input: RequestInfo | URL; requestInit: RequestInit } {
  if (!isRequestInput(input)) {
    return { input, requestInit };
  }

  const fromRequest = requestToRequestInit(input);

  return {
    input: input.url,
    requestInit: {
      ...fromRequest,
      ...requestInit,
      headers: mergeHeaders(fromRequest.headers, requestInit.headers)
    }
  };
}

function requestToRequestInit(request: Request): RequestInit {
  const requestInit: RequestInit = {
    method: request.method,
    headers: request.headers,
    body: request.body ?? undefined,
    cache: request.cache,
    credentials: request.credentials,
    integrity: request.integrity,
    keepalive: request.keepalive,
    mode: request.mode,
    redirect: request.redirect,
    referrer: request.referrer,
    referrerPolicy: request.referrerPolicy,
    signal: request.signal
  };

  const requestWithDuplex = request as Request & { duplex?: unknown };
  const initWithDuplex = requestInit as RequestInit & { duplex?: unknown };

  if (requestWithDuplex.duplex !== undefined) {
    initWithDuplex.duplex = requestWithDuplex.duplex;
  }

  return requestInit;
}

function isRequestInput(input: RequestInfo | URL): input is Request {
  return typeof Request !== "undefined" && input instanceof Request;
}

function relayAbortSignal(
  signal: AbortSignal | null | undefined,
  controller: AbortController
): () => void {
  if (!signal) {
    return () => {};
  }

  if (signal.aborted) {
    controller.abort();
    return () => {};
  }

  const relayAbort = () => controller.abort();
  signal.addEventListener("abort", relayAbort, { once: true });

  return () => signal.removeEventListener("abort", relayAbort);
}

function createAbortError(): Error {
  if (typeof DOMException !== "undefined") {
    return new DOMException("The operation was aborted.", "AbortError");
  }

  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

function wait(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }

  if (ms <= 0) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);

    const onAbort = () => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", onAbort);
      reject(createAbortError());
    };

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
