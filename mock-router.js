// mock-router.js — the site's scripted demo engine.
//
// It implements the same interface as the BYOK router (chat({agent, messages, tools})
// returning content plus tool calls), so the graph, the delegation loop, the bounds and
// the trace are exercised exactly as they are with a real model. What differs is only
// where the words come from: deterministic templates over the numbers the tools returned.
//
// Every number a desk states is taken from the snapshot it was given. Nothing here is a
// prediction service, and the answer says so.

const MODELS = {
  council_moderator: "grok-moderator (demo)",
  macro_analyst: "chatgpt-macro (demo)",
  onchain_strategist: "gemini-onchain (demo)",
  risk_auditor: "claude-risk (demo)",
  momentum_scout: "kimi-momentum (demo)",
  bybit_guide_agent: "bybit-guide (demo)",
};

const BYBIT_WORDS = /bybit|fee|fund|demo|copy|event|referral|partner|code|sign.?up|leverage|liquidat|perp|new user|\$5,?100|soop/i;

const TEXT_MARKER = "Council question: ";

let callSeq = 0;

function toolCall(name, args) {
  callSeq += 1;
  return {
    id: `call_mock_${callSeq}`,
    type: "function",
    function: { name, arguments: JSON.stringify(args) },
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseJson(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(trimmed.slice(start, end + 1));
  } catch {
    return null;
  }
}

function toolResults(messages) {
  return messages
    .filter((m) => m.role === "tool")
    .map((m) => ({ name: m.name, payload: unwrap(parseJson(m.content) ?? m.content) }));
}

/** Tool results reach a model as JSON strings. `unwrap` opens the runtime's envelope
 *  ({status, result}) and then an agent's own JSON answer, so templates can read them. */
function unwrap(payload) {
  if (payload === null || payload === undefined) return null;
  if (typeof payload !== "object") return typeof payload === "string" ? { text: payload } : null;
  if ("status" in payload) {
    if (payload.status !== "succeeded") return { __failed: true, status: payload.status, message: payload.message ?? "" };
    const inner = payload.result;
    if (typeof inner === "string") return parseJson(inner) ?? { text: inner };
    return inner ?? null;
  }
  return payload;
}

function findSnapshot(results) {
  for (const entry of results) {
    if (entry.name === "get_market_snapshot" && entry.payload && entry.payload.snapshot) return entry.payload.snapshot;
  }
  return null;
}

function askedText(messages) {
  const first = messages.find((m) => m.role === "user");
  return first ? String(first.content) : "";
}

function assetsIn(text) {
  const found = ["BTC", "ETH", "SOL"].filter((s) => new RegExp(`\\b${s}\\b`, "i").test(text));
  return found.length ? found : ["BTC"];
}

function pick(asset, list) {
  return list.find((a) => a.symbol === asset) ?? list[0];
}

function pct(value) {
  return `${value >= 0 ? "+" : ""}${value}%`;
}

function shortUsd(value) {
  if (value >= 1e9) return `$${(value / 1e9).toFixed(1)}B`;
  if (value >= 1e6) return `$${(value / 1e6).toFixed(0)}M`;
  return `$${value}`;
}

function clamp(value, lo, hi) {
  return Math.max(lo, Math.min(hi, value));
}

// ---------------------------------------------------------------- desks

function deskAnswer(agentName, snapshot, text) {
  const symbol = assetsIn(text)[0];
  const a = pick(symbol, snapshot.assets);
  const widthPct = ((a.high_24h - a.low_24h) / a.price) * 100;
  const funding = a.funding_8h_pct;
  const crowded = funding > 0.006 ? "longs paying" : funding < -0.006 ? "shorts paying" : "flat funding";

  if (agentName === "macro_analyst") {
    const stance = a.change_24h_pct > 0.8 ? "LONG" : a.change_24h_pct < -0.8 ? "SHORT" : "NEUTRAL";
    return {
      desk: "macro_analyst",
      model: "ChatGPT",
      stance,
      confidence: clamp(Math.round(46 + Math.abs(a.change_24h_pct) * 7), 40, 82),
      thesis: [
        `Macro lane: ${symbol} ${pct(a.change_24h_pct)} in 24h on ${shortUsd(a.volume_24h_usd)} of volume.`,
        `Risk appetite reads ${a.change_24h_pct > 0 ? "constructive" : "defensive"} while the dollar and rate path stay the swing factor.`,
        "Any hawkish repricing turns this call over within a session.",
      ],
      key_number: `${symbol} ${pct(a.change_24h_pct)} / ${shortUsd(a.volume_24h_usd)}`,
      invalidation: a.change_24h_pct > 0 ? `A close back under ${a.low_24h}` : `A close back over ${a.high_24h}`,
    };
  }

  if (agentName === "onchain_strategist") {
    const stance = funding > 0.004 && a.change_24h_pct < 2 ? "SHORT" : a.open_interest_change_24h_pct > 0 && funding >= 0 ? "LONG" : "NEUTRAL";
    return {
      desk: "onchain_strategist",
      model: "Gemini",
      stance,
      confidence: clamp(Math.round(44 + Math.abs(funding) * 900), 40, 78),
      thesis: [
        `On-chain lane: funding ${pct(funding)} per 8h (${crowded}) with OI ${pct(a.open_interest_change_24h_pct)} in 24h.`,
        `Crowding is ${Math.abs(funding) > 0.006 ? "visible" : "mild"}, so positioning ${Math.abs(funding) > 0.006 ? "adds squeeze risk" : "is not the story yet"}.`,
        "Both figures are estimates in this snapshot, not exchange data.",
      ],
      key_number: `funding ${pct(funding)}`,
      invalidation: funding > 0 ? `Funding flipping negative while price holds ${a.low_24h}` : `Funding turning strongly positive above ${a.high_24h}`,
    };
  }

  if (agentName === "risk_auditor") {
    const extreme = a.range_position > 0.9 || a.range_position < 0.1;
    const stance = extreme && Math.abs(a.change_24h_pct) < 1.5 ? "NEUTRAL" : a.change_24h_pct > 0 ? "LONG" : "SHORT";
    return {
      desk: "risk_auditor",
      model: "Claude",
      stance,
      confidence: clamp(Math.round(78 - widthPct * 3), 42, 72),
      thesis: [
        `Risk lane: the 24h range is ${widthPct.toFixed(2)}% wide, so a sensible stop is about ${(widthPct * 0.6).toFixed(2)}% away.`,
        `Risk budget: ${widthPct > 4 ? "0.5%" : "1%"} of account on this idea, never more on one asset.`,
        extreme ? `Price sits at ${a.range_position} of the range — chasing here is the main mistake.` : `Price at ${a.range_position} of the range leaves room either way.`,
      ],
      key_number: `range ${widthPct.toFixed(2)}%`,
      invalidation: stance === "SHORT" ? `Close above ${a.high_24h}` : `Close below ${a.low_24h}`,
    };
  }

  const stance = a.range_position > 0.62 && a.change_24h_pct > 0 ? "LONG" : a.range_position < 0.38 && a.change_24h_pct < 0 ? "SHORT" : "NEUTRAL";
  return {
    desk: "momentum_scout",
    model: "Kimi",
    stance,
    confidence: clamp(Math.round(43 + Math.abs(a.range_position - 0.5) * 90), 40, 80),
    thesis: [
      `Momentum lane: ${symbol} sits at ${a.range_position} of its 24h range (${a.low_24h}-${a.high_24h}).`,
      `Volume of ${shortUsd(a.volume_24h_usd)} with a ${pct(a.change_24h_pct)} move reads as ${a.change_24h_pct > 0 ? "buyers in control" : "sellers in control"}.`,
      stance === "LONG" ? `The level to defend is ${a.low_24h}.` : stance === "SHORT" ? `The level to reclaim is ${a.high_24h}.` : "No level is close enough to justify a momentum entry.",
    ],
    key_number: `range position ${a.range_position}`,
    invalidation: stance === "SHORT" ? `Close above ${a.high_24h}` : `Close below ${a.low_24h}`,
  };
}

function guideTopic(text) {
  const t = text.toLowerCase();
  if (/demo/.test(t)) return "demo_trading";
  if (/copy/.test(t)) return "copy_trading";
  if (/fee|commission/.test(t)) return "fees";
  if (/fund/.test(t)) return "funding";
  if (/event|new user|5,?100|reward/.test(t)) return "new_user_event";
  if (/code|referral|partner|soop|sign.?up/.test(t)) return "referral";
  return "perpetuals";
}

function guideAnswer(payload) {
  const facts = (payload.facts ?? []).map((f) => `- ${f}`).join("\n");
  return [
    `**${payload.title}** (guide sheet ${payload.guide_as_of})`,
    facts,
    `Next step: ${payload.next_step}`,
    "Partner code SOOP — https://partner.bybit.com/b/SOOP — and this site earns from sign-ups through it.",
  ].join("\n");
}

// ---------------------------------------------------------------- synthesis

function verdictFrom(answers) {
  const votes = { LONG: 0, SHORT: 0, NEUTRAL: 0 };
  for (const answer of answers) votes[answer.stance] = (votes[answer.stance] ?? 0) + 1;
  const [leader, count] = Object.entries(votes).sort((a, b) => b[1] - a[1])[0];
  const leaning = votes.LONG === votes.SHORT && votes.NEUTRAL === 0;
  const stance = count < 2 || leaning ? "NO TRADE" : leader;
  const agreeing = answers.filter((a) => a.stance === stance);
  const base = agreeing.length ? agreeing.reduce((sum, a) => sum + a.confidence, 0) / agreeing.length : 50;
  return { stance, confidence: Math.round(clamp(base + (agreeing.length - 2) * 4, 35, 88)), votes };
}

function synthesize(messages, snapshot, answers) {
  const text = askedText(messages);
  const symbol = assetsIn(text)[0];
  const a = pick(symbol, snapshot.assets);
  const widthPct = ((a.high_24h - a.low_24h) / a.price) * 100;
  const { stance, confidence } = verdictFrom(answers);
  const rows = answers
    .map((x) => `| ${x.desk.replace(/_/g, " ")} | ${x.model} | ${x.stance} | ${x.confidence}% | ${x.thesis[0].replace(/\|/g, "/")} |`)
    .join("\n");
  const dissent = answers.filter((x) => x.stance !== stance);
  const risk = answers.find((x) => x.desk === "risk_auditor");
  const sourceLine = snapshot.source === "live" ? "live spot (CoinGecko)" : "simulated demo data";

  const lines = [
    `**Council verdict — ${stance} (${confidence}%)**`,
    stance === "NO TRADE"
      ? `The four desks split, and the split itself is the answer: ${symbol} at ${a.price} gives no edge worth paying the spread for.`
      : `${answers.filter((x) => x.stance === stance).length} of ${answers.length} desks lean ${stance.toLowerCase()} on ${symbol} at ${a.price}; the shared snapshot (${pct(a.change_24h_pct)} on ${shortUsd(a.volume_24h_usd)}, ${widthPct.toFixed(2)}% range) is what decided them.`,
    "",
    "| desk | model | stance | confidence | thesis |",
    "| --- | --- | --- | --- | --- |",
    rows,
    "",
    "**Where they disagree**",
    dissent.length
      ? `${dissent.map((x) => `${x.model} (${x.desk.replace(/_/g, " ")}) stands at ${x.stance}`).join("; ")}. ${
          stance === "NO TRADE" ? "No side holds a majority, so the room stays out." : `The split is about whether ${a.range_position > 0.5 ? "the top of the range holds" : "the bottom of the range holds"}; a close beyond ${a.range_position > 0.5 ? a.high_24h : a.low_24h} settles it.`
        }`
      : "No desk dissents, which is itself a warning: unanimity in this format usually means the question was too easy, not that the trade is safe.",
    "",
    "**Risk note**",
    `${risk ? risk.thesis[1] : "Keep risk small."} ${risk ? `${risk.invalidation}.` : ""} If price closes on the wrong side of that level, the verdict is wrong regardless of the vote.`,
    "",
    "**Snapshot**",
    `${snapshot.as_of} — source: ${sourceLine} — assets read: ${snapshot.assets.map((x) => x.symbol).join(", ")}. Funding and open interest are labelled estimates.`,
    "",
    "_Scripted demo engine: the debate shape, the delegation and the bounds are real; the sentences are templates over the numbers above. Connect a key in Router settings to run the same graph on a live model._",
  ];
  return lines.join("\n");
}

// ---------------------------------------------------------------- router

export class MockRouter {
  constructor({ latency = 220 } = {}) {
    this.latency = latency;
    this.kind = "mock";
    this.label = "Site demo engine (scripted, no model calls)";
  }

  async chat({ agent, messages }) {
    await sleep(this.latency + Math.random() * this.latency);
    const results = toolResults(messages);
    const text = askedText(messages);
    const name = agent.name;
    const model = MODELS[name] ?? `${name} (demo)`;
    const usage = {
      prompt_tokens: Math.round(messages.reduce((n, m) => n + String(m.content ?? "").length, 0) / 4),
      completion_tokens: 0,
    };

    // Front agent: snapshot -> four desks -> verdict.
    if (name === "council_moderator") {
      const snapshot = findSnapshot(results);
      if (!snapshot) {
        return {
          content: "",
          tool_calls: [toolCall("get_market_snapshot", { symbols: assetsIn(text) })],
          model,
          usage,
        };
      }
      const answers = results
        .filter((r) => r.payload && r.payload.desk)
        .map((r) => r.payload);      const desks = ["macro_analyst", "onchain_strategist", "risk_auditor", "momentum_scout"];
      const missing = desks.filter((d) => !answers.some((x) => x.desk === d));
      const guideWanted = BYBIT_WORDS.test(text) && agent.refs.includes("bybit_guide_agent");
      const guideDone = results.some((r) => r.name === "bybit_guide_agent");

      if (missing.length > 0 || (guideWanted && !guideDone)) {
        // Desks argue from the same snapshot, passed as data in the brief.
        const digestText = `SNAPSHOT ${JSON.stringify({ as_of: snapshot.as_of, source: snapshot.source, assets: snapshot.assets })}`;
        const calls = missing.map((d) => toolCall(d, { request: `${TEXT_MARKER}${text}\n\n${digestText}` }));
        if (guideWanted && !guideDone) calls.push(toolCall("bybit_guide_agent", { request: text }));
        return { content: "", tool_calls: calls, model, usage };
      }

      let answer = synthesize(messages, snapshot, answers);
      // The guide desk answers in prose; a direct site-action result carries the facts.
      const guide = results.find((r) => r.name === "bybit_guide_agent");
      const guideText = guide?.payload?.text ?? (guide?.payload?.facts ? guideAnswer(guide.payload) : null);
      if (guideText) {
        const block = `\n\n**Bybit**\n${guideText}`;
        const footnote = answer.indexOf("\n\n_Scripted demo engine");
        answer = footnote >= 0 ? answer.slice(0, footnote) + block + answer.slice(footnote) : answer + block;
      }
      return { content: answer, tool_calls: [], model, usage: { ...usage, completion_tokens: Math.round(answer.length / 4) } };
    }

    // Desks: use the shared snapshot from the brief, then answer.
    if (["macro_analyst", "onchain_strategist", "risk_auditor", "momentum_scout"].includes(name)) {
      const shared = parseJson(text);
      const snapshot = shared && Array.isArray(shared.assets) ? shared : findSnapshot(results);
      if (!snapshot) {
        return { content: "", tool_calls: [toolCall("get_market_snapshot", { symbols: assetsIn(text) })], model, usage };
      }
      const answer = deskAnswer(name, snapshot, text);
      return {
        content: JSON.stringify(answer),
        tool_calls: [],
        model,
        usage: { ...usage, completion_tokens: Math.round(JSON.stringify(answer).length / 4) },
      };
    }

    // Bybit guide desk.
    if (name === "bybit_guide_agent") {
      const guide = results.find((r) => r.name === "get_bybit_guide");
      if (!guide || !guide.payload || !guide.payload.facts) {
        return { content: "", tool_calls: [toolCall("get_bybit_guide", { topic: guideTopic(text) })], model, usage };
      }
      const answer = guideAnswer(guide.payload);
      return { content: answer, tool_calls: [], model, usage: { ...usage, completion_tokens: Math.round(answer.length / 4) } };
    }

    // Any other agent, typically a peer site's front agent loaded into this runtime.
    const peerLine = [
      `**${name}** ran in this browser as a peer network, with this site's router and execution limits.`,
      `Mock request it received: “${text.slice(0, 160)}”`,
      "The demo engine has no data feed for another publisher's site, so it cannot answer from that site's facts. Load a key in Router settings to run this peer for real — its instructions, agents and tool declarations are already validated and installed.",
    ].join("\n\n");
    return { content: peerLine, tool_calls: [], model, usage: { ...usage, completion_tokens: Math.round(peerLine.length / 4) } };
  }
}
