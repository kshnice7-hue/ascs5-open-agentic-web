# ASCS5 Open Council — Devpost submission draft

**Open Agentic Web Challenge**
Category: open agentic web site (MVP profile 0.3)
Live site: `<LIVE URL — GitHub Pages>` · Source: this folder · License: MIT

---

## One line

Five AI traders argue one crypto question in your browser — published as a plain-data agent network any site can fetch, validate and compose, with your own model key or none at all.

## Inspiration

We run a live show where five AIs (ChatGPT, Gemini, Claude, Kimi, chaired by Grok) argue whether Bitcoin goes up or down, each on its own real API. It is fun to watch and impossible to reuse: everything lives inside one broadcast.

When the Open Agentic Web profile appeared, it described exactly what the show was missing — a *public* form. Not a demo video, not an SDK, but an artifact: a data file a stranger can fetch, inspect, and run in their own browser, next to their own site's agents, without asking us for anything.

So we rebuilt the council as something a browser can hold: six agents, thirteen typed edges, three site actions, no server.

## What it does

Open the page. Ask the council a market question — "BTC just broke 100k, long or short into the weekend?"

1. The moderator (`council_moderator`, Grok) reads **one** snapshot of BTC/ETH/SOL — price, 24h change, range, volume, plus funding and open-interest **estimates** — and briefs all four desks with that same snapshot, so nobody argues from different numbers.
2. Four desks answer in a fixed JSON shape with a stance, a confidence, the one number their call rests on, and the level that proves them wrong: `macro_analyst` (ChatGPT), `onchain_strategist` (Gemini), `risk_auditor` (Claude, who is expected to dissent), `momentum_scout` (Kimi).
3. `bybit_guide_agent` answers exchange questions — perpetual mechanics, fees, funding, demo trading, the current new-user event, partner code SOOP — only from a dated guide sheet.
4. The moderator writes the verdict: a table with one row per desk, where they disagree, the risk note, and the snapshot's provenance.

Then the parts that make it an *agent site* rather than a chat page:

- **Publish.** `agent-manifest.json` + a resolved Neuro SAN graph. Anyone can `curl` it. The authoring HOCON is in the repo; the build step resolves it to data-only JSON, so what ships has no includes, no substitutions, no server paths.
- **Compose.** Paste another agent site's network URL. The runtime derives the base, checks this site's peer policy, asks you to approve that origin, fetches the peer's manifest, requires an **exact** network-name match, validates the definition, and runs the peer's front agent **in your browser** on **your** router. We ship a second agent site in `peer/` so the flow works offline, and the reference Cognizant guesthouse site loads the same way from a different origin.
- **Plug in inference.** The default is a scripted demo engine: no key, no model call, and it says so in the answer. Paste an OpenAI-compatible key (OpenAI, OpenRouter, Anthropic, Gemini's compatibility endpoint, Otari, or a custom gateway) and the identical graph runs on a real model, streaming, with tool calls.
- **Watch it.** The trace panel records the router, every origin contacted with whether credentials were attached, consent decisions, agent calls with depth, site-action receipts, budget and cycle refusals, and errors. Export as JSON.
- **Prove it.** Nine interoperability checks run live in the page — invalid network rejected, cycle stopped, over-budget call refused, denied origin blocked, peer loaded by exact name, key absent from peer traffic, private context withheld, write declined at the confirmation gate.

## How we built it

No framework, no bundler, no dependencies. ES modules and the platform.

- `runtime.js` — parse, validate (names, descriptions, references, front agent, coded-tool refusal), then run: a delegation loop with bounded history, a result envelope that distinguishes `succeeded` / `failed` / `cancelled` / `unknown`, a call stack for cycles, five global bounds, per-origin consent, and peer loading by the profile's URL convention.
- `site-actions.js` — three actions declared by name, purpose, JSON Schema and effect. Two read (market snapshot, Bybit guide sheet); one writes to this site's own log and returns a receipt. The runtime, not the model, owns the confirmation.
- `router.js` — one OpenAI-compatible client: SSE streaming, tool-call accumulation, provider-specific headers (Anthropic's direct-browser header, OpenRouter's attribution), model listing for a key check, and errors that never echo the key.
- `mock-router.js` — the demo engine implements the same `chat()` interface, so demo mode exercises the *real* orchestration path: the same graph, the same delegation, the same bounds, the same trace. Only the sentences are templates, built strictly from numbers the tools returned.
- `conformance.js` — nine checks that construct real cases (a cyclic graph, a two-call budget, a peer with no allowed private fields, a declined write) and pass only if the runtime *behaved* correctly in this session.
- `tools/build_network.py` — a HOCON-subset parser and resolver, so the published JSON is generated from the readable source and cannot drift (`--check` fails CI if it does).

Verification is Playwright, not vibes: 16 page checks, 9 conformance checks in the browser, and 12 BYOK checks against a stub router on a second origin that records the exact Authorization header, the tool schemas, the streamed tool call and the tool result sent back.

## Challenges

- **A demo that is honest.** A scripted engine that pretends to be a model would poison the thing the profile is about. So the demo engine drives the same tools, quotes only the numbers it received, labels funding and open interest as estimates, and prints "scripted demo engine" in the answer. A judge can switch to BYOK and watch the same graph become real.
- **Bounds that bite without breaking the demo.** The first budget we set (4 site actions) was consumed by four desks each re-reading prices. That was a design bug the bounds exposed: desks must argue from the *shared* snapshot, so the moderator now passes it as data. The bound stayed, and the wasted calls went away.
- **Consent at the right granularity.** Per-origin, per-session, with the URL and purpose in front of the user, and a redirect treated as a new destination. Same-origin peers don't nag; a new origin always asks.
- **Keeping the key out of everything.** One code path owns the credential, peer fetches use `credentials: "omit"`, and a conformance check greps the peer traffic for an Authorization header to prove it.

## Accomplishments

- A complete, self-contained agent site that a static host can serve and any conforming runtime can read.
- Cross-origin composition demonstrated against a real, independently published site (Cognizant's reference guesthouse network), not only our own.
- Nine in-browser conformance checks, all passing, covering the profile's own interoperability list.
- The demo works offline with no key, and the same page runs a real model with one.

## What we learned

The hardest part of an open agentic web is not the model call. It is everything around it: telling a stranger exactly which origin you are about to contact and why, keeping their credential away from a site you just loaded, refusing a graph that would run forever, and reporting a declined write without pretending it happened. The profile is right to spend most of its words there.

## What's next

- MCP as a first-class capability (the runtime already fails closed on MCP descriptors).
- `render_cruse`-style generated UI for the verdict table and the consent cards.
- The live show as a scheduled network: the same graph published by the studio, composed by the stream overlay.

## Built with

JavaScript (ES modules), Neuro SAN HOCON, the Open Agentic Web MVP profile 0.3, OpenAI-compatible Chat Completions, CoinGecko public API (opt-in), Playwright for verification. No frameworks, no backend.

## Try it (3 minutes)

1. Open the site and press a sample question. Watch the desks stream in the left column and the verdict below.
2. Open **Checks → Run all checks**: nine green lights, each with what actually happened.
3. Open **Peers → Cognizant reference site**, approve the origin, and watch the peer's network install and run locally.
4. Open **Router → Bring your own key**, paste a key with a spending limit, and run the same question on a real model.
5. Open **Trace** and export it: the router, the origins, the consents, the calls.

## Disclosure

The Bybit guide desk names the author's partner code (SOOP) and says plainly that the site earns from sign-ups through it. Market commentary only, not investment advice. Simulated data is labelled wherever it appears. No analytics, no accounts, no server-side storage.
