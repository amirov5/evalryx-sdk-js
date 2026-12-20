export const DEFAULT_API_URL = "https://api.evalryx.com";
export const MAX_CALLS_PER_REQUEST = 500;
const API_PREFIX = "/api/v1";
const MAX_RETRY_AFTER_MS = 60_000;

/** One LLM call, as `POST /api/v1/calls` accepts it. Never put prompt or completion text here. */
export interface Call {
  model: string;
  inputTokens?: number;
  outputTokens?: number;
  provider?: string;
  customerId?: string;
  feature?: string;
  latencyMs?: number;
  status?: "ok" | "error";
  errorType?: string;
  cacheReadTokens?: number;
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
  reportedCost?: number;
  reportedCurrency?: string;
  signals?: string[];
  metadata?: Record<string, unknown>;
  requestId?: string;
  traceId?: string;
  userId?: string;
  environment?: "development" | "staging" | "production";
  callId?: string;
  occurredAt?: Date;
}

/** The answer to "may this customer make another call?" (backend ADR-0058). */
export interface Admission {
  decision: "allow" | "degrade" | "deny";
  allowed: boolean;
  budgetKey?: string;
  currency?: string;
  spent?: number;
  limit?: number;
  warningAmount?: number;
  periodEnd?: string;
  coverageComplete: boolean;
  reasons: string[];
}

export interface TrackerOptions {
  /** Defaults to `process.env.EVALRYX_API_KEY`. Needs the `calls:write` scope. */
  apiKey?: string;
  /** Defaults to `process.env.EVALRYX_API_URL`, else the hosted Evalryx API. */
  baseUrl?: string;
  environment?: Call["environment"];
  flushIntervalMs?: number;
  maxQueue?: number;
  maxAttempts?: number;
  retryDelayMs?: number;
  timeoutMs?: number;
  fetch?: typeof fetch;
  /** Where warnings go; defaults to `console.warn`. */
  onWarning?: (message: string) => void;
}

/** A request the API refused, or that failed after the retries. */
export class EvalryxError extends Error {
  constructor(
    readonly status: number | undefined,
    readonly code: string,
    message: string,
    readonly requestId?: string,
  ) {
    super(`${code}: ${message}${requestId ? ` (request ${requestId})` : ""}`);
    this.name = "EvalryxError";
  }
}

