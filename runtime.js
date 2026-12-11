// runtime.js — a browser runtime for published agent networks (MVP profile 0.3).
//
// Pure browser JavaScript, no server. It parses and validates a published network,
// runs the front agent and delegates through the graph, resolves site actions and peer
// agent sites, enforces execution bounds, and records an observable trace.
//
// Design points that map to the profile:
//   * Parse and validate before any model call; reject malformed graphs, duplicate or
//     missing agent references, an invalid front agent and unsupported executable
//     definitions (section 3.1).
//   * Bound execution: composition depth, agent invocations, site-action calls, wall
//     clock. The narrower of the network's declared limits and the runtime maximum wins.
//   * Fail closed: an unavailable capability, a denied origin, an over-budget call or a
//     cycle returns an error to the invoking agent instead of being retried or faked.
//   * Peer sites: consent per origin, exact network-name match in the peer manifest,
//     fetch the declared definition, validate, run locally with the caller's router.
//     The visitor's key never travels with those requests (fetch with credentials omit).
//   * Private context (sly_data): deny by default across site boundaries.

export const RUNTIME_MAXIMUMS = {
  max_agent_calls: 12,
  max_composition_depth: 3,
  max_site_action_calls: 8,
  max_wall_clock_ms: 120000,
};

const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

export class NetworkError extends Error {
  constructor(message, code = "invalid_network") {
    super(message);
    this.name = "NetworkError";
    this.code = code;
  }
}

export class BudgetError extends NetworkError {
  constructor(message) {
    super(message, "budget_exceeded");
    this.name = "BudgetError";
  }
}

export class CycleError extends NetworkError {
  constructor(message) {
    super(message, "cycle_detected");
    this.name = "CycleError";
  }
}

