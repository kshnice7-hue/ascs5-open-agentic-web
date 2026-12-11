// router.js — pluggable inference (MVP profile 0.3, section 4).
//
// A router is any OpenAI-compatible Chat Completions endpoint. The site has two:
// the scripted demo engine (mock-router.js) and this BYOK router, which sends the
// visitor's own key only to the router they chose. The key is never placed in a URL,
// a manifest, a peer request, a site action argument or the trace.

export const PROVIDERS = [
  {
    id: "demo",
    label: "Site demo engine — no key, no model calls",
    base: "",
    model: "",
    mock: true,
    note: "Deterministic scripted agents over the same graph, bounds and trace.",
  },
  {
    id: "openai",
    label: "OpenAI",
    base: "https://api.openai.com/v1",
    model: "gpt-4.1-mini",
    note: "Direct browser calls work on current accounts; the model must support tool calls.",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    base: "https://openrouter.ai/api/v1",
    model: "openai/gpt-4.1-mini",
    note: "Most reliable from a static page; one key can reach many model families. Free models are rate limited.",
  },
  {
    id: "anthropic",
    label: "Anthropic (OpenAI-compatible endpoint)",
    base: "https://api.anthropic.com/v1",
    model: "claude-haiku-4-5",
    note: "Sent with anthropic-dangerous-direct-browser-access; some organizations block browser calls.",
  },
  {
    id: "gemini",
    label: "Google Gemini (OpenAI-compatible endpoint)",
    base: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "gemini-2.5-flash",
    note: "Uses Gemini's OpenAI compatibility layer; tool calling is supported.",
  },
  {
    id: "otari",
    label: "Otari (challenge sponsor)",
    base: "https://api.otari.ai/api/v1",
    model: "alibaba/qwen3.8-flash",
    note: "Hosted Otari keys start otk_v1_; EU keys use the eu.api.otari.ai host.",
  },
  {
    id: "custom",
    label: "Custom OpenAI-compatible endpoint",
    base: "",
    model: "",
    note: "Any endpoint that accepts POST /chat/completions with Bearer auth and allows browser CORS.",
  },
];

export class ProviderError extends Error {
  constructor(message, { status = 0, origin = "", body = "" } = {}) {
    super(message);
    this.name = "ProviderError";
    this.status = status;
    this.origin = origin;
    this.body = body;
  }
}

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return "";
  }
}

/** Keep the key out of anything the visitor or the trace can read. */
export function redact(text, key) {
  if (!key || typeof text !== "string") return text;
  return text.split(key).join("«key redacted»");
}

export class ByokRouter {
  constructor({ baseUrl, model, apiKey, provider = "custom", stream = true, temperature = 0.4 }) {
    this.baseUrl = String(baseUrl || "").replace(/\/+$/, "");
    this.model = model;
    this.apiKey = apiKey;
    this.provider = provider;
    this.stream = stream;
    this.temperature = temperature;
    this.kind = "byok";
    this.host = originOf(this.baseUrl);
    this.label = `${this.model || "model"} via ${this.host || "no router"}`;
  }

  headers() {
    const headers = {
      "Content-Type": "application/json",
      Accept: this.stream ? "text/event-stream" : "application/json",
      Authorization: `Bearer ${this.apiKey}`,
    };
    if (this.host === "https://api.anthropic.com") {
      headers["anthropic-dangerous-direct-browser-access"] = "true";
    }
    if (this.host === "https://openrouter.ai") {
      headers["HTTP-Referer"] = location.href;
      headers["X-Title"] = "ASCS5 Open Council";
    }
    return headers;
  }

  assertReady() {
    if (!this.baseUrl) throw new ProviderError("No router URL is set. Enter an OpenAI-compatible base URL in Router settings.", { status: 0 });
    if (!this.model) throw new ProviderError("No model is set. Type the exact model id, for example gpt-4.1-mini.", { status: 0 });
    if (!this.apiKey) {
      throw new ProviderError(
        "No API key is set for this router. Add one in Router settings, or switch to the site demo engine.",
        { status: 0 },
      );
    }
  }

  mapMessages(messages) {
    return messages.map((m) => {
      if (m.role === "tool") {
        return { role: "tool", tool_call_id: m.tool_call_id, name: m.name, content: m.content };
      }
      if (m.role === "assistant" && m.tool_calls) {
        return { role: "assistant", content: m.content || "", tool_calls: m.tool_calls };
      }
      return { role: m.role, content: m.content };
    });
  }

