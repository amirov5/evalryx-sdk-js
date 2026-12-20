import { Tracker, type Call } from "./tracker.js";

/**
 * Record every call an Anthropic or OpenAI client makes, without changing how you call it.
 * `messages.create` (Anthropic) and `chat.completions.create` / `responses.create` (OpenAI) are
 * timed and their token usage is sent with a `Tracker`; everything else passes through. Neither
 * SDK is imported, and no prompt or completion text is read or sent.
 */
export interface WrapOptions {
  tracker?: Tracker;
  customerId?: string;
  feature?: string;
  metadata?: Record<string, unknown>;
}

/** Per-call options, given as `evalryx: {...}` in the request; removed before the provider sees it. */
export interface CallOptions {
  customerId?: string;
  feature?: string;
  metadata?: Record<string, unknown>;
  signals?: string[];
}

type Usage = Pick<
  Call,
  "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWrite5mTokens" | "cacheWrite1hTokens"
>;
type Reader = (value: any) => Usage | undefined;

let shared: Tracker | undefined;

/** The process-wide tracker, created on first use from `EVALRYX_API_KEY`. */
export function defaultTracker(): Tracker {
  shared ??= new Tracker();
  return shared;
}

export function wrap<T extends object>(client: T, options: WrapOptions = {}): T {
  const value = client as any;
  if (value?.messages && typeof value.messages.create === "function") {
    return replace(client, { messages: resource(value.messages, "anthropic", anthropicUsage, options) });
  }
  if (value?.chat?.completions && typeof value.chat.completions.create === "function") {
    const replaced: Record<string, unknown> = {
      chat: replace(value.chat, {
        completions: resource(value.chat.completions, "openai", openaiChatUsage, options),
      }),
    };
    if (value.responses && typeof value.responses.create === "function") {
      replaced.responses = resource(value.responses, "openai", openaiResponsesUsage, options);
    }
    return replace(client, replaced);
  }
  throw new TypeError("wrap() supports Anthropic and OpenAI clients");
}

function replace<T extends object>(target: T, replaced: Record<PropertyKey, unknown>): T {
  return new Proxy(target, {
    get(object, property, receiver) {
      if (Object.prototype.hasOwnProperty.call(replaced, property)) return (replaced as any)[property];
      const result = Reflect.get(object, property, receiver);
      return typeof result === "function" ? result.bind(object) : result;
    },
  });
}

function resource(target: any, provider: string, read: Reader, options: WrapOptions): unknown {
  const create = (body: Record<string, any> = {}, ...rest: unknown[]) => {
    const { evalryx, ...request } = body as { evalryx?: CallOptions } & Record<string, unknown>;
    const context = {
      customerId: evalryx?.customerId ?? options.customerId,
      feature: evalryx?.feature ?? options.feature,
      metadata: evalryx?.metadata ?? options.metadata,
      signals: evalryx?.signals,
    };
    const model = String(request.model ?? "unknown");
    const started = performance.now();
    const record = (usage: Usage | undefined, actualModel?: string) => {
      if (!usage) return;
      (options.tracker ?? defaultTracker()).track({
        model: actualModel || model,
        provider,
        latencyMs: performance.now() - started,
        ...context,
        ...usage,
      });
    };
    const recordError = (error: unknown) => {
      (options.tracker ?? defaultTracker()).track({
        model,
        provider,
        status: "error",
        errorType: error instanceof Error ? error.constructor.name : "Error",
        latencyMs: performance.now() - started,
        ...context,
      });
    };
    let pending: any;
    try {
      pending = target.create(request, ...rest);
    } catch (error) {
      recordError(error);
      throw error;
    }
    const finish = (result: any) => {
      if (result && typeof result[Symbol.asyncIterator] === "function" && result.usage === undefined) {
        return stream(result, record);
      }
      record(read(result), result?.model);
      return result;
    };
    if (!pending || typeof pending.then !== "function") return finish(pending);
    const mapped = Promise.resolve(pending).then(finish, (error: unknown) => {
      recordError(error);
      throw error;
    });
    return new Proxy(pending, {
      get(object, property) {
        if (property === "then") return mapped.then.bind(mapped);
        if (property === "catch") return mapped.catch.bind(mapped);
        if (property === "finally") return mapped.finally.bind(mapped);
        const result = Reflect.get(object, property, object);
        return typeof result === "function" ? result.bind(object) : result;
      },
    });
  };
  return replace(target, { create });
}

function stream(source: any, record: (usage: Usage | undefined, model?: string) => void): unknown {
  const usage: Usage = {};
  let model: string | undefined;
  let seen = false;
  let done = false;
  const close = () => {
    if (done) return;
    done = true;
    if (seen) record(usage, model);
  };
  async function* iterate() {
    try {
      for await (const event of source) {
        const found = streamUsage(event);
        if (found) {
          seen = true;
          model = found.model ?? model;
          for (const [name, value] of Object.entries(found.usage)) {
            if (value) (usage as Record<string, number>)[name] = value as number;
          }
        }
        yield event;
      }
    } finally {
      close();
    }
  }
  return replace(source, { [Symbol.asyncIterator]: () => iterate() });
}

function streamUsage(event: any): { model?: string; usage: Usage } | undefined {
  if (event?.type === "message_start") {
    const usage = anthropicUsage(event.message);
    return usage ? { model: event.message?.model, usage } : undefined;
  }
  if (event?.type === "message_delta" && event.usage?.output_tokens) {
    return { usage: { outputTokens: event.usage.output_tokens } };
  }
  if (event?.type === "response.completed") {
    const usage = openaiResponsesUsage(event.response);
    return usage ? { model: event.response?.model, usage } : undefined;
  }
  if (event?.type === undefined && event?.usage && Array.isArray(event?.choices)) {
    const usage = openaiChatUsage(event);
    return usage ? { model: event.model, usage } : undefined;
  }
  return undefined;
}

export function anthropicUsage(message: any): Usage | undefined {
  const usage = message?.usage;
  if (!usage) return undefined;
  const result: Usage = { inputTokens: usage.input_tokens ?? 0, outputTokens: usage.output_tokens ?? 0 };
  if (usage.cache_read_input_tokens) result.cacheReadTokens = usage.cache_read_input_tokens;
  const five = usage.cache_creation?.ephemeral_5m_input_tokens;
  const hour = usage.cache_creation?.ephemeral_1h_input_tokens;
  if (five || hour) {
    if (five) result.cacheWrite5mTokens = five;
    if (hour) result.cacheWrite1hTokens = hour;
  } else if (usage.cache_creation_input_tokens) {
    result.cacheWrite5mTokens = usage.cache_creation_input_tokens;
  }
  return result;
}

export function openaiChatUsage(completion: any): Usage | undefined {
  const usage = completion?.usage;
  if (!usage) return undefined;
  const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
  const result: Usage = {
    inputTokens: Math.max(0, (usage.prompt_tokens ?? 0) - cached),
    outputTokens: usage.completion_tokens ?? 0,
  };
  if (cached) result.cacheReadTokens = cached;
  return result;
}

export function openaiResponsesUsage(response: any): Usage | undefined {
  const usage = response?.usage;
  if (!usage) return undefined;
  const cached = usage.input_tokens_details?.cached_tokens ?? 0;
  const result: Usage = {
    inputTokens: Math.max(0, (usage.input_tokens ?? 0) - cached),
    outputTokens: usage.output_tokens ?? 0,
  };
  if (cached) result.cacheReadTokens = cached;
  return result;
}
