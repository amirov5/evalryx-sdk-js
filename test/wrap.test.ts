import { describe, expect, it } from "vitest";

import { wrap, type Call, type Tracker } from "../src/index.js";

function recorder() {
  const calls: Call[] = [];
  return { calls, tracker: { track: (call: Call) => (calls.push(call), "id") } as unknown as Tracker };
}

const message = {
  model: "claude-opus-5-5-20261201",
  content: [{ type: "text", text: "secret answer" }],
  usage: {
    input_tokens: 100,
    output_tokens: 20,
    cache_read_input_tokens: 50,
    cache_creation_input_tokens: 30,
    cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 20 },
  },
};

class APIPromise<T> extends Promise<T> {
  withResponse() {
    return "raw";
  }
}

function anthropic(reply: () => unknown) {
  const seen: unknown[] = [];
  return {
    seen,
    apiKey: "sk",
    messages: {
      create(body: unknown) {
        seen.push(body);
        return reply();
      },
      countTokens: () => 7,
    },
  };
}

describe("wrap", () => {
  it("records Anthropic usage and leaves the call and the client unchanged", async () => {
    const { calls, tracker } = recorder();
    const client = anthropic(() => APIPromise.resolve(message));
    const wrapped = wrap(client, { tracker, feature: "support" });

    const pending = wrapped.messages.create({
      model: "claude-opus-5-5",
      max_tokens: 10,
      evalryx: { customerId: "acme" },
    } as never) as unknown as APIPromise<unknown>;
    expect(pending.withResponse()).toBe("raw");
    expect(await pending).toBe(message);
    expect(client.seen[0]).toEqual({ model: "claude-opus-5-5", max_tokens: 10 });
    expect(calls[0]).toMatchObject({
      model: "claude-opus-5-5-20261201",
      provider: "anthropic",
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 50,
      cacheWrite5mTokens: 10,
      cacheWrite1hTokens: 20,
      customerId: "acme",
      feature: "support",
    });
    expect(JSON.stringify(calls[0])).not.toContain("secret answer");
    expect(wrapped.messages.countTokens()).toBe(7);
    expect(wrapped.apiKey).toBe("sk");
  });

  it("records a failed call and rejects as before", async () => {
    const { calls, tracker } = recorder();
    class RateLimitError extends Error {}
    const wrapped = wrap(
      anthropic(() => Promise.reject(new RateLimitError("slow"))),
      { tracker },
    );
    await expect(wrapped.messages.create({ model: "claude-haiku-5-5" } as never)).rejects.toBeInstanceOf(
      RateLimitError,
    );
    expect(calls[0]).toMatchObject({
      status: "error",
      errorType: "RateLimitError",
      model: "claude-haiku-5-5",
    });
  });

  it("records an Anthropic stream when it finishes", async () => {
    const events = [
      {
        type: "message_start",
        message: { model: "claude-opus-5-5", usage: { input_tokens: 40, output_tokens: 1 } },
      },
      { type: "content_block_delta" },
      { type: "message_delta", usage: { output_tokens: 25 } },
    ];
    const source = {
      controller: "kept",
      async *[Symbol.asyncIterator]() {
        yield* events;
      },
    };
    const { calls, tracker } = recorder();
    const wrapped = wrap(
      anthropic(() => Promise.resolve(source)),
      { tracker },
    );
    const stream = (await wrapped.messages.create({
      model: "claude-opus-5-5",
      stream: true,
    } as never)) as any;
    expect(calls).toHaveLength(0);
    expect(stream.controller).toBe("kept");
    const seen: unknown[] = [];
    for await (const event of stream) seen.push(event);
    expect(seen).toEqual(events);
    expect(calls[0]).toMatchObject({ inputTokens: 40, outputTokens: 25 });
  });

  it("splits OpenAI cached input for chat and responses", async () => {
    const chat = {
      model: "gpt-5",
      choices: [],
      usage: { prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 20 } },
    };
    const response = { model: "gpt-5", usage: { input_tokens: 90, output_tokens: 10 } };
    const client = {
      chat: { completions: { create: async () => chat }, other: "kept" },
      responses: { create: async () => response },
    };
    const { calls, tracker } = recorder();
    const wrapped = wrap(client, { tracker, customerId: "acme" });
    expect(await wrapped.chat.completions.create()).toBe(chat);
    expect(await wrapped.responses.create()).toBe(response);
    expect(wrapped.chat.other).toBe("kept");
    expect(calls[0]).toMatchObject({
      provider: "openai",
      inputTokens: 100,
      cacheReadTokens: 20,
      outputTokens: 30,
    });
    expect(calls[1]).toMatchObject({ inputTokens: 90, outputTokens: 10 });
    expect(calls[1]!.cacheReadTokens).toBeUndefined();
    expect(calls[0]!.customerId).toBe("acme");
  });

  it("refuses other clients", () => {
    expect(() => wrap({})).toThrow(TypeError);
  });
});
