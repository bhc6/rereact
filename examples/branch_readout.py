"""Offline likelihood comparison on a shared, closed set of Python expressions."""

import hashlib
import json
import os
import sys
from contextlib import nullcontext
from pathlib import Path

from examples.branch_training import TEST, TRAIN, cases, correct


def run(base, training, out):
    os.environ["CUDA_VISIBLE_DEVICES"] = ""
    os.environ["HF_HUB_OFFLINE"] = "1"
    import peft
    import torch
    import transformers

    torch.set_num_threads(2)
    registration = json.loads((training / "registration.json").read_bytes())
    with (base / "model.safetensors").open("rb") as stream:
        assert registration["weights"] == hashlib.file_digest(stream, "sha256").hexdigest()
    tasks = list(cases(TEST, ("phrase", "data", "item", "message")))
    assert [prompt for prompt, *_ in tasks] == registration["prompts"]
    out.mkdir()
    tokenizer = transformers.AutoTokenizer.from_pretrained(base, local_files_only=True)
    model = transformers.AutoModelForCausalLM.from_pretrained(base, local_files_only=True, dtype=torch.float32)
    model = peft.PeftModel.from_pretrained(model, training / "adapter", local_files_only=True).eval()

    @torch.inference_mode()
    def rank(prompt, variable):
        prefix = tokenizer.apply_chat_template([{"role": "user", "content": prompt}], tokenize=True,
                                               enable_thinking=False, add_generation_prompt=True)
        candidates = [f"{variable}.{method}()" for method in sorted(TRAIN + TEST)]
        answers = [tokenizer.encode(candidate, add_special_tokens=False) + [tokenizer.eos_token_id]
                   for candidate in candidates]
        width = max(map(len, answers))
        batch = torch.tensor([prefix + answer + [tokenizer.pad_token_id] * (width - len(answer))
                              for answer in answers])
        logits = model(batch, use_cache=False, logits_to_keep=width + 1).logits[:, :-1]
        scores = logits.log_softmax(-1).gather(2, batch[:, -width:, None]).squeeze(-1)
        return {candidate: scores[index, :len(answers[index])].sum().item()
                for index, candidate in enumerate(candidates)}

    scores = {}
    for arm in ("base", "adapter"):
        with model.disable_adapter() if arm == "base" else nullcontext():
            scores[arm] = [rank(prompt, variable) for prompt, variable, _ in tasks]
    data = json.dumps(scores, indent=2).encode()
    (out / "scores.json").write_bytes(data)
    (out / "seal.json").write_text(json.dumps({"scores": hashlib.sha256(data).hexdigest(),
        "script": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
        "training": hashlib.sha256((training / "seal.json").read_bytes()).hexdigest(),
        "adapter": hashlib.sha256((training / "adapter/adapter_model.safetensors").read_bytes()).hexdigest()}))
    report = {arm: sum(correct(max(row, key=row.get), variable, method)
                       for row, (_, variable, method) in zip(rows, tasks, strict=True))
              for arm, rows in json.loads(data).items()}
    (out / "report.json").write_text(json.dumps(report))
    print(report)


if __name__ == "__main__":
    run(*map(Path, sys.argv[1:]))
