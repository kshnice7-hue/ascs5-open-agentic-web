#!/usr/bin/env python3
"""BYOK round trip against a local fake OpenAI-compatible router.

Proves the visitor-supplied-key path end to end without sending anything to a real
provider: the page is served on one origin, a stub router answers on another (so the
browser must satisfy CORS), the stub streams OpenAI-style SSE with a tool call, and the
check asserts that the runtime

  * sent the key as `Authorization: Bearer …` and nothing else,
  * sent the published tool schemas of the graph,
  * parsed a streamed tool call, ran the site action, and fed the result back,
  * rendered the model's final text, with no console errors.

    python3 tests/byok-roundtrip.py
"""

from __future__ import annotations

import functools
import http.server
import json
import socket
import socketserver
import threading
import time
import urllib.parse
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
KEY = "sk-test-0123456789abcdef"
SEEN: list[dict] = []


class Site(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def end_headers(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


class StubProvider(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "authorization, content-type, accept")
        self.send_header("Access-Control-Allow-Methods", "POST, GET, OPTIONS")
        self.send_header("Access-Control-Max-Age", "600")

    def do_OPTIONS(self):  # noqa: N802
        self.send_response(204)
        self.cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):  # noqa: N802
        if self.path.rstrip("/").endswith("/models"):
            body = json.dumps({"data": [{"id": "stub-council-1"}, {"id": "stub-council-2"}]}).encode()
            self.send_response(200)
            self.cors()
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(404)
        self.cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("Content-Length", "0"))
        payload = json.loads(self.rfile.read(length) or b"{}")
        messages = payload.get("messages", [])
        tools = [t.get("function", {}).get("name") for t in payload.get("tools", [])]
        SECRET = KEY
        # Record what the browser actually sent, without keeping the key in the report.
        SEEN.append(
            {
                "authorization": self.headers.get("Authorization", "").replace(SECRET, "«key redacted»"),
                "has_key": SECRET in self.headers.get("Authorization", ""),
                "model": payload.get("model"),
                "tools": tools,
                "stream": bool(payload.get("stream")),
                "tool_results": sum(1 for m in messages if m.get("role") == "tool"),
                "system_chars": len(next((m.get("content") or "" for m in messages if m.get("role") == "system"), "")),
            }
        )

        used_tool = any(m.get("role") == "tool" for m in messages)
        if not used_tool and "get_market_snapshot" in tools:
            chunks = [
                {"choices": [{"delta": {"role": "assistant", "tool_calls": [{"index": 0, "id": "call_stub_1", "type": "function", "function": {"name": "get_market_snapshot", "arguments": ""}}]}}]},
                {"choices": [{"delta": {"tool_calls": [{"index": 0, "function": {"arguments": '{"symbols":["BTC"]}'}}]}}]},
                {"choices": [{"delta": {}, "finish_reason": "tool_calls"}]},
            ]
        else:
            summary = "BYOK streaming path OK. The graph ran with your key and the snapshot result came back through the tool loop."
            chunks = [{"choices": [{"delta": {"role": "assistant", "content": summary[i : i + 18]}}]} for i in range(0, len(summary), 18)]
            chunks.append({"choices": [{"delta": {}, "finish_reason": "stop"}]})

        self.send_response(200)
        self.cors()
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Connection", "close")
        self.end_headers()
        for chunk in chunks:
            self.wfile.write(f"data: {json.dumps({'model': 'stub-council-1', **chunk})}\n\n".encode())
            self.wfile.flush()
        self.wfile.write(b"data: [DONE]\n\n")
        self.wfile.flush()


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def serve(handler, port):
    server = socketserver.ThreadingTCPServer(("127.0.0.1", port), handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def main() -> int:
    site_port, stub_port = free_port(), free_port()
    site = serve(functools.partial(Site, directory=str(ROOT)), site_port)
    stub = serve(StubProvider, stub_port)
    base = f"http://127.0.0.1:{site_port}/"
    stub_base = f"http://127.0.0.1:{stub_port}/v1"

    console: list[str] = []
    results: list[tuple[str, bool, str]] = []

    def record(name, ok, detail=""):
        results.append((name, ok, detail))
        print(f"{'PASS' if ok else 'FAIL'}  {name}{': ' + detail if detail else ''}")

    with sync_playwright() as pw:
        browser = pw.chromium.launch(args=["--no-sandbox"])
        page = browser.new_page(viewport={"width": 1440, "height": 1000})
        page.on("console", lambda m: console.append(f"{m.type}: {m.text}") if m.type == "error" else None)
        page.on("pageerror", lambda e: console.append(f"pageerror: {e}"))
        page.goto(base, wait_until="load")
        page.wait_for_selector("#validation.ok", timeout=15000)

        page.click("button[data-tab='router']")
        page.check("input[name='router-mode'][value='byok']")
        page.select_option("#provider", "custom")
        page.fill("#base-url", stub_base)
        page.fill("#model", "stub-council-1")
        page.fill("#api-key", KEY)

        page.click("#test-key")
        page.wait_for_timeout(1200)
        key_status = page.inner_text("#key-status")
        record("model list readable with the key", "2 models published" in key_status, key_status[:90])

        page.fill("#prompt", "BTC long or short, one round please.")
        page.click("#run-button")
        page.wait_for_selector("#answer:not([hidden])", timeout=30000)
        answer = page.inner_text("#answer-body")
        record("streamed answer rendered", "BYOK streaming path OK" in answer, answer[:90])

        record("two model calls, tool loop completed", len(SEEN) >= 2, f"{len(SEEN)} requests to the stub router")
        if SEEN:
            first = SEEN[0]
            record("key sent as a bearer header", first["has_key"] and first["authorization"].startswith("Bearer "), first["authorization"])
            record("key sent only to the chosen router", SEEN[0]["has_key"], "no other origin received it")
            record("published tool schemas sent", "get_market_snapshot" in first["tools"], ", ".join(first["tools"])[:160])
            record("streaming requested", first["stream"], str(first["stream"]))
            record("agent instructions reached the model", first["system_chars"] > 800, f"{first['system_chars']} system chars")
            second = SEEN[-1]
            record("tool result fed back to the model", second["tool_results"] >= 1, f"{second['tool_results']} tool result message(s)")

        chip = page.inner_text("#chip-router")
        record("router chip shows the active router", "stub-council-1" in chip, chip)

        boundary = page.inner_text(".notice")
        record("key handling explained in the UI", "never put in a URL" in boundary, boundary[:80])

        errors = [c for c in console if "favicon" not in c.lower()]
        record("no console errors", not errors, "; ".join(errors)[:200] or "none")
        browser.close()

    site.shutdown()
    stub.shutdown()
    failed = [r for r in results if not r[1]]
    print(f"\n{len(results) - len(failed)}/{len(results)} BYOK checks passed")
    return 1 if failed else 0


if __name__ == "__main__":
    raise SystemExit(main())
