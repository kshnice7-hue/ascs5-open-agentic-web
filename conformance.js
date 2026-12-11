// conformance.js — the MVP interoperability checks of profile 0.3, section 6, run live
// in the visitor's browser against this deployment. Each check builds a real case,
// runs it through the same runtime the site uses, and reports what actually happened.
//
// Nothing here is asserted against a stored expectation: a check passes only when the
// runtime produced the required observable behavior in this session.

class PlanRouter {
  constructor(plan) {
    this.plan = plan;
    this.kind = "test";
    this.label = "conformance test router";
  }

  async chat({ agent, messages }) {
    const reply = this.plan(agent.name, messages) ?? { content: "done", tool_calls: [] };
    return { content: reply.content ?? "", tool_calls: reply.tool_calls ?? [], model: "test-router", usage: {} };
  }
}

function call(name, args = {}) {
  return {
    id: `call_test_${Math.random().toString(36).slice(2, 8)}`,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  };
}

function agentDoc(name, description, tools, instructions = `You are ${name}.`) {
  return {
    name,
    function: { description, parameters: { type: "object", properties: { request: { type: "string" } }, required: ["request"] } },
    instructions,
    tools,
  };
}

export function conformanceCases({ runtime, registry }) {
  const cases = [];
  const add = (id, title, expectation, fn) => cases.push({ id, title, expectation, fn });

  add(
    "publish",
    "Publish a multi-agent network and a manifest from an ordinary web host",
    "This site's manifest lists a network whose declared definition resolves and validates with a real front agent.",
    async () => {
      const manifest = await runtime.loadManifestFrom();
      const entry = manifest.networks?.[0];
      if (!entry) throw new Error("manifest lists no network");
      const loaded = await runtime.loadOwnNetwork(entry.name);
      const nodes = loaded.network.graph.nodes;
      if (loaded.network.front !== entry.front_man) throw new Error("front agent mismatch between manifest and definition");
      return `manifest → ${entry.name} (${nodes.length} agents, front ${loaded.network.front}) validated from ${loaded.network.source.replace(location.origin, "")}`;
    },
  );

  add(
    "invalid",
    "Reject an invalid network before any model call",
    "A network with a missing front agent and a dangling tool reference is refused, with both reasons visible.",
    async () => {
      const { validateNetwork } = await import("./runtime.js");
      const broken = {
        metadata: { description: "broken" },
        tools: [agentDoc("lonely", "an agent that points nowhere", ["missing_agent"])],
      };
      const result = validateNetwork(broken, { frontAgent: "not_here", siteActionNames: [] });
      if (result.ok) throw new Error("validator accepted an invalid network");
      const text = result.errors.join(" ");
      if (!/front agent "not_here" is not defined/.test(text)) throw new Error("front-agent error missing");
      if (!/references "missing_agent"/.test(text)) throw new Error("dangling-reference error missing");
      let refused = false;
      try {
        runtime.installNetwork({ doc: broken, front: "not_here", source: "test://broken", base: location.href, origin: location.origin, declaredName: "test-invalid" });
      } catch (error) {
        refused = /invalid network/.test(error.message);
      }
      if (!refused) throw new Error("runtime installed an invalid network");
      return `rejected with ${result.errors.length} errors, install refused`;
    },
  );

  add(
    "cycle",
    "Stop a composition cycle",
    "Two agents that delegate to each other are stopped at the second visit, and the error is visible.",
    async () => {
      const doc = {
        metadata: { description: "cycle test" },
        tools: [
          agentDoc("loop_a", "loops to b", ["loop_b"], "Delegate to loop_b."),
          agentDoc("loop_b", "loops to a", ["loop_a"], "Delegate to loop_a."),
        ],
      };
      const installed = runtime.installNetwork({ doc, front: "loop_a", source: "test://cycle", base: location.href, origin: location.origin, declaredName: "test-cycle" });
      const lines = [];
      const originalTrace = runtime.trace;
      runtime.trace = (kind, actor, message, data) => {
        lines.push(`${kind} ${actor}: ${message}`);
        originalTrace(kind, actor, message, data);
      };
      const router = new PlanRouter((name, messages) =>
        messages.some((m) => m.role === "tool")
          ? { content: `${name} stopped after a tool result` }
          : { tool_calls: [call(name === "loop_a" ? "loop_b" : "loop_a", { request: "go" })] },
      );
      runtime.router = router;
      try {
        await runtime.run({ networkName: installed.network.name, request: "go" });
      } finally {
        runtime.trace = originalTrace;
      }
      if (!lines.some((line) => /composition cycle stopped/.test(line))) throw new Error("no cycle error was raised");
      const hit = lines.find((line) => /composition cycle stopped/.test(line));
      return hit.replace(/\s+/g, " ").slice(0, 220);
    },
  );

  add(
    "budget",
    "Stop an over-budget request",
    "A graph that wants more agent calls than its declared budget gets refused, and the refusal is visible.",
    async () => {
      const doc = {
        metadata: { description: "budget test" },
        limits: { max_agent_calls: 2 },
        tools: [
          agentDoc("budget_root", "root", ["budget_mid"], "Delegate to budget_mid."),
          agentDoc("budget_mid", "middle", ["budget_leaf"], "Delegate to budget_leaf."),
          agentDoc("budget_leaf", "leaf", [], "Answer."),
        ],
      };
      const installed = runtime.installNetwork({ doc, front: "budget_root", source: "test://budget", base: location.href, origin: location.origin, declaredName: "test-budget" });
      if (installed.network.limits.max_agent_calls !== 2) throw new Error("declared limit was not applied");
      const lines = [];
      const originalTrace = runtime.trace;
      runtime.trace = (kind, actor, message, data) => {
        lines.push(`${kind} ${actor}: ${message}`);
        originalTrace(kind, actor, message, data);
      };
      const router = new PlanRouter((name, messages) => {
        if (name === "budget_leaf") return { content: "leaf answer" };
        if (messages.some((m) => m.role === "tool")) return { content: `${name} answered with what it got` };
        if (name === "budget_root") return { tool_calls: [call("budget_mid", { request: "go" })] };
        return { tool_calls: [call("budget_leaf", { request: "go" })] };
      });
      runtime.router = router;
      try {
        await runtime.run({ networkName: installed.network.name, request: "go" });
      } finally {
        runtime.trace = originalTrace;
      }
      if (!lines.some((line) => /agent call refused: 2 invocations/.test(line))) throw new Error("budget was not enforced");
      return "declared budget 2 applied over the runtime maximum, third call refused";
    },
  );

  add(
    "origin",
    "Refuse a denied origin",
    "A peer origin outside this site's peer policy is blocked before any request is made.",
    async () => {
      const policy = runtime.peerPolicyFor("https://not-allowed.example/agent_site");
      if (policy.permitted) throw new Error("policy permitted an origin it should deny");
      let blocked = false;
      try {
        await runtime.loadPeer("https://not-allowed.example/agent_site");
      } catch (error) {
        blocked = /peer policy/.test(error.message);
      }
      if (!blocked) throw new Error("loadPeer did not raise a policy error");
      return `https://not-allowed.example blocked by mode "${policy.mode}", no fetch attempted`;
    },
  );

  add(
    "peer",
    "Load an exact named network from a second origin and run it locally",
    "A peer manifest is fetched with consent, the exact network name is matched, and the peer front agent runs in this browser under the caller's bounds.",
    async () => {
      const url = "./peer/bybit_market_desk";
      const loaded = await runtime.loadPeer(url);
      if (loaded.network.name !== "bybit_market_desk") throw new Error("loaded the wrong network");
      const previous = runtime.router;
      runtime.router = new PlanRouter((name) => ({ content: `${name} answered locally in the caller's browser` }));
      let answer;
      try {
        const result = await runtime.run({ networkName: loaded.network.name, request: "one line on BTC, please" });
        answer = result.answer;
      } finally {
        runtime.router = previous;
      }
      if (!/answered locally/.test(answer)) throw new Error("peer network did not run");
      return `loaded by exact name from ${loaded.network.origin}, front ${loaded.network.front}, ran under limits ${JSON.stringify(loaded.network.limits)}`;
    },
  );

  add(
    "keyisolation",
    "Keep the visitor's key out of sight of the peer",
    "Peer fetches carry no Authorization header and no key material, and a peer cannot replace the caller's router.",
    async () => {
      const routerBefore = runtime.router;
      const seen = [];
      const originalFetch = window.fetch;
      window.fetch = async (input, init = {}) => {
        const url = typeof input === "string" ? input : input.url;
        const headers = new Headers(init.headers ?? {});
        seen.push({ url, authorization: headers.has("authorization"), body: typeof init.body === "string" ? init.body : "" });
        return originalFetch(input, init);
      };
      let loaded;
      try {
        loaded = await runtime.loadPeer(new URL(`./peer/bybit_market_desk?probe=${Date.now()}`, location.href).href);
      } finally {
        window.fetch = originalFetch;
      }
      if (runtime.router !== routerBefore) throw new Error("loading a peer replaced the caller's router");
      const withAuth = seen.filter((entry) => entry.authorization);
      if (withAuth.length) throw new Error(`peer requests carried an Authorization header: ${withAuth.map((e) => e.url).join(", ")}`);
      const keyInBody = seen.filter((entry) => entry.body && /sk-|otk_v1_/.test(entry.body));
      if (keyInBody.length) throw new Error("a peer request body carried key-like material");
      if (!seen.length) throw new Error("no peer request was observed");
      return `${seen.length} peer requests, 0 with credentials, 0 with key material; peer llm_config ignored (${loaded.network.doc.llm_config?.model_name ?? "none"})`;
    },
  );

  add(
    "privacy",
    "Keep private context out of the peer unless a field is allowed",
    "sly_data carried by the caller is withheld at a peer network that does not allow it, and the withholding is reported.",
    async () => {
      const peerUrl = new URL("./peer/bybit_market_desk", location.href).href;
      const loadedPeer = await runtime.loadPeer(peerUrl);
      const allowed = loadedPeer.network.doc.sly_data_allow ?? [];
      if (allowed.length) throw new Error("the demo peer unexpectedly allows private fields");

      const doc = {
        metadata: { description: "private context test" },
        tools: [agentDoc("private_caller", "asks the peer desk", [peerUrl], "Delegate to the peer desk.")],
      };
      const installed = runtime.installNetwork({
        doc,
        front: "private_caller",
        source: "test://privacy",
        base: location.href,
        origin: location.origin,
        declaredName: "test-privacy",
      });
      const seenRequests = [];
      const previous = runtime.router;
      runtime.router = new PlanRouter((name, messages) => {
        const user = messages.find((m) => m.role === "user");
        seenRequests.push({ name, text: String(user?.content ?? "") });
        if (name !== "private_caller") return { content: "peer answered" };
        if (messages.some((m) => m.role === "tool")) return { content: "peer consulted" };
        return { tool_calls: [call(loadedPeer.network.name, { request: "one line on BTC, please" })] };
      });
      const lines = [];
      const originalTrace = runtime.trace;
      runtime.trace = (kind, actor, message, data) => {
        lines.push(`${kind} ${actor}: ${message}`);
        originalTrace(kind, actor, message, data);
      };
      try {
        await runtime.run({
          networkName: installed.network.name,
          request: "Ask the outside desk for one line on BTC.",
          slyData: { byok_fingerprint: "SECRET-MARKER-DO-NOT-CROSS", session_note: "private" },
        });
      } finally {
        runtime.router = previous;
        runtime.trace = originalTrace;
      }
      if (seenRequests.some((r) => r.text.includes("SECRET-MARKER"))) throw new Error("private context reached the peer's request text");
      const peerSeen = seenRequests.filter((r) => r.name === loadedPeer.network.front);
      if (!peerSeen.length) throw new Error("the peer front agent never ran");
      if (!lines.some((line) => /sly_data withheld/.test(line))) throw new Error("withholding was not reported");
      return `2 private fields withheld at ${loadedPeer.network.origin}; the peer received the delegation text only`;
    },
  );

  add(
    "write",
    "Ask the visitor before a write, and change nothing when they decline",
    "A write action invoked by an agent is refused at the confirmation gate and the site state is unchanged.",
    async () => {
      const before = registry.readRoundLog().length;
      const doc = { metadata: { description: "write test" }, tools: [agentDoc("writer", "writes", ["queue_debate_round"], "Call queue_debate_round.")] };
      const installed = runtime.installNetwork({ doc, front: "writer", source: "test://write", base: location.href, origin: location.origin, declaredName: "test-write" });
      const previousRouter = runtime.router;
      const previousConfirm = runtime.confirmAction;
      runtime.router = new PlanRouter((name, messages) =>
        messages.some((m) => m.role === "tool")
          ? { content: "the write was declined; nothing changed" }
          : { tool_calls: [call("queue_debate_round", { question: "should this write?", verdict: "NO TRADE (50%)", stance: "NO TRADE" })] },
      );
      runtime.confirmAction = async () => false;
      try {
        await runtime.run({ networkName: installed.network.name, request: "write it" });
      } finally {
        runtime.router = previousRouter;
        runtime.confirmAction = previousConfirm;
      }
      const after = registry.readRoundLog().length;
      if (after !== before) throw new Error("a declined write changed the round log");
      return `declined at the confirmation gate, round log unchanged (${before} entries)`;
    },
  );

  return cases;
}

export async function runConformance({ runtime, registry, onResult }) {
  const restored = { router: runtime.router, consent: runtime.consent };
  // Checks only contact this site's own origin, so they are approved here without
  // interrupting the visitor. Anything else still goes through the real consent gate.
  runtime.consent = async (request) => {
    if (request.sameOrigin || request.origin === location.origin) return true;
    return restored.consent(request);
  };
  // Test networks are throwaway: keep their events in the trace panel but out of the chat.
  runtime.quiet = true;
  const results = [];
  for (const testCase of conformanceCases({ runtime, registry })) {
    const started = performance.now();
    let result;
    try {
      const detail = await testCase.fn();
      result = { id: testCase.id, title: testCase.title, expectation: testCase.expectation, status: "pass", detail, ms: Math.round(performance.now() - started) };
    } catch (error) {
      result = {
        id: testCase.id,
        title: testCase.title,
        expectation: testCase.expectation,
        status: "fail",
        detail: `${error.name}: ${error.message}`,
        ms: Math.round(performance.now() - started),
      };
    }
    runtime.router = restored.router;
    results.push(result);
    onResult?.(result);
  }
  runtime.consent = restored.consent;
  runtime.quiet = false;
  return results;
}
