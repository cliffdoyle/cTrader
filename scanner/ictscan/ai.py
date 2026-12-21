"""AI trade review for the terminal (provider plugged in later through environment variables).

ICTSCAN_AI_PROVIDER  openai | anthropic | azure      (empty = AI off; the terminal shows "not configured")
ICTSCAN_AI_KEY       API key
ICTSCAN_AI_MODEL     e.g. gpt-4o-mini / claude-3-5-haiku-latest / the Azure deployment name
ICTSCAN_AI_URL       optional base URL (Azure: https://<resource>.openai.azure.com; OpenAI-compatible hosts)
ICTSCAN_AI_DAILY     reviews per user per day (default 40)

Only market data, the checklist and the user's drawings are sent — never account or personal data.
"""
from __future__ import annotations

import json
import os
import threading
import urllib.error
import urllib.request
from datetime import datetime, timezone

PROVIDER = os.environ.get("ICTSCAN_AI_PROVIDER", "").strip().lower()
KEY = os.environ.get("ICTSCAN_AI_KEY", "")
MODEL = os.environ.get("ICTSCAN_AI_MODEL", "")
URL = os.environ.get("ICTSCAN_AI_URL", "").rstrip("/")
DAILY = int(os.environ.get("ICTSCAN_AI_DAILY", "40"))
DEFAULT_MODEL = {"openai": "gpt-4o-mini", "anthropic": "claude-3-5-haiku-latest", "azure": ""}

SYSTEM = """You are the trade-review assistant inside a trading terminal. You review ONE market using ONLY the data
in the user message (candles, checklist computed by the platform's engine, the user's drawings). Never invent prices.
Be concise, practical and honest; mention what is missing or weak. This is education, not financial advice.
Reply with a JSON object only:
{"verdict": "take" | "wait" | "skip", "summary": "<2-3 sentences>",
 "items": [{"ref": "<checklist id or drawing id>", "comment": "<one sentence>"}],
 "answer": "<reply to the user's question, or empty>"}"""


class AIError(RuntimeError):
    pass


_usage = {}
_usage_lock = threading.Lock()


def configured():
    return PROVIDER in ("openai", "anthropic", "azure") and bool(KEY) and bool(MODEL or DEFAULT_MODEL.get(PROVIDER))


def status():
    return {"configured": configured(), "provider": PROVIDER or None, "model": (MODEL or DEFAULT_MODEL.get(PROVIDER)) or None,
            "daily_limit": DAILY}


def take_quota(user_id, kind="review", limit=None):
    limit = DAILY if limit is None else limit
    day = datetime.now(timezone.utc).date().isoformat()
    with _usage_lock:
        k = (user_id, kind, day)
        if _usage.get(k, 0) >= limit:
            raise AIError(f"daily AI {kind} limit reached ({limit})")
        _usage[k] = _usage.get(k, 0) + 1


def _post(url, headers, body, timeout=180):  # thinking models (DeepSeek V4) can take a minute or two
    req = urllib.request.Request(url, data=json.dumps(body).encode(), headers={"content-type": "application/json", **headers})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 — fixed provider URL
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        if e.code == 402:
            where = "https://platform.deepseek.com/top_up" if "deepseek" in url else "the AI provider's billing page"
            raise AIError(f"The AI account has no credit left — top it up at {where}, then ask again.") from None
        raise AIError(f"AI provider error {e.code}: {e.read()[:300].decode(errors='replace')}") from None
    except (urllib.error.URLError, TimeoutError) as e:
        raise AIError(f"AI provider not reachable: {e}") from None


