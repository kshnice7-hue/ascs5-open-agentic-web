# ASCS5 Open Council — an open agentic web site

**Five AI traders debate one crypto question, in your browser, with your key or none at all.**

This is a working implementation of the *Minimum Viable Specification for a Worldwide Agentic Web* (MVP Profile 0.3, Cognizant AI Lab, 18 November 2026). It publishes a six-agent Neuro SAN network as plain data, runs it with a pure JavaScript browser runtime, and can load another site's published network into the same page after you approve the origin.

It is the web form of the ASCS5 live debate: ChatGPT, Gemini, Claude and Kimi argue a market question, a Grok moderator chairs them and writes the verdict, and a Bybit guide desk answers exchange questions.

---

## Why this exists

The council already runs as a live show. What it never had was a public, machine-readable form: an agent graph anyone can fetch, read, run, or compose into their own site. That is what this bundle adds. There is no server, no API proxy, no account, and no publisher-funded inference: open the page and it works, or paste your own model key and it runs on a real model.

---

## The published network

`networks/ascs5-council.json` — 6 agents, 13 edges, front agent `council_moderator`.

| agent | role | model family | talks to |
| --- | --- | --- | --- |
| `council_moderator` | front agent: reads one snapshot, briefs the desks, writes the verdict | Grok | 4 desks, the Bybit guide, 3 site actions, 1 peer network |
| `macro_analyst` | liquidity, rate expectations, flows, dollar strength | ChatGPT | `get_market_snapshot` |
| `onchain_strategist` | funding, open interest, crowding, positioning | Gemini | `get_market_snapshot` |
| `risk_auditor` | invalidation levels, risk budget, the dissent | Claude | `get_market_snapshot` |
| `momentum_scout` | structure, range position, volume, key levels | Kimi | `get_market_snapshot` |
| `bybit_guide_agent` | Bybit products, fees, funding mechanics, events, partner code | Bybit guide | `get_bybit_guide` |

**Site actions** (`site-actions.js`, registered with the runtime by name, purpose, JSON Schema and effect):

| action | effect | what it does |
| --- | --- | --- |
| `get_market_snapshot` | read | BTC/ETH/SOL price, 24h change, range, volume; funding and open interest as labelled **estimates**. Live from CoinGecko only after you approve that origin; otherwise a deterministic simulated snapshot that says so. |
| `get_bybit_guide` | read | a dated guide sheet: perpetuals, fees, funding, demo trading, copy trading, the new-user event, partner code SOOP. |
| `queue_debate_round` | **write** | saves one finished round to this site's own log (localStorage) and returns a receipt. The runtime asks you before it runs. |

**Execution bounds** declared by the network and clamped by the runtime: 9 agent calls, composition depth 2, 4 site-action calls, 60 s wall clock (runtime ceilings: 12 / 3 / 8 / 120 s).

**Authoring form:** `networks/ascs5-council.hocon`. The JSON is generated from it, so the published artifact is genuinely *resolved* — no includes, no substitutions, no publisher-only paths:

```bash
python3 tools/build_network.py          # write networks/ascs5-council.json
python3 tools/build_network.py --check  # fail if the published file is stale
```

---

## How it is built

```
index.html          the page: chat, graph, router settings, peers, trace, checks
app.js              page controller, consent and confirmation dialogs, markdown rendering
runtime.js          parse → validate → run: delegation loop, bounds, peer loading, trace
mock-router.js      the scripted demo engine (same interface as a real router)
router.js           BYOK router: OpenAI-compatible Chat Completions, streaming, error mapping
site-actions.js     the three local actions + the market snapshot and guide data
conformance.js      the nine MVP interoperability checks, run live in the browser
agent-manifest.json network index, router metadata, peer policy, action catalog
networks/           the graph, in authoring (HOCON) and resolved (JSON) form
links.json          peer-network link map
peer/               a second agent site, bundled so the peer flow works offline
tools/              the packaging step (HOCON subset parser + resolver)
tests/              Playwright browser checks and a BYOK round-trip test
```

Execution path of one council round:

```
you ask
  → council_moderator (system prompt = published instructions + runtime policy)
      → get_market_snapshot            (site action, read, arguments validated)
      → macro_analyst / onchain_strategist / risk_auditor / momentum_scout
            each with the same snapshot in its brief
      → bybit_guide_agent              (only when the question is about Bybit)
      → optional peer desk             (consent per origin, then run locally)
  → verdict, with a row per desk, the dissent, the risk note and the snapshot
```

Everything that happens lands in the **Trace** panel: the router in use, every origin contacted and whether credentials were attached, consent decisions, agent calls with depth, site-action receipts, budget and cycle refusals, and errors. Export it as JSON.

---

## Spec conformance (MVP profile 0.3)

