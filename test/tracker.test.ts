import { afterEach, describe, expect, it, vi } from "vitest";

import { EvalryxError, newCallId, Tracker } from "../src/index.js";

type Sent = { url: string; headers: Record<string, string>; body: any };

function server(answer: (body: any, index: number) => Response | Promise<Response>) {
  const sent: Sent[] = [];
  const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    sent.push({ url: String(url), headers: init?.headers as Record<string, string>, body });
    return answer(body, sent.length - 1);
  });
  return { sent, fetch: fetcher as unknown as typeof fetch };
}

function accepted(body: any) {
  const results = body.calls.map((call: any, index: number) => ({
    index,
    call_id: call.call_id,
    status: "accepted",
  }));
  return Response.json({ accepted: results.length, replayed: 0, rejected: 0, results });
}

const trackers: Tracker[] = [];
function tracker(options: ConstructorParameters<typeof Tracker>[0]) {
  const created = new Tracker({
    apiKey: "evr_ak_test",
    flushIntervalMs: 60_000,
    retryDelayMs: 0,
    ...options,
  });
  trackers.push(created);
  return created;
}

afterEach(async () => {
  await Promise.all(trackers.splice(0).map((created) => created.close()));
});

describe("Tracker", () => {
  it("sends calls to the hosted API with the key only and no content", async () => {
    const api = server(accepted);
    const spend = tracker({ fetch: api.fetch });
    const callId = spend.track({
      model: "claude-opus-5-5",
      inputTokens: 1200,
      outputTokens: 300,
      provider: "anthropic",
      customerId: "acme",
      feature: "support-reply",
      latencyMs: 850.4,
      cacheReadTokens: 100,
      reportedCost: 0.012345,
      occurredAt: new Date("2026-12-19T10:00:00Z"),
    });
    await spend.flush();

    expect(api.sent[0]!.url).toBe("https://api.evalryx.com/api/v1/calls");
    expect(api.sent[0]!.headers.authorization).toBe("Bearer evr_ak_test");
    expect(api.sent[0]!.body.calls[0]).toEqual({
      call_id: callId,
      occurred_at: "2026-12-19T10:00:00.000Z",
      model: "claude-opus-5-5",
      input_tokens: 1200,
      output_tokens: 300,
      status: "ok",
      provider: "anthropic",
      customer_id: "acme",
      feature: "support-reply",
      latency_ms: 850,
      cache_read_tokens: 100,
      reported_cost: 0.012345,
    });
  });

  it("sends batches of at most 500 to a custom URL, each call once", async () => {
    const api = server(accepted);
    const spend = tracker({ fetch: api.fetch, baseUrl: "https://self.example.com/" });
    for (let n = 0; n < 1201; n++) spend.track({ model: "m", inputTokens: n });
    await spend.flush();
    const sizes = api.sent.map((request) => request.body.calls.length);
    expect(Math.max(...sizes)).toBe(500);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(1201);
    expect(new Set(api.sent.flatMap((r) => r.body.calls.map((c: any) => c.call_id))).size).toBe(1201);
    expect(api.sent.every((r) => r.url === "https://self.example.com/api/v1/calls")).toBe(true);
  });

  it("retries 5xx and 429 with the same call IDs", async () => {
    const api = server((body, index) =>
      index === 0
        ? new Response(null, { status: 503 })
        : index === 1
          ? new Response(null, { status: 429, headers: { "retry-after": "0" } })
          : accepted(body),
    );
    const spend = tracker({ fetch: api.fetch });
    spend.track({ model: "m" });
    await spend.flush();
    expect(api.sent).toHaveLength(3);
    expect(new Set(api.sent.map((r) => r.body.calls[0].call_id)).size).toBe(1);
    expect(spend.dropped).toBe(0);
  });

  it("never throws, counts what it could not record and warns", async () => {
    const warnings: string[] = [];
    const api = server(() => Response.json({ error: { code: "forbidden", message: "no" } }, { status: 403 }));
    const spend = tracker({ fetch: api.fetch, onWarning: (m) => warnings.push(m) });
    expect(() => spend.track({ model: "m" })).not.toThrow();
    await spend.flush();
    expect(spend.dropped).toBe(1);
    expect(warnings.join()).toContain("did not record 1 calls");

    const full = tracker({ fetch: api.fetch, maxQueue: 1, onWarning: () => {} });
    full.track({ model: "m" });
    full.track({ model: "m" });
    expect(full.dropped).toBe(1);
  });

  it("answers admission with the deciding budget, and throws when refused", async () => {
    const api = server(async (body) => {
      expect(body).toEqual({ customer_id: "acme", environment: "staging" });
      return Response.json({
        decision: "degrade",
        budget_key: "acme-monthly",
        spent: 4.5,
        limit: 5,
        reasons: ["warning_reached"],
      });
    });
    const spend = tracker({ fetch: api.fetch, environment: "staging" });
    const admission = await spend.admission("acme");
    expect(admission).toMatchObject({
      decision: "degrade",
      allowed: true,
      budgetKey: "acme-monthly",
      spent: 4.5,
    });
    expect(api.sent[0]!.url).toBe("https://api.evalryx.com/api/v1/calls/admission");

    const refused = tracker({
      fetch: server(() =>
        Response.json({ error: { code: "validation_failed", message: "x" } }, { status: 400 }),
      ).fetch,
    });
    await expect(refused.admission("")).rejects.toBeInstanceOf(EvalryxError);
  });

  it("needs a key and makes UUIDv7 call IDs", () => {
    const saved = process.env.EVALRYX_API_KEY;
    delete process.env.EVALRYX_API_KEY;
    expect(() => new Tracker()).toThrow(/EVALRYX_API_KEY/);
    if (saved !== undefined) process.env.EVALRYX_API_KEY = saved;
    const id = newCallId();
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