export class PolicyError extends NetworkError {
  constructor(message) {
    super(message, "peer_denied");
    this.name = "PolicyError";
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sanitizeName(text) {
  return String(text).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
}

export function networkNameFromUrl(urlString) {
  const url = new URL(urlString, location.href);
  const parts = url.pathname.replace(/\/+$/, "").split("/");
  return decodeURIComponent(parts[parts.length - 1] || "");
}

export function peerBaseFromUrl(urlString) {
  const url = new URL(urlString, location.href);
  const path = url.pathname.replace(/\/+$/, "");
  const cut = path.lastIndexOf("/");
  const base = `${url.origin}${cut <= 0 ? "" : path.slice(0, cut)}`;
  return { base, network: decodeURIComponent(path.slice(cut + 1)), origin: url.origin };
}

/**
 * Validate a resolved network document.
 * @returns {{ok: boolean, errors: string[], warnings: string[], graph: object|null}}
 */
export function validateNetwork(doc, { frontAgent, siteActionNames = [], requireFrontAgent = true } = {}) {
  const errors = [];
  const warnings = [];

  if (!isObject(doc)) return { ok: false, errors: ["network definition must be a JSON object"], warnings, graph: null };
  if (!isObject(doc.metadata)) warnings.push("metadata is missing: a name and description make the network discoverable");
  const agents = Array.isArray(doc.tools) ? doc.tools : null;
  if (!agents || agents.length === 0) {
    return { ok: false, errors: ["network has no tools[] array with agents"], warnings, graph: null };
  }

  const names = new Set();
  const byName = new Map();
  agents.forEach((agent, index) => {
    const label = `tools[${index}]`;
    if (!isObject(agent)) {
      errors.push(`${label} is not an object`);
      return;
    }
    if (typeof agent.name !== "string" || !agent.name) {
      errors.push(`${label} has no name`);
      return;
    }
    if (!NAME_RE.test(agent.name)) errors.push(`agent name "${agent.name}" is not a valid function name`);
    if (names.has(agent.name)) errors.push(`duplicate agent name "${agent.name}"`);
    names.add(agent.name);
    byName.set(agent.name, agent);

    if (!isObject(agent.function)) errors.push(`agent "${agent.name}" has no function.description`);
    else if (!agent.function.description) errors.push(`agent "${agent.name}" has an empty function.description`);

    if ("class" in agent || "toolbox" in agent) {
      errors.push(`agent "${agent.name}" declares a coded tool ("class"/"toolbox"), which this data-only runtime does not execute`);
    }
    const hasAgentTools = (agent.tools ?? []).some((ref) => typeof ref === "string" && !ref.startsWith("http"));
    if (hasAgentTools && typeof agent.instructions !== "string") {
      errors.push(`agent "${agent.name}" delegates to other agents but has no instructions`);
    }
    if (agent.tools && !Array.isArray(agent.tools)) errors.push(`agent "${agent.name}" tools must be an array`);
  });

  const refs = [];
  for (const agent of byName.values()) {
    for (const ref of agent.tools ?? []) {
      if (typeof ref === "string") {
        if (/^https?:\/\//.test(ref)) {
          refs.push({ from: agent.name, kind: "peer", name: sanitizeName(networkNameFromUrl(ref)), url: ref });
        } else if (byName.has(ref)) {
          refs.push({ from: agent.name, kind: "agent", name: ref });
        } else if (siteActionNames.includes(ref)) {
          refs.push({ from: agent.name, kind: "action", name: ref });
        } else {
          errors.push(`agent "${agent.name}" references "${ref}", which is neither an agent here, a registered site action, nor a peer URL`);
        }
      } else if (isObject(ref) && typeof ref.url === "string") {
        if (!/^https?:\/\//.test(ref.url)) errors.push(`agent "${agent.name}" has a capability with a non-HTTP url "${ref.url}"`);
        else refs.push({ from: agent.name, kind: "mcp", name: `mcp:${sanitizeName(new URL(ref.url).host)}`, url: ref.url, tools: ref.tools ?? [] });
        warnings.push(`agent "${agent.name}" declares an MCP capability; this runtime does not contact MCP servers, so calls to it fail closed`);
      } else {
        errors.push(`agent "${agent.name}" has an unsupported tool reference ${JSON.stringify(ref)}`);
      }
    }
  }

  if (requireFrontAgent) {
    if (!frontAgent) errors.push("no front agent was declared for this network");
    else if (!byName.has(frontAgent)) errors.push(`front agent "${frontAgent}" is not defined in this network`);
  }

  const graph = {
    front: frontAgent ?? null,
    nodes: [...byName.values()].map((agent) => ({
      name: agent.name,
      description: agent.function?.description ?? "",
      out: refs.filter((r) => r.from === agent.name),
    })),
    refs,
  };
  return { ok: errors.length === 0, errors, warnings, graph };
}

export class Runtime {
  /**
   * @param {object} options
   * @param {object} options.manifest        parsed agent-manifest.json of this site
   * @param {string} options.manifestBase    base URL the manifest was loaded from
   * @param {object} options.router          {chat({agent, messages, tools})}
   * @param {object} options.registry        site-action registry
   * @param {function} options.trace         (kind, actor, message, data) => void
   * @param {function} options.consent       ({origin, purpose, network, rememberKey}) => Promise<boolean>
   * @param {function} options.confirmAction ({action, args, effect, origin, requestId}) => Promise<boolean>
   */
  constructor({ manifest, manifestBase, router, registry, trace, consent, confirmAction }) {
    this.manifest = manifest ?? {};
    this.manifestBase = manifestBase ?? location.href;
    this.router = router;
    this.registry = registry;
    this.trace = trace ?? (() => {});
    this.consent = consent ?? (async () => false);
    this.confirmAction = confirmAction ?? (async () => false);
    this.networks = new Map(); // name -> {name, doc, graph, front, source, base, origin}
    this.peerCache = new Map(); // exact peer URL -> network object
    this.grantees = new Map(); // rememberKey -> true
  }

  // ------------------------------------------------------------ loading

  async loadManifestFrom(base = this.manifestBase) {
    const url = new URL("agent-manifest.json", base).href;
    this.trace("contact", "runtime", `GET ${url}`, { credentials: "none", purpose: "this site's manifest" });
    const response = await fetch(url, { credentials: "omit" });
    if (!response.ok) throw new NetworkError(`manifest fetch failed: HTTP ${response.status}`, "manifest_fetch");
    return response.json();
  }

  async loadOwnNetwork(name) {
    const entry = (this.manifest.networks ?? []).find((n) => n.name === name);
    if (!entry) throw new NetworkError(`this site publishes no network named ${name}`, "unknown_network");
    const url = new URL(entry.hocon, this.manifestBase).href;
    this.trace("contact", "runtime", `GET ${url}`, { credentials: "none", purpose: "network definition" });
    const response = await fetch(url, { credentials: "omit" });
    if (!response.ok) throw new NetworkError(`network fetch failed: HTTP ${response.status}`, "network_fetch");
    const doc = await response.json();
    return this.installNetwork({ doc, front: entry.front_man, source: url, base: this.manifestBase, origin: new URL(this.manifestBase).origin, declaredName: name });
  }

  installNetwork({ doc, front, source, base, origin, declaredName }) {
    const siteActions = this.registry.list().map((a) => a.name);
    const result = validateNetwork(doc, { frontAgent: front, siteActionNames: siteActions });
    if (!result.ok) {
      const error = new NetworkError(`invalid network: ${result.errors.join("; ")}`);
      error.details = result;
      throw error;
    }
    const name = declaredName ?? doc.metadata?.name ?? front;
    const network = {
      name,
      declaredName: declaredName ?? null,
      doc,
      front,
      graph: result.graph,
      warnings: result.warnings,
      source,
      base,
      origin,
      limits: this.limitsFor(doc),
    };
    this.networks.set(name, network);
    this.peerCache.set(source, network);
    this.trace("network", "runtime", `installed ${name} (${result.graph.nodes.length} agents, front ${front})`, {
      warnings: result.warnings,
    });
    return { network, validation: result };
  }

  limitsFor(doc) {
    const declared = isObject(doc.limits) ? doc.limits : {};
    const limits = {};
    for (const [key, ceiling] of Object.entries(RUNTIME_MAXIMUMS)) {
      const value = Number(declared[key]);
      limits[key] = Number.isFinite(value) && value > 0 ? Math.min(value, ceiling) : ceiling;
    }
    return limits;
  }

  /** Where this site's own origin sits relative to its published peer policy. */
  peerPolicyFor(urlString) {
    const { origin } = peerBaseFromUrl(urlString);
    const policy = this.manifest.peer_policy ?? { mode: "closed" };
    const allowed = this.manifest.allowed_peers ?? [];
    const sameOrigin = origin === new URL(this.manifestBase).origin;
    const policyMode = policy.mode ?? "closed";
    let permitted;
    if (policyMode === "open") permitted = true;
    else if (policyMode === "closed") permitted = sameOrigin;
    else permitted = sameOrigin || allowed.includes(origin);
    const denied = (policy.deny_origins ?? []).includes(origin);
    return { origin, permitted: permitted && !denied, denied, mode: policyMode, allowed, sameOrigin };
  }

  /**
   * Load a peer agent site: identify base and network name, check this site's peer
   * policy, ask the visitor, fetch the peer manifest, require an exact network-name
   * match, fetch the declared definition and validate it.
   */
  async loadPeer(urlString, { purpose = "load a peer agent network", autoConsent = false } = {}) {
    const resolved = peerBaseFromUrl(urlString);
    if (!/^https?:/.test(resolved.base)) throw new PolicyError(`peer URLs must be http(s): ${urlString}`);
    if (location.protocol === "https:" && resolved.origin.startsWith("http:")) {
      throw new PolicyError("an https page cannot load a peer over http; use https or run locally");
    }

    const policy = this.peerPolicyFor(urlString);
    this.trace("policy", "runtime", `peer policy: ${policy.mode} → ${resolved.origin} ${policy.permitted ? "permitted" : "refused"}`, policy);
    if (!policy.permitted) {
      throw new PolicyError(
        `Blocked by this site's peer policy (${policy.mode}): ${resolved.origin} is not on the allowlist.`,
      );
    }

    const manifestUrl = `${resolved.base}/agent-manifest.json`;
    const approved = await this.consent({
      origin: resolved.origin,
      url: manifestUrl,
      purpose: `${purpose}: ${resolved.network}`,
      rememberKey: `peer:${resolved.origin}`,
      sameOrigin: policy.sameOrigin,
      autoConsent,
    });
    if (!approved) {
      this.trace("consent", "runtime", `visitor declined contact with ${resolved.origin}`);
      throw new PolicyError(`The visitor declined to contact ${resolved.origin}, so the peer was not loaded.`);
    }

    this.trace("contact", resolved.origin, `GET ${manifestUrl}`, { credentials: "none", purpose: "peer manifest" });
    let manifest;
    try {
      const response = await fetch(manifestUrl, { credentials: "omit", mode: "cors" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      manifest = await response.json();
    } catch (error) {
      throw new NetworkError(`peer manifest fetch failed for ${resolved.origin}: ${error.message}. The site may not allow browser access (CORS).`, "peer_fetch");
    }

    // Exact name match only. Never pick a similar published network (section 3.2).
    const entry = (manifest.networks ?? []).find((n) => n.name === resolved.network);
    if (!entry) {
      const available = (manifest.networks ?? []).map((n) => n.name).join(", ") || "none";
      throw new NetworkError(`peer publishes no network named "${resolved.network}" (available: ${available})`, "peer_name_mismatch");
    }

    const definitionUrl = new URL(entry.hocon, `${resolved.base}/`).href;
    this.trace("contact", resolved.origin, `GET ${definitionUrl}`, { credentials: "none", purpose: "peer network definition" });
    let doc;
    try {
      const response = await fetch(definitionUrl, { credentials: "omit", mode: "cors" });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      doc = await response.json();
    } catch (error) {
      throw new NetworkError(`peer network fetch failed for ${definitionUrl}: ${error.message}`, "peer_fetch");
    }

    const installed = this.installNetwork({
      doc,
      front: entry.front_man,
      source: definitionUrl,
      base: `${resolved.base}/`,
      origin: resolved.origin,
      declaredName: entry.name,
    });
    this.peerCache.set(urlString, installed.network);
    this.peerCache.set(`${resolved.base}/${resolved.network}`.replace(/([^:])\/+/g, "$1/"), installed.network);
    return installed;
  }

  // ------------------------------------------------------------ execution

  async run({ networkName, request, slyData = {} }) {
    const network = this.networks.get(networkName);
    if (!network) throw new NetworkError(`network ${networkName} is not installed`);
    const ctx = {
      limits: network.limits,
      agentCalls: 0,
      actionCalls: 0,
      startedAt: performance.now(),
      stack: [],
      slyData,
      request,
      events: [],
      peerCalls: 0,
    };
    this.trace("run", "runtime", `run ${networkName} · limits ${JSON.stringify(network.limits)}`);
    const answer = await this.runAgent(ctx, network, network.front, request, { depth: 0 });
    const elapsed = Math.round(performance.now() - ctx.startedAt);
    this.trace("run", "runtime", `done in ${elapsed}ms · ${ctx.agentCalls} agent calls · ${ctx.actionCalls} site actions`);
    return { answer, stats: { agentCalls: ctx.agentCalls, actionCalls: ctx.actionCalls, elapsed, peerCalls: ctx.peerCalls } };
  }

  checkBudget(ctx, what) {
    if (performance.now() - ctx.startedAt > ctx.limits.max_wall_clock_ms) {
      throw new BudgetError(`${what} stopped: wall-clock limit of ${ctx.limits.max_wall_clock_ms}ms exceeded`);
    }
  }

  toolSchemaFor(name, network) {
    const agent = network.doc.tools.find((t) => t.name === name);
    if (agent) {
      return {
        type: "function",
        function: {
          name,
          description: agent.function?.description ?? name,
          parameters: agent.function?.parameters ?? { type: "object", properties: { request: { type: "string" } }, required: ["request"] },
        },
      };
    }
    const action = this.registry.get(name);
    if (action) {
      return {
        type: "function",
        function: {
          name,
          description: `${action.purpose} (this site's action, effect: ${action.effect})`,
          parameters: action.parameters,
        },
      };
    }
    return null;
  }

  toolsFor(network, agent) {
    const tools = [];
    const unresolved = [];
    for (const ref of agent.tools ?? []) {
      if (typeof ref === "string" && !/^https?:\/\//.test(ref)) {
        const schema = this.toolSchemaFor(ref, network);
        if (schema) tools.push(schema);
        continue;
      }
      if (typeof ref === "string") {
        const peer = this.peerCache.get(ref) ?? this.findPeerByUrlSuffix(ref);
        const peerName = peer ? peer.name : sanitizeName(networkNameFromUrl(ref));
        if (peer) {
          const front = peer.doc.tools.find((t) => t.name === peer.front);
          tools.push({
            type: "function",
            function: {
              name: peerName,
              description: `${front?.function?.description ?? peer.name} — peer agent site at ${peer.origin}, loaded and running in this browser.`,
              parameters: front?.function?.parameters ?? { type: "object", properties: { request: { type: "string" } }, required: ["request"] },
            },
          });
        } else {
          unresolved.push({ name: peerName, url: ref });
          tools.push({
            type: "function",
            function: {
              name: peerName,
              description: `Peer agent site at ${ref}. Not loaded yet; calling it asks the visitor for consent first.`,
              parameters: front_parameters(),
            },
          });
        }
      }
    }
    return { tools, unresolved };
  }

  findPeerByUrlSuffix(url) {
    const target = new URL(url, this.manifestBase).href.replace(/\/+$/, "");
    for (const [key, network] of this.peerCache) {
      if (key.replace(/\/+$/, "") === target) return network;
    }
    return null;
  }

  async runAgent(ctx, network, agentName, request, { depth, viaPeer = false }) {
    this.checkBudget(ctx, `agent ${agentName}`);
    if (depth > ctx.limits.max_composition_depth) {
      throw new BudgetError(`delegation refused: composition depth ${depth} exceeds the limit of ${ctx.limits.max_composition_depth}`);
    }
    const key = `${network.name}:${agentName}`;
    if (ctx.stack.includes(key)) {
      throw new CycleError(`composition cycle stopped: ${[...ctx.stack, key].join(" → ")}`);
    }
    if (ctx.agentCalls >= ctx.limits.max_agent_calls) {
      throw new BudgetError(`agent call refused: ${ctx.limits.max_agent_calls} invocations already used in this run`);
    }
    const agent = network.doc.tools.find((t) => t.name === agentName);
    if (!agent) throw new NetworkError(`agent ${agentName} is not defined in ${network.name}`);

    ctx.agentCalls += 1;
    ctx.stack.push(key);
    const startedAt = performance.now();
    const brief = request.split(/\s+SNAPSHOT\s/)[0].replace(/^Council question:\s*/, "");
    this.trace("agent", agentName, `▶ ${brief.slice(0, 140)}`, { depth, network: network.name, peer: viaPeer ? network.origin : undefined });

    try {
      const { tools, unresolved } = this.toolsFor(network, agent);
      const policy = [
        `You are running inside the Open Agentic Web browser runtime (MVP profile 0.3).`,
        `Network "${network.name}"${viaPeer ? `, loaded from peer origin ${network.origin}` : ""}.`,
        `Execution bounds: ${ctx.limits.max_agent_calls} agent calls, depth ${ctx.limits.max_composition_depth}, ${ctx.limits.max_site_action_calls} site actions, ${ctx.limits.max_wall_clock_ms}ms.`,
        `Site actions are this origin's own capabilities: their arguments are validated and a write is shown to the visitor before it runs.`,
        unresolved.length
          ? `Peer networks available via tool calls: ${unresolved.map((u) => `${u.name} (${u.url})`).join(", ")}. Calling one asks the visitor for consent; if they decline, the call fails and you must not retry.`
          : `No unloaded peer networks are attached to this agent.`,
        `Private context (sly_data) never crosses a site boundary unless a peer explicitly allows a named field. Do not ask for or repeat credentials.`,
        `If a tool result has status "failed", "cancelled" or "unknown", report that honestly instead of inventing an answer.`,
      ].join("\n");

      const system = `${(agent.instructions ?? "").trim()}\n\n---\n${policy}`;
      const messages = [
        { role: "system", content: system },
        { role: "user", content: request },
      ];

      let answer = "";
      const maxSteps = Number(network.doc.max_steps) || 10;
      for (let step = 0; step < maxSteps; step += 1) {
        this.checkBudget(ctx, `agent ${agentName}`);
        const reply = await this.router.chat({
          agent: { name: agentName, instructions: system, refs: (agent.tools ?? []).filter((t) => typeof t === "string") },
          messages,
          tools,
        });
        const calls = reply.tool_calls ?? [];
        if (reply.content) answer = reply.content;
        if (calls.length === 0) break;

        messages.push({ role: "assistant", content: reply.content || "", tool_calls: calls });
        for (const call of calls) {
          const name = call.function?.name;
          let args = {};
          try {
            args = call.function?.arguments ? JSON.parse(call.function.arguments) : {};
          } catch {
            args = {};
            this.trace("error", agentName, `malformed arguments for ${name}; treated as an empty object`);
          }
          const result = await this.dispatch(ctx, network, agentName, name, args, depth);
          messages.push({
            role: "tool",
            name,
            tool_call_id: call.id,
            content: JSON.stringify(result).slice(0, 4000),
          });
          // Bounded conversation history: keep the system prompt and a short window.
          while (messages.length > 13) messages.splice(1, 2);
        }
      }

      if (!answer) throw new NetworkError(`agent ${agentName} produced no answer within ${maxSteps} steps`);
      this.trace("agent", agentName, `✔ ${Math.round(performance.now() - startedAt)}ms`, { chars: answer.length });
      return answer;
    } catch (error) {
      this.trace("error", agentName, `${error.name}: ${error.message}`);
      throw error;
    } finally {
      ctx.stack.pop();
    }
  }
  async dispatch(ctx, network, fromAgent, name, args, depth) {
    // 1. An agent in this network. A failure is returned to the caller, not thrown:
    //    the invoking network may recover, choose another path or return a partial answer.
    if (network.doc.tools.some((t) => t.name === name)) {
      const request = typeof args.request === "string" && args.request.trim() ? args.request : JSON.stringify(args);
      try {
        return { status: "succeeded", result: await this.runAgent(ctx, network, name, request, { depth: depth + 1 }) };
      } catch (error) {
        this.trace("error", name, `${error.name}: ${error.message}`);
        return { status: "failed", message: `${error.name}: ${error.message}` };
      }
    }

    // 2. A site action registered on this origin.
    if (this.registry.has(name)) {
      return this.invokeSiteAction(ctx, name, args);
    }

    // 3. A peer agent site declared in this agent's tools, loaded or not.
    const fromAgentDoc = network.doc.tools.find((t) => t.name === fromAgent);
    const declaredUrl =
      (fromAgentDoc?.tools ?? []).find(
        (ref) => typeof ref === "string" && /^https?:\/\//.test(ref) && sanitizeName(networkNameFromUrl(ref)) === name,
      ) ?? null;
    const peer = (declaredUrl && this.findPeerByUrlSuffix(declaredUrl)) ?? this.networks.get(name) ?? null;
    if (peer || declaredUrl) {
      if (ctx.peerCalls >= 2) {
        return { status: "failed", message: "peer call refused: at most two peer calls per run" };
      }
      try {
        const target = peer ?? (await this.loadPeer(declaredUrl, { purpose: `agent ${fromAgent} asked for ${name}` })).network;
        ctx.peerCalls += 1;
        const request = typeof args.request === "string" && args.request.trim() ? args.request : JSON.stringify(args);
        const allowed = target.doc.sly_data_allow ?? [];
        const withheld = Object.keys(ctx.slyData ?? {}).filter((k) => !allowed.includes(k));
        if (withheld.length) {
          this.trace("privacy", "runtime", `sly_data withheld at ${target.origin}: ${withheld.join(", ")}`, { allowed });
        }
        const answer = await this.runPeer(ctx, target, request, depth + 1);
        return { status: "succeeded", peer: target.origin, network: target.name, result: answer };
      } catch (error) {
        if (error instanceof PolicyError) {
          return { status: "cancelled", message: error.message };
        }
        this.trace("error", name, `${error.name}: ${error.message}`);
        return { status: "failed", message: `${error.name}: ${error.message}` };
      }
    }

    // 4. Unknown capability: fail closed and say so.
    return { status: "failed", message: `no capability named ${name} is available in this network` };
  }

  async runPeer(ctx, peerNetwork, request, depth) {
    if (depth > ctx.limits.max_composition_depth) {
      throw new BudgetError(`delegation refused: composition depth ${depth} exceeds the limit of ${ctx.limits.max_composition_depth}`);
    }
    this.trace("peer", peerNetwork.front, `delegating to ${peerNetwork.origin}/${peerNetwork.name}`, { depth });
    const savedName = peerNetwork.name;
    const answer = await this.runAgent(ctx, peerNetwork, peerNetwork.front, request, { depth, viaPeer: true });
    return { peer_network: savedName, peer_origin: peerNetwork.origin, answer };
  }

  async invokeSiteAction(ctx, name, args) {
    const action = this.registry.get(name);
    if (!action) return { status: "failed", message: `no site action named ${name}` };
    this.checkBudget(ctx, `site action ${name}`);
    if (ctx.actionCalls >= ctx.limits.max_site_action_calls) {
      return { status: "failed", message: `site action refused: ${ctx.limits.max_site_action_calls} actions already used in this run` };
    }
    ctx.actionCalls += 1;

    if (action.effect === "write") {
      const requestId = `req_${Math.random().toString(36).slice(2, 10)}`;
      const approved = await this.confirmAction({
        action: name,
        args,
        effect: action.effect,
        origin: location.origin,
        requestId,
        purpose: action.purpose,
      });
      if (!approved) {
        this.trace("action", name, "visitor declined the write; nothing changed", { requestId });
        return { status: "cancelled", message: "The visitor declined this write, so nothing was sent." };
      }
    }

    const outcome = await this.registry.invoke(name, args);
    if (outcome.status === "failed") {
      this.trace("error", name, outcome.message);
      return { status: "failed", message: outcome.message };
    }
    return { status: "succeeded", effect: outcome.effect, result: outcome.result };
  }
}

function front_parameters() {
  return {
    type: "object",
    properties: { request: { type: "string", description: "The request in plain language." } },
    required: ["request"],
  };
}