/** A UUIDv7: time-ordered and unique. */
export function newCallId(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  let millis = Date.now();
  for (let index = 5; index >= 0; index--) {
    bytes[index] = millis % 256;
    millis = Math.floor(millis / 256);
  }
  bytes[6] = 0x70 | (bytes[6]! & 0x0f);
  bytes[8] = 0x80 | (bytes[8]! & 0x3f);
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function env(name: string): string | undefined {
  return typeof process === "undefined" ? undefined : process.env[name];
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Records LLM calls for Evalryx Spend. `track` never throws and never waits for the network: calls
 * go into a bounded queue and are sent in batches of up to 500, retrying 429 and 5xx answers. Each
 * call gets a UUIDv7 `callId`, so a retried batch is stored once. Call `flush()` before a
 * serverless function returns.
 */
export class Tracker {
  dropped = 0;
  private readonly key: string;
  private readonly base: string;
  private readonly options: Required<
    Pick<TrackerOptions, "flushIntervalMs" | "maxQueue" | "maxAttempts" | "retryDelayMs" | "timeoutMs">
  >;
  private readonly fetcher: typeof fetch;
  private readonly warn: (message: string) => void;
  private readonly environment: Call["environment"];
  private queue: Record<string, unknown>[] = [];
  private sending: Promise<void> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | undefined;
  private closed = false;

  constructor(options: TrackerOptions = {}) {
    const key = options.apiKey ?? env("EVALRYX_API_KEY");
    if (!key) throw new Error("Pass apiKey or set EVALRYX_API_KEY");
    this.key = key;
    const url = (options.baseUrl ?? env("EVALRYX_API_URL") ?? DEFAULT_API_URL).replace(/\/+$/, "");
    this.base = url.endsWith(API_PREFIX) ? url : url + API_PREFIX;
    this.options = {
      flushIntervalMs: options.flushIntervalMs ?? 1000,
      maxQueue: options.maxQueue ?? 10_000,
      maxAttempts: Math.max(1, options.maxAttempts ?? 3),
      retryDelayMs: options.retryDelayMs ?? 500,
      timeoutMs: options.timeoutMs ?? 10_000,
    };
    this.fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.warn = options.onWarning ?? ((message) => console.warn(`[evalryx] ${message}`));
    this.environment = options.environment;
    this.timer = setInterval(() => void this.flush(), this.options.flushIntervalMs);
    if (typeof this.timer === "object" && this.timer && "unref" in this.timer) this.timer.unref();
  }

  /** Queue one call and return its `callId`. Never throws; a full queue drops the call. */
  track(call: Call): string {
    const callId = call.callId ?? newCallId();
    try {
      if (this.closed || this.queue.length >= this.options.maxQueue) {
        this.dropped++;
        if (!this.closed) this.warn(`call queue is full; dropped call ${callId}`);
        return callId;
      }
      const body: Record<string, unknown> = {
        call_id: callId,
        occurred_at: (call.occurredAt ?? new Date()).toISOString(),
        model: call.model,
        input_tokens: Math.trunc(call.inputTokens ?? 0),
        output_tokens: Math.trunc(call.outputTokens ?? 0),
        status: call.status ?? "ok",
      };
      const optional: Record<string, unknown> = {
        provider: call.provider,
        customer_id: call.customerId,
        feature: call.feature,
        latency_ms: call.latencyMs === undefined ? undefined : Math.round(call.latencyMs),
        error_type: call.errorType,
        cache_read_tokens: call.cacheReadTokens,
        cache_write_5m_tokens: call.cacheWrite5mTokens,
        cache_write_1h_tokens: call.cacheWrite1hTokens,
        reported_cost: call.reportedCost,
        reported_currency: call.reportedCurrency,
        signals: call.signals?.length ? call.signals : undefined,
        metadata: call.metadata && Object.keys(call.metadata).length ? call.metadata : undefined,
        request_id: call.requestId,
        trace_id: call.traceId,
        user_id: call.userId,
        environment: call.environment ?? this.environment,
      };
      for (const [name, value] of Object.entries(optional)) if (value !== undefined) body[name] = value;
      this.queue.push(body);
      if (this.queue.length >= MAX_CALLS_PER_REQUEST) void this.flush();
    } catch {
      this.dropped++;
      this.warn(`could not queue call ${callId}`);
    }
    return callId;
  }

  /** Send every queued call. Resolves when they were sent or given up; never rejects. */
  flush(): Promise<void> {
    this.sending = this.sending.then(async () => {
      while (this.queue.length) {
        const batch = this.queue.splice(0, MAX_CALLS_PER_REQUEST);
        await this.send(batch);
      }
    });
    return this.sending;
  }

  /** Send what is queued, then stop. Later calls to `track` are dropped. */
  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.flush();
    this.closed = true;
  }

  /** Ask before a call whether `customerId` may make it. Throws `EvalryxError`. */
  async admission(
    customerId: string,
    options: { environment?: Call["environment"] } = {},
  ): Promise<Admission> {
    const environment = options.environment ?? this.environment;
    const reply = (await this.post("/calls/admission", {
      customer_id: customerId,
      ...(environment ? { environment } : {}),
    })) as Record<string, unknown>;
    const decision = (reply.decision as Admission["decision"]) ?? "allow";
    const number = (name: string) => (typeof reply[name] === "number" ? (reply[name] as number) : undefined);
    return {
      decision,
      allowed: decision !== "deny",
      budgetKey: reply.budget_key as string | undefined,
      currency: reply.currency as string | undefined,
      spent: number("spent"),
      limit: number("limit"),
      warningAmount: number("warning_amount"),
      periodEnd: reply.period_end as string | undefined,
      coverageComplete: reply.coverage_complete !== false,
      reasons: Array.isArray(reply.reasons) ? (reply.reasons as string[]) : [],
    };
  }

  private async send(batch: Record<string, unknown>[]): Promise<void> {
    try {
      const reply = (await this.post("/calls", { calls: batch })) as {
        results?: { status?: string; call_id?: string; reason?: string; message?: string }[];
      } | null;
      for (const result of reply?.results ?? []) {
        if (result.status === "rejected") {
          this.warn(`rejected call ${result.call_id}: ${result.reason} ${result.message ?? ""}`.trim());
        }
      }
    } catch (error) {
      this.dropped += batch.length;
      this.warn(`did not record ${batch.length} calls: ${error instanceof Error ? error.message : error}`);
    }
  }

  private async post(path: string, body: unknown): Promise<unknown> {
    const attempts = this.options.maxAttempts;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      let response: Response;
      try {
        response = await this.fetcher(this.base + path, {
          method: "POST",
          headers: { authorization: `Bearer ${this.key}`, "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(this.options.timeoutMs),
        });
      } catch (error) {
        if (attempt === attempts) {
          throw new EvalryxError(
            undefined,
            "network_error",
            error instanceof Error ? error.name : "fetch failed",
          );
        }
        await sleep(this.options.retryDelayMs * 2 ** (attempt - 1));
        continue;
      }
      if (response.ok) {
        const text = await response.text();
        return text ? JSON.parse(text) : null;
      }
      if (attempt < attempts && (response.status === 429 || response.status >= 500)) {
        const retryAfter = Number(response.headers.get("retry-after"));
        await sleep(
          Number.isFinite(retryAfter) && response.headers.has("retry-after")
            ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, retryAfter * 1000))
            : this.options.retryDelayMs * 2 ** (attempt - 1),
        );
        continue;
      }
      let error: { code?: string; message?: string; request_id?: string } = {};
      try {
        error = ((await response.json()) as { error?: typeof error }).error ?? {};
      } catch {
        error = {};
      }
      throw new EvalryxError(
        response.status,
        error.code ?? `http_${response.status}`,
        error.message ?? response.statusText,
        error.request_id ?? response.headers.get("x-request-id") ?? undefined,
      );
    }
    throw new Error("unreachable");
  }
}