| Profile requirement | Where it lives | How it is demonstrated |
| --- | --- | --- |
| §2 Common multi-agent representation: Neuro SAN data model, resolved, data-only | `networks/ascs5-council.json`, built from `.hocon` | 6 agents, 13 typed edges, JSON Schema inputs, `commondefs.replacement_strings` expanded at build time |
| §2.1 Unique names, function descriptions, instructions, invocation schemas, model hints | same | validator rejects duplicates, missing descriptions, dangling references |
| §2.1 Private context deny-by-default | `runtime.js` `dispatch()` | `sly_data` is filtered to fields a peer explicitly allows; withholding is reported in the trace |
| §2.1 External capabilities, fail closed | `runtime.js` | an MCP descriptor is accepted and reported unavailable, never silently used; unknown capabilities return a failure to the agent |
| §3 Browser execution in JavaScript, no server runtime | `runtime.js`, `app.js` | static files only; runs from `python3 -m http.server` or GitHub Pages |
| §3.1 Parse and validate before any model call | `validateNetwork()` | invalid front agent, duplicate names, dangling references and coded-tool definitions are refused (check *Reject an invalid network*) |
| §3.1 Bounded execution | `RUNTIME_MAXIMUMS` + network `limits` | 9 calls / depth 2 / 4 actions / 60 s; third call in a 2-call budget is refused (check *Stop an over-budget request*) |
| §3.1 Cycle handling without banning repetition | `runAgent()` call stack | A→B→A is stopped at the second A (check *Stop a composition cycle*); the same desk may be called again in a later round |
| §3.1 Local site actions with schema, effect, handler; confirmation owned by the runtime | `site-actions.js`, `runtime.invokeSiteAction()` | a write shows origin, action, arguments and request id; a declined write changes nothing (check *Ask the visitor before a write*) |
| §3.1 Accurate outcome reporting | `runtime.dispatch()` result envelope | `succeeded` / `failed` / `cancelled` / `unknown` are distinct and reach the model |
| §3.2 Peer protocol: URL → base + network name, manifest, exact name match, definition fetch | `loadPeer()` | `https://…/guesthouse_agentified/tidewhistle_guesthouse` loads the Cognizant reference site; a missing name fails with the list of published names |
| §3.2 Consent per origin, redirect treated as a new destination | consent dialog | the dialog names the origin, the URL, the purpose, and that no credentials are sent |
| §3.2 Result return through the normal tool path | `runPeer()` | the peer's answer returns as a tool result to the calling agent |
| §3.3 Minimum public files + CORS | `agent-manifest.json`, network JSON, `links.json` | README's deploy section sets CORS; the bundled peer is served with `Access-Control-Allow-Origin: *` |
| §4 Pluggable inference, BYOK, router-only disclosure | `router.js` | the key is a Bearer header to the chosen router only; peer manifests cannot change the router; a missing key stops the call with a setup error |
| §4 Credential handling | `router.js`, `app.js` | key never in URLs, manifests, prompts, action arguments or the trace; `vault`-free, in-memory or opt-in localStorage; delete button |
| §5 Untrusted peer instructions | README, UI | the peers panel states that peer instructions are untrusted input; the graph is validated, not trusted |
| §5 Explicit destinations, consent before contact | consent dialog + trace | every third-party origin appears in the trace with its decision |
| §5 Observable execution | Trace panel | router, origins, consents, agent calls, action receipts, refusals, errors, JSON export |
| §6 MVP interoperability checks | `conformance.js` | nine checks, run in the browser, all passing (see below) |

---

## Run it locally

ES modules and `fetch` need a real origin, so serve the folder (opening the file directly will not work):

```bash
cd competitions/open-agentic-web
python3 -m http.server 8123
# open http://localhost:8123/
```

Nothing else is required. No key, no build step, no network (the demo engine is offline).

**Demo engine vs BYOK.** The default router is the scripted demo engine: deterministic agents over the same graph, the same delegation loop, the same bounds and trace — but the sentences are templates over the numbers the tools returned, and the answer says so. Switch to *Bring your own key* to run the identical graph on a live model.

| Provider | Base URL | Notes |
| --- | --- | --- |
| OpenRouter | `https://openrouter.ai/api/v1` | The most reliable from a static page; one key reaches many model families. Free models are rate limited. |
| OpenAI | `https://api.openai.com/v1` | Direct browser calls work on current accounts; pick a model that supports tool calls. |
| Anthropic | `https://api.anthropic.com/v1` | Sent with `anthropic-dangerous-direct-browser-access`; some organizations block browser calls. |
| Google Gemini | `https://generativelanguage.googleapis.com/v1beta/openai` | Uses Gemini's OpenAI compatibility layer. |
| Otari | `https://api.otari.ai/api/v1` | Challenge sponsor; hosted keys start `otk_v1_`. |
| Custom | any OpenAI-compatible base URL | e.g. a self-hosted LiteLLM gateway. |

