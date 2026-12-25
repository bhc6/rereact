"""Local FP16 execution. No gold labels in the input or scoring imports."""

import hashlib
import json
import sys
import time
from pathlib import Path

import torch
import transformers
from transformers import AutoModelForCausalLM, AutoTokenizer


def sha(p):
    return hashlib.sha256(Path(p).read_bytes()).hexdigest()


folder = Path(sys.argv[1])
reg = folder / "registration.json"
plan = json.loads(reg.read_bytes())
registration = sha(reg)
assert not (folder / "events.json").exists()
assert all(sha(k) == v for k, v in plan["hashes"].items())
assert sha(folder / "input.json") == plan["input"]
prompts = json.loads((folder / "input.json").read_bytes())
name = "results/grounded-base"
print(torch.__version__, transformers.__version__, torch.cuda.get_device_name(), flush=True)
tok = AutoTokenizer.from_pretrained(name, padding_side="left", local_files_only=True)
model = (
    AutoModelForCausalLM.from_pretrained(name, dtype=torch.float16, local_files_only=True)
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
    for p in prompts
]
margins = []
start = time.monotonic()
with torch.inference_mode():
    for i in range(0, len(data), 64):
        batch = tok(
            data[i : i + 64], return_tensors="pt", padding=True, add_special_tokens=False
        ).to("cuda")
        logits = model(**batch, use_cache=False, logits_to_keep=1).logits[:, -1, :].float()
        diff = logits[:, ids[0][0]] - logits[:, ids[1][0]]
        assert torch.isfinite(diff).all()
        margins.extend(diff.tolist())
print(len(margins), time.monotonic() - start)
assert sha(reg) == registration
with (folder / "events.json").open("x") as f:
    json.dump(margins, f)
with (folder / "seal.json").open("x") as f:
    json.dump(dict(registration=registration, events=sha(folder / "events.json")), f)
