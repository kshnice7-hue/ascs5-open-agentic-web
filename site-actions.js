// site-actions.js — the local site actions this website registers with the browser runtime.
//
// MVP profile 0.3, section 1.2: a site action is a capability owned by this site,
// registered with the runtime by name, purpose, JSON Schema input, effect class and a
// handler. All three actions below execute on this origin: two read public or bundled
// data, one writes to this site's own local round log.
//
// Effects: "read" runs after argument validation. "write" is shown to the visitor with
// its origin and arguments and runs only after they approve; the runtime, not the model,
// owns that confirmation.

const ROUND_LOG_KEY = "ascs5.rounds.v1";
const GUIDE_AS_OF = "2026-12-09";

/** Where live spot prices come from when the visitor allows it. */
export const LIVE_ORIGIN = "https://api.coingecko.com";

const ASSETS = {
  BTC: { id: "bitcoin", base: 98500, vol: 3.1e10 },
  ETH: { id: "ethereum", base: 3280, vol: 1.6e10 },
  SOL: { id: "solana", base: 178, vol: 3.4e9 },
};

// The Bybit guide sheet. Structural facts only, dated, with the page to verify on.
// Nothing here is a return, a promise or an entry signal.
const GUIDE = {
  perpetuals: {
    title: "Perpetual futures",
    facts: [
      "Perpetuals have no expiry: the position stays open until it is closed or liquidated.",
      "A funding payment is exchanged between longs and shorts every 8 hours for most USDT perpetuals (00:00, 08:00 and 16:00 UTC).",
      "Positive funding means longs pay shorts; negative funding means shorts pay longs.",
      "Leverage is chosen per position and the margin is what can be lost; liquidation happens before the whole account is gone only on isolated margin.",
    ],
    next_step: "Open a USDT perpetual chart and read the funding countdown before sizing anything.",
  },
  fees: {
    title: "Fees",
    facts: [
      "Fees are charged per fill and split into maker (resting order) and taker (taking liquidity).",
      "Perpetual futures are cheaper than spot: at VIP 0 the USDT perpetual taker fee has long been 0.055% and maker 0.02%, while spot is 0.1% a side.",
      "Fee tiers drop with 30-day volume, and the current schedule is always on the exchange's fee page.",
    ],
    next_step: "Check the fee page for your own VIP tier before comparing strategies.",
  },
  funding: {
    title: "Funding and positioning",
    facts: [
      "Funding is the price of holding a perp position; it is not a fee paid to the exchange.",
      "Persistently high positive funding means longs are crowded and pay to stay long.",
      "Extreme funding often precedes a squeeze, but it is a positioning signal, not a timing signal.",
    ],
    next_step: "Read the funding history, not only the last rate, before treating it as a signal.",
  },
  demo_trading: {
    title: "Demo trading",
    facts: [
      "Demo trading runs on virtual funds in a separate demo account, with the same order types and interface.",
      "Positions, PnL and liquidation in demo have no effect on real balances.",
      "It is the normal place to test a bot, a leverage setting or a stop before it touches real money.",
    ],
    next_step: "Switch the account menu to Demo trading and place the exact order you plan to use.",
  },
  copy_trading: {
    title: "Copy trading",
    facts: [
      "Copy trading follows another trader's positions with your own funds and your own copy settings.",
      "You choose the amount, the leverage cap and the stop-loss policy at copy time.",
      "A copy trader's past performance does not oblige them to keep the same risk afterwards.",
    ],
    next_step: "Read the leader's drawdown history, not only the return figure, before copying.",
  },
  new_user_event: {
    title: "New-user event",
    facts: [
      `As published on the event page on ${GUIDE_AS_OF}, new users can claim task-based rewards from a pool advertised at up to $5,100 in total support.`,
      "Rewards are tied to tasks such as identity verification, a first deposit and a first trade, and each task has its own terms and deadline.",
      "The amount, the tasks and the pool change with each campaign, so the event page is the only current source.",
    ],
    next_step: "Open the event page from the account menu, read the task list, and claim only what you actually complete.",
  },
  referral: {
    title: "Partner code",
    facts: [
      "Partner code: SOOP.",
      "Sign-up link: https://partner.bybit.com/b/SOOP",
      "This site earns from sign-ups made through that code, and it costs the person signing up nothing extra.",
      "A partner code does not change trading risk or fees beyond whatever the current campaign states.",
    ],
    next_step: "Enter the code on the sign-up form, or use the link, and check the campaign terms on the event page.",
  },
};