The graph needs a model that makes **tool calls**; a model that only writes prose will not delegate, and the round will stop at the moderator.

---

## Deploy to GitHub Pages

1. Push this folder to a repository, then **Settings → Pages → Source: Deploy from a branch → `main`, folder `/` (or `/competitions` if you keep the whole tree).**
2. GitHub Pages serves every file with `Access-Control-Allow-Origin: *`, which is what other sites need to load this network. Any static host with CORS enabled works the same way.
3. Open the Pages URL. HTTPS is required for peer composition in production (loopback HTTP is fine for local development).

Two things to adjust for your own deployment:

- **`allowed_peers`** in `agent-manifest.json` — add the origins whose networks your visitors may load. Same-origin peers need no entry; anything else is refused with a visible error (and the visitor can still be shown the refusal, never a silent fetch).
- **CSP** in `index.html` — `connect-src` currently allows `https:` plus loopback so any https peer and any router works. A production site that knows its peers should list them explicitly.

---

## Tests

Two Playwright scripts, both self-contained (they start their own servers):

```bash
pip install playwright && playwright install chromium
python3 tests/browser-checks.py     # 16 page checks, incl. the 9 conformance checks
python3 tests/byok-roundtrip.py     # 12 checks against a local stub OpenAI-compatible router
```

Last run in this workspace (Chromium 160, headless):

```
16/16 browser checks passed · report: tests/last-run.json
   9/9 conformance checks passed in the browser
   no console errors · no page errors · no failed requests
12/12 BYOK checks passed
   key sent as `Authorization: Bearer …` to the chosen router only
   published tool schemas sent · streamed tool call parsed · tool result fed back
   key never appears in a peer request
```

`tests/browser-checks.py` covers: page boot and validation, bounds display, a full council round with a rendered verdict table, the trace, saving a round (a write with a receipt), the BYOK-without-key setup error, loading the bundled peer, loading the Cognizant reference site cross-origin after consent, refusing a denied origin, the nine conformance checks, and console/network hygiene. Screenshots land in `screenshots/`.

`tests/byok-roundtrip.py` stands up a fake OpenAI-compatible router on a second origin, so the browser must satisfy CORS, streams SSE with a tool call, and records exactly what arrived: the Bearer header, the model, the tool schemas of the published graph, and the tool result sent back on the second request.

---

## Screenshots

- `screenshots/hero.png` — the page after a round: agent activity, verdict table, the published graph.
- `screenshots/council-round.png` — the same round, full page.
- `screenshots/conformance-checks.png` — all nine checks passing in the browser.
- `screenshots/peers.png` — two peer sites loaded, one origin refused by policy.
- `screenshots/consent.png` — the consent dialog that names the origin before it is contacted.

The simulated data in the screenshots is the demo engine's, seeded per hour, and labelled as simulated in the answer.

---

## Privacy and trust

- **Your key.** Held in this tab's memory unless you tick *Remember on this device*; used only as `Authorization: Bearer` on requests to the router you selected; never in a URL, a peer request, an action argument, a prompt or the trace. Delete it with one button. Any script on the page could read a stored key, so use a key with a spending limit — the same warning is in the UI.
- **Third-party origins.** Nothing is contacted without an explicit allow: the consent dialog names the origin, the exact URL, the purpose and what is sent (a plain GET for public JSON, no cookies, no credentials). Remembered approvals are per origin and per session.
- **Peers.** A peer's manifest cannot change your router or see your key. Its instructions are untrusted input to the model, and the UI says so. Private context (`sly_data`) is withheld by default; this site reports the withholding in the trace.
- **Writes.** Only one action writes, it stays on this origin, and the runtime — not the model — asks you first.

---

## What this deliberately does not do

- **No MCP calls.** An MCP descriptor in a network is accepted and reported as unavailable at runtime (fail closed) instead of being silently skipped or faked.
- **No coded tools.** A network that declares `class`/`toolbox` executable tools is refused; the running MVP path is data-only.
- **No cross-site actions.** Site actions stay on their owning origin (out of scope for the MVP).
- **No server, no accounts, no analytics, no retries of unknown writes.** A write whose outcome is unknown is reported as unknown, never repeated.

---

## Credits and license

Built on the specification and examples from [cognizant-ai-labs/agentic-web](https://github.com/cognizant-ai-labs/agentic-web) and the [nsDeploy browser runtime](https://github.com/cognizant-ai-lab/nsdeploy). No code was copied from them: the runtime here is written for this site, in the shape the profile describes (this bundle also mirrors their manifest field names so a compatible runtime can read it).

MIT — see [`LICENSE`](LICENSE).

Market commentary only, not investment advice. The site discloses its Bybit partner code (SOOP) wherever the guide desk mentions it, and says that it earns from sign-ups through that code.
