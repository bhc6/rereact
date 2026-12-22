"""Paired binary outcomes and integrity checks shared by offline runtime evaluations."""

from __future__ import annotations

import hashlib
import json
import math
import statistics


def interval(correct, count):
    if not count:
        return None
    z_score = statistics.NormalDist().inv_cdf(0.975)
    rate = correct / count
    scale = 1 + z_score**2 / count
    center = (rate + z_score**2 / (2 * count)) / scale
    radius = z_score * math.sqrt((rate * (1 - rate) + z_score**2 / (4 * count)) / count) / scale
    return [round(max(0, center - radius), 6), round(min(1, center + radius), 6)]


def compare(pairs):
    wins = sum(first and not second for first, second in pairs)
    losses = sum(second and not first for first, second in pairs)
    count = wins + losses
    tail = sum(math.comb(count, index) for index in range(min(wins, losses) + 1))
    return {"wins": wins, "losses": losses, "ties": len(pairs) - count,
            "delta_pp": round(100 * (wins - losses) / len(pairs), 4) if pairs else None,
            "mcnemar_exact_two_sided": min(1.0, 2 * tail / 2**count)}


def unique_fields(pairs):
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("Duplicate field in event")
    return fields


def read_events(directory):
    raw = (directory / "events.jsonl").read_bytes()
    if not raw.endswith(b"\n"):
        raise ValueError("Missing final event delimiter")
    events = [json.loads(line, object_pairs_hook=unique_fields) for line in raw.splitlines()]
    for event in events:
        if type(event["ms"]) is not int or event["ms"] < 0:
            raise ValueError("Invalid elapsed time")
        usage = event.get("usage")
        if usage is None and event["status"] not in {"stop", "tool_calls", "length"}:
            continue
        fields = ("prompt_tokens", "completion_tokens", "total_tokens")
        if (not isinstance(usage, dict) or any(type(usage.get(name)) is not int or usage[name] < 0 for name in fields)
                or usage["prompt_tokens"] + usage["completion_tokens"] != usage["total_tokens"]):
            raise ValueError("Invalid token accounting")
    return events, hashlib.sha256(raw).hexdigest()