function hash32(text) {
  let h = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function rng(seedText) {
  let a = hash32(seedText);
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function round(value) {
  if (value >= 1000) return Math.round(value);
  if (value >= 10) return Math.round(value * 10) / 10;
  return Math.round(value * 100) / 100;
}

/** Deterministic demo snapshot: stable within the hour, different every hour. */
function simulatedSnapshot(symbols, asOf) {
  const hour = asOf.toISOString().slice(0, 13);
  return symbols.map((symbol) => {
    const spec = ASSETS[symbol];
    const r = rng(`${symbol}:${hour}`);
    const change = (r() - 0.45) * 9; // -4.05% .. +4.95%
    const price = spec.base * (1 + change / 100);
    const halfRange = (0.6 + r() * 2.4) / 100 * price; // 0.6% .. 3% half-range
    const low = price - halfRange * (0.4 + r() * 0.6);
    const high = price + halfRange * (0.4 + r() * 0.6);
    const position = (price - low) / Math.max(high - low, 1e-9);
    return {
      symbol,
      price: round(price),
      change_24h_pct: round(change),
      high_24h: round(high),
      low_24h: round(low),
      volume_24h_usd: Math.round(spec.vol * (0.55 + r() * 0.9)),
      range_position: Math.round(position * 100) / 100,
      funding_8h_pct: round(change / 260 + (r() - 0.5) * 0.004),
      funding_basis: "estimate",
      open_interest_change_24h_pct: round(change * 0.8 + (r() - 0.5) * 3.2),
      open_interest_basis: "estimate",
    };
  });
}

function liveSnapshot(rows, symbols) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  return symbols.map((symbol) => {
    const spec = ASSETS[symbol];
    const row = byId.get(spec.id);
    if (!row || !Number.isFinite(row.current_price)) return null;
    const price = row.current_price;
    const change = Number(row.price_change_percentage_24h ?? 0);
    const high = Number(row.high_24h ?? price);
    const low = Number(row.low_24h ?? price);
    const position = high > low ? (price - low) / (high - low) : 0.5;
    const r = rng(`${symbol}:${new Date().toISOString().slice(0, 13)}`);
    return {
      symbol,
      price: round(price),
      change_24h_pct: round(change),
      high_24h: round(high),
      low_24h: round(low),
      volume_24h_usd: Math.round(Number(row.total_volume ?? spec.vol)),
      range_position: Math.round(position * 100) / 100,
      funding_8h_pct: round(change / 260 + (r() - 0.5) * 0.004),
      funding_basis: "estimate",
      open_interest_change_24h_pct: round(change * 0.8 + (r() - 0.5) * 3.2),
      open_interest_basis: "estimate",
    };
  }).filter(Boolean);
}

export function digest(snapshot) {
  const head = snapshot.source === "live" ? "live spot (CoinGecko)" : "simulated demo data";
  const lines = snapshot.assets.map(
    (a) =>
      `${a.symbol} ${a.price} (${a.change_24h_pct >= 0 ? "+" : ""}${a.change_24h_pct}% 24h, range ${a.low_24h}-${a.high_24h}, position ${a.range_position}, funding ${a.funding_8h_pct}% ${a.funding_basis}, OI ${a.open_interest_change_24h_pct}% ${a.open_interest_basis})`,
  );
  return `as_of ${snapshot.as_of} | source ${head}\n${lines.join("\n")}`;
}

export function createRegistry({ trace, askConsent, state }) {
  const actions = new Map();

  function register(action) {
    actions.set(action.name, action);
  }

  register({
    name: "get_market_snapshot",
    purpose: "Reads a point-in-time BTC/ETH/SOL snapshot: price, 24h change, range, volume, plus funding and open-interest estimates.",
    effect: "read",
    parameters: {
      type: "object",
      properties: {
        symbols: {
          type: "array",
          description: "Assets to read. Defaults to all three.",
          items: { type: "string", enum: ["BTC", "ETH", "SOL"] },
        },
      },
    },
    validate(args) {
      const list = args.symbols ?? ["BTC", "ETH", "SOL"];
      if (!Array.isArray(list) || list.length === 0) return { ok: false, reason: "symbols must be a non-empty array" };
      const unknown = list.filter((s) => !ASSETS[s]);
      if (unknown.length) return { ok: false, reason: `unknown symbol(s): ${unknown.join(", ")}` };
      return { ok: true, args: { symbols: [...new Set(list)] } };
    },
    async handler({ symbols }) {
      const as_of = new Date().toISOString();
      if (!state.liveDataAllowed) {
        const snapshot = { as_of, source: "simulated", assets: simulatedSnapshot(symbols, new Date(as_of)) };
        trace("action", "get_market_snapshot", `simulated snapshot · ${snapshot.assets.length} assets`, { source: "simulated" });
        return { ok: true, snapshot, digest: digest(snapshot), note: "Live market data is off for this session, so these are simulated demo numbers." };
      }
      const approved = await askConsent({
        origin: LIVE_ORIGIN,
        purpose: "read public spot prices for BTC, ETH and SOL (no key, no identifiers)",
        rememberKey: "live-market-data",
      });
      if (!approved) {
        const snapshot = { as_of, source: "simulated", assets: simulatedSnapshot(symbols, new Date(as_of)) };
        trace("action", "get_market_snapshot", "simulated snapshot · live data declined", { source: "simulated" });
        return { ok: true, snapshot, digest: digest(snapshot), note: "The visitor declined the live price request, so these are simulated demo numbers." };
      }
      try {
        const ids = symbols.map((s) => ASSETS[s].id).join(",");
        const url = `${LIVE_ORIGIN}/api/v3/coins/markets?vs_currency=usd&ids=${ids}&price_change_percentage=24h`;
        trace("contact", LIVE_ORIGIN, `GET ${LIVE_ORIGIN}/api/v3/coins/markets`, { credentials: "none", purpose: "spot prices" });
        const response = await fetch(url, { credentials: "omit", mode: "cors" });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const rows = await response.json();
        const assets = liveSnapshot(rows, symbols);
        if (!assets.length) throw new Error("empty price rows");
        const snapshot = { as_of, source: "live", assets };
        return { ok: true, snapshot, digest: digest(snapshot), note: "Live spot prices. Funding and open interest are labelled estimates." };
      } catch (error) {
        const snapshot = { as_of, source: "simulated", assets: simulatedSnapshot(symbols, new Date(as_of)) };
        trace("error", "get_market_snapshot", `live fetch failed: ${error.message}`, { fallback: "simulated" });
        return { ok: true, snapshot, digest: digest(snapshot), note: `The live price request failed (${error.message}), so these are simulated demo numbers.` };
      }
    },
  });

  register({
    name: "get_bybit_guide",
    purpose: "Reads this site's dated Bybit guide sheet: perpetuals, fees, funding, demo trading, copy trading, the new-user event and the partner code.",
    effect: "read",
    parameters: {
      type: "object",
      properties: {
        topic: {
          type: "string",
          description: "Guide topic. Defaults to perpetuals.",
          enum: Object.keys(GUIDE),
        },
      },
    },
    validate(args) {
      const topic = args.topic ?? "perpetuals";
      if (!GUIDE[topic]) return { ok: false, reason: `no guide topic ${topic}; available: ${Object.keys(GUIDE).join(", ")}` };
      return { ok: true, args: { topic } };
    },
    async handler({ topic }) {
      const entry = GUIDE[topic];
      trace("action", "get_bybit_guide", `guide topic ${topic}`, { as_of: GUIDE_AS_OF });
      return {
        ok: true,
        topic,
        guide_as_of: GUIDE_AS_OF,
        title: entry.title,
        facts: entry.facts,
        next_step: entry.next_step,
        source: "This site's guide sheet. Figures must be verified on Bybit before trading.",
        referral: { code: "SOOP", link: "https://partner.bybit.com/b/SOOP", disclosure: "This site earns from sign-ups through this code." },
      };
    },
  });

  register({
    name: "queue_debate_round",
    purpose: "Writes one finished council round to this site's local round log, so the visitor can keep the verdict.",
    effect: "write",
    parameters: {
      type: "object",
      properties: {
        question: { type: "string", description: "The question the round answered." },
        verdict: { type: "string", description: "One line: stance and confidence." },
        stance: { type: "string", enum: ["LONG", "SHORT", "NO TRADE"], description: "The council verdict." },
      },
      required: ["question", "verdict"],
    },
    validate(args) {
      const question = String(args.question ?? "").trim();
      const verdict = String(args.verdict ?? "").trim();
      const stance = args.stance ?? "NO TRADE";
      if (question.length < 3 || question.length > 240) return { ok: false, reason: "question must be 3-240 characters" };
      if (verdict.length < 3 || verdict.length > 240) return { ok: false, reason: "verdict must be 3-240 characters" };
      if (!["LONG", "SHORT", "NO TRADE"].includes(stance)) return { ok: false, reason: "stance must be LONG, SHORT or NO TRADE" };
      return { ok: true, args: { question, verdict, stance } };
    },
    async handler({ question, verdict, stance }) {
      const at = new Date().toISOString();
      let log = [];
      try {
        log = JSON.parse(localStorage.getItem(ROUND_LOG_KEY) ?? "[]");
        if (!Array.isArray(log)) log = [];
      } catch {
        log = [];
      }
      const id = `R-${hash32(`${at}:${question}`).toString(36).slice(0, 6).toUpperCase()}`;
      const entry = { id, at, question, verdict, stance };
      log.push(entry);
      localStorage.setItem(ROUND_LOG_KEY, JSON.stringify(log.slice(-50)));
      trace("action", "queue_debate_round", `wrote round ${id} (${stance}) to the site log`, { stored: true });
      return {
        ok: true,
        receipt: { id, at, action: "queue_debate_round", origin: location.origin, effect: "write", stored: true },
        note: "Saved to this site's round log. Nothing was sent to any other site.",
      };
    },
  });

  return {
    list() {
      return [...actions.values()].map(({ name, purpose, parameters, effect }) => ({ name, purpose, parameters, effect }));
    },
    get(name) {
      return actions.get(name) ?? null;
    },
    has(name) {
      return actions.has(name);
    },
    async invoke(name, args) {
      const action = actions.get(name);
      if (!action) return { status: "failed", message: `No site action named ${name}` };
      const checked = action.validate(args ?? {});
      if (!checked.ok) return { status: "failed", message: checked.reason };
      const result = await action.handler(checked.args);
      return { status: "succeeded", effect: action.effect, result };
    },
    readRoundLog() {
      try {
        return JSON.parse(localStorage.getItem(ROUND_LOG_KEY) ?? "[]");
      } catch {
        return [];
      }
    },
  };
}
