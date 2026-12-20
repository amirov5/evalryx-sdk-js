# Evalryx SDK for TypeScript and JavaScript

Record what every LLM call costs with [Evalryx](https://evalryx.com) Spend, per customer and feature,
and ask before a call whether a customer is within budget. Node 20+, Bun, Deno and edge runtimes
with `fetch`. Apache-2.0.

```bash
npm install @evalryx/sdk
```

Create an API key with **Record AI calls (Spend)** (`calls:write`) for one project. The key is the
only setting:

```bash
export EVALRYX_API_KEY=evr_ak_...
```

## Wrap your client

```ts
import Anthropic from "@anthropic-ai/sdk";
import { wrap } from "@evalryx/sdk";

const client = wrap(new Anthropic(), { feature: "support-reply" });

const reply = await client.messages.create({
  model: "claude-opus-5-5",
  max_tokens: 1024,
  messages: [{ role: "user", content: "Hello" }],
  evalryx: { customerId: "acme" }, // removed before the request reaches Anthropic
});
```

`wrap` works with the Anthropic and OpenAI clients (`messages.create`, `chat.completions.create`,
`responses.create`). Your code doesn't change, `.withResponse()` and other request helpers keep
working, and no prompt or completion text leaves your process. A failed call is recorded with
`status: "error"` and rejects as before. Streams are recorded when they finish; OpenAI chat streams
need `stream_options: { include_usage: true }` to report usage. TypeScript users pass the per-call
`evalryx` option with a cast (`as never`) where the provider's request type is strict.

## Record a call yourself

```ts
import { Tracker } from "@evalryx/sdk";

const spend = new Tracker(); // EVALRYX_API_KEY; EVALRYX_API_URL only for a self-hosted Evalryx
spend.track({
  model: "claude-haiku-5-5",
  provider: "anthropic",
  inputTokens: 1200,
  outputTokens: 300,
  customerId: "acme",
  feature: "classify-ticket",
  latencyMs: 420,
});
await spend.flush(); // before a serverless function returns
```

`track` never throws and never waits for the network. Calls go into a bounded queue and are sent in
batches of up to 500, retrying 429 and 5xx answers. Each call gets a time-ordered `callId`
(UUIDv7), so a retried batch is stored once. `spend.dropped` counts calls that were not recorded,
and `onWarning` (default `console.warn`) says why.

## Customer budgets

Set a budget on the customer's row in Spend → Customers, then ask before an expensive call:

```ts
const admission = await spend.admission("acme");
if (admission.decision === "deny") throw new Error("This customer's AI budget is used up");
const model = admission.decision === "degrade" ? "claude-haiku-5-5" : "claude-opus-5-5";
```

`decision` is `allow`, `degrade` or `deny`, with the deciding `budgetKey`, `spent`, `limit` and
`reasons`. A customer without a budget gets `allow`. `admission` throws `EvalryxError` if the API
refuses or can't be reached; decide whether your app then allows or denies.

## Develop

```bash
pnpm install && pnpm check
```
