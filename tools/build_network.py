#!/usr/bin/env python3
"""Package step: resolve networks/ascs5-council.hocon into the JSON artifact a browser loads.

The published network definition must be data-only and free of include directives,
environment substitutions and publisher-only paths (MVP profile 0.3, section 2). This
script parses the HOCON subset the network uses, expands {placeholders} from
commondefs.replacement_strings once, and writes the resolved document.

    python3 tools/build_network.py            # write networks/ascs5-council.json
    python3 tools/build_network.py --check    # fail if the published file is stale
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SOURCE = ROOT / "networks" / "ascs5-council.hocon"
TARGET = ROOT / "networks" / "ascs5-council.json"

# Keys the runtime owns; a network may lower them, never raise them above these.
RUNTIME_MAXIMUMS = {
    "max_agent_calls": 12,
    "max_composition_depth": 3,
    "max_site_action_calls": 8,
    "max_wall_clock_ms": 120000,
}


class HoconError(Exception):
    pass


class Parser:
    def __init__(self, text: str):
        self.s = text
        self.i = 0
        self.n = len(text)

    # -- helpers -----------------------------------------------------------
    def error(self, msg: str) -> HoconError:
        line = self.s[: self.i].count("\n") + 1
        return HoconError(f"HOCON parse error at line {line}: {msg}")

    def peek(self) -> str | None:
        return self.s[self.i] if self.i < self.n else None

    def skip_trivia(self) -> None:
        while self.i < self.n:
            c = self.s[self.i]
            if c in " \t\r\n":
                self.i += 1
            elif c == "#" or self.s.startswith("//", self.i):
                nl = self.s.find("\n", self.i)
                self.i = self.n if nl < 0 else nl
            elif self.s.startswith("/*", self.i):
                end = self.s.find("*/", self.i + 2)
                self.i = self.n if end < 0 else end + 2
            else:
                return

    def skip_separators(self) -> None:
        while self.i < self.n:
            c = self.s[self.i]
            if c in " \t\r\n,":
                self.i += 1
            elif c == "#" or self.s.startswith("//", self.i) or self.s.startswith("/*", self.i):
                self.skip_trivia()
            else:
                return

    # -- grammar -----------------------------------------------------------
    def document(self) -> dict:
        self.skip_trivia()
        if self.peek() == "{":
            value = self.object()
        else:
            value = self.object_body(braced=False)
        self.skip_trivia()
        if self.i < self.n:
            raise self.error(f"unexpected trailing content {self.peek()!r}")
        if not isinstance(value, dict):
            raise self.error("top level must be an object")
        return value

    def object(self) -> dict:
        assert self.peek() == "{"
        self.i += 1
        obj = self.object_body(braced=True)
        return obj

    def object_body(self, braced: bool) -> dict:
        obj: dict = {}
        while True:
            self.skip_trivia()
            c = self.peek()
            if c is None:
                if braced:
                    raise self.error("unexpected end of input inside object")
                return obj
            if c == "}":
                if not braced:
                    raise self.error("unexpected '}'")
                self.i += 1
                return obj
            key = self.quoted_string() if c == '"' else self.bare_key()
            self.skip_trivia()
            if self.peek() not in (":", "="):
                raise self.error(f"expected ':' or '=' after key {key!r}")
            self.i += 1
            obj[key] = self.value()
            self.skip_separators()

    def value(self):
        self.skip_trivia()
        c = self.peek()
        if c == "{":
            return self.object()
        if c == "[":
            return self.array()
        if c == '"':
            return self.string_value()
        return self.scalar()

    def array(self) -> list:
        assert self.peek() == "["
        self.i += 1
        out = []
        while True:
            self.skip_trivia()
            c = self.peek()
            if c is None:
                raise self.error("unterminated array")
            if c == "]":
                self.i += 1
                return out
            out.append(self.value())
            self.skip_separators()

    def string_value(self) -> str:
        if self.s.startswith('"""', self.i):
            return self.triple_quoted()
        return self.quoted_string()

    def triple_quoted(self) -> str:
        self.i += 3
        end = self.s.find('"""', self.i)
        if end < 0:
            raise self.error("unterminated triple-quoted string")
        text = self.s[self.i : end]
        self.i = end + 3
        # Every line of a triple-quoted block is written at column 0, so no dedent
        # is needed; only the block's own leading and trailing newline go away.
        return text.strip("\n")

    def quoted_string(self) -> str:
        if self.s.startswith('"""', self.i):
            return self.triple_quoted()
        assert self.peek() == '"'
        self.i += 1
        out = []
        escapes = {"n": "\n", "t": "\t", "r": "\r", '"': '"', "\\": "\\", "/": "/"}
        while True:
            if self.i >= self.n:
                raise self.error("unterminated string")
            c = self.s[self.i]
            if c == '"':
                self.i += 1
                return "".join(out)
            if c == "\\":
                e = self.s[self.i + 1 : self.i + 2]
                if e == "u":
                    out.append(chr(int(self.s[self.i + 2 : self.i + 6], 16)))
                    self.i += 6
                elif e in escapes:
                    out.append(escapes[e])
                    self.i += 2
                else:
                    raise self.error(f"bad escape \\{e}")
            else:
                out.append(c)
                self.i += 1

    def bare_key(self) -> str:
        start = self.i
        while self.i < self.n and self.s[self.i] not in ' \t\r\n:={}[]"':
            self.i += 1
        if self.i == start:
            raise self.error("expected a key")
        return self.s[start : self.i]

    def scalar(self):
        start = self.i
        while self.i < self.n:
            c = self.s[self.i]
            if c in "\n,}]" or c == "#" or self.s.startswith("//", self.i):
                break
            self.i += 1
        raw = self.s[start : self.i].strip()
        if raw == "true":
            return True
        if raw == "false":
            return False
        if raw == "null":
            return None
        try:
            return int(raw)
        except ValueError:
            pass
        try:
            return float(raw)
        except ValueError:
            return raw


