// app.js — the site's page controller. Builds the runtime, wires the UI, and keeps the
// visitor's router settings. Everything the agents do goes through runtime.js.

import { Runtime, validateNetwork } from "./runtime.js";
import { MockRouter } from "./mock-router.js";
import { createRouter, PROVIDERS, redact } from "./router.js";
import { createRegistry } from "./site-actions.js";
import { runConformance } from "./conformance.js";

const $ = (id) => document.getElementById(id);
const MODEL_LABELS = {
  council_moderator: "Grok",
  macro_analyst: "ChatGPT",
  onchain_strategist: "Gemini",
  risk_auditor: "Claude",
  momentum_scout: "Kimi",
  bybit_guide_agent: "Bybit guide",
};

const state = {
  manifest: null,
  network: null,
  routerMode: "mock",
  liveDataAllowed: false,
  running: false,
  lastPrompt: "",
  lastAnswer: "",
  consents: new Map(),
  peers: [],
  traceLog: [],
};

const mockRouter = new MockRouter({ latency: 160 });

// ---------------------------------------------------------------- trace

function trace(kind, actor, message, data) {
  const text = typeof message === "string" ? message : JSON.stringify(message ?? "");
  const entry = { at: new Date().toISOString(), kind, actor, message: text, data };
  state.traceLog.push(entry);
  if (state.traceLog.length > 500) state.traceLog.shift();
  renderTraceEntry(entry);
  const inChat = ["agent", "peer", "action", "privacy", "error", "policy", "network"].includes(kind);
  if (inChat && !state.runtime?.quiet) renderStreamLine(entry);
}

function renderTraceEntry(entry) {
  const list = $("trace");
  const li = document.createElement("li");
  li.dataset.kind = entry.kind;
  const time = entry.at.slice(11, 19);
  li.innerHTML = `<span class="t">${time}</span><span class="k ${entry.kind}">${entry.kind}</span><span class="a">${escapeHtml(entry.actor)}</span><span class="m">${escapeHtml(entry.message)}</span>`;
  list.appendChild(li);
  while (list.children.length > 400) list.removeChild(list.firstChild);
  list.scrollTop = list.scrollHeight;
}

function renderStreamLine(entry) {
  const stream = $("stream");
  const running = entry.message.startsWith("▶");
  const row = document.createElement("div");
  row.className = `line ${entry.kind}${running ? " running" : ""}`;
  const text = entry.message.replace(/^[▶✔]\s*/, "");
  const what = /^\d+ms$/.test(text) ? `done in ${text}` : text;
  row.innerHTML = `<span class="who">${escapeHtml(entry.actor)}</span><span class="what">${escapeHtml(what)}</span>`;
  stream.appendChild(row);
  stream.scrollTop = stream.scrollHeight;
}