def complete(messages, system=SYSTEM):
    """messages = [{"role": "user"|"assistant", "content": str}] → reply text."""
    if not configured():
        raise AIError("AI provider not configured")
    model = MODEL or DEFAULT_MODEL[PROVIDER]
    if PROVIDER == "anthropic":
        res = _post(f"{URL or 'https://api.anthropic.com'}/v1/messages",
                    {"x-api-key": KEY, "anthropic-version": "2023-06-01"},
                    {"model": model, "max_tokens": 900, "system": system, "messages": messages})
        return "".join(p.get("text", "") for p in res.get("content", []))
    body = {"messages": [{"role": "system", "content": system}, *messages], "temperature": 0.2,
            "response_format": {"type": "json_object"}}
    if PROVIDER == "azure":
        res = _post(f"{URL}/openai/deployments/{model}/chat/completions?api-version=2024-06-01", {"api-key": KEY}, body)
    else:
        res = _post(f"{URL or 'https://api.openai.com'}/v1/chat/completions", {"authorization": f"Bearer {KEY}"},
                    {**body, "model": model})
    return res["choices"][0]["message"]["content"]


def chat(messages, tools, system, tool_choice=None, timeout=300):
    """One tool-calling step (OpenAI-compatible providers: OpenAI, Azure, DeepSeek). `messages` are in the provider's
    format and must carry every earlier assistant message as returned here — DeepSeek's thinking mode needs their
    `reasoning_content` back on every later request with tools. Returns (assistant message, usage)."""
    if not configured():
        raise AIError("AI provider not configured")
    if PROVIDER == "anthropic":
        raise AIError("the AI lab needs an OpenAI-compatible provider (openai / azure / DeepSeek)")
    model = MODEL or DEFAULT_MODEL[PROVIDER]
    body = {"messages": [{"role": "system", "content": system}, *messages], "tools": tools}
    if tool_choice:
        body["tool_choice"] = tool_choice
    if PROVIDER == "azure":
        res = _post(f"{URL}/openai/deployments/{model}/chat/completions?api-version=2024-06-01", {"api-key": KEY}, body, timeout)
    else:
        res = _post(f"{URL or 'https://api.openai.com'}/v1/chat/completions", {"authorization": f"Bearer {KEY}"},
                    {**body, "model": model}, timeout)
    try:
        m = res["choices"][0]["message"]
    except (KeyError, IndexError, TypeError):
        raise AIError(f"unexpected AI reply: {str(res)[:200]}") from None
    out = {"role": "assistant", "content": m.get("content") or ""}
    if m.get("reasoning_content"):
        out["reasoning_content"] = m["reasoning_content"]
    if m.get("tool_calls"):
        out["tool_calls"] = [{"id": c["id"], "type": "function",
                              "function": {"name": c["function"]["name"], "arguments": c["function"].get("arguments") or "{}"}}
                             for c in m["tool_calls"]]
    return out, res.get("usage") or {}


def parse(text):
    """Model reply → dict; tolerant of code fences / surrounding prose."""
    s, e = text.find("{"), text.rfind("}")
    try:
        out = json.loads(text[s:e + 1]) if s >= 0 and e > s else {}
    except ValueError:
        out = {}
    if not out:
        return {"verdict": "wait", "summary": text.strip()[:1200], "items": [], "answer": ""}
    out["verdict"] = out.get("verdict") if out.get("verdict") in ("take", "wait", "skip") else "wait"
    out["items"] = [i for i in out.get("items") or [] if isinstance(i, dict) and i.get("comment")][:20]
    return out


def prompt(ctx, question=""):
    """Compact text block with everything the model may use."""
    lines = [f"Market {ctx['symbol']} timeframe {ctx['tf']} — price {ctx.get('price')} (times are UTC unix seconds).",
             "Checklist (id | status | item | detail):"]
    lines += [f"{c['id']} | {c['status']} | {c['label']} | {c.get('detail', '')}" for c in ctx.get("checklist", [])]
    lines.append(f"Engine score: {ctx.get('score')}/100")
    if ctx.get("drawings"):
        lines.append("User drawings: " + json.dumps(ctx["drawings"], separators=(",", ":"))[:4000])
    bars = ctx.get("bars") or []
    lines.append("Last candles t,o,h,l,c: " + ";".join(f"{b['t']},{b['o']},{b['h']},{b['l']},{b['c']}" for b in bars))
    if question:
        lines.append(f"User question: {question}")
    return "\n".join(lines)