PLACEHOLDER = re.compile(r"\{([A-Za-z_][A-Za-z0-9_]*)\}")


def expand(node, strings: dict, used: set):
    if isinstance(node, str):
        def sub(match):
            key = match.group(1)
            if key in strings:
                used.add(key)
                return strings[key]
            return match.group(0)

        return PLACEHOLDER.sub(sub, node).strip("\n")
    if isinstance(node, list):
        return [expand(v, strings, used) for v in node]
    if isinstance(node, dict):
        return {k: expand(v, strings, used) for k, v in node.items()}
    return node


def clamp_limits(limits: dict) -> dict:
    out = {}
    for key, ceiling in RUNTIME_MAXIMUMS.items():
        value = limits.get(key)
        out[key] = ceiling if value is None else min(int(value), ceiling)
    return out


def build() -> dict:
    parsed = Parser(SOURCE.read_text(encoding="utf-8")).document()
    strings = (parsed.get("commondefs") or {}).get("replacement_strings") or {}
    used: set = set()
    resolved = expand(parsed, strings, used)

    unknown = set(strings) - used
    if unknown:
        raise SystemExit(f"unused replacement_strings: {sorted(unknown)}")

    unresolved = PLACEHOLDER.findall(json.dumps(resolved))
    if unresolved:
        raise SystemExit(f"unexpanded placeholders remain: {sorted(set(unresolved))}")

    # commondefs stays published (it is part of the Neuro SAN data model) but the
    # instructions no longer depend on it after resolution.
    resolved["limits"] = clamp_limits(resolved.get("limits") or {})
    resolved.setdefault("metadata", {})["network"] = "ascs5-council"
    resolved["metadata"]["resolved_from"] = "networks/ascs5-council.hocon"
    resolved["metadata"]["resolved_at"] = "build-time"

    tools = resolved.get("tools") or []
    names = [t.get("name") for t in tools]
    if len(names) != len(set(names)):
        raise SystemExit("duplicate agent names in network")

    # Names that are not agents must be site actions declared by the manifest.
    manifest = json.loads((ROOT / "agent-manifest.json").read_text(encoding="utf-8"))
    site_actions = set((manifest.get("actions") or {}).get("agentTools") or [])
    for tool in tools:
        for ref in tool.get("tools") or []:
            if isinstance(ref, str) and ref.startswith("http"):
                continue
            if isinstance(ref, str) and ref not in names and ref not in site_actions:
                raise SystemExit(
                    f"unresolved tool reference {ref!r} in {tool.get('name')}: "
                    "not an agent in this network, not a declared site action, not a peer URL"
                )
    resolved["metadata"]["front_man"] = "council_moderator"
    if resolved["metadata"]["front_man"] not in names:
        raise SystemExit("front agent is not defined in the network")
    return resolved


def main() -> int:
    resolved = build()
    text = json.dumps(resolved, indent=2, ensure_ascii=False) + "\n"
    if "--check" in sys.argv:
        current = TARGET.read_text(encoding="utf-8") if TARGET.exists() else ""
        if current != text:
            print(f"stale: {TARGET.relative_to(ROOT)} — run python3 tools/build_network.py")
            return 1
        print("resolved network is up to date")
        return 0
    TARGET.write_text(text, encoding="utf-8")
    print(f"wrote {TARGET.relative_to(ROOT)} ({len(text)} bytes, {len(resolved['tools'])} agents)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