// ---------------------------------------------------------------- helpers

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function inline(text) {
  return escapeHtml(text)
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[\s(])_([^_]+)_/g, "$1<em>$2</em>")
    .replace(/`([^`]+)`/g, "<code>$1</code>");
}

function renderMarkdown(text) {
  const blocks = String(text).trim().split(/\n{2,}/);
  const out = [];
  for (const block of blocks) {
    const lines = block.split("\n");
    if (/^\|/.test(lines[0]) && lines.length >= 2 && /^\|[\s:|-]+\|?$/.test(lines[1].trim())) {
      const cells = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
      const head = cells(lines[0]);
      const body = lines.slice(2).map(cells);
      out.push(
        `<div class="table-wrap"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join("")}</tr></thead><tbody>${body
          .map((row) => `<tr>${row.map((c) => `<td>${inline(c)}</td>`).join("")}</tr>`)
          .join("")}</tbody></table></div>`,
      );
      continue;
    }
    if (lines.every((line) => /^\s*- /.test(line))) {
      out.push(`<ul>${lines.map((line) => `<li>${inline(line.replace(/^\s*- /, ""))}</li>`).join("")}</ul>`);
      continue;
    }
    if (lines.length === 1 && /\*\*[^*]+\*\*/.test(lines[0]) && !/\.$/.test(lines[0])) {
      out.push(`<h3>${inline(lines[0].replace(/\*\*/g, ""))}</h3>`);
      continue;
    }
    out.push(`<p>${lines.map(inline).join("<br />")}</p>`);
  }
  return out.join("");
}

function openDialog(dialog) {
  if (typeof dialog.showModal === "function") dialog.showModal();
  else dialog.setAttribute("open", "");
}

function closeDialog(dialog) {
  if (typeof dialog.close === "function") dialog.close();
  else dialog.removeAttribute("open");
}

/** Consent for a third-party origin. Returns true only on an explicit allow. */
function askConsent(request) {
  const key = request.rememberKey ?? request.origin;
  if (request.autoConsent) return Promise.resolve(true);
  if (state.consents.get(key)) {
    trace("consent", "visitor", `remembered approval reused for ${request.origin}`);
    return Promise.resolve(true);
  }
  if (request.sameOrigin) {
    trace("consent", "visitor", `same-origin peer ${request.origin} needs no new-origin approval`);
    state.consents.set(key, true);
    return Promise.resolve(true);
  }
  const dialog = $("consent-dialog");
  $("consent-origin").textContent = request.origin;
  $("consent-url").textContent = request.url ?? request.origin;
  $("consent-purpose").textContent = request.purpose ?? "load a peer agent network";
  $("consent-extra").textContent = request.sameOrigin ? "This is this site's own origin." : "A redirect to another origin is treated as a new request and asked again.";
  openDialog(dialog);
  return new Promise((resolve) => {
    const done = () => {
      dialog.removeEventListener("close", done);
      const value = dialog.returnValue;
      const allowed = value === "once" || value === "session";
      if (value === "session") state.consents.set(key, true);
      trace("consent", "visitor", `${allowed ? "approved" : "declined"} contact with ${request.origin}${value === "session" ? " (this session)" : ""}`);
      resolve(allowed);
    };
    dialog.addEventListener("close", done);
  });
}

/** Confirmation for a write action proposed by the model. */
function confirmAction(proposal) {
  const dialog = $("confirm-dialog");
  $("confirm-action").textContent = proposal.action;
  $("confirm-effect").textContent = `${proposal.effect} — ${proposal.purpose}`;
  $("confirm-origin").textContent = proposal.origin;
  $("confirm-args").textContent = JSON.stringify(proposal.args, null, 2);
  openDialog(dialog);
  return new Promise((resolve) => {
    const done = () => {
      dialog.removeEventListener("close", done);
      const approved = dialog.returnValue === "approve";
      trace("action", proposal.action, `${approved ? "approved" : "declined"} by the visitor (${proposal.requestId})`);
      resolve(approved);
    };
    dialog.addEventListener("close", done);
  });
}

// ---------------------------------------------------------------- router settings

function storedKey() {
  return sessionStorage.getItem("ascs5.key.session") ?? localStorage.getItem("ascs5.key.local") ?? "";
}

function saveKey(key, remember) {
  sessionStorage.removeItem("ascs5.key.session");
  localStorage.removeItem("ascs5.key.local");
  if (!key) return;
  if (remember) localStorage.setItem("ascs5.key.local", key);
  else sessionStorage.setItem("ascs5.key.session", key);
}

function settings() {
  const provider = $("provider").value || "demo";
  const preset = PROVIDERS.find((p) => p.id === provider);
  return {
    provider,
    baseUrl: $("base-url").value.trim() || preset?.base || "",
    model: $("model").value.trim() || preset?.model || "",
    apiKey: storedKey(),
    stream: true,
  };
}

function activeRouter() {
  if (state.routerMode === "mock") return mockRouter;
  return createRouter(settings());
}

function updateRouterChip() {
  const chip = $("chip-router");
  if (state.routerMode === "mock") {
    chip.dataset.state = "mock";
    chip.textContent = "Demo engine";
    return;
  }
  const s = settings();
  let host = "";
  try {
    host = new URL(s.baseUrl).host;
  } catch {
    host = "no router";
  }
  chip.dataset.state = "byok";
  chip.textContent = `BYOK · ${s.model || "no model"} @ ${host}`;
}

// ---------------------------------------------------------------- network rendering

function renderGraph(network) {
  const graph = network.graph;
  const host = $("graph");
  host.innerHTML = "";
  const ordered = [...graph.nodes].sort((a, b) => (a.name === graph.front ? -1 : b.name === graph.front ? 1 : 0));
  for (const node of ordered) {
    const card = document.createElement("div");
    card.className = `node${node.name === graph.front ? " front" : ""}`;
    card.innerHTML = `
      <div class="node-head">
        <strong>${escapeHtml(node.name)}</strong>
        <em>${escapeHtml(MODEL_LABELS[node.name] ?? "peer agent")}</em>
        ${node.name === graph.front ? '<span class="badge">front agent</span>' : ""}
      </div>
      <p>${escapeHtml(node.description)}</p>
      <div class="edges">${node.out
        .map((edge) => `<span class="edge ${edge.kind}" title="${escapeHtml(edge.kind)}">${escapeHtml(edge.name)}</span>`)
        .join("")}</div>`;
    host.appendChild(card);
  }
}

function renderNetworkBadge(network, validation) {
  $("chip-network").textContent = `network: ${network.name} · ${network.graph.nodes.length} agents`;
  $("chip-bounds").textContent = `bounds: ${network.limits.max_agent_calls} calls · depth ${network.limits.max_composition_depth} · ${Math.round(network.limits.max_wall_clock_ms / 1000)}s`;
  const box = $("validation");
  box.className = `validation ok`;
  const warns = validation.warnings ?? [];
  box.innerHTML = `<strong>Valid</strong> · front ${escapeHtml(network.front)} · ${network.graph.nodes.length} agents · ${network.graph.refs.length} edges · ${
    warns.length ? `${warns.length} note(s)` : "no warnings"
  }`;
  if (warns.length) {
    box.innerHTML += `<ul class="warn">${warns.map((w) => `<li>${escapeHtml(w)}</li>`).join("")}</ul>`;
  }
}

// ---------------------------------------------------------------- boot

async function boot() {
  try {
    const manifestUrl = new URL("agent-manifest.json", location.href).href;
    const response = await fetch(manifestUrl, { credentials: "omit" });
    if (!response.ok) throw new Error(`manifest HTTP ${response.status}`);
    state.manifest = await response.json();
  } catch (error) {
    $("validation").textContent = `Could not load agent-manifest.json: ${error.message}`;
    $("validation").className = "validation bad";
    return;
  }

  const registry = createRegistry({ trace, askConsent, state });
  const runtime = new Runtime({
    manifest: state.manifest,
    manifestBase: location.href,
    router: mockRouter,
    registry,
    trace,
    consent: askConsent,
    confirmAction,
  });
  state.runtime = runtime;
  state.registry = registry;

  $("policy-line").textContent = `Peer policy: ${state.manifest.peer_policy?.mode ?? "closed"} · allowlist: ${
    (state.manifest.allowed_peers ?? []).join(", ") || "none"
  }`;

  try {
    const { network, validation } = await runtime.loadOwnNetwork(state.manifest.networks[0].name);
    state.network = network;
    renderGraph(network);
    renderNetworkBadge(network, validation);
  } catch (error) {
    $("validation").className = "validation bad";
    $("validation").textContent = `Network failed validation: ${error.message}`;
    trace("error", "runtime", error.message);
    return;
  }

  // samples
  const samples = $("samples");
  for (const query of state.manifest.networks[0].sample_queries ?? []) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "sample";
    button.textContent = query;
    button.addEventListener("click", () => {
      $("prompt").value = query;
      $("prompt").focus();
    });
    samples.appendChild(button);
  }

  // provider presets
  const select = $("provider");
  for (const provider of PROVIDERS) {
    const option = document.createElement("option");
    option.value = provider.id;
    option.textContent = provider.label;
    select.appendChild(option);
  }
  select.value = "openrouter";
  applyProvider("openrouter");
  if (storedKey()) {
    $("api-key").value = storedKey();
    const remembered = Boolean(localStorage.getItem("ascs5.key.local"));
    $("remember-key").checked = remembered;
    $("key-status").textContent = remembered
      ? "A key is remembered on this device. Delete it when you are done."
      : "A key is active for this tab.";
  }

  updateRoundCount();
  updateRouterChip();
  trace("network", "runtime", `page ready · ${state.manifest.brand ?? "site"} · router ${state.routerMode}`);
}

function applyProvider(id) {
  const preset = PROVIDERS.find((p) => p.id === id);
  if (!preset) return;
  $("base-url").value = preset.base;
  $("model").value = preset.model;
  $("key-status").textContent = preset.note ?? "";
  updateRouterChip();
}

// ---------------------------------------------------------------- run

async function runRound(event) {
  event?.preventDefault();
  if (state.running) return;
  const prompt = $("prompt").value.trim();
  if (!prompt) {
    $("prompt").focus();
    return;
  }
  state.running = true;
  state.lastPrompt = prompt;
  $("run-button").disabled = true;
  $("stream").innerHTML = "";
  $("answer").hidden = true;
  $("round-receipt").hidden = true;
  $("stream").dataset.running = "1";

  const runtime = state.runtime;
  runtime.router = activeRouter();
  const byokFingerprint = (() => {
    const key = storedKey();
    if (!key) return "";
    let h = 0;
    for (let i = 0; i < key.length; i += 1) h = (h * 31 + key.charCodeAt(i)) | 0;
    return `fp_${(h >>> 0).toString(16)}`;
  })();

  const started = performance.now();
  try {
    const result = await runtime.run({
      networkName: state.network.name,
      request: prompt,
      slyData: { session_id: crypto.randomUUID?.() ?? `s_${Date.now()}`, byok_fingerprint: byokFingerprint, note: "kept private to this site" },
    });
    state.lastAnswer = result.answer;
    $("answer-body").innerHTML = renderMarkdown(result.answer);
    $("answer").hidden = false;
    $("answer").querySelector("h3").textContent = `Council round · ${result.stats.elapsed}ms · ${result.stats.agentCalls} agent calls · ${result.stats.actionCalls} site action${result.stats.actionCalls === 1 ? "" : "s"}`;
  } catch (error) {
    const message = redact(error.message, storedKey());
    $("answer-body").innerHTML = `<div class="error-card"><strong>${escapeHtml(error.name)}</strong><p>${escapeHtml(message)}</p>${
      error.details ? `<pre>${escapeHtml(JSON.stringify(error.details.errors ?? error.details, null, 2))}</pre>` : ""
    }</div>`;
    $("answer").hidden = false;
    $("answer").querySelector("h3").textContent = "Council round failed";
    trace("error", "runtime", message);
  } finally {
    state.running = false;
    $("run-button").disabled = false;
    delete $("stream").dataset.running;
    const elapsed = Math.round(performance.now() - started);
    trace("run", "page", `round finished in ${elapsed}ms`);
  }
}

async function saveRound() {
  if (!state.lastAnswer) return;
  const verdictLine = (state.lastAnswer.match(/\*\*Council verdict[^\n]*/) ?? ["Council verdict"])[0].replace(/\*\*/g, "");
  const stance = /—\s*(LONG|SHORT|NO TRADE)/.exec(verdictLine)?.[1] ?? "NO TRADE";
  const outcome = await state.registry.invoke("queue_debate_round", {
    question: state.lastPrompt,
    verdict: verdictLine.slice(0, 240),
    stance,
  });
  const receipt = $("round-receipt");
  receipt.hidden = false;
  if (outcome.status === "succeeded") {
    const r = outcome.result.receipt;
    receipt.textContent = `Saved · receipt ${r.id} · ${new Date(r.at).toLocaleTimeString()} · ${outcome.result.note}`;
  } else {
    receipt.textContent = `Not saved: ${outcome.message}`;
  }
  updateRoundCount();
}

function updateRoundCount() {
  const count = state.registry?.readRoundLog().length ?? 0;
  $("round-count").textContent = `${count} round(s) in this site's log`;
}

