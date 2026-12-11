#!/usr/bin/env python3
"""Browser checks for the ASCS5 Open Council agent site.

Serves the folder over a local HTTP server, drives a real Chromium through the page with
Playwright, and records what the browser actually did: console errors, page errors, the
council round, the BYOK setup path, peer loading with consent, and the nine conformance
checks. Screenshots land in screenshots/.

    python3 tests/browser-checks.py
    PLAYWRIGHT_BROWSERS_PATH=/path/to/browsers python3 tests/browser-checks.py

Needs: pip install playwright && playwright install chromium
"""

from __future__ import annotations

import functools
import http.server
import json
import os
import socket
import socketserver
import sys
import threading
from pathlib import Path

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
SHOTS = ROOT / "screenshots"
REPORT = ROOT / "tests" / "last-run.json"


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, *args):  # keep the test output readable
        pass

    def end_headers(self):
        # A conforming publisher serves its public artifacts with CORS enabled.
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Cache-Control", "no-store")
        super().end_headers()


def serve() -> tuple[socketserver.TCPServer, int]:
    handler = functools.partial(QuietHandler, directory=str(ROOT))
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    server = socketserver.ThreadingTCPServer(("127.0.0.1", port), handler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, port


def main() -> int:
    SHOTS.mkdir(exist_ok=True)
    server, port = serve()
    base = f"http://127.0.0.1:{port}/"
    results: list[dict] = []
    console_errors: list[str] = []
    page_errors: list[str] = []
    failed_requests: list[str] = []

    def record(name: str, ok: bool, detail: str):
        results.append({"check": name, "ok": ok, "detail": detail})
        print(f"{'PASS' if ok else 'FAIL'}  {name}: {detail}")

    with sync_playwright() as pw:
        browser = pw.chromium.launch(args=["--no-sandbox"])
        context = browser.new_context(viewport={"width": 1440, "height": 1000}, device_scale_factor=1)
        page = context.new_page()
        page.on("console", lambda msg: console_errors.append(f"{msg.type}: {msg.text}") if msg.type == "error" else None)
        page.on("pageerror", lambda err: page_errors.append(str(err)))
        page.on("requestfailed", lambda req: failed_requests.append(f"{req.method} {req.url} — {req.failure}"))

        page.goto(base, wait_until="load")
        page.wait_for_selector("#validation.ok", timeout=15000)
        record("page boot", True, page.inner_text("#validation").split("\n")[0][:120])

        bounds = page.inner_text("#chip-bounds")
        record("bounds shown", "depth 2" in bounds and "9 calls" in bounds, bounds)

        # 1. A full demo round through the published graph.
        page.fill("#prompt", "BTC just broke 100k — long or short into the weekend?")
        page.click("#run-button")
        page.wait_for_selector("#answer:not([hidden])", timeout=60000)
        answer = page.inner_text("#answer-body")
        record(
            "council round produced a verdict",
            "Council verdict" in answer and "Where they disagree" in answer and "Snapshot" in answer,
            f"{len(answer)} chars, {answer.splitlines()[0][:70]}",
        )
        record("agent activity streamed", page.locator("#stream .line").count() >= 5, f"{page.locator('#stream .line').count()} trace lines in the chat")
        record("verdict table rendered", page.locator("#answer-body table tr").count() >= 4, f"{page.locator('#answer-body table tr').count()} table rows")
        trace_events = page.evaluate("document.querySelectorAll('#trace li').length")
        record("trace recorded", trace_events >= 10, f"{trace_events} trace events")
        page.screenshot(path=str(SHOTS / "council-round.png"), full_page=True)
        page.screenshot(path=str(SHOTS / "hero.png"), full_page=False)

        # 1b. The Bybit guide desk path: an exchange question reaches the guide and discloses the code.
        page.fill("#prompt", "How do Bybit perpetual fees work, and what is the current new-user event?")
        page.click("#run-button")
        page.wait_for_selector("#answer:not([hidden])", timeout=60000)
        bybit_answer = page.inner_text("#answer-body")
        record(
            "bybit guide desk answers with disclosure",
            "Bybit" in bybit_answer and "partner.bybit.com/b/SOOP" in bybit_answer and "guide sheet" in bybit_answer,
            bybit_answer.split("Bybit")[-1].strip().replace("\n", " ")[:110],
        )

        # 2. Save the round to the site's own log (a write action, visitor initiated here).
        page.click("#save-round")
        page.wait_for_selector("#round-receipt:not([hidden])", timeout=10000)
        receipt = page.inner_text("#round-receipt")
        record("round saved with a receipt", "receipt R-" in receipt, receipt[:110])

        # 3. BYOK without a key must stop with a clear setup error, not a silent failure.
        page.click("button[data-tab='router']")
        page.check("input[name='router-mode'][value='byok']")
        page.click("button[data-tab='network']")
        page.fill("#prompt", "BTC long or short right now?")
        page.click("#run-button")
        page.wait_for_selector("#answer .error-card", timeout=30000)
        error_text = page.inner_text("#answer .error-card")
        record("missing key stops the call", "No API key" in error_text, error_text.splitlines()[-1][:110])

        page.click("button[data-tab='router']")
        page.check("input[name='router-mode'][value='mock']")

        # 4. Peer loading: same-origin bundled peer, then a real cross-origin site with consent.
        page.click("button[data-tab='peers']")
        page.click("button[data-peer='./peer/bybit_market_desk']")
        page.wait_for_selector("#peer-list .peer:not(.error)", timeout=15000)
        record("bundled peer loaded", "bybit_market_desk" in page.inner_text("#peer-list .peer"), page.inner_text("#peer-list .peer").replace("\n", " ")[:120])

        cross_origin_ok = False
        try:
            page.click("button[data-peer*='raw.githubusercontent.com']")
            page.wait_for_selector("#consent-dialog[open]", timeout=10000)
            consent_origin = page.inner_text("#consent-origin")
            record("consent names the origin", "raw.githubusercontent.com" in consent_origin, consent_origin)
            page.screenshot(path=str(SHOTS / "consent.png"), full_page=False)
            page.click("#consent-dialog button[value='once']")
            page.wait_for_selector("#peer-list .peer:nth-of-type(2)", timeout=30000)
            names = page.inner_text("#peer-list")
            cross_origin_ok = "tidewhistle_guesthouse" in names
            record("cross-origin peer loaded by exact name", cross_origin_ok, names.replace("\n", " ")[:160])
        except Exception as exc:  # noqa: BLE001 - a network-less run should report, not crash
            record("cross-origin peer loaded by exact name", False, f"skipped: {type(exc).__name__}: {exc}"[:160])

        # 5. Denied origin is refused without a fetch.
        page.fill("#peer-url", "https://not-allowed.example/agent_site")
        page.click("#peer-form button")
        page.wait_for_timeout(2000)
        denied = page.inner_text("#peer-list")
        record("denied origin refused", "peer policy" in denied, denied.replace("\n", " ")[-160:])

        # 6. The nine conformance checks, live in this browser.
        page.click("button[data-tab='checks']")
        page.click("#run-checks")
        page.wait_for_selector("#checks .check:nth-of-type(9)", timeout=120000)
        summary = page.inner_text("#checks-summary")
        rows = page.evaluate(
            """Array.from(document.querySelectorAll('#checks .check')).map(li => ({
                 status: li.classList.contains('pass') ? 'pass' : 'fail',
                 title: li.querySelector('strong').textContent,
                 detail: li.querySelector('.detail').textContent }))"""
        )
        passed = sum(1 for r in rows if r["status"] == "pass")
        record("conformance checks pass", passed == len(rows) and len(rows) >= 9, f"{summary} · " + "; ".join(f"{r['title']}: {r['detail'][:60]}" for r in rows if r["status"] == "fail")[:400])
        # A fresh round after the checks, so the screenshot shows the page as a visitor sees it.
        page.fill("#prompt", "Compare BTC and ETH momentum over the last day. Which is the better long right now?")
        page.evaluate("document.getElementById('answer').hidden = true")
        page.click("#run-button")
        page.wait_for_selector("#answer:not([hidden])", timeout=60000)
        page.evaluate(
            """() => {
                 const body = document.querySelector('.tab-body[data-panel="checks"]');
                 body.style.maxHeight = 'none';
                 body.style.overflow = 'visible';
                 document.querySelector('.panel').style.overflow = 'visible';
               }"""
        )
        page.wait_for_timeout(600)
        print("   checks panel height:", page.evaluate("document.querySelector('.tab-body[data-panel=checks]').getBoundingClientRect().height"))
        page.screenshot(path=str(SHOTS / "conformance-checks.png"), full_page=True)
        page.evaluate(
            """() => {
                 const body = document.querySelector('.tab-body[data-panel="checks"]');
                 body.style.maxHeight = '';
                 body.style.overflow = '';
                 document.querySelector('.panel').style.overflow = '';
               }"""
        )
        page.click("button[data-tab='peers']")
        page.wait_for_timeout(500)
        page.screenshot(path=str(SHOTS / "peers.png"), full_page=True)

        # 7. Console and network hygiene.
        record("no page errors", not page_errors, "; ".join(page_errors)[:300] or "none")
        noisy = [e for e in console_errors if "favicon" not in e.lower()]
        record("no console errors", not noisy, "; ".join(noisy)[:400] or "none")
        record("no failed requests", not failed_requests, "; ".join(failed_requests)[:300] or "none")

        browser.close()

    server.shutdown()
    payload = {
        "url": base,
        "when": __import__("datetime").datetime.now().isoformat(timespec="seconds"),
        "results": results,
        "console_errors": console_errors,
        "page_errors": page_errors,
        "failed_requests": failed_requests,
    }
    REPORT.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
    failures = [r for r in results if not r["ok"]]
    print(f"\n{len(results) - len(failures)}/{len(results)} browser checks passed · report: {REPORT.relative_to(ROOT)}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
