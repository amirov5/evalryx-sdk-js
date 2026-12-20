# Evalryx TypeScript SDK — agent guide

`@evalryx/sdk`: records LLM calls for Evalryx Spend (`Tracker`, `wrap`) and asks for customer
admission. Usage: `README.md`. Check: `pnpm check` (format, types, tests, build).

- The backend (`../evalryx-backend`) owns every shape: mirror `spend/CallParser` fields; never invent
  fields here. Keep parity with the Python SDK (`../evalryx-sdk`).
- Never send prompt or completion text. `Tracker.track` must never throw or wait for the network.
- `wrap` duck-types the Anthropic and OpenAI clients; never import them. No runtime dependencies.