// ---------------------------------------------------------------- peers

async function loadPeer(url) {
  const target = url ?? $("peer-url").value.trim();
  if (!target) return;
  const button = $("peer-form").querySelector("button");
  button.disabled = true;
  try {
    const { network, validation } = await state.runtime.loadPeer(target, { purpose: "load a peer agent site" });
    const exists = state.peers.find((p) => p.name === network.name && p.origin === network.origin);
    if (!exists) {
      state.peers.push({
        name: network.name,
        front: network.front,
        origin: network.origin,
        agents: network.graph.nodes.length,
        source: network.source,
        warnings: validation.warnings,
      });
    }
    renderPeers();
    $("chip-peers").textContent = `peers: ${state.peers.length}`;
    $("peer-url").value = "";
    trace("peer", "page", `loaded ${network.name} from ${network.origin}`);
  } catch (error) {
    const li = document.createElement("li");
    li.className = "peer error";
    li.textContent = redact(error.message, storedKey());
    $("peer-list").appendChild(li);
    trace("error", "page", error.message);
  } finally {
    button.disabled = false;
  }
}

function renderPeers() {
  const list = $("peer-list");
  list.innerHTML = "";
  for (const peer of state.peers) {
    const li = document.createElement("li");
    li.className = "peer";
    li.innerHTML = `<div><strong>${escapeHtml(peer.name)}</strong><small>${escapeHtml(peer.origin)} · front ${escapeHtml(peer.front)} · ${peer.agents} agents</small></div><button type="button" class="ghost small">Unload</button>`;
    li.querySelector("button").addEventListener("click", () => {
      state.peers = state.peers.filter((p) => p !== peer);
      renderPeers();
      $("chip-peers").textContent = `peers: ${state.peers.length}`;
      trace("peer", "page", `unloaded ${peer.name} from the runtime view (its agents stay cached for this tab)`);
    });
    list.appendChild(li);
  }
}

