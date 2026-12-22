"""Run against a local --zero-domain server with a shared random read-only fixture."""

import json
import secrets
import sys
from pathlib import Path

from rereact import AgentLoop, ProviderError, ToolSpec
from rereact.providers import OpenAICompatProvider


def main(output):
    records = {name: secrets.token_hex(4) for name in ("opal", "cedar")}
    fixture = ToolSpec("inspect_bin", "Read a bin by name and return its opaque code.", {
        "type": "object", "properties": {"bin": {"type": "string", "enum": list(records)}},
        "required": ["bin"], "additionalProperties": False,
    })
    results = []
    for model in ("rereact-local", "rereact"):
        provider = OpenAICompatProvider(model, default_max_tokens=256, max_retries=0,
                                        extra_body={"rereact_trace": True})
        for label, names in (("one", ["opal"]), ("both", ["cedar", "opal"])):
            observed = []

            def execute(call, observed=observed):
                if set(call.arguments) != {"bin"} or call.arguments["bin"] not in records:
                    raise ValueError("Invalid bin")
                observed.append(call.arguments["bin"])
                return records[observed[-1]]

            agent = AgentLoop(provider, [fixture], execute)
            before = provider.usage.total
            prompt = "Use inspect_bin to read " + " and ".join(names) + ". Return only the codes in order."
            error = None
            try:
                text = agent.run(prompt, max_steps=6).text
                passed = all(name in observed for name in names) and all(records[name] in text for name in names)
                passed = passed and [text.index(records[name]) for name in names] == sorted(
                    text.index(records[name]) for name in names)
            except (ValueError, ProviderError) as exc:
                passed, error = False, type(exc).__name__
            results.append(dict(model=model, label=label, passed=passed, error=error,
                                observed=observed, tokens=provider.usage.total - before))
        for label, prompt in [
            ("plain", "Return only the sum of 16 and 27."),
            ("analysis", "Use recursive reasoning to consider these independent questions separately. "
                         "What is 19 plus 24? What is 16 plus 27? Return only the common number."),
        ]:
            answer = provider.complete(prompt)
            results.append(dict(model=model, label=label, passed=answer.text == "43",
                                tokens=answer.usage.total,
                                merges=len(answer.raw.get("rereact_reasoning", {}).get("nodes", []))))
    with Path(output).open("x", encoding="utf8") as report:
        json.dump(results, report, indent=2)
        report.write("\n")
    print(results)


if __name__ == "__main__":
    main(sys.argv[1])
