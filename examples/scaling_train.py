"""Separate CPU-only ability diagnostic on fresh synthetic edits, never loaded by the trial runner."""
import argparse
import hashlib
import json
import os
import random
from pathlib import Path

os.environ["CUDA_VISIBLE_DEVICES"] = ""
os.environ["HF_HUB_OFFLINE"] = "1"

import torch
from peft import LoraConfig, get_peft_model
from transformers import AutoModelForCausalLM, AutoTokenizer


def pairs(seed, count):
    rng = random.Random(seed)
    for index in range(count):
        name = "f" + str(seed * 1000 + index)
        factor, bias = rng.randint(2, 9), rng.randint(1, 16)
        prompt = f"Replace the faulty return expression of def {name}(x): return x. Output only the expression.\n"
        prompt += "\n".join(f"assert {name}({arg}) == {factor * arg + bias}" for arg in (0, 1, 4))
        yield prompt, f"{factor} * x + {bias}"


def main(base, out):
    out.mkdir()
    torch.set_num_threads(2)
    torch.manual_seed(338)
    tokenizer = AutoTokenizer.from_pretrained(base, local_files_only=True)
    model = AutoModelForCausalLM.from_pretrained(base, local_files_only=True, dtype=torch.float32)
    model = get_peft_model(model, LoraConfig(r=4, lora_alpha=8, target_modules=["q_proj", "v_proj"],
                                           layers_to_transform=[26, 27], task_type="CAUSAL_LM"))
    optimizer = torch.optim.AdamW((param for param in model.parameters() if param.requires_grad), lr=0.001)
    training, evaluation = list(pairs(17, 24)), list(pairs(99, 8))

    def encode(pair):
        prompt, answer = pair
        prefix = tokenizer.apply_chat_template([{"role": "user", "content": prompt}], tokenize=True,
                                               add_generation_prompt=True, enable_thinking=False)
        suffix = tokenizer.encode(answer, add_special_tokens=False) + [tokenizer.eos_token_id]
        return (torch.tensor([prefix + suffix]), torch.tensor([[-100] * len(prefix) + suffix]))

    def loss(pair):
        inputs, labels = encode(pair)
        return model(inputs, labels=labels, use_cache=False).loss

    @torch.no_grad()
    def measure():
        model.eval()
        return sum(loss(pair).item() for pair in evaluation) / len(evaluation)

    before = measure()
    print("before", before, flush=True)
    model.train()
    for pair in training:
        optimizer.zero_grad()
        loss(pair).backward()
        optimizer.step()
    after = measure()
    model.save_pretrained(out / "adapter")
    report = dict(before=before, after=after, metric="mean held-out teacher-forced token loss",
                  train=len(training), evaluation=len(evaluation), device="cpu", split="synthetic-training-only",
                  script=hashlib.sha256(Path(__file__).read_bytes()).hexdigest())
    (out / "loss.json").write_text(json.dumps(report, indent=2), encoding="utf8")
    print(report)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("base", type=Path)
    parser.add_argument("out", type=Path)
    args = parser.parse_args()
    main(args.base, args.out)