// ---------------------------------------------------------------- checks

async function runChecks() {
  const button = $("run-checks");
  button.disabled = true;
  $("checks").innerHTML = "";
  $("checks-summary").textContent = "Running…";
  const results = await runConformance({
    runtime: state.runtime,
    registry: state.registry,
    onResult: (result) => {
      const li = document.createElement("li");
      li.className = `check ${result.status}`;
      li.innerHTML = `<div class="check-head"><span class="dot"></span><strong>${escapeHtml(result.title)}</strong><span class="ms">${result.ms}ms</span></div>
        <p class="expect">${escapeHtml(result.expectation)}</p>
        <p class="detail">${escapeHtml(result.detail)}</p>`;
      $("checks").appendChild(li);
    },
  });
  const passed = results.filter((r) => r.status === "pass").length;
  $("checks-summary").textContent = `${passed}/${results.length} passed in this browser`;
  $("checks-summary").className = `checks-summary ${passed === results.length ? "ok" : "bad"}`;
  button.disabled = false;
}

// ---------------------------------------------------------------- wiring

function wire() {
  $("ask-form").addEventListener("submit", runRound);
  $("prompt").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) runRound(event);
  });
  $("live-toggle").addEventListener("change", async (event) => {
    if (!event.target.checked) {
      state.liveDataAllowed = false;
      trace("action", "page", "live market data off; snapshots are simulated");
      return;
    }
    const approved = await askConsent({
      origin: "https://api.coingecko.com",
      url: "https://api.coingecko.com/api/v3/coins/markets?ids=bitcoin,ethereum,solana",
      purpose: "read public spot prices for BTC, ETH and SOL",
      rememberKey: "live-market-data",
    });
    state.liveDataAllowed = approved;
    event.target.checked = approved;
    trace("action", "page", approved ? "live market data on" : "live market data declined; staying simulated");
  });

  document.querySelectorAll(".tabs button").forEach((tab) => {
    tab.addEventListener("click", () => {
      document.querySelectorAll(".tabs button").forEach((b) => b.setAttribute("aria-selected", String(b === tab)));
      document.querySelectorAll(".tab-body").forEach((panel) => {
        panel.hidden = panel.dataset.panel !== tab.dataset.tab;
      });
    });
  });

  document.querySelectorAll('input[name="router-mode"]').forEach((radio) => {
    radio.addEventListener("change", () => {
      state.routerMode = document.querySelector('input[name="router-mode"]:checked').value;
      $("byok-form").hidden = state.routerMode !== "byok";
      state.runtime.router = activeRouter();
      updateRouterChip();
      trace("run", "page", `router switched to ${state.routerMode === "mock" ? "the demo engine" : settings().model || "BYOK (no model yet)"}`);
    });
  });

  $("provider").addEventListener("change", (event) => {
    applyProvider(event.target.value);
    state.runtime.router = activeRouter();
  });
  for (const id of ["base-url", "model", "api-key"]) {
    $(id).addEventListener("input", () => {
      if (id === "api-key") {
        saveKey($("api-key").value, $("remember-key").checked);
        $("key-status").textContent = $("api-key").value ? "Key held in this tab. It is attached only to requests to the router above." : "No key set.";
      }
      state.runtime.router = activeRouter();
      updateRouterChip();
    });
  }
  $("remember-key").addEventListener("change", () => {
    saveKey($("api-key").value || storedKey(), $("remember-key").checked);
    $("key-status").textContent = $("remember-key").checked ? "Key remembered on this device (localStorage)." : "Key held for this tab only.";
  });
  $("forget-key").addEventListener("click", () => {
    saveKey("", false);
    $("api-key").value = "";
    $("remember-key").checked = false;
    $("key-status").textContent = "Key deleted from this browser.";
    state.runtime.router = activeRouter();
    updateRouterChip();
  });
  $("test-key").addEventListener("click", async () => {
    const status = $("key-status");
    status.textContent = "Checking the router…";
    const router = createRouter(settings());
    try {
      const models = await router.listModels();
      status.textContent = `Router reachable · ${models.length} models published${models.includes(settings().model) ? " · your model is on the list" : " · your model is NOT on the list"}`;
    } catch (error) {
      status.textContent = redact(error.message, storedKey());
    }
  });

  $("peer-form").addEventListener("submit", (event) => {
    event.preventDefault();
    loadPeer();
  });
  document.querySelectorAll("[data-peer]").forEach((button) => {
    button.addEventListener("click", () => loadPeer(button.dataset.peer));
  });

  $("save-round").addEventListener("click", saveRound);
  $("copy-answer").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(state.lastAnswer);
      $("copy-answer").textContent = "Copied";
      setTimeout(() => ($("copy-answer").textContent = "Copy"), 1500);
    } catch {
      $("copy-answer").textContent = "Copy failed";
    }
  });

  $("run-checks").addEventListener("click", runChecks);
  $("clear-trace").addEventListener("click", () => {
    state.traceLog = [];
    $("trace").innerHTML = "";
  });
  $("export-trace").addEventListener("click", () => {
    const blob = new Blob([JSON.stringify({ exported: new Date().toISOString(), events: state.traceLog }, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "ascs5-trace.json";
    link.click();
    URL.revokeObjectURL(url);
  });
}

wire();
boot();
