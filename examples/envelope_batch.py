"""Independent FP16 diagnostic. Only synthetic prompts and public model files."""

import json
import random
import time


def prompts():
    rng = random.Random(563421)
    for _ in range(256):
        a, b = rng.sample(range(200, 1000), 2)
        pos = rng.choice(["arrived", "reached the depot", "was received"])
        neg = rng.choice(["is pending", "has yet to arrive", "is still in transit"])
        for first, second in [(pos, neg), (neg, pos)]:
            for x, y in [(a, b), (b, a)]:
                for question in ["arrived", "is still pending"]:
                    yield (
                        f"A: P{x} {first}. B: P{y} {second}. "
                        f"Which parcel {question}? Answer only A or B."
                    )


def run_probe():
    import torch
    import transformers
    from transformers import AutoModelForCausalLM, AutoTokenizer

    start = time.monotonic()
    name = "Qwen/Qwen3-0.6B"
    rev = "c1899de289a04d12100db370d81485cdf75e47ca"
    print(
        torch.cuda.get_device_name(), torch.__version__, transformers.__version__, flush=True
    )
    tok = AutoTokenizer.from_pretrained(name, revision=rev, padding_side="left")
    model = (
        AutoModelForCausalLM.from_pretrained(name, revision=rev, torch_dtype=torch.float16)
        .eval()
        .cuda()
    )
    ids = [tok.encode(x, add_special_tokens=False) for x in "AB"]
    assert all(len(x) == 1 for x in ids)
    data = [
        tok.apply_chat_template(
            [dict(role="user", content=p)],
            tokenize=False,
            add_generation_prompt=True,
            enable_thinking=False,
        )
        for p in prompts()
    ]
    ready = time.monotonic()
    print("ready", ready - start, flush=True)
    with torch.inference_mode():
        for i in range(0, len(data), 64):
            batch = tok(
                data[i : i + 64], return_tensors="pt", padding=True, add_special_tokens=False
            ).to("cuda")
            logits = model(**batch, use_cache=False, logits_to_keep=1).logits[:, -1, :].float()
            diff = logits[:, ids[0][0]] - logits[:, ids[1][0]]
            assert torch.isfinite(diff).all()
            print("MARGINS", i, json.dumps(diff.tolist()), flush=True)
    print("seconds", time.monotonic() - ready, flush=True)


if __name__ == "__main__":
    run_probe()