  async listModels() {
    const url = `${this.baseUrl}/models`;
    const response = await fetch(url, { headers: this.headers(), credentials: "omit" });
    if (!response.ok) throw this.errorFrom(response, await response.text().catch(() => ""));
    const body = await response.json();
    const list = body.data ?? body.models ?? [];
    return list.map((m) => m.id ?? m.name).filter(Boolean);
  }

  errorFrom(response, text) {
    const { status } = response;
    let hint = "";
    if (status === 401 || status === 403) hint = "The router did not accept the key. Check that the key belongs to this provider and that the provider allows browser calls.";
    else if (status === 404) hint = "The router has no such endpoint or model. Check the base URL (it should end in /v1) and the exact model id.";
    else if (status === 429) hint = "The router is rate limiting this key. Wait a moment or use a paid model.";
    else if (status >= 500) hint = "The router failed on its side. Nothing was retried.";
    const body = redact(text.slice(0, 400), this.apiKey);
    return new ProviderError(`The router at ${this.host} answered HTTP ${status}. ${hint}${body ? ` It said: ${body}` : ""}`, {
      status,
      origin: this.host,
      body,
    });
  }

  async chat({ messages, tools }) {
    this.assertReady();
    const body = {
      model: this.model,
      messages: this.mapMessages(messages),
      temperature: this.temperature,
      max_tokens: 700,
    };
    if (tools?.length) {
      body.tools = tools;
      body.tool_choice = "auto";
    }
    if (this.stream) body.stream = true;

    let response;
    try {
      response = await fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(body),
        credentials: "omit",
        mode: "cors",
      });
    } catch (error) {
      throw new ProviderError(
        `Could not reach ${this.host} from this browser (${error.message}). The router may not allow browser calls (CORS); OpenRouter or Otari do. No key was sent anywhere else.`,
        { origin: this.host },
      );
    }
    if (!response.ok) throw this.errorFrom(response, await response.text().catch(() => ""));

    const contentType = response.headers.get("content-type") ?? "";
    if (this.stream && contentType.includes("event-stream") && response.body) {
      return this.readStream(response.body);
    }
    const payload = await response.json();
    return this.fromPayload(payload);
  }

  fromPayload(payload) {
    const choice = payload.choices?.[0];
    const message = choice?.message ?? {};
    return {
      content: typeof message.content === "string" ? message.content : Array.isArray(message.content) ? message.content.map((p) => p.text ?? "").join("") : "",
      tool_calls: message.tool_calls ?? [],
      model: payload.model ?? this.model,
      usage: payload.usage ?? {},
      finish_reason: choice?.finish_reason ?? null,
    };
  }

  async readStream(body) {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    const calls = [];
    let model = this.model;

    const applyDelta = (delta) => {
      if (delta.content) content += delta.content;
      for (const part of delta.tool_calls ?? []) {
        const index = part.index ?? 0;
        calls[index] = calls[index] ?? { id: "", type: "function", function: { name: "", arguments: "" } };
        if (part.id) calls[index].id = part.id;
        if (part.function?.name) calls[index].function.name += part.function.name;
        if (part.function?.arguments) calls[index].function.arguments += part.function.arguments;
      }
    };

    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) continue;
        const data = trimmed.slice(5).trim();
        if (data === "[DONE]") continue;
        try {
          const event = JSON.parse(data);
          if (event.model) model = event.model;
          applyDelta(event.choices?.[0]?.delta ?? {});
        } catch {
          // A partial or non-JSON keep-alive line is ignored.
        }
      }
    }
    const tool_calls = calls.filter(Boolean).map((c, i) => ({ ...c, id: c.id || `call_stream_${i}` }));
    return { content, tool_calls, model, usage: {}, finish_reason: null };
  }
}

export function createRouter(settings) {
  const provider = PROVIDERS.find((p) => p.id === settings.provider) ?? PROVIDERS[0];
  if (provider.mock) return null; // caller falls back to MockRouter
  return new ByokRouter({
    baseUrl: settings.baseUrl || provider.base,
    model: settings.model || provider.model,
    apiKey: settings.apiKey,
    provider: provider.id,
    stream: settings.stream !== false,
  });
}
